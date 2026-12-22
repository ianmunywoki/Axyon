'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ErrorNote } from '@/components/ErrorNote';
import { PayTaxRows } from '@/components/PayForm';
import { EquipmentHeld } from '@/components/EquipmentHeld';
import { LeaveForm, LeavePanel } from '@/components/LeavePanel';
import { PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { api } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { CONTRACTS, monthName, type MyRecord } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import '@/app/people.css';
import { PageSkeleton } from '@/components/Skeleton';

/** Self-service: a person's own record, payslips and leave. Nothing about anyone else. */
export default function MyRecordPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const base = `/v1/companies/${companyId}/people/me`;
  const linked = can('people:me');
  const { data, error, reload } = useApi<MyRecord>(linked ? base : null);
  if (!linked) {
    return (
      <main className="page page-narrow" style={{ maxWidth: 760 }}>
        <PeopleTabs companyId={companyId} linked={false} />
        <h1 className="title">My record</h1>
        <div className="card empty"><p className="heading">Not linked yet</p><p className="muted">Your account isn’t linked to an employee record here. Ask whoever looks after HR to link it; then your record, payslips and leave appear on this page.</p></div>
      </main>
    );
  }
  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;
  const e = data.employee;
  const annual = data.leave.balances.find((b) => b.type === 'annual');
  const last = data.payslips[0];

  return (
    <main className="page page-narrow" style={{ maxWidth: 960 }}>
      <PeopleTabs companyId={companyId} linked />
      <h1 className="title">{e.name}</h1>
      <p className="lead">
        {last ? <>Your last net pay was <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(last.net)}</b> for {monthName(last.period)}.</> : 'No payslips yet.'}
        {annual && <> You have <b className="figure" style={{ color: 'var(--ink)' }}>{annual.left}</b> days of annual leave earned and not taken.</>}
      </p>

      <section className="card stack">
        <h2 className="heading">Payslips</h2>
        {data.payslips.length === 0 ? <p className="muted">Your payslips appear here once a pay run is approved.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Month</th><th>Paid</th><th className="num">Gross pay</th><th className="num">Net pay</th></tr></thead>
              <tbody>
                {data.payslips.map((p) => (
                  <tr key={p.id}>
                    <td><Link href={`/c/${companyId}/people/me/payslips/${p.id}`}>{monthName(p.period)}</Link></td>
                    <td className="small">{formatDate(p.payDate)}</td>
                    <td className="num figure">{formatMoney(p.gross)}</td>
                    <td className="num figure" style={{ fontWeight: 600 }}>{formatMoney(p.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 className="heading">Leave</h2>
        <LeavePanel leave={data.leave} own onCancel={async (id) => { await api(`${base}/leave/${id}/cancel`, { method: 'POST', body: {} }).catch(() => undefined); reload(); }} />
        {e.status !== 'left' && <><h3 className="heading" style={{ fontSize: 15 }}>Ask for leave</h3><LeaveForm path={`${base}/leave`} types={data.leaveTypes} onDone={reload} /></>}
      </section>

      <EquipmentHeld companyId={companyId} mine />

      <section className="card stack">
        <h2 className="heading">Your record</h2>
        <dl className="kv">
          <div><dt>Employee number</dt><dd className="mono">{e.number}</dd></div>
          <div><dt>Job</dt><dd>{e.jobTitle ?? '–'}{e.division ? ` · ${e.division}` : ''}</dd></div>
          <div><dt>Contract</dt><dd>{CONTRACTS[e.contractType]} since {formatDate(e.startDate)}</dd></div>
          <div><dt>{e.idType === 'passport' ? 'Passport' : 'National ID'}</dt><dd className="mono">{e.idNumber ?? '–'}</dd></div>
          <div><dt>Phone</dt><dd>{e.phone ?? '–'}</dd></div>
          <div><dt>Email</dt><dd>{e.email ?? '–'}</dd></div>
          <div><dt>Next of kin</dt><dd>{e.nextOfKin.name ?? '–'}</dd></div>
          <div><dt>KRA PIN</dt><dd className="mono">{e.kraPin ?? '–'}</dd></div>
          <div><dt>NSSF number</dt><dd className="mono">{e.nssfNumber ?? '–'}</dd></div>
          <div><dt>SHIF number</dt><dd className="mono">{e.shifNumber ?? '–'}</dd></div>
          <div><dt>Pay goes to</dt><dd>{e.payMethod === 'bank' ? `${e.bankName ?? 'Bank'} ${e.bankAccount ?? ''}` : e.payMethod === 'mpesa' ? `M-Pesa ${e.mpesaPhone ?? ''}` : '–'}</dd></div>
          {data.pay && <div><dt>Basic salary</dt><dd className="figure">{formatMoney(data.pay.basicSalary)}</dd></div>}
          {data.pay && <PayTaxRows pay={data.pay} />}
        </dl>
        <p className="small muted">Something wrong? Ask HR to correct it: you have the right to see and correct what is held about you.</p>
      </section>
    </main>
  );
}
