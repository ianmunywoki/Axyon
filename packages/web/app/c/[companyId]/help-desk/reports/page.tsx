'use client';

import { ChevronLeft, ChevronRight, ClipboardList, Lock } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-reports.css';
import '@/app/projects.css';
import { DeskTabs } from '@/components/DeskTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { BAND_PICKS, MonthBand } from '@/components/viz/MonthBand';
import { PickChip } from '@/components/viz/VizFrame';
import { useLinked } from '@/lib/linked';
import { todayIso } from '@/lib/money';
import { hoursWords, isMonth, monthName, monthShift, monthSummary, type ReportList, type ReportRow, targets, targetWords } from '@/lib/serviceReports';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';

const COLUMNS: Record<'client' | 'raised' | 'closed' | 'targets' | 'hours' | 'rating' | 'report', Column<ReportRow>> = {
  client: { value: (r) => r.figures.client },
  raised: { value: (r) => r.figures.raised, first: 'desc' },
  closed: { value: (r) => r.figures.closed, first: 'desc' },
  targets: { value: (r) => targets(r.figures).missed, first: 'desc' },
  hours: { value: (r) => (r.figures.hours ? r.figures.hours.used / r.figures.hours.included : null), first: 'desc' },
  rating: { value: (r) => r.figures.ratings?.average },
  report: { value: (r) => (!r.issued ? 0 : r.issued.changed ? 1 : 2) },
};

export default function ServiceReportsPage() {
  return <Suspense fallback={<PageSkeleton />}><ServiceReports /></Suspense>;
}

/** What each client's month at the help desk came to, and which reports have been issued. */
function ServiceReports() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const now = todayIso().slice(0, 7);
  const asked = useSearchParams().get('month');
  // The month to report is the one that has ended.
  const month = isMonth(asked) && asked <= now ? asked : monthShift(now, -1);
  const sees = can('desk:view');
  const { data, error, loading } = useApi<ReportList>(sees ? `/v1/companies/${companyId}/desk/reports?month=${month}` : null);
  const linked = useLinked();
  const go = (to: string) => { linked.setPick(null); router.replace(`/c/${companyId}/help-desk/reports?month=${to}`); };
  const href = (client: string) => `/c/${companyId}/help-desk/reports/${client}/${month}`;
  // While another month loads, the old one isn't shown under the new one's name.
  const list = data?.month === month ? data : undefined;
  const { rows, chipLabel, pick } = usePickFilter(linked, {
    kinds: BAND_PICKS, rows: list?.rows, matches: (p, r) => r.clientId === p.id, label: (p) => list?.rows.find((r) => r.clientId === p.id)?.figures.client ?? null,
  });
  const { sorted, sort, toggle } = useSort('service-reports', rows, COLUMNS, { key: 'client', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.clientId).join());

  if (!sees) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Service reports</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
          <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
          <span>Your role doesn’t show clients’ service reports. Ask your company admin if you need to see them.</span>
        </p>
      </main>
    );
  }
  return (
    <main className="page">
      <DeskTabs companyId={companyId} />
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
        <h1 className="title">Service reports</h1>
        <div className="week-nav">
          <button className="btn btn-ghost btn-icon" onClick={() => go(monthShift(month, -1))} aria-label="Month before"><ChevronLeft size={18} aria-hidden /></button>
          <span className="sr-month" aria-live="polite">{monthName(month)}</span>
          <button className="btn btn-ghost btn-icon" disabled={month >= now} onClick={() => go(monthShift(month, 1))} aria-label="Month after"><ChevronRight size={18} aria-hidden /></button>
        </div>
      </div>
      <p className="lead">{list ? monthSummary(month, list.over, list.rows) : ' '}</p>
      <ErrorNote message={error} />

      {list && <MonthBand rows={list.rows} month={month} linked={linked} onPick={linked.setPick} hrefOf={href} />}
      <PickChip pick={pick} label={chipLabel} onClear={() => linked.setPick(null)} />

      {list && sorted.length === 0 ? (
        <div className="card empty">
          <ClipboardList size={24} aria-hidden className="muted" />
          <p className="heading">Nothing to report</p>
          <p className="muted">A client is listed here in any month they have a request, or a support plan.</p>
        </div>
      ) : list && (
        <div className="table-wrap">
          <table className="table sr-table" aria-busy={loading}>
            <caption className="sr-only">Clients in {monthName(month)}. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="raised" sort={sort} onSort={toggle} num>Raised</SortTh>
                <SortTh k="closed" sort={sort} onSort={toggle} num>Closed</SortTh>
                <SortTh k="targets" sort={sort} onSort={toggle}>Targets</SortTh>
                <SortTh k="hours" sort={sort} onSort={toggle}>Hours included</SortTh>
                <SortTh k="rating" sort={sort} onSort={toggle}>Rating</SortTh>
                <SortTh k="report" sort={sort} onSort={toggle}>Report</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map(({ clientId, figures: f, issued }) => (
                <tr key={clientId} data-key={clientId} data-hot={linked.hover === clientId || undefined} style={{ cursor: 'pointer' }}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') linked.setHover(clientId); }} onPointerLeave={() => linked.setHover(null)}
                  onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) router.push(href(clientId)); }}>
                  <td><span className="desk-subject"><Link href={href(clientId)} onFocus={() => linked.setHover(clientId)} onBlur={() => linked.setHover(null)}>{f.client}</Link>{f.plan && <span className="small muted">{f.plan}</span>}{f.own > 0 && <span className="small muted">{f.own} raised by staff, nobody named</span>}{targetWords(targets(f)) && <span className={`desk-narrow${targets(f).missed ? ' desk-late' : ' muted'}`}>Targets: {targetWords(targets(f))!.toLowerCase()}</span>}</span></td>
                  <td className="num figure">{f.raised}</td>
                  <td className="num figure">{f.closed}</td>
                  <td className="desk-age"><span className={targets(f).missed ? 'desk-late' : undefined}>{targetWords(targets(f)) ?? <span className="muted">None settled</span>}</span></td>
                  <td className="desk-age">{f.hours ? <span className={f.hours.used > f.hours.included ? 'desk-late' : undefined}>{hoursWords(f.hours)} used</span> : <span className="muted">None agreed</span>}</td>
                  <td className="desk-age">{f.ratings ? `${f.ratings.average} of 5` : <span className="muted">None</span>}</td>
                  <td>{issued ? issued.changed ? <Chip label="Changed since" tone="warning" /> : <Chip label="Issued" tone="success" /> : <Chip label={list.over ? 'Not issued' : 'Month not over'} tone="neutral" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
