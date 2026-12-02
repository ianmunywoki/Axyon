'use client';

import { Plus, Search, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { buildRhythm, clientInFocus, clientMatchesPick, clientPickLabel, Rhythm, RHYTHM_LIMIT } from '@/components/viz/Rhythm';
import { PickChip } from '@/components/viz/VizFrame';
import type { ClientSummary, InvoiceSummary } from '@/lib/api';
import { countryName } from '@/lib/labels';
import { useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

/** A client row with what they were invoiced over the last 12 months (null until invoices load). */
type Row = ClientSummary & { year: number | null };

const COLUMNS: Record<'name' | 'code' | 'pin' | 'last' | 'year' | 'owed', Column<Row>> = {
  name: { value: (c) => c.name },
  code: { value: (c) => c.code },
  pin: { value: (c) => c.kraPin ?? c.taxId },
  last: { value: (c) => c.lastInvoiceDate, first: 'desc' },
  year: { value: (c) => c.year, first: 'desc' },
  owed: { value: (c) => c.owed, first: 'desc' },
};

export default function ClientsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [q, setQ] = useState('');
  const [view, setView] = useState<'all' | 'owing' | 'archived'>('all');
  const { data, error, loading } = useApi<ClientSummary[]>(`/v1/companies/${companyId}/clients?archived=true&limit=500`);
  // Same request as the Invoices page: the newest 500, enough for a year for most companies.
  const seesInvoices = can('invoices:view');
  const { data: invoices } = useApi<InvoiceSummary[]>(seesInvoices ? `/v1/companies/${companyId}/invoices?limit=${RHYTHM_LIMIT}` : null);
  const today = todayIso();
  const rhythm = useMemo(() => (invoices ? buildRhythm(invoices, today) : undefined), [invoices, today]);
  const linked = useLinked();
  const { hover, setHover, pick, setPick } = linked;
  const reduce = useReducedMotion();
  const base = `/c/${companyId}/clients`;

  const list = useMemo(() => {
    let l = (data ?? []).filter((c) => (view === 'archived' ? c.archived : !c.archived));
    if (view === 'owing') l = l.filter((c) => c.owed > 0);
    if (pick && (pick.kind === 'client' || rhythm)) l = l.filter((c) => clientMatchesPick(pick, c.id, rhythm));
    const needle = q.trim().toLowerCase();
    if (needle) l = l.filter((c) => [c.name, c.code, c.kraPin ?? '', c.taxId ?? '', c.email ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return l.map((c): Row => ({ ...c, year: rhythm ? rhythm.byKey.get(c.id)?.total ?? 0 : null }));
  }, [data, q, view, pick, rhythm]);
  const { sorted, sort, toggle } = useSort('clients', list, COLUMNS, { key: 'name', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((c) => c.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);
  const active = (data ?? []).filter((c) => !c.archived);
  const owed = active.reduce((t, c) => t + c.owed, 0);
  const overdueCount = active.filter((c) => c.overdue > 0).length;

  return (
    <main className="page page-narrow">
      <div className="row-between">
        <h1 className="title">Clients</h1>
        {can('clients:create') && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New client</Link>}
      </div>
      <p className="lead">
        {data ? (
          active.length === 0 ? 'No clients yet.' : (
            <>
              {active.length} client{active.length === 1 ? '' : 's'}
              {owed > 0 ? <>; together they owe <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(owed)}</b>{overdueCount ? <>, and <b style={{ color: 'var(--critical)' }}>{overdueCount}</b> {overdueCount === 1 ? 'is' : 'are'} late paying.</> : '.'}</> : ', and nobody owes you anything.'}
            </>
          )
        ) : ' '}
      </p>

      {seesInvoices && !error && (
        <Rhythm data={rhythm} clients={data} today={today} linked={linked} onPick={setPick} base={`/c/${companyId}`} canCreate={can('invoices:create')} />
      )}

      <div className="row-between">
        <div className="viz-tools">
          <div className="segmented" role="group" aria-label="Show">
            {([['all', 'All'], ['owing', 'Owing you'], ['archived', 'Archived']] as const).map(([v, l]) => (
              <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>
            ))}
          </div>
          <PickChip pick={pick} label={clientPickLabel(pick, data)} onClear={() => setPick(null)} />
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search clients" placeholder="Name, client ID or KRA PIN" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <ErrorNote message={error} />

      {list.length === 0 && !loading ? (
        <div className="card empty">
          <Users size={24} aria-hidden className="muted" />
          <p className="heading">{q || view !== 'all' || pick ? 'Nothing matches' : 'Add your first client'}</p>
          {!q && view === 'all' && !pick && <p className="muted">Each client gets an ID with the year they joined, like CL-26-0001, and their KRA PIN goes on every invoice.</p>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="code" sort={sort} onSort={toggle}>ID</SortTh>
                <SortTh k="pin" sort={sort} onSort={toggle}>KRA PIN</SortTh>
                <SortTh k="last" sort={sort} onSort={toggle}>Last invoice</SortTh>
                {seesInvoices && <SortTh k="year" sort={sort} onSort={toggle} num>Last 12 months</SortTh>}
                <SortTh k="owed" sort={sort} onSort={toggle} num>Owes you</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((c) => (
                <tr key={c.id} data-key={c.id} className="link" data-hot={clientInFocus(hover, c.id, rhythm) || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(c.id); }} onPointerLeave={() => setHover(null)}
                  onClick={() => router.push(`${base}/${c.id}`)}>
                  <td>
                    <Link href={`${base}/${c.id}`} style={{ color: 'var(--ink)', fontWeight: 600 }}>{c.name}</Link>
                    {(c.withholdsIncomeTax || c.country !== 'KE') && (
                      <span className="small muted" style={{ display: 'block' }}>
                        {[c.country !== 'KE' && countryName(c.country), c.withholdsIncomeTax && 'Withholds tax'].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </td>
                  <td className="code">{c.code}</td>
                  <td className="mono small">{c.kraPin ?? c.taxId}</td>
                  <td className="small">{c.lastInvoiceDate ? formatDate(c.lastInvoiceDate) : <span className="muted">–</span>}</td>
                  {seesInvoices && <td className="num figure">{c.year === null ? '' : c.year > 0 ? formatMoney(c.year) : <span className="muted">–</span>}</td>}
                  <td className="num figure">
                    {c.owed > 0 ? formatMoney(c.owed) : <span className="muted">–</span>}
                    {c.overdue > 0 && <span className="small" style={{ display: 'block', color: 'var(--critical)' }}>{formatMoney(c.overdue)} late</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={4}>{sorted.length} client{sorted.length === 1 ? '' : 's'}</td>
                  {seesInvoices && <td className="num figure">{rhythm ? formatMoney(sorted.reduce((t, c) => t + (c.year ?? 0), 0)) : ''}</td>}
                  <td className="num figure">{formatMoney(sorted.reduce((t, c) => t + c.owed, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}
