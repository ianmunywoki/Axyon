'use client';

import { Archive, CircleCheck, LayoutTemplate, Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { ClientForm } from '@/components/ClientForm';
import { ClientPeople } from '@/components/ClientPeople';
import { BackLink, LinkedCard, LinkedRow } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { RecordFiles } from '@/components/RecordFiles';
import { useCompany } from '@/components/Shell';
import { canOpen } from '@/lib/access';
import { api, type ClientDetail } from '@/lib/api';
import { type ClientConnections, forClient } from '@/lib/connections';
import type { ContactList } from '@/lib/contacts';
import { CHANNELS, countryName, QUOTE_STATUS, STATUS, termsLabel } from '@/lib/labels';
import { own } from '@/lib/dollars';
import { formatDate, formatMoney, moneyDigits } from '@/lib/money';
import { PROJECT_STATUS } from '@/lib/projects';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

export default function ClientPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ClientView />
    </Suspense>
  );
}

function ClientView() {
  const { companyId, clientId } = useParams<{ companyId: string; clientId: string }>();
  const params = useSearchParams();
  const { can } = useCompany();
  const { data, error, reload } = useApi<ClientDetail>(`/v1/companies/${companyId}/clients/${clientId}`);
  // Everything joined to this client in the other modules, each part only if this person may see it.
  const linked = useApi<ClientConnections>(`/v1/companies/${companyId}/clients/${clientId}/connections`);
  const people = useApi<ContactList>(`/v1/companies/${companyId}/clients/${clientId}/contacts`);
  const [editing, setEditing] = useState(false);
  const base = `/c/${companyId}`;
  const back = <BackLink fallback={{ href: `${base}/clients`, label: 'Clients' }} name={data?.client.name} />;

  if (error) return <main className="page">{back}<ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;
  const { client: c, totals } = data;
  const since = new Date().getFullYear() - c.joinedYear;

  async function setArchived(archived: boolean) {
    await api(`/v1/companies/${companyId}/clients/${clientId}`, { method: 'PUT', body: { archived } });
    reload();
  }

  return (
    <main className="page page-narrow" style={{ maxWidth: 1080 }}>
      <div className="stack" style={{ gap: 4 }}>
        {back}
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
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {can('clients:edit') && !editing && <button className="btn btn-ghost" onClick={() => setEditing(true)}><Pencil size={15} aria-hidden /> Edit</button>}
            {can('documents:create') && !c.archived && <Link className="btn btn-ghost" href={`${base}/documents/new?client=${c.id}`}><LayoutTemplate size={16} aria-hidden /> Make a document</Link>}
            {can('invoices:create') && !c.archived && <Link className="btn btn-primary" href={`${base}/invoices/new?client=${c.id}`}><Plus size={18} aria-hidden /> New invoice</Link>}
          </div>
        </div>
      </div>

      {params.get('added') && (
        <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /> {c.name} added as {c.code}.</div>
      )}

      {editing ? (
        <div className="card">
          <ClientForm companyId={companyId} client={c} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); people.reload(); }} />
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
          {/* Money owed and paid: only for people who may see invoices (others would see zeros). */}
          {can('invoices:view') && <section className="client-stats">
            <div>
              <div className="small muted">Owes you</div>
              <div className="big-figure" style={{ color: totals.overdue > 0 ? 'var(--critical)' : undefined }}><span className="cur">KES</span>{moneyDigits(totals.owed)}</div>
              {totals.foreignOwed ? <div className="small muted figure">{formatMoney(totals.foreignOwed, 'USD')} of it is in dollars</div> : null}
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
          </section>}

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

      <ErrorNote message={people.error} />
      {!people.error && <ClientPeople companyId={companyId} clientId={c.id} clientName={c.name} list={people.data} onChange={() => { people.reload(); reload(); }} />}

      <RecordFiles companyId={companyId} on="client" id={c.id} />

      <ErrorNote message={linked.error} />
      {linked.data && <ClientLinks c={linked.data} clientId={c.id} name={c.name} base={base} />}
    </main>
  );
}

function Fact({ label, value, mono, wide }: { label: string; value: string | null | undefined; mono?: boolean; wide?: boolean }) {
  return (
    <div className={(value?.length ?? 0) > 18 ? 'fact-long' : undefined} style={wide ? { gridColumn: '1 / -1' } : undefined}>
      <div className="small muted">{label}</div>
      <div className={mono ? 'mono' : undefined} style={{ marginTop: 2, whiteSpace: 'pre-line' }}>{value || <span className="muted">–</span>}</div>
    </div>
  );
}

