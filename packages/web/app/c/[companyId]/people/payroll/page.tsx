'use client';

import { Banknote } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { DraftRulesNote, Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { monthName, type PayRunDetail, type PayRunList } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import '@/app/people.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function PayrollPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data, error, loading } = useApi<PayRunList>(`/v1/companies/${companyId}/payroll/runs`);
  const [period, setPeriod] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const month = period || data?.suggestedPeriod || '';
  const owing = (data?.runs ?? []).filter((r) => r.stillToPay > 0);
  const stillToPay = owing.reduce((t, r) => t + r.stillToPay, 0);
  const draft = data?.runs.find((r) => r.status === 'draft');

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const made = await api<PayRunDetail>(`/v1/companies/${companyId}/payroll/runs`, { method: 'POST', body: { period: month } });
      router.push(`/c/${companyId}/people/payroll/${made.run.id}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not create the pay run. Try again.');
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <h1 className="title">Payroll</h1>
      <p className="lead">
        {data && (draft
          ? <>The pay run for {monthName(draft.period)} is a draft, waiting to be checked and approved.</>
          : stillToPay > 0
            ? <>You still have <b className="figure" style={{ color: 'var(--ink)' }}>{fig(stillToPay)}</b> to pay from {owing.length === 1 ? monthName(owing[0]!.period) : `${owing.length} pay runs`}: net pay, and what goes to KRA, NSSF and SHA by {formatDate(owing[owing.length - 1]!.statutoryDue)}.</>
            : data.runs.length > 0 ? 'Every pay run is paid in full.' : ' ')}
      </p>
      <DraftRulesNote note={data?.rulePack?.note} />
      <ErrorNote message={error ?? problem} />

      {data?.can.create && (
        <form className="card row" onSubmit={create} style={{ gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label className="field" style={{ minWidth: 200 }}><span className="label">Month to pay</span>
            <input className="input" type="month" required max={data.suggestedPeriod} value={month} onChange={(e) => setPeriod(e.target.value)} />
          </label>
          <button className="btn btn-primary" disabled={busy || !month}>{busy ? 'Working it out…' : 'Create pay run'}</button>
          <span className="small muted" style={{ flex: 1, minWidth: 240 }}>Axyon works out PAYE, NSSF, SHIF, the housing levy and NITA for everyone with pay set. You check it, the owner approves it, and only then is anything posted to the books.</span>
        </form>
      )}

      {data && data.runs.length === 0 && !loading ? (
        <div className="card empty"><Banknote size={24} aria-hidden className="muted" /><p className="heading">No pay runs yet</p><p className="muted">Add your people and set their pay, then create the first month’s run.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead><tr><th>Month</th><th className="num">People</th><th className="num">Gross pay</th><th className="num">Net pay</th><th className="num">Employer’s costs</th><th className="num">Still to pay</th><th>Status</th></tr></thead>
            <tbody>
              {data?.runs.map((r) => (
                <tr key={r.id} className="link" onClick={() => router.push(`/c/${companyId}/people/payroll/${r.id}`)}>
                  <td><Link href={`/c/${companyId}/people/payroll/${r.id}`}>{monthName(r.period)}</Link><span className="small muted" style={{ display: 'block' }}>Pay day {formatDate(r.payDate)}</span></td>
                  <td className="num figure">{r.employees}</td>
                  <td className="num figure">{formatMoney(r.gross)}</td>
                  <td className="num figure">{formatMoney(r.netPay)}</td>
                  <td className="num figure">{formatMoney(r.employerCost)}</td>
                  <td className="num figure" style={{ fontWeight: r.stillToPay ? 600 : undefined }}>{r.status === 'approved' ? formatMoney(r.stillToPay) : '–'}{r.stillToPay > 0 && <span className="small muted" style={{ display: 'block', fontWeight: 400 }}>taxes due {formatDate(r.statutoryDue)}</span>}</td>
                  <td>{r.status === 'draft' ? <Mark tone="warning">Draft</Mark> : r.stillToPay > 0 ? <Mark tone="axis">Approved</Mark> : <Mark tone="success">Paid</Mark>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
