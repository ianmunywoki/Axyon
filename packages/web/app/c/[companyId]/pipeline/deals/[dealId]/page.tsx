'use client';

import { FilePen, FolderKanban, LayoutTemplate } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { BackLink } from '@/components/Connected';
import { Activities, LostReasonDialog } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { FilesSection } from '@/components/FilesSection';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import type { AttachmentList } from '@/lib/attachments';
import { outcomeTone, type Activity, type Deal, type Person, type Stage } from '@/lib/crm';
import { DIVISIONS } from '@/lib/labels';
import { formatDate, formatMoney, parseMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { CardSkeleton } from '@/components/Skeleton';

export default function DealPage() {
  const { companyId, dealId } = useParams<{ companyId: string; dealId: string }>();
  const { can, me } = useCompany();
  const { data, error, reload } = useApi<{ deal: Deal; activities: Activity[] }>(`/v1/companies/${companyId}/crm/deals/${dealId}`);
  const { data: stages } = useApi<Stage[]>(`/v1/companies/${companyId}/crm/stages`);
  const { data: people } = useApi<Person[]>(`/v1/companies/${companyId}/crm/people`);
  // Files on the deal and its notes.
  const { data: files, reload: reloadFiles } = useApi<AttachmentList>(`/v1/companies/${companyId}/attachments?on=deal&id=${dealId}`);
  const [losing, setLosing] = useState<Stage | null>(null);
  const [editing, setEditing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const canEdit = can('crm:edit');
  const base = `/c/${companyId}`;

  const back = <BackLink fallback={{ href: `${base}/pipeline`, label: 'Pipeline' }} name={data?.deal.title} />;
  if (!data) return <main className="page page-narrow">{back}<ErrorNote message={error} />{!error && <CardSkeleton />}</main>;
  const d = data.deal;

  async function move(stage: Stage, lostReason?: string) {
    if (stage.outcome === 'lost' && !lostReason) return setLosing(stage);
    setActionError(null);
    try {
      await api(`/v1/companies/${companyId}/crm/deals/${d.id}/move`, { method: 'POST', body: { stageId: stage.id, ...(lostReason ? { lostReason } : {}) } });
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The deal could not be moved.');
    }
  }

  const live = (stages ?? []).filter((s) => !s.archived);
  const canQuote = d.stage.outcome === 'won' && !d.quote && can('invoices:create') && canEdit;
  // A won deal starts a project, filled with its client, value (as the budget) and division.
  const canStartProject = d.stage.outcome === 'won' && !d.project && !!d.client && can('projects:create');

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        {back}
        <div className="row-between">
          <h1 className="title">{d.title}</h1>
          <span className={`chip tone-${outcomeTone(d.stage.outcome)}`}><span className="dot" aria-hidden />{d.stage.name}</span>
        </div>
        {d.stage.outcome === 'lost' && d.lostReason && <p className="muted">Lost: {d.lostReason}</p>}
      </div>

      <ErrorNote message={actionError} />

      <section className="card stack">
        <dl className="crm-facts">
          <div><dt>With</dt><dd>
            {/* A link only where this person may open the client; the name either way. */}
            {d.client ? (can('clients:view') ? <Link href={`${base}/clients/${d.client.id}`}>{d.client.name}</Link> : d.client.name) : d.lead ? <Link href={`${base}/pipeline/leads/${d.lead.id}`}>{d.lead.name}</Link> : '—'}
            {d.client?.code && <span className="code" style={{ display: 'block' }}>{d.client.code}</span>}
            {d.client && d.lead && <Link className="small" style={{ display: 'block' }} href={`${base}/pipeline/leads/${d.lead.id}`}>From lead {d.lead.name}</Link>}
          </dd></div>
          <div><dt>Value</dt><dd className="figure">{formatMoney(d.value)}</dd></div>
          <div><dt>Weighted ({d.stage.probability}%)</dt><dd className="figure">{formatMoney(d.weighted)}</dd></div>
          <div><dt>Expected to close</dt><dd>{d.expectedClose ? formatDate(d.expectedClose) : 'Not set'}</dd></div>
          <div><dt>Looked after by</dt><dd>{d.owner}</dd></div>
          <div><dt>Division</dt><dd>{d.division ?? '—'}</dd></div>
          {d.quote && <div><dt>Quote</dt><dd>{can('invoices:view') ? <Link href={`${base}/quotes/${d.quote.id}`}>{d.quote.number}</Link> : 'Started'}</dd></div>}
          {d.project && <div><dt>Project</dt><dd>{can('projects:view') ? <Link href={`${base}/projects/${d.project.id}`}>{d.project.name}</Link> : d.project.name}<span className="code" style={{ display: 'block' }}>{d.project.code}</span></dd></div>}
        </dl>
        {d.notes && <p style={{ whiteSpace: 'pre-wrap' }}>{d.notes}</p>}
        {!editing && (canEdit || can('documents:create')) && (
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {canEdit && <button className="btn btn-sm" onClick={() => setEditing(true)}>Edit details</button>}
            {can('documents:create') && <Link className="btn btn-sm btn-ghost" href={`${base}/documents/new?deal=${d.id}${d.quote && can('invoices:view') ? `&quote=${d.quote.id}` : ''}`}><LayoutTemplate size={15} aria-hidden /> Make a document</Link>}
          </div>
        )}
        {editing && people && <EditDeal companyId={companyId} deal={d} people={people} onDone={() => { setEditing(false); reload(); }} />}
      </section>

      {canEdit && live.length > 0 && (
        <section className="card stack" aria-labelledby="move-h">
          <h2 className="heading" id="move-h">Stage</h2>
          <div className="crm-stage-steps" role="group" aria-labelledby="move-h">
            {live.map((s) => (
              <button key={s.id} type="button" className={`btn btn-sm${s.id === d.stage.id ? ' btn-primary' : ''}`} aria-pressed={s.id === d.stage.id} onClick={() => s.id !== d.stage.id && move(s)}>
                {s.name}{s.outcome === 'open' && <span className="code" style={{ color: 'inherit' }}> {s.probability}%</span>}
              </button>
            ))}
          </div>
        </section>
      )}

      {canStartProject && (
        <section className="card row-between">
          <p>Won. Start the project for {d.client!.name}, with this deal’s value as its budget.</p>
          <Link className="btn btn-primary" href={`${base}/projects/new?deal=${d.id}`}><FolderKanban size={18} aria-hidden /> Start a project</Link>
        </section>
      )}

      {d.stage.outcome === 'won' && !d.quote && (
        <section className="card row-between">
          {d.client ? (
            <>
              <p>Won. Start a quote for {d.client.name}, filled in with this deal.</p>
              {canQuote ? (
                <Link className="btn btn-primary" href={`${base}/quotes/new?deal=${d.id}`}><FilePen size={18} aria-hidden /> Start a quote</Link>
              ) : <p className="small muted">Someone who can make quotes can start one from here.</p>}
            </>
          ) : (
            <>
              <p>Won. To quote, first turn the lead into a client (a Kenyan client needs a KRA PIN).</p>
              {d.lead && <Link className="btn" href={`${base}/pipeline/leads/${d.lead.id}`}>Open the lead</Link>}
            </>
          )}
        </section>
      )}

      {people && (
        <Activities
          companyId={companyId}
          on={{ dealId: d.id }}
          items={data.activities}
          canAdd={can('crm:create')}
          canEdit={canEdit}
          people={people}
          meId={me.id}
          onChange={reload}
          files={{ list: files, reload: reloadFiles }}
        />
      )}

      <FilesSection companyId={companyId} on={{ on: 'deal', id: d.id }} list={files} onChange={reloadFiles} here="this deal" />

      {losing && (
        <LostReasonDialog
          deal={d}
          onCancel={() => setLosing(null)}
          onConfirm={async (reason) => {
            const s = losing;
            setLosing(null);
            await move(s, reason);
          }}
        />
      )}
    </main>
  );
}

function EditDeal({ companyId, deal, people, onDone }: { companyId: string; deal: Deal; people: Person[]; onDone: () => void }) {
  const [title, setTitle] = useState(deal.title);
  const [value, setValue] = useState((deal.value / 100).toFixed(2));
  const [close, setClose] = useState(deal.expectedClose ?? '');
  const [owner, setOwner] = useState(deal.ownerId);
  const [division, setDivision] = useState(deal.division ?? '');
  const [notes, setNotes] = useState(deal.notes ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const cents = value.trim() && Number(value.replace(/,/g, '')) !== 0 ? parseMoney(value) : 0;
    if (cents === null) return setError('Enter the value in KES, for example 450,000.');
    setBusy(true);
    try {
      await api(`/v1/companies/${companyId}/crm/deals/${deal.id}`, {
        method: 'PUT',
        body: { title, value: cents, expectedClose: close || null, ownerId: owner, division: division || null, notes: notes || null },
      });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The deal could not be saved.');
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save}>
      <ErrorNote message={error} />
      <div className="grid-2">
        <div className="field"><label htmlFor="ed-title">Title</label><input id="ed-title" className="input" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></div>
        <div className="field"><label htmlFor="ed-value">Value (KES, before VAT)</label><input id="ed-value" className="input mono" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></div>
        <div className="field"><label htmlFor="ed-close">Expected to close</label><input id="ed-close" type="date" className="input" value={close} onChange={(e) => setClose(e.target.value)} /></div>
        <div className="field">
          <label htmlFor="ed-owner">Looked after by</label>
          <select id="ed-owner" className="input" value={owner} onChange={(e) => setOwner(e.target.value)}>
            {people.some((p) => p.id === deal.ownerId) ? null : <option value={deal.ownerId}>{deal.owner}</option>}
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="ed-div">Division</label>
          <select id="ed-div" className="input" value={division} onChange={(e) => setDivision(e.target.value)}>
            <option value="">None</option>
            {DIVISIONS.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </div>
      </div>
      <div className="field"><label htmlFor="ed-notes">Notes</label><textarea id="ed-notes" className="input" rows={3} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onDone}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}