const kes = (cents: number) => formatMoney(cents).replace(/\.00$/, '');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ACTIVITY: Record<string, string> = { call: 'Call', meeting: 'Meeting', note: 'Note', follow_up: 'Follow-up' };
const FREQUENCY: Record<string, string> = { monthly: 'Every month', quarterly: 'Every quarter', yearly: 'Every year' };
const SCHEDULE_STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: 'Active', tone: 'success' }, paused: { label: 'Paused', tone: 'warning' }, ended: { label: 'Ended', tone: 'neutral' },
};

/**
 * The client's records in every other module, in the order work happens: deals, quotes, projects,
 * invoices, money in, repeating invoices, then calls and follow-ups. A card shows only when this person
 * may see that module; each links to the full list, filtered to this client.
 */
function ClientLinks({ c, clientId, name, base }: { c: ClientConnections; clientId: string; name: string; base: string }) {
  const { can } = useCompany();
  const more = (key: Parameters<typeof canOpen>[0], path: string, label: string, n: number) =>
    n > 0 && canOpen(key, can) ? { href: forClient(`${base}${path}`, clientId), label } : null;
  return (
    <section className="stack" aria-label={`Everything with ${name}`}>
      <h2 className="heading">With {name}</h2>
      <div className="linked-grid">
        {c.deals && (
          <LinkedCard
            id="cl-open-deals"
            title="Open deals"
            summary={c.deals.open.count ? `${plural(c.deals.open.count, 'deal')} worth ${kes(c.deals.open.value)}` : undefined}
            empty="No open deals."
            more={more('pipeline', '/pipeline', `All deals with ${name}`, c.deals.open.count + c.deals.won.count)}
          >
            {c.deals.open.items.map((d) => (
              <LinkedRow key={d.id} href={`${base}/pipeline/deals/${d.id}`} title={d.title}
                meta={`${d.stage} · ${d.expectedClose ? `closes ${formatDate(d.expectedClose)}` : 'no close date'}`} right={kes(d.value)} />
            ))}
          </LinkedCard>
        )}
        {c.deals && (
          <LinkedCard
            id="cl-won-deals"
            title="Won deals"
            summary={c.deals.won.count ? `${plural(c.deals.won.count, 'deal')} worth ${kes(c.deals.won.value)}` : undefined}
            empty="No deals won yet."
            more={more('pipeline', '/pipeline', `All deals with ${name}`, c.deals.won.count > c.deals.won.items.length ? c.deals.won.count : 0)}
          >
            {c.deals.won.items.map((d) => (
              <LinkedRow key={d.id} href={`${base}/pipeline/deals/${d.id}`} title={d.title}
                meta={d.closedAt ? `Won ${formatDate(d.closedAt.slice(0, 10))}` : 'Won'} right={kes(d.value)} status={{ label: 'Won', tone: 'success' }} />
            ))}
          </LinkedCard>
        )}
        {c.quotes && (
          <LinkedCard
            id="cl-quotes"
            title="Quotes"
            summary={c.quotes.count ? `${plural(c.quotes.count, 'quote')}${c.quotes.open ? `, ${c.quotes.open} waiting for an answer` : ''}` : undefined}
            empty="No quotes yet."
            more={more('quotes', '/quotes', `All ${plural(c.quotes.count, 'quote')}`, c.quotes.count)}
          >
            {c.quotes.items.map((q) => {
              const st = QUOTE_STATUS[q.status] ?? { label: q.status, tone: 'neutral' };
              return <LinkedRow key={q.id} href={`${base}/quotes/${q.id}`} title={<span className="mono">{q.number}</span>} meta={formatDate(q.issueDate)} right={kes(q.gross)} status={st} />;
            })}
          </LinkedCard>
        )}
        {c.projects && (
          <LinkedCard
            id="cl-projects"
            title="Projects"
            summary={c.projects.count ? `${plural(c.projects.count, 'project')}, ${c.projects.open} open` : undefined}
            empty="No projects yet."
            more={more('projects', '/projects', `All ${plural(c.projects.count, 'project')}`, c.projects.count)}
          >
            {c.projects.items.map((p) => {
              const st = PROJECT_STATUS[p.status as keyof typeof PROJECT_STATUS] ?? { label: p.status, tone: 'neutral' };
              return <LinkedRow key={p.id} href={`${base}/projects/${p.id}`} title={p.name} meta={<span className="code">{p.code}</span>} status={st} />;
            })}
          </LinkedCard>
        )}
        {c.invoices && (
          <LinkedCard
            id="cl-invoices"
            title="Invoices"
            summary={c.invoices.count ? <>{plural(c.invoices.count, 'invoice')}{c.invoices.owed > 0 && <>, {kes(c.invoices.owed)} owed{c.invoices.overdue > 0 && <span className="tone-critical"> ({kes(c.invoices.overdue)} overdue)</span>}</>}</> : undefined}
            empty="No invoices yet."
            more={more('invoices', '/invoices', `All ${plural(c.invoices.count, 'invoice')}`, c.invoices.count)}
          >
            {c.invoices.items.map((i) => {
              const st = i.overdue ? { label: 'Overdue', tone: 'critical' } : STATUS[i.status] ?? { label: i.status, tone: 'neutral' };
              return <LinkedRow key={i.id} href={`${base}/invoices/${i.id}`} title={<span className="mono">{i.number}</span>}
                meta={i.outstanding > 0 ? `${i.foreign ? own(i.outstanding, i.foreign.owed) : kes(i.outstanding)} still owed · due ${formatDate(i.dueDate)}` : `Issued ${formatDate(i.issueDate)}`} right={i.foreign ? own(i.gross, i.foreign.gross) : kes(i.gross)} status={st} />;
            })}
          </LinkedCard>
        )}
        {c.payments && (
          <LinkedCard
            id="cl-payments"
            title="Money in"
            summary={c.payments.count ? `${plural(c.payments.count, 'payment')}, ${kes(c.payments.total)} in all` : undefined}
            empty="No payments yet."
            more={more('moneyIn', '/money-in', `All ${plural(c.payments.count, 'payment')}`, c.payments.count)}
          >
            {c.payments.items.map((p) => (
              <LinkedRow key={p.id} href={`${base}/money-in/${p.id}`} title={`${CHANNELS[p.channel as keyof typeof CHANNELS] ?? p.channel} · ${formatDate(p.date)}`}
                meta={<>For <span className="mono">{p.invoiceNumber}</span>{p.number && <> · receipt <span className="mono">{p.number}</span></>}</>} right={kes(p.amount)} />
            ))}
          </LinkedCard>
        )}
        {c.recurring && (
          <LinkedCard
            id="cl-recurring"
            title="Repeating invoices"
            summary={c.recurring.count ? `${plural(c.recurring.count, 'schedule')}, ${c.recurring.active} active` : undefined}
            empty="Nothing repeats for this client."
            more={more('recurring', '/recurring', 'All repeating invoices', c.recurring.count)}
          >
            {c.recurring.items.map((r) => (
              <LinkedRow key={r.id} href={`${base}/recurring/${r.id}`} title={FREQUENCY[r.frequency] ?? r.frequency}
                meta={r.status === 'active' && r.nextDate ? `Next ${formatDate(r.nextDate)}` : `${plural(r.made, 'draft')} made`} status={SCHEDULE_STATUS[r.status] ?? null} />
            ))}
          </LinkedCard>
        )}
        {c.activity && (
          <LinkedCard
            id="cl-activity"
            title="Calls and follow-ups"
            summary={c.activity.count ? `${plural(c.activity.count, 'entry', 'entries')}${c.activity.open ? `, ${c.activity.open} to do` : ''}` : undefined}
            empty="No calls, meetings or follow-ups yet."
            more={more('pipeline', '/pipeline', `See ${name} on the pipeline`, c.activity.count)}
          >
            {c.activity.items.map((a) => (
              <LinkedRow key={a.id} href={a.dealId ? `${base}/pipeline/deals/${a.dealId}` : a.leadId ? `${base}/pipeline/leads/${a.leadId}` : null}
                title={a.subject}
                meta={`${ACTIVITY[a.kind] ?? a.kind}${a.on ? ` on ${a.on}` : ''} · ${a.owner}`}
                status={a.done ? { label: 'Done', tone: 'success' } : a.late ? { label: `Late, ${formatDate(a.dueDate!)}`, tone: 'critical' } : a.dueDate ? { label: formatDate(a.dueDate), tone: 'warning' } : null} />
            ))}
          </LinkedCard>
        )}
      </div>
    </section>
  );
}
