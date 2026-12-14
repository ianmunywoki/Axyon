'use client';

import { Plus, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { formatDate } from '@/lib/money';
import { CONTRACTS, EMPLOYEE_STATUS, type EmployeeList } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import '@/app/people.css';

export default function PeoplePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const base = `/c/${companyId}/people`;
  const allowed = can('hr:view');
  // People without hr:view land on what they may see: payroll, or their own record.
  useEffect(() => {
    if (!allowed) router.replace(can('payroll:view') ? `${base}/payroll` : `${base}/me`);
  }, [allowed, can, base, router]);
  const { data, error, loading } = useApi<EmployeeList>(allowed ? `/v1/companies/${companyId}/people/employees` : null);
  const [showLeft, setShowLeft] = useState(false);
  if (!allowed) return <main className="page muted" aria-busy>Opening…</main>;

  const all = data?.employees ?? [];
  const here = all.filter((e) => e.status !== 'left');
  const away = here.filter((e) => e.status === 'on_leave').length;
  const gone = all.length - here.length;
  const rows = showLeft ? all : here;
  const noPay = data?.can.seePay ? here.filter((e) => e.paySet === false).length : 0;

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <div className="row-between">
        <h1 className="title">People</h1>
        {data?.can.add && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New employee</Link>}
      </div>
      <p className="lead">
        {data && here.length > 0 && <>You have <b className="figure" style={{ color: 'var(--ink)' }}>{here.length}</b> {here.length === 1 ? 'person' : 'people'} on the team{away > 0 && <>, {away} on leave now</>}.{noPay > 0 && <> {noPay} {noPay === 1 ? 'has' : 'have'} no pay set yet, so payroll will skip them.</>}</>}
        {data && here.length === 0 && ' '}
      </p>
      <ErrorNote message={error} />
      {data && all.length === 0 && !loading ? (
        <div className="card empty"><Users size={24} aria-hidden className="muted" /><p className="heading">Nobody here yet</p><p className="muted">Add the people you employ. Their details are kept private: only HR and the owner see them.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead><tr><th>Employee</th><th>Job</th><th>Division</th><th>Contract</th><th>Started</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id} className="link" onClick={() => router.push(`${base}/${e.id}`)}>
                  <td><Link href={`${base}/${e.id}`}>{e.name}</Link><span className="code" style={{ display: 'block' }}>{e.number}{e.linked ? ' · signs in' : ''}</span></td>
                  <td className="small">{e.jobTitle ?? '–'}</td>
                  <td className="small">{e.division ?? '–'}</td>
                  <td className="small">{CONTRACTS[e.contractType]}{e.endDate && <span className="muted" style={{ display: 'block' }}>to {formatDate(e.endDate)}</span>}</td>
                  <td className="small">{formatDate(e.startDate)}</td>
                  <td><Mark tone={EMPLOYEE_STATUS[e.status].tone}>{EMPLOYEE_STATUS[e.status].label}</Mark>{e.paySet === false && e.status !== 'left' && <span className="small" style={{ display: 'block', color: 'var(--warning-ink)' }}>No pay set</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {gone > 0 && <div><button className="btn btn-ghost" onClick={() => setShowLeft((s) => !s)}>{showLeft ? 'Hide' : 'Show'} {gone} who {gone === 1 ? 'has' : 'have'} left</button></div>}
    </main>
  );
}
