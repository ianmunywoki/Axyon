'use client';

import { Plus, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { RollCall } from '@/components/viz/RollCall';
import { PickChip } from '@/components/viz/VizFrame';
import { useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { CONTRACTS, EMPLOYEE_STATUS, type EmployeeList, type LeaveRequest, monthName, type PayRunList } from '@/lib/people';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { parseKey, usePickFilter } from '@/lib/viz/pick';
import { divisionName, rcMatchesEmployee, rcWindow, RC_PICKS, weekName } from '@/lib/viz/rollCall';
import { shortDate } from '@/lib/viz/time';
import '@/app/people.css';

type Row = EmployeeList['employees'][number];
const STATUS_RANK: Record<Row['status'], number> = { on_leave: 0, active: 1, left: 2 };
const COLUMNS: Record<'name' | 'job' | 'division' | 'contract' | 'started' | 'status', Column<Row>> = {
  name: { value: (e) => e.name },
  job: { value: (e) => e.jobTitle },
  division: { value: (e) => e.division },
  contract: { value: (e) => CONTRACTS[e.contractType] },
  started: { value: (e) => e.startDate, first: 'desc' },
  status: { value: (e) => STATUS_RANK[e.status] },
};

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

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
  const today = todayIso();
  const [shift, setShift] = useState(0);
  const win = rcWindow(today, shift);
  // Only the leave that touches the six weeks shown, not the whole history.
  const { data: leaveData } = useApi<{ requests: LeaveRequest[]; can: { decide: boolean } }>(
    allowed ? `/v1/companies/${companyId}/people/leave?from=${win.from}&to=${win.to}` : null,
  );
  // Pay is asked for only by someone who may see it; without payroll:view nothing about pay is loaded or shown.
  const seesPay = allowed && can('payroll:view');
  const { data: runs } = useApi<PayRunList>(seesPay ? `/v1/companies/${companyId}/payroll/runs` : null);
  const [showLeft, setShowLeft] = useState(false);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const reduce = useReducedMotion();

  const all = useMemo(() => data?.employees ?? [], [data]);
  const here = all.filter((e) => e.status !== 'left');
  const away = here.filter((e) => e.status === 'on_leave').length;
  const gone = all.length - here.length;
  const leave = leaveData?.requests;
  const shown = useMemo(() => (data ? (showLeft ? data.employees : data.employees.filter((e) => e.status !== 'left')) : undefined), [data, showLeft]);
  const { rows: picked, chipLabel, pick } = usePickFilter(linked, {
    kinds: RC_PICKS,
    rows: shown,
    matches: (p, e) => rcMatchesEmployee(p, e, leave ?? []),
    label: (p) => {
      if (p.kind === 'employee') return all.find((e) => e.id === p.id)?.name ?? null;
      if (p.kind === 'division') return divisionName(p.id);
      if (p.kind === 'day') return `Away on ${shortDate(p.id)}`;
      if (p.kind === 'week') return `${weekName(p.id, today)}, away`;
      return null;
    },
    ready: !!leave,
    depends: leave,
  });
  const { sorted, sort, toggle } = useSort('people', picked, COLUMNS, { key: 'name', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((e) => e.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);
  if (!allowed) return <main className="page muted" aria-busy>Opening…</main>;

  const noPay = data?.can.seePay ? here.filter((e) => e.paySet === false).length : 0;
  const latestPaid = runs?.runs.find((r) => r.status === 'approved');
  const hk = parseKey(hover);
  const lit = (e: Row) => !!hk && rcMatchesEmployee(hk, e, leave ?? []);
  const moveWindow = (weeks: number) => {
    setShift(weeks);
    // A day or week from the old window would match nothing in the new one.
    if (pick && (pick.kind === 'day' || pick.kind === 'week')) setPick(null);
  };

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <div className="row-between">
        <h1 className="title">People</h1>
        {data?.can.add && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New employee</Link>}
      </div>
      <p className="lead">
        {data && here.length > 0 && <>You have <b className="figure" style={{ color: 'var(--ink)' }}>{here.length}</b> {here.length === 1 ? 'person' : 'people'} on the team{away > 0 && <>, {away} on leave now</>}.{noPay > 0 && <> {noPay} {noPay === 1 ? 'has' : 'have'} no pay set yet, so payroll will skip them.</>}</>}
        {data && here.length > 0 && seesPay && latestPaid && (
          <> <Link href={`${base}/payroll`}>Payroll cost <span className="figure">{fig(latestPaid.gross + latestPaid.employerCost)}</span> in {monthName(latestPaid.period).split(' ')[0]}.</Link></>
        )}
        {data && here.length === 0 && ' '}
      </p>
      {data && here.length > 0 && (
        <RollCall
          mode="people" employees={all} leave={leave} from={win.from} to={win.to} today={today} shift={shift} onShift={moveWindow}
          linked={linked} onPick={setPick} base={base} canDecide={!!leaveData?.can.decide}
          tableEmployees={(picked ?? []).filter((e) => e.status !== 'left')}
        />
      )}
      <ErrorNote message={error} />
      <PickChip pick={pick} label={chipLabel} onClear={() => setPick(null)} />
      {data && all.length === 0 && !loading ? (
        <div className="card empty"><Users size={24} aria-hidden className="muted" /><p className="heading">Nobody here yet</p><p className="muted">Add the people you employ. Their details are kept private: only HR and the owner see them.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Employees. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Employee</SortTh>
                <SortTh k="job" sort={sort} onSort={toggle}>Job</SortTh>
                <SortTh k="division" sort={sort} onSort={toggle}>Division</SortTh>
                <SortTh k="contract" sort={sort} onSort={toggle}>Contract</SortTh>
                <SortTh k="started" sort={sort} onSort={toggle}>Started</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((e) => (
                <tr key={e.id} data-key={e.id} className="link" data-hot={lit(e) || undefined}
                  onPointerEnter={(ev) => { if (ev.pointerType !== 'touch') setHover(`employee:${e.id}`); }} onPointerLeave={() => setHover(null)}
                  onClick={() => router.push(`${base}/${e.id}`)}>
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
