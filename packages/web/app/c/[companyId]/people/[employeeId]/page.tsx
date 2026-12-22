'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { BackLink, LinkedCard, LinkedRow } from '@/components/Connected';
import { EmployeeForm } from '@/components/EmployeeForm';
import { ErrorNote } from '@/components/ErrorNote';
import { EquipmentHeld } from '@/components/EquipmentHeld';
import { LeaveForm, LeavePanel } from '@/components/LeavePanel';
import { PayForm } from '@/components/PayForm';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { canOpen } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import type { EmployeeConnections } from '@/lib/connections';
import { CLAIM_STATUS, type ClaimStatus } from '@/lib/pettycash';
import { hours, TASK_STATUS, type TaskStatus } from '@/lib/projects';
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
  // Their tasks, time and claims, through their linked sign-in: each only with the permission for it.
  const linked = useApi<EmployeeConnections>(`${api0}/employees/${employeeId}/connections`);
  const [mode, setMode] = useState<'view' | 'edit' | 'pay' | 'leave'>('view');
  const [linkError, setLinkError] = useState<string | null>(null);
  const back = <BackLink fallback={{ href: `/c/${companyId}/people`, label: 'People' }} name={data?.employee.name} />;
  if (error) return <main className="page">{back}<ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;
  const e = data.employee;
  const pay = data.pay;
  const gross = pay ? pay.basicSalary + pay.allowances.reduce((t, a) => t + a.amount, 0) : 0;

  async function link(userId: string | null) {
    setLinkError(null);
    try {
      setData(await api<EmployeeDetail>(`${api0}/employees/${employeeId}/account`, { method: 'PUT', body: { userId } }));
      reloadOptions();
      linked.reload();
    } catch (err) {
      setLinkError(err instanceof ApiError ? err.message : 'Could not change the account.');
    }
  }

  return (
    <main className="page page-narrow" style={{ maxWidth: 960 }}>
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <div className="stack" style={{ gap: 4 }}>
        {back}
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

      <EquipmentHeld companyId={companyId} employeeId={e.id} name={e.name} />

      {linked.data && <EmployeeLinks c={linked.data} companyId={companyId} firstName={e.name.split(' ')[0]!} />}

      {data.can.edit && (
        <section className="card stack">
          <h2 className="heading">Their own sign-in</h2>
          <ErrorNote message={linkError} />
          {e.account ? (
            <div className="row-between">
              <p>Linked to <b>{e.account.email}</b>{linked.data?.account && <> ({linked.data.account.role}{linked.data.account.active ? '' : ', removed from the company'})</>}. They see their own record, payslips and leave, and can ask for leave.
                {linked.data?.account && can('users:view') && <> <Link href={`/c/${companyId}/settings/people`}>See their sign-in in Settings › People</Link></>}</p>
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

const monthWords = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });

/**
 * What this person is doing across the company, through their linked sign-in: open tasks and time
 * this month (with projects:view), recent claims (with claims:view). Nothing shows without a link.
 */
function EmployeeLinks({ c, companyId, firstName }: { c: EmployeeConnections; companyId: string; firstName: string }) {
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  if (!c.linked) {
    if (!c.tasks && !c.claims && !c.time) return null;
    return <p className="small muted">Link {firstName} to their sign-in to see their tasks, time and claims here.</p>;
  }
  if (!c.tasks && !c.time && !c.claims) return null;
  return (
    <section className="linked-grid" aria-label={`${firstName}’s work`}>
      {c.tasks && (
        <LinkedCard id="em-tasks" title="Open tasks"
          summary={c.tasks.count ? `${c.tasks.count} open${c.tasks.late ? `, ${c.tasks.late} late` : ''}` : undefined}
          empty={`${firstName} has no open tasks.`}>
          {c.tasks.items.map((t) => (
            <LinkedRow key={t.id} href={`${base}/tasks/${t.id}`} title={t.title}
              meta={`${t.projectCode ?? 'Personal'}${t.dueDate ? ` · due ${formatDate(t.dueDate)}` : ''}`}
              status={t.late ? { label: 'Late', tone: 'critical' } : TASK_STATUS[t.status as TaskStatus] ?? null} />
          ))}
        </LinkedCard>
      )}
      {c.time && (
        <LinkedCard id="em-time" title={`Time in ${monthWords(c.time.month)}`}
          summary={c.time.hours ? `${hours(c.time.hours)} hours, ${hours(c.time.billable)} billable` : undefined}
          empty="No time logged this month."
          more={c.time.hours > 0 && canOpen('timesheet', can) ? { href: `${base}/timesheet?person=${encodeURIComponent(c.time.userId)}`, label: 'Their timesheet' } : null}>
          {c.time.byProject.map((x) => (
            <LinkedRow key={x.projectId} href={`${base}/projects/${x.projectId}`} title={x.name} meta={<span className="code">{x.code}</span>} right={hours(x.hours)} />
          ))}
        </LinkedCard>
      )}
      {c.claims && (
        <LinkedCard id="em-claims" title="Recent claims"
          summary={c.claims.count ? `${c.claims.count} in all${c.claims.open ? `, ${c.claims.open} not paid yet` : ''}` : undefined}
          empty={`${firstName} hasn’t claimed anything.`}
          more={c.claims.count > 0 ? { href: `${base}/claims?scope=all`, label: 'Everyone’s claims' } : null}>
          {c.claims.items.map((x) => (
            <LinkedRow key={x.id} title={x.title} meta={<><span className="mono">{x.number}</span> · {formatDate(x.date)}</>} right={formatMoney(x.total).replace(/\.00$/, '')}
              status={CLAIM_STATUS[x.status as ClaimStatus] ?? null} />
          ))}
        </LinkedCard>
      )}
    </section>
  );
}
