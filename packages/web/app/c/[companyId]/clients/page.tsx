'use client';

import { Plus, Search, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import type { ClientSummary } from '@/lib/api';
import { countryName } from '@/lib/labels';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

export default function ClientsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [q, setQ] = useState('');
  const [view, setView] = useState<'all' | 'owing' | 'archived'>('all');
  const { data, error, loading } = useApi<ClientSummary[]>(`/v1/companies/${companyId}/clients?archived=true&limit=500`);
  const base = `/c/${companyId}/clients`;

  const list = useMemo(() => {
    let l = (data ?? []).filter((c) => (view === 'archived' ? c.archived : !c.archived));
    if (view === 'owing') l = l.filter((c) => c.owed > 0).sort((a, b) => b.owed - a.owed);
    const needle = q.trim().toLowerCase();
    if (needle) l = l.filter((c) => [c.name, c.code, c.kraPin ?? '', c.taxId ?? '', c.email ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return l;
  }, [data, q, view]);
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
        ) : ' '}
      </p>

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Show">
          {([['all', 'All'], ['owing', 'Owing you'], ['archived', 'Archived']] as const).map(([v, l]) => (
            <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>
          ))}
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
          <p className="heading">{q || view !== 'all' ? 'Nothing matches' : 'Add your first client'}</p>
          {!q && view === 'all' && <p className="muted">Each client gets an ID with the year they joined, like CL-26-0001, and their KRA PIN goes on every invoice.</p>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr><th>Client</th><th>ID</th><th>KRA PIN</th><th>Last invoice</th><th className="num">Owes you</th></tr>
            </thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} className="link" onClick={() => router.push(`${base}/${c.id}`)}>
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
                  <td className="num figure">
                    {c.owed > 0 ? formatMoney(c.owed) : <span className="muted">–</span>}
                    {c.overdue > 0 && <span className="small" style={{ display: 'block', color: 'var(--critical)' }}>{formatMoney(c.overdue)} late</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
