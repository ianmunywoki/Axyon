'use client';

import { Contact, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useRef, useState } from 'react';
import { LeadStatusChip } from '@/components/Crm';
import { LeadForm } from '@/components/LeadForm';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { api } from '@/lib/api';
import { activityLabel, LEAD_RANK, sourceLabel, type Activity, type LeadSummary, type Person } from '@/lib/crm';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

const COLUMNS: Record<'name' | 'source' | 'status' | 'owner' | 'open' | 'next' | 'added', Column<LeadSummary>> = {
  name: { value: (l) => l.name },
  source: { value: (l) => sourceLabel(l.source) },
  status: { value: (l) => LEAD_RANK[l.status] },
  owner: { value: (l) => l.owner },
  open: { value: (l) => l.openValue, first: 'desc' },
  next: { value: (l) => l.nextDue },
  added: { value: (l) => l.createdAt, first: 'desc' },
};

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'new', label: 'New' },
  { value: 'contacted', label: 'Contacted' },
  { value: 'qualified', label: 'Qualified' },
  { value: 'disqualified', label: 'Disqualified' },
];

export default function LeadsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Leads />
    </Suspense>
  );
}

function Leads() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const { can, me } = useCompany();
  const { data: all, error, loading, reload } = useApi<LeadSummary[]>(`/v1/companies/${companyId}/crm/leads`);
  const { data: due, reload: reloadDue } = useApi<Activity[]>(`/v1/companies/${companyId}/crm/activities/due?mine=1`);
  const { data: people } = useApi<Person[]>(`/v1/companies/${companyId}/crm/people`);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(params.get('new') === '1');
  const base = `/c/${companyId}/pipeline`;
  const today = todayIso();

  const data = useMemo(() => {
    let list = all ?? [];
    if (status) list = list.filter((l) => l.status === status);
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((l) => [l.name, l.personName ?? '', l.email ?? '', l.phone ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return list;
  }, [all, status, q]);
  const { sorted, sort, toggle } = useSort('leads', data, COLUMNS, { key: 'added', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((x) => x.id).join());

  async function tick(a: Activity) {
    await api(`/v1/companies/${companyId}/crm/activities/${a.id}`, { method: 'PUT', body: { done: true } }).catch(() => undefined);
    reloadDue();
    reload();
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={base} className="small">← Pipeline</Link>
        <div className="row-between">
          <h1 className="title">Leads</h1>
          {can('crm:create') && <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={18} aria-hidden /> New lead</button>}
        </div>
      </div>

      {due && due.length > 0 && (
        <section className="card stack" aria-labelledby="due-h" id="due">
          <h2 className="heading" id="due-h">Your follow-ups for today</h2>
          <ul className="crm-acts">
            {due.map((a) => (
              <li key={a.id}>
                {can('crm:edit') ? (
                  <button type="button" className="crm-tick" aria-label={`Mark “${a.subject}” done`} onClick={() => tick(a)} />
                ) : <span className="crm-tick" aria-hidden />}
                <span className="crm-act-body">
                  <b>{activityLabel(a.kind)}</b> · {a.subject} ·{' '}
                  <Link href={a.dealId ? `${base}/deals/${a.dealId}` : `${base}/leads/${a.leadId}`}>{a.on}</Link>
                  {a.dueDate && a.dueDate < today && <span className="chip tone-critical" style={{ marginLeft: 8, height: 20 }}><span className="dot" aria-hidden />Due {formatDate(a.dueDate)}</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Filter leads">
          {FILTERS.map((f) => <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>{f.label}</button>)}
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search leads" placeholder="Name, company, email or phone" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <ErrorNote message={error} />

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <Contact size={24} aria-hidden className="muted" />
          <p className="heading">{status || q ? 'Nothing matches' : 'No leads yet'}</p>
          {!status && !q && <p className="muted">Add the people and companies you are talking to. A qualified lead becomes a client in one step.</p>}
          {!status && !q && can('crm:create') && <button className="btn btn-primary" onClick={() => setAdding(true)}>New lead</button>}
          {(status || q) && <button type="button" className="btn" onClick={() => { setStatus(''); setQ(''); }}>Show every lead</button>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Lead</SortTh>
                <SortTh k="source" sort={sort} onSort={toggle}>Came from</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="owner" sort={sort} onSort={toggle}>Looked after by</SortTh>
                <SortTh k="next" sort={sort} onSort={toggle}>Next follow-up</SortTh>
                <SortTh k="added" sort={sort} onSort={toggle}>Added</SortTh>
                <SortTh k="open" sort={sort} onSort={toggle} num>Open deals</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((l) => (
                <tr key={l.id} data-key={l.id} className="link" onClick={() => router.push(`${base}/leads/${l.id}`)}>
                  <td>
                    <Link href={`${base}/leads/${l.id}`}>{l.name}</Link>
                    {l.personName && l.companyName && <span className="code" style={{ display: 'block' }}>{l.personName}</span>}
                    {l.client && <span className="code" style={{ display: 'block' }}>Client {l.client.code}</span>}
                  </td>
                  <td>{sourceLabel(l.source)}</td>
                  <td><LeadStatusChip status={l.status} /></td>
                  <td>{l.owner}</td>
                  <td>{l.nextDue ? <span style={l.nextDue < today ? { color: 'var(--critical)' } : undefined}>{formatDate(l.nextDue)}</span> : <span className="muted">None</span>}</td>
                  <td>{formatDate(l.createdAt.slice(0, 10))}</td>
                  <td className="num figure">{l.openDeals ? formatMoney(l.openValue) : <span className="muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 1 && (
              <tfoot>
                <tr>
                  <td colSpan={6}>Open deals of these {sorted.length} leads</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, l) => t + l.openValue, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {adding && people && (
        <LeadForm
          companyId={companyId}
          people={people}
          meId={me.id}
          onClose={() => setAdding(false)}
          onSaved={(l) => router.push(`${base}/leads/${l.id}`)}
        />
      )}
    </main>
  );
}
