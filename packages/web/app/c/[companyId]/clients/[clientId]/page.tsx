'use client';

import { Archive, CircleCheck, Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import { ClientForm } from '@/components/ClientForm';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { StatusChip } from '@/components/StatusChip';
import { api, type ClientDetail } from '@/lib/api';
import { CHANNELS, countryName, invoiceStatusRank, termsLabel } from '@/lib/labels';
import { formatDate, formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'number' | 'issued' | 'due' | 'status' | 'amount' | 'owed', Column<ClientDetail['invoices'][number]>> = {
  number: { value: (i) => i.number },
  issued: { value: (i) => i.issueDate, first: 'desc' },
  due: { value: (i) => i.dueDate, first: 'desc' },
  status: { value: (i) => invoiceStatusRank(i.status, i.overdue) },
  amount: { value: (i) => i.gross, first: 'desc' },
  owed: { value: (i) => i.outstanding, first: 'desc' },
};

export default function ClientPage() {
  return (
    <Suspense fallback={<main className="page muted">Loading…</main>}>
      <ClientView />
    </Suspense>
  );
}

function ClientView() {
  const { companyId, clientId } = useParams<{ companyId: string; clientId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const { can } = useCompany();
  const { data, error, reload } = useApi<ClientDetail>(`/v1/companies/${companyId}/clients/${clientId}`);
  const [editing, setEditing] = useState(false);
  const base = `/c/${companyId}`;
  const { sorted, sort, toggle } = useSort('client-invoices', data?.invoices, COLUMNS, { key: 'number', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((i) => i.id).join());

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!data) return <main className="page muted" aria-busy>Loading…</main>;
  const { client: c, totals } = data;
  const since = new Date().getFullYear() - c.joinedYear;

  async function setArchived(archived: boolean) {
    await api(`/v1/companies/${companyId}/clients/${clientId}`, { method: 'PUT', body: { archived } });
    reload();
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`${base}/clients`} className="small">← Clients</Link>
        <div className="row-between">
          <div className="row" style={{ gap: 14 }}>
            <div className="client-avatar" style={{ width: 52, height: 52, fontSize: 16, borderRadius: 16 }} aria-hidden>{c.name.slice(0, 2).toUpperCase()}</div>
            <div>
              <h1 className="title" style={{ fontSize: 28, lineHeight: '34px' }}>{c.name}</h1>
              <div className="muted">
                <span className="code" style={{ fontSize: 13 }}>{c.code}</span> · client since {c.joinedYear}{since > 0 ? ` (${since} year${since === 1 ? '' : 's'})` : ''}
                {c.archived && <span className="tag" style={{ marginLeft: 8 }}>Archived</span>}
              </div>
            </div>
          </div>
          <div className="row">
            {can('clients:edit') && !editing && <button className="btn btn-ghost" onClick={() => setEditing(true)}><Pencil size={15} aria-hidden /> Edit</button>}
            {can('invoices:create') && !c.archived && <Link className="btn btn-primary" href={`${base}/invoices/new?client=${c.id}`}><Plus size={18} aria-hidden /> New invoice</Link>}
          </div>
        </div>
      </div>

      {params.get('added') && (
        <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /> {c.name} added as {c.code}.</div>
      )}

      {editing ? (
        <div className="card">
          <ClientForm companyId={companyId} client={c} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />
          {can('clients:edit') && (
            <div style={{ borderTop: '1px solid var(--line)', marginTop: 18, paddingTop: 14 }}>
              <button className="btn btn-ghost btn-sm" onClick={() => setArchived(!c.archived).then(() => setEditing(false))}>
                <Archive size={14} aria-hidden /> {c.archived ? 'Restore client' : 'Archive client'}
              </button>
              <span className="small muted" style={{ marginLeft: 8 }}>Archived clients keep their invoices but can’t be invoiced.</span>
            </div>
          )}
        </div>
      ) : (
        <>
          <section className="client-stats">
            <div>
              <div className="small muted">Owes you</div>
              <div className="big-figure" style={{ color: totals.overdue > 0 ? 'var(--critical)' : undefined }}><span className="cur">KES</span>{formatMoney(totals.owed).replace('KES ', '')}</div>
              {totals.overdue > 0 && <div className="small" style={{ color: 'var(--critical)' }}>{formatMoney(totals.overdue)} overdue</div>}
            </div>
            <div>
              <div className="small muted">Invoiced to date</div>
              <div className="heading figure" style={{ marginTop: 6 }}>{formatMoney(totals.invoiced)}</div>
            </div>
            {totals.received !== undefined && (
              <div>
                <div className="small muted">Received</div>
                <div className="heading figure" style={{ marginTop: 6 }}>{formatMoney(totals.received)}</div>
                {(totals.withheld ?? 0) > 0 && <div className="small muted">+ {formatMoney(totals.withheld!)} tax withheld</div>}
              </div>
            )}
          </section>

          <section className="card client-facts">
            <Fact label={c.country === 'KE' ? 'KRA PIN' : 'Tax number'} value={c.kraPin ?? c.taxId} mono />
            <Fact label="Country" value={countryName(c.country)} />
            <Fact label="Billing email" value={c.email} />
            <Fact label="Contact" value={c.contactName} />
            <Fact label="Phone" value={c.phone} />
            <Fact label="Payment terms" value={termsLabel(c.paymentTermsDays)} />
            <Fact label="Usual division" value={c.defaultDivision} />
            <Fact label="Tax they withhold" value={[c.withholdsIncomeTax && '5% income tax', c.withholdsVat && '2% VAT'].filter(Boolean).join(', ') || 'None'} />
            {c.address && <Fact label="Address" value={c.address} wide />}
            {c.notes && <Fact label="Notes" value={c.notes} wide />}
          </section>
        </>
      )}

      <section className="stack" style={{ gap: 10 }}>
        <h2 className="heading">Invoices</h2>
        {data.invoices.length === 0 ? (
          <p className="muted">No invoices yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <SortTh k="number" sort={sort} onSort={toggle}>Number</SortTh>
                  <SortTh k="issued" sort={sort} onSort={toggle}>Issued</SortTh>
                  <SortTh k="due" sort={sort} onSort={toggle}>Due</SortTh>
                  <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                  <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
                  <SortTh k="owed" sort={sort} onSort={toggle} num>Still owed</SortTh>
                </tr>
              </thead>
              <tbody ref={body}>
                {sorted.map((i) => (
                  <tr key={i.id} data-key={i.id} className="link" onClick={() => router.push(`${base}/invoices/${i.id}`)}>
                    <td className="mono"><Link href={`${base}/invoices/${i.id}`}>{i.number}</Link></td>
                    <td>{formatDate(i.issueDate)}</td>
                    <td style={i.overdue ? { color: 'var(--critical)' } : undefined}>{formatDate(i.dueDate)}</td>
                    <td><StatusChip status={i.status} /></td>
                    <td className="num figure">{formatMoney(i.gross)}</td>
                    <td className="num figure">{i.outstanding ? formatMoney(i.outstanding) : <span className="muted">–</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.payments && data.payments.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Payments</h2>
          <ol className="timeline">
            {data.payments.map((p) => (
              <li key={p.id}>
                <span className="timeline-dot" aria-hidden />
                <div>
                  <div><b className="figure">{formatMoney(p.amount)}</b> by {CHANNELS[p.channel as keyof typeof CHANNELS]} for <Link href={`${base}/invoices/${p.invoiceId}`}>{p.invoiceNumber}</Link> <span className="muted">· {formatDate(p.date)}</span></div>
                  <div className="small muted">
                    {p.reference ? <span className="mono">{p.reference}</span> : 'No reference'}
                    {p.withheldIncomeTax + p.withheldVat > 0 && ` · ${formatMoney(p.withheldIncomeTax + p.withheldVat)} tax withheld`}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
    </main>
  );
}

function Fact({ label, value, mono, wide }: { label: string; value: string | null | undefined; mono?: boolean; wide?: boolean }) {
  return (
    <div style={wide ? { gridColumn: '1 / -1' } : undefined}>
      <div className="small muted">{label}</div>
      <div className={mono ? 'mono' : undefined} style={{ marginTop: 2, whiteSpace: 'pre-line' }}>{value || <span className="muted">–</span>}</div>
    </div>
  );
}
