'use client';

import { CalendarDays } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { RollCall } from '@/components/viz/RollCall';
import { PickChip } from '@/components/viz/VizFrame';
import { api, ApiError } from '@/lib/api';
import { useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, todayIso } from '@/lib/money';
import { type EmployeeList, LEAVE_STATUS, type LeaveRequest, type LeaveType } from '@/lib/people';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { parseKey, usePickFilter } from '@/lib/viz/pick';
import { rcMatchesLeave, rcWindow, RC_LEAVE_PICKS, weekName } from '@/lib/viz/rollCall';
import { dateSpan } from '@/lib/viz/time';

const STATUS_RANK: Record<LeaveRequest['status'], number> = { pending: 0, approved: 1, declined: 2, cancelled: 3 };
const COLUMNS: Record<'employee' | 'type' | 'dates' | 'days' | 'status', Column<LeaveRequest>> = {
  employee: { value: (r) => r.employee },
  type: { value: (r) => r.typeName },
  dates: { value: (r) => r.startDate, first: 'desc' },
  days: { value: (r) => r.days, first: 'desc' },
  status: { value: (r) => STATUS_RANK[r.status] },
};

export default function LeavePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const base = `/v1/companies/${companyId}/people/leave`;
  const { data, error, loading, reload } = useApi<{ requests: (LeaveRequest & { canDecide: boolean })[]; can: { decide: boolean; add: boolean }; leaveTypes: LeaveType[] }>(base);
  // The visual draws six weeks; the table keeps every request, so one waiting for March can still be decided.
  const today = todayIso();
  const [shift, setShift] = useState(0);
  const win = rcWindow(today, shift);
  const { data: windowData, reload: reloadWindow } = useApi<{ requests: LeaveRequest[] }>(`${base}?from=${win.from}&to=${win.to}`);
  const { data: staff } = useApi<EmployeeList>(`/v1/companies/${companyId}/people/employees`);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const reduce = useReducedMotion();
  const waiting = data?.requests.filter((r) => r.status === 'pending') ?? [];
  const { rows: picked, chipLabel, pick } = usePickFilter(linked, {
    kinds: RC_LEAVE_PICKS,
    rows: data?.requests,
    matches: rcMatchesLeave,
    label: (p) => {
      if (p.kind === 'leave') {
        const r = data?.requests.find((x) => x.id === p.id);
        return r ? `${r.employee}, ${dateSpan(r.startDate, r.endDate)}` : null;
      }
      if (p.kind === 'employee') return data?.requests.find((x) => x.employeeId === p.id)?.employee ?? null;
      if (p.kind === 'week') return weekName(p.id, today);
      return null;
    },
  });
  const { sorted, sort, toggle } = useSort('leave', picked, COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);

  async function decide(id: string, decision: 'approve' | 'decline') {
    setBusy(id);
    setProblem(null);
    try {
      await api(`${base}/${id}/decision`, { method: 'POST', body: { decision } });
      reload();
      reloadWindow();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save that. Try again.');
    } finally {
      setBusy(null);
    }
  }

  const hk = parseKey(hover);
  const lit = (r: LeaveRequest) => !!hk && rcMatchesLeave(hk, r);
  const moveWindow = (weeks: number) => {
    setShift(weeks);
    if (pick?.kind === 'week') setPick(null);
  };
  const people = staff?.employees.filter((e) => e.status !== 'left') ?? [];

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <h1 className="title">Leave</h1>
      <p className="lead">{data && (waiting.length > 0 ? <><b className="figure" style={{ color: 'var(--ink)' }}>{waiting.length}</b> request{waiting.length === 1 ? ' is' : 's are'} waiting for an answer.</> : 'No leave requests are waiting.')}</p>
      {data && staff && people.length > 0 && (
        <RollCall
          mode="leave" employees={staff.employees} leave={windowData?.requests} from={win.from} to={win.to} today={today} shift={shift} onShift={moveWindow}
          linked={linked} onPick={setPick} base={`/c/${companyId}/people`} canDecide={data.can.decide} tableLeave={picked}
        />
      )}
      <ErrorNote message={error ?? problem} />
      <PickChip pick={pick} label={chipLabel} onClear={() => setPick(null)} />
      {data && data.requests.length === 0 && !loading ? (
        <div className="card empty"><CalendarDays size={24} aria-hidden className="muted" /><p className="heading">No leave yet</p><p className="muted">Requests appear here when people ask for leave, or when you record it on an employee’s page.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Leave requests. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="employee" sort={sort} onSort={toggle}>Employee</SortTh>
                <SortTh k="type" sort={sort} onSort={toggle}>Leave</SortTh>
                <SortTh k="dates" sort={sort} onSort={toggle}>Dates</SortTh>
                <SortTh k="days" sort={sort} onSort={toggle} num>Days</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <th />
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((r) => (
                <tr key={r.id} data-key={r.id} data-hot={lit(r) || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`leave:${r.id}`); }} onPointerLeave={() => setHover(null)}>
                  <td><Link href={`/c/${companyId}/people/${r.employeeId}`}>{r.employee}</Link><span className="code" style={{ display: 'block' }}>{r.employeeNumber}</span></td>
                  <td>{r.typeName}{r.reason && <span className="small muted" style={{ display: 'block' }}>{r.reason}</span>}</td>
                  <td className="small">{formatDate(r.startDate)}{r.endDate !== r.startDate && <> to {formatDate(r.endDate)}</>}</td>
                  <td className="num figure">{r.days}</td>
                  <td><Mark tone={LEAVE_STATUS[r.status].tone}>{LEAVE_STATUS[r.status].label}</Mark>{r.decidedBy && <span className="small muted" style={{ display: 'block' }}>by {r.decidedBy}</span>}</td>
                  <td className="num">
                    {r.status === 'pending' && r.canDecide && (
                      <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        <button className="btn" disabled={busy === r.id} onClick={() => decide(r.id, 'decline')}>Decline</button>
                        <button className="btn btn-primary" disabled={busy === r.id} onClick={() => decide(r.id, 'approve')}>Approve</button>
                      </span>
                    )}
                    {r.status === 'pending' && !r.canDecide && data?.can.decide && <span className="small muted">Someone else decides your own</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="card">
        <summary className="heading" style={{ cursor: 'pointer' }}>What the law gives</summary>
        <ul className="stack small" style={{ gap: 6, marginTop: 12, paddingLeft: 18 }}>
          {data?.leaveTypes.map((t) => <li key={t.code}><b>{t.name}</b>: {t.daysPerYear} {t.unit} days. <span className="muted">{t.basis}</span></li>)}
        </ul>
        <p className="small muted" style={{ marginTop: 8 }}>A summary of the Employment Act, not yet checked by a lawyer. Your contracts may give more.</p>
      </details>
    </main>
  );
}
