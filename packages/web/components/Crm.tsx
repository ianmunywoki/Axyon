'use client';

import { Check, CircleDot } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AttachButton, AttachZone, FileChips, UploadList, useFileUploads } from '@/components/Attachments';
import { ClientPicker } from '@/components/ClientPicker';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type ClientSummary } from '@/lib/api';
import { viewable, type Attachment, type AttachmentList } from '@/lib/attachments';
import { FileViewer } from '@/components/FileViewer';
import { ACTIVITY_KINDS, activityLabel, LEAD_STATUS, type Activity, type Deal, type Lead, type LeadSummary, type Person, type Stage } from '@/lib/crm';
import { DIVISIONS } from '@/lib/labels';
import { formatDate, parseMoney, todayIso } from '@/lib/money';

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/** A modal form with the app's dialog look. Escape or Cancel closes it. */
export function Modal({ title, onClose, children, labelId }: { title: string; onClose: () => void; children: React.ReactNode; labelId: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={labelId}>
      <div className="dialog-body">
        <h2 className="heading" id={labelId}>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

export function LeadStatusChip({ status }: { status: Lead['status'] }) {
  const s = LEAD_STATUS[status];
  return (
    <span className={`chip tone-${s.tone}`}>
      <span className="dot" aria-hidden />
      {s.label}
    </span>
  );
}

/** Asks why a deal was lost before it moves to Lost. */
export function LostReasonDialog({ deal, onCancel, onConfirm }: { deal: Pick<Deal, 'title'>; onCancel: () => void; onConfirm: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Why was “${deal.title}” lost?`} onClose={onCancel} labelId="lost-t">
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!reason.trim()) return;
          setBusy(true);
          await onConfirm(reason.trim());
          setBusy(false);
        }}
      >
        <div className="field">
          <label htmlFor="lost-reason">Reason</label>
          <input id="lost-reason" className="input" autoFocus required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: went with another supplier" />
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn btn-danger" disabled={busy || !reason.trim()}>{busy ? 'Working…' : 'Mark lost'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** A new deal, for a lead or an existing client. */
export function NewDealDialog({ companyId, stages, people, meId, lead, onClose, onCreated }: {
  companyId: string;
  stages: Stage[];
  people: Person[];
  meId: string;
  lead?: Pick<Lead, 'id' | 'name' | 'client' | 'division'>;
  onClose: () => void;
  onCreated: (d: Deal) => void;
}) {
  const open = stages.filter((s) => s.outcome === 'open' && !s.archived);
  const [title, setTitle] = useState('');
  const [partyKind, setPartyKind] = useState<'lead' | 'client'>(lead && !lead.client ? 'lead' : 'client');
  const [leadId, setLeadId] = useState(lead?.id ?? '');
  const [leads, setLeads] = useState<LeadSummary[] | null>(null);
  const [client, setClient] = useState<ClientSummary | null>(null);
  const [value, setValue] = useState('');
  const [close, setClose] = useState('');
  const [owner, setOwner] = useState(meId);
  const [division, setDivision] = useState(lead?.division ?? '');
  const [stageId, setStageId] = useState(open[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (lead) return;
    api<LeadSummary[]>(`/v1/companies/${companyId}/crm/leads`).then((l) => setLeads(l.filter((x) => x.status !== 'disqualified' && !x.client))).catch(() => setLeads([]));
  }, [companyId, lead]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const cents = value.trim() ? parseMoney(value) : 0;
    if (!title.trim()) return setError('Give the deal a title.');
    if (cents === null) return setError('Enter the value in KES, for example 450,000.');
    const party = lead?.client
      ? { clientId: lead.client.id, leadId: lead.id }
      : partyKind === 'lead' ? { leadId: leadId || undefined } : { clientId: client?.id };
    if (!party.leadId && !party.clientId) return setError(partyKind === 'lead' ? 'Choose the lead.' : 'Choose the client.');
    setBusy(true);
    setError(null);
    try {
      const d = await api<Deal>(`/v1/companies/${companyId}/crm/deals`, {
        method: 'POST',
        body: { title: title.trim(), ...party, value: cents, expectedClose: close || null, ownerId: owner, division: division || null, stageId },
      });
      onCreated(d);
    } catch (err) {
      setError(message(err, 'The deal could not be added.'));
      setBusy(false);
    }
  }

  return (
    <Modal title={lead ? `New deal with ${lead.name}` : 'New deal'} onClose={onClose} labelId="deal-t">
      <form className="stack" onSubmit={submit} style={{ minWidth: 'min(520px, 80vw)' }}>
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor="deal-title">What is it?</label>
          <input id="deal-title" className="input" autoFocus maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="For example: Managed SOC, year one" />
        </div>
        {!lead && (
          <div className="field">
            <span className="label" id="deal-with">Who is it with?</span>
            <div className="segmented" role="group" aria-labelledby="deal-with">
              <button type="button" aria-pressed={partyKind === 'client'} onClick={() => setPartyKind('client')}>A client</button>
              <button type="button" aria-pressed={partyKind === 'lead'} onClick={() => setPartyKind('lead')}>A lead</button>
            </div>
            {partyKind === 'client' ? (
              <ClientPicker companyId={companyId} value={client} onChange={setClient} canCreate={false} />
            ) : (
              <select className="input" aria-label="Lead" value={leadId} onChange={(e) => setLeadId(e.target.value)}>
                <option value="">{leads === null ? 'Loading…' : leads.length ? 'Choose a lead' : 'No open leads yet'}</option>
                {(leads ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}{l.personName && l.companyName ? ` · ${l.personName}` : ''}</option>)}
              </select>
            )}
          </div>
        )}
        <div className="grid-2">
          <div className="field">
            <label htmlFor="deal-value">Value (KES, before VAT)</label>
            <input id="deal-value" className="input mono" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="0.00" />
          </div>
          <div className="field">
            <label htmlFor="deal-close">Expected to close</label>
            <input id="deal-close" type="date" className="input" min={todayIso().slice(0, 4) + '-01-01'} value={close} onChange={(e) => setClose(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="deal-stage">Stage</label>
            <select id="deal-stage" className="input" value={stageId} onChange={(e) => setStageId(e.target.value)}>
              {open.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.probability}%</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="deal-owner">Looked after by</label>
            <select id="deal-owner" className="input" value={owner} onChange={(e) => setOwner(e.target.value)}>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="deal-division">Division</label>
            <select id="deal-division" className="input" value={division} onChange={(e) => setDivision(e.target.value)}>
              <option value="">None</option>
              {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Adding…' : 'Add deal'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Calls, meetings, notes and follow-ups on one lead or deal, with a short form to add one. */
export function Activities({ companyId, on, items, canAdd, canEdit, people, meId, onChange, files }: {
  companyId: string;
  on: { leadId: string } | { dealId: string };
  items: Activity[];
  canAdd: boolean;
  canEdit: boolean;
  people: Person[];
  meId: string;
  onChange: () => void;
  /** The record's files, to show each note's own and to add files to a new one. */
  files?: { list: AttachmentList | undefined; reload: () => void };
}) {
  // Files for the note being written: added as drafts, posted with it.
  const target = 'dealId' in on ? { on: 'deal' as const, id: on.dealId } : { on: 'lead' as const, id: on.leadId };
  const drafts = useFileUploads(companyId, target, { draft: true, existing: files?.list?.drafts });
  const [viewing, setViewing] = useState<{ files: Attachment[]; index: number } | null>(null);
  const byActivity = useMemo(() => {
    const m = new Map<string, Attachment[]>();
    for (const f of [...(files?.list?.files ?? [])].reverse()) if (f.activityId) m.set(f.activityId, [...(m.get(f.activityId) ?? []), f]);
    return m;
  }, [files?.list]);
  const openFile = (a: Activity) => (f: Attachment) => {
    const list = (byActivity.get(a.id) ?? []).filter(viewable);
    setViewing({ files: list, index: Math.max(0, list.findIndex((x) => x.id === f.id)) });
  };
  const [kind, setKind] = useState<Activity['kind']>('follow_up');
  const [subject, setSubject] = useState('');
  const [due, setDue] = useState(todayIso());
  const [owner, setOwner] = useState(meId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A tick shows at once; the list from the server then takes over.
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  useEffect(() => setTicked({}), [items]);
  const isDone = (a: Activity) => ticked[a.id] ?? a.done;
  const today = todayIso();

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!subject.trim()) return setError('Say what it is about.');
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/crm/activities`, { method: 'POST', body: { kind, subject: subject.trim(), dueDate: due || null, ownerId: owner, ...on, ...(drafts.ids.length ? { attachmentIds: drafts.ids } : {}) } });
      setSubject('');
      drafts.clear();
      onChange();
      files?.reload();
    } catch (err) {
      setError(message(err, 'It could not be added.'));
    } finally {
      setBusy(false);
    }
  }

  async function tick(a: Activity) {
    const done = !isDone(a);
    setTicked((t) => ({ ...t, [a.id]: done }));
    try {
      await api(`/v1/companies/${companyId}/crm/activities/${a.id}`, { method: 'PUT', body: { done } });
      onChange();
    } catch (err) {
      setTicked(({ [a.id]: _undo, ...rest }) => rest);
      setError(message(err, 'It could not be changed.'));
    }
  }

  return (
    <section className="card stack" aria-labelledby="act-h">
      <h2 className="heading" id="act-h">Calls, meetings and follow-ups</h2>
      <ErrorNote message={error} />
      {items.length === 0 ? (
        <p className="muted small">Nothing logged yet.</p>
      ) : (
        <ul className="crm-acts">
          {items.map((a) => {
            const done = isDone(a);
            const late = !done && a.dueDate !== null && a.dueDate < today;
            const isToday = !done && a.dueDate === today;
            return (
              <li key={a.id} className={done ? 'done' : undefined}>
                {canEdit ? (
                  <button type="button" className="crm-tick" aria-pressed={done} aria-label={done ? `Mark “${a.subject}” not done` : `Mark “${a.subject}” done`} onClick={() => tick(a)}>
                    {done ? <Check size={14} aria-hidden /> : <CircleDot size={14} aria-hidden />}
                  </button>
                ) : (
                  <span className="crm-tick" aria-hidden>{done ? <Check size={14} /> : <CircleDot size={14} />}</span>
                )}
                <span className="crm-act-body">
                  <b>{activityLabel(a.kind)}</b> · <span className="strike">{a.subject}</span>
                  <span className="small muted" style={{ display: 'block' }}>
                    {a.owner}
                    {a.dueDate && <> · {done ? 'was due' : 'due'} {formatDate(a.dueDate)}</>}
                    {late && <span className="chip tone-critical" style={{ marginLeft: 8, height: 20 }}><span className="dot" aria-hidden />Late</span>}
                    {isToday && <span className="chip tone-warning" style={{ marginLeft: 8, height: 20 }}><span className="dot" aria-hidden />Today</span>}
                  </span>
                  <FileChips companyId={companyId} files={byActivity.get(a.id) ?? []} onOpen={openFile(a)} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {canAdd && (
        <AttachZone onFiles={drafts.add} disabled={!files} label="Drop files to add them to this note">
        <form className="crm-act-form" onSubmit={add}>
          <select
            className="input"
            aria-label="Kind"
            value={kind}
            onChange={(e) => {
              const k = e.target.value as Activity['kind'];
              setKind(k);
              // A follow-up is for a day; a call, meeting or note with no date is one already done.
              setDue(k === 'follow_up' ? todayIso() : '');
            }}
          >
            {ACTIVITY_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
          <input className="input" aria-label="What about" maxLength={200} placeholder="What about?" value={subject} onChange={(e) => setSubject(e.target.value)} />
          <input className="input" type="date" aria-label={kind === 'follow_up' ? 'Due' : 'Date (leave empty if done)'} value={due} onChange={(e) => setDue(e.target.value)} />
          <select className="input" aria-label="Who" value={owner} onChange={(e) => setOwner(e.target.value)}>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {files && <AttachButton onFiles={(f) => drafts.add(f)} label="Files" compact />}
          <button className="btn" disabled={busy || drafts.busy}>{busy ? 'Adding…' : drafts.busy ? 'Adding files…' : 'Add'}</button>
        </form>
        {files && <UploadList uploads={drafts} />}
        </AttachZone>
      )}
      {viewing && <FileViewer companyId={companyId} files={viewing.files} index={viewing.index} onIndex={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />}
    </section>
  );
}
