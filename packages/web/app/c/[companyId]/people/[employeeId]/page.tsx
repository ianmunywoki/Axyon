'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { EmployeeForm } from '@/components/EmployeeForm';
import { ErrorNote } from '@/components/ErrorNote';
import { LeaveForm, LeavePanel } from '@/components/LeavePanel';
import { PayForm } from '@/components/PayForm';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { CONTRACTS, EMPLOYEE_STATUS, type EmployeeDetail, type PeopleOptions } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import '@/app/people.css';
import { PageSkeleton } from '@/components/Skeleton';

export default function EmployeePage() {
  const { companyId, employeeId } = useParams<{ companyId: string; employeeId: string }>();
  const { can } = useCompany();
  const api0 = `/v1/companies/${companyId}/people`;
  const { data, error, setData, reload } = useApi<EmployeeDetail>(`${api0}/employees/${employeeId}`);
  const { data: options, reload: reloadOptions } = useApi<PeopleOptions>(`${api0}/options`);
  const [mode, setMode] = useState<'view' | 'edit' | 'pay' | 'leave'>('view');
  const [linkError, setLinkError] = useState<string | null>(null);
  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;
  const e = data.employee;
  const pay = data.pay;
  const gross = pay ? pay.basicSalary + pay.allowances.reduce((t, a) => t + a.amount, 0) : 0;

  async function link(userId: string | null) {
    setLinkError(null);
    try {
      setData(await api<EmployeeDetail>(`${api0}/employees/${employeeId}/account`, { method: 'PUT', body: { userId } }));
      reloadOptions();
    } catch (err) {
      setLinkError(err instanceof ApiError ? err.message : 'Could not change the account.');
    }
  }

  return (
    <main className="page page-narrow" style={{ maxWidth: 960 }}>
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/people`} className="small">← People</Link>
        <div className="row-between">
          <h1 className="title">{e.name}</h1>
          <Mark tone={EMPLOYEE_STATUS[e.status].tone}>{EMPLOYEE_STATUS[e.status].label}</Mark>
        </div>
        <p className="muted">{e.number}{e.jobTitle ? ` · ${e.jobTitle}` : ''}{e.division ? ` · ${e.division}` : ''} · {CONTRACTS[e.contractType]} since {formatDate(e.startDate)}{e.endDate ? `, to ${formatDate(e.endDate)}` : ''}</p>
        {e.status === 'left' && <p className="note note-info">Left on {e.leftOn ? formatDate(e.leftOn) : '–'}: {e.leftReason}. The record is kept.</p>}
      </div>

      {mode === 'edit' ? (
        <section className="card"><EmployeeForm companyId={companyId} employee={e} divisions={options?.divisions ?? []} onCancel={() => setMode('view')} onSaved={(d) => { setData(d); setMode('view'); }} /></section>
      ) : (
        <section className="card stack">
          <div className="row-between"><h2 className="heading">Record</h2>{data.can.edit && <button className="btn" onClick={() => setMode('edit')}>Change</button>}</div>
          <dl className="kv">
            <div><dt>{e.idType === 'passport' ? 'Passport' : 'National ID'}</dt><dd className="mono">{e.idNumber ?? '–'}</dd></div>
            <div><dt>Date of birth</dt><dd>{e.dateOfBirth ? formatDate(e.dateOfBirth) : '–'}</dd></div>
            <div><dt>Phone</dt><dd>{e.phone ?? '–'}</dd></div>
            <div><dt>Email</dt><dd>{e.email ?? '–'}</dd></div>
            <div><dt>Next of kin</dt><dd>{e.nextOfKin.name ? `${e.nextOfKin.name}${e.nextOfKin.relation ? ` (${e.nextOfKin.relation})` : ''}` : '–'}{e.nextOfKin.phone && <span className="small muted" style={{ display: 'block' }}>{e.nextOfKin.phone}</span>}</dd></div>
            <div><dt>KRA PIN</dt><dd className="mono">{e.kraPin ?? <span style={{ color: 'var(--warning-ink)' }}>Missing</span>}</dd></div>
            <div><dt>NSSF number</dt><dd className="mono">{e.nssfNumber ?? '–'}</dd></div>
            <div><dt>SHIF number</dt><dd className="mono">{e.shifNumber ?? '–'}</dd></div>
            <div><dt>Pay goes to</dt><dd>{e.payMethod === 'bank' ? `${e.bankName ?? 'Bank'} ${e.bankAccount ?? ''}${e.bankBranch ? `, ${e.bankBranch}` : ''}` : e.payMethod === 'mpesa' ? `M-Pesa ${e.mpesaPhone ?? ''}` : '–'}</dd></div>
          </dl>
        </section>
      )}

      <section className="card stack">
        <div className="row-between"><h2 className="heading">Pay</h2>{data.can.setPay && mode !== 'pay' && e.status !== 'left' && <button className="btn" onClick={() => setMode('pay')}>{pay ? 'Change pay' : 'Set pay'}</button>}</div>
        {data.payHidden ? (
          <p className="muted">Pay is private. Your role doesn’t show salaries.</p>
        ) : mode === 'pay' ? (
          <PayForm companyId={companyId} employeeId={e.id} pay={pay} onCancel={() => setMode('view')} onSaved={(d) => { setData(d); setMode('view'); }} />
        ) : pay ? (
          <>
            <p><span className="pay-big">{formatMoney(gross).replace(/\.00$/, '')}</span> <span className="muted">a month before tax</span></p>
            <dl className="kv">
              <div><dt>Basic salary</dt><dd className="figure">{formatMoney(pay.basicSalary)}</dd></div>
              {pay.allowances.map((a, i) => <div key={i}><dt>{a.label}</dt><dd className="figure">{formatMoney(a.amount)}</dd></div>)}
              {pay.deductions.map((d, i) => <div key={`d${i}`}><dt>{d.label} (taken off)</dt><dd className="figure">−{formatMoney(d.amount)}</dd></div>)}
              {!pay.personalRelief && <div><dt>Personal tax relief</dt><dd>Not here (second job)</dd></div>}
            </dl>
          </>
        ) : (
          <p className="muted">No pay is set, so payroll skips {e.name.split(' ')[0]} for now.</p>
        )}
      </section>

      <section className="card stack">
        <div className="row-between"><h2 className="heading">Leave</h2>{data.can.addLeave && e.status !== 'left' && <button className="btn" onClick={() => setMode(mode === 'leave' ? 'view' : 'leave')}>{mode === 'leave' ? 'Close' : 'Record leave'}</button>}</div>
        {mode === 'leave' && options && <LeaveForm path={`${api0}/leave`} employeeId={e.id} types={options.leaveTypes} onDone={reload} />}
        <LeavePanel leave={data.leave} />
        {data.can.decideLeave && data.leave.requests.some((r) => r.status === 'pending') && <p className="small"><Link href={`/c/${companyId}/people/leave`}>Approve or decline waiting requests →</Link></p>}
      </section>

      {data.can.edit && (
        <section className="card stack">
          <h2 className="heading">Their own sign-in</h2>
          <ErrorNote message={linkError} />
          {e.account ? (
            <div className="row-between">
              <p>Linked to <b>{e.account.email}</b>. They see their own record, payslips and leave, and can ask for leave.</p>
              {data.can.link && <button className="btn" onClick={() => link(null)}>Unlink</button>}
            </div>
          ) : !data.can.link ? (
            <p className="muted">Not linked to a sign-in yet. Only the owner links someone’s sign-in, because it decides whose pay is their own.</p>
          ) : (
            <>
              <p className="muted">Link {e.name.split(' ')[0]} to their Axyon account so they can see their own record, payslips and leave. Invite them first from Settings › People, with the Employee role: that seat is free and shows nothing else.</p>
              {options && options.members.length > 0 ? (
                <label className="field" style={{ maxWidth: 420 }}><span className="label">Account</span>
                  <select className="select" value="" onChange={(ev) => ev.target.value && link(ev.target.value)}>
                    <option value="">Choose a person…</option>
                    {options.members.map((m) => <option key={m.userId} value={m.userId}>{m.name} · {m.email} ({m.role})</option>)}
                  </select>
                </label>
              ) : <p className="small muted">Everyone who can sign in is already linked.</p>}
            </>
          )}
        </section>
      )}
    </main>
  );
}
