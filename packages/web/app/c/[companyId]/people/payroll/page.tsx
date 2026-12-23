'use client';

import { Banknote } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { DraftRulesNote, Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { PayrollSettingsCard } from '@/components/PayrollSettingsCard';
import { PayStack } from '@/components/viz/PayStack';
import { PickChip } from '@/components/viz/VizFrame';
import { api, ApiError } from '@/lib/api';
import { useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { monthName, type PayRunDetail, type PayRunList } from '@/lib/people';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';
import '@/app/people.css';

type Run = PayRunList['runs'][number];
const COLUMNS: Record<'month' | 'people' | 'gross' | 'net' | 'employer' | 'owing' | 'status', Column<Run>> = {
  month: { value: (r) => r.period, first: 'desc' },
  people: { value: (r) => r.employees, first: 'desc' },
  gross: { value: (r) => r.gross, first: 'desc' },
  net: { value: (r) => r.netPay, first: 'desc' },
  employer: { value: (r) => r.employerCost, first: 'desc' },
  owing: { value: (r) => (r.status === 'approved' ? r.stillToPay : null), first: 'desc' },
  status: { value: (r) => (r.status === 'draft' ? 0 : r.stillToPay > 0 ? 1 : 2) },
};

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function PayrollPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  // Salaries only for people who may see payroll: the visual and the runs are never asked for otherwise.
  const seesPay = can('payroll:view');
  const { data, error, loading } = useApi<PayRunList>(seesPay ? `/v1/companies/${companyId}/payroll/runs` : null);
  const [period, setPeriod] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const reduce = useReducedMotion();
  const { rows: picked, chipLabel, pick } = usePickFilter(linked, {
    kinds: ['run'],
    rows: data?.runs,
    matches: (p, r) => r.id === p.id,
    label: (p) => {
      const r = data?.runs.find((x) => x.id === p.id);
      return r ? monthName(r.period) : null;
    },
  });
  const { sorted, sort, toggle } = useSort('payroll', picked, COLUMNS, { key: 'month', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);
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
        {!seesPay && 'Your role doesn’t include payroll. Ask your company admin.'}
        {data && (draft
          ? <>The pay run for {monthName(draft.period)} is a draft, waiting to be checked and approved.</>
          : stillToPay > 0
            ? <>You still have <b className="figure" style={{ color: 'var(--ink)' }}>{fig(stillToPay)}</b> to pay from {owing.length === 1 ? monthName(owing[0]!.period) : `${owing.length} pay runs`}: net pay, and what goes to KRA, NSSF and SHA by {formatDate(owing[owing.length - 1]!.statutoryDue)} (the housing levy has a few working days more).</>
            : data.runs.length > 0 ? 'Every pay run is paid in full.' : ' ')}
      </p>
      <DraftRulesNote note={data?.rulePack?.note} />
      {seesPay && data && data.runs.length > 0 && (
        <PayStack runs={data.runs} linked={linked} onPick={setPick} runHref={(id) => `/c/${companyId}/people/payroll/${id}`} />
      )}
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

      <PickChip pick={pick} label={chipLabel} onClear={() => setPick(null)} />
      {data && data.runs.length === 0 && !loading ? (
        <div className="card empty"><Banknote size={24} aria-hidden className="muted" /><p className="heading">No pay runs yet</p><p className="muted">Add your people and set their pay, then create the first month’s run.</p></div>
      ) : seesPay && (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Pay runs. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="month" sort={sort} onSort={toggle}>Month</SortTh>
                <SortTh k="people" sort={sort} onSort={toggle} num>People</SortTh>
                <SortTh k="gross" sort={sort} onSort={toggle} num>Gross pay</SortTh>
                <SortTh k="net" sort={sort} onSort={toggle} num>Net pay</SortTh>
                <SortTh k="employer" sort={sort} onSort={toggle} num>Employer’s costs</SortTh>
                <SortTh k="owing" sort={sort} onSort={toggle} num>Still to pay</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((r) => (
                <tr key={r.id} data-key={r.id} className="link" data-hot={hover === `run:${r.id}` || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`run:${r.id}`); }} onPointerLeave={() => setHover(null)}
                  onClick={() => router.push(`/c/${companyId}/people/payroll/${r.id}`)}>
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
      {seesPay && data && <PayrollSettingsCard companyId={companyId} />}
    </main>
  );
}
