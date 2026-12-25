'use client';

import { Lock, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import '@/app/help-desk.css';
import { AttachButton, AttachZone, FileChips } from '@/components/Attachments';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { FilesSection } from '@/components/FilesSection';
import { FileViewer } from '@/components/FileViewer';
import { Chip } from '@/components/ProjectTabs';
import { RequestTimeCard } from '@/components/RequestTimeCard';
import { RequestFields, type RequestForm } from '@/components/RequestFields';
import { useCompany } from '@/components/Shell';
import { SavedReplyPicker } from '@/components/SavedReplyPicker';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { unfilled } from '@/lib/article';
import { type Attachment, type AttachmentList, MAX_PER_POST, prepareFile, problemText, uploadFile, viewable } from '@/lib/attachments';
import { askedWords, eventWords, mailWords, moveWords, PRIORITY_WORDS, SCORE_WORDS, STATUS_WORDS, textParts, timingWords, type RequestDetail, type RequestList, type RequestMessage, type RequestStatus } from '@/lib/desk';
import { useApi } from '@/lib/useApi';

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** What someone wrote, as text: React escapes every piece, and only an https:// address becomes a link. */
function PlainText({ text }: { text: string }) {
  return (
    <p className="desk-text">
      {textParts(text).map((p, i) => ('href' in p ? <a key={i} href={p.href} target="_blank" rel="noopener noreferrer nofollow">{p.text}</a> : <span key={i}>{p.text}</span>))}
    </p>
  );
}

export default function RequestPage() {
  const { companyId, requestId } = useParams<{ companyId: string; requestId: string }>();
  const { me } = useCompany();
  const path = `/v1/companies/${companyId}/desk/requests/${requestId}`;
  const { data, error, setData } = useApi<RequestDetail>(path);
  const { data: files, error: filesError, reload: reloadFiles } = useApi<AttachmentList>(`/v1/companies/${companyId}/attachments?on=ticket&id=${requestId}`);
  const { data: people } = useApi<{ people: { id: string; name: string }[] }>(data?.can.edit ? `/v1/companies/${companyId}/desk/people` : null);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState<{ kind: 'close' } | { kind: 'remove'; message: RequestMessage } | null>(null);
  const [merging, setMerging] = useState(false);
  const [viewing, setViewing] = useState<{ files: Attachment[]; index: number } | null>(null);
  const byMessage = useMemo(() => {
    const m = new Map<string, Attachment[]>();
    for (const f of [...(files?.files ?? [])].reverse()) if (f.from.type === 'ticket_message') m.set(f.from.id, [...(m.get(f.from.id) ?? []), f]);
    return m;
  }, [files]);

  // Arriving from a file's "From" link: bring its message into view.
  const loaded = Boolean(data && files);
  useEffect(() => {
    const id = loaded ? window.location.hash.slice(1) : '';
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'center' });
  }, [loaded]);

  async function act(run: () => Promise<RequestDetail>, otherwise: string): Promise<boolean> {
    setProblem(null);
    try {
      setData(await run());
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : otherwise);
      return false;
    }
  }
  const post = (to: string, body: object) => act(() => api<RequestDetail>(`${path}${to}`, { method: 'POST', body }), 'The request could not be changed.');

  const list = { href: `/c/${companyId}/help-desk`, label: 'Help desk' };
  if (error) return <main className="page page-narrow"><div className="stack" style={{ gap: 6 }}><BackLink fallback={list} /><h1 className="title">Request</h1></div><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const { request: r, messages, events, moves, can, rating } = data;
  const thread = messages.flatMap((m) => (byMessage.get(m.id) ?? []).filter(viewable));
  const open = (f: Attachment) => setViewing({ files: thread, index: Math.max(0, thread.findIndex((x) => x.id === f.id)) });

  return (
    <main className="page">
      <div className="stack" style={{ gap: 6 }}>
        <BackLink fallback={list} name={r.number} />
        <div className="row-between">
          <h1 className="title desk-title" style={{ overflowWrap: 'anywhere' }}>{r.subject}</h1>
          {can.edit && !editing && <button className="btn btn-ghost" onClick={() => setEditing(true)}>Edit</button>}
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <span className="code">{r.number}</span>
          <Chip key={r.status} {...STATUS_WORDS[r.status]} />
          <span className="small muted">Raised {when(r.openedAt)}{r.raisedBy ? ` by ${r.raisedBy.name}` : ''}</span>
        </div>
      </div>
      <ErrorNote message={problem} />
      {r.mergedInto && (
        <p className="soft-box" style={{ margin: 0 }}>
          This request was merged into {r.mergedInto.id ? <Link href={`/c/${companyId}/help-desk/${r.mergedInto.id}`}>{r.mergedInto.number}</Link> : 'another one'}. The conversation goes on there.
        </p>
      )}

      {editing && (
        <EditRequest companyId={companyId} request={r} onCancel={() => setEditing(false)}
          onSave={async (body) => { if (await act(() => api<RequestDetail>(path, { method: 'PUT', body }), 'The request could not be changed.')) setEditing(false); }} />
      )}

      <div className="desk-grid">
        <div className="desk-main">
          <section className="card stack" aria-labelledby="ask-h">
            <h2 id="ask-h" className="heading" style={{ fontSize: 16 }}>What was asked</h2>
            {r.description ? <PlainText text={r.description} /> : <p className="small muted" style={{ margin: 0 }}>No details were written.</p>}
          </section>

          <section className="card stack" aria-labelledby="talk-h">
            <h2 id="talk-h" className="heading" style={{ fontSize: 16 }}>Conversation</h2>
            {messages.length === 0 && <p className="small muted" style={{ margin: 0 }}>Nothing written yet.</p>}
            <ol className="thread">
              {messages.map((m) => (
                <li key={m.id} id={`message-${m.id}`} className="thread-item" data-kind={m.kind} data-removed={m.removed ? '' : undefined}>
                  <div className="thread-head">
                    <b>{m.author?.name ?? (m.kind === 'client' ? r.contact?.name ?? 'The client' : 'Axyon')}</b>
                    {m.kind === 'note' ? <span className="tag"><Lock size={11} aria-hidden style={{ marginRight: 4 }} />Staff only</span> : m.kind === 'reply' ? <span className="tag">Reply to the client</span> : m.kind === 'client' ? <span className="tag">From the client</span> : null}
                    <span className="when">{when(m.at)}</span>
                    {can.removeMessages && !m.removed && <button type="button" className="link-btn" onClick={() => setAsking({ kind: 'remove', message: m })}>Remove</button>}
                  </div>
                  {m.removed ? <p className="small muted" style={{ margin: 0 }}>Removed by {m.removed.by}, {when(m.removed.at)}.</p> : m.body && <PlainText text={m.body} />}
                  {m.email && !m.removed && (
                    <p className="small muted" style={{ margin: 0 }}>
                      {m.email === 'sent' ? 'Emailed' : m.email === 'waiting' ? 'Email waiting to go' : 'Not emailed'}
                      {m.email === 'waiting' && m.author?.id === me.id && <> · <button type="button" className="link-btn" style={{ padding: 0, fontSize: 'inherit' }} onClick={() => void post(`/messages/${m.id}/cancel-email`, {})}>Don’t send it</button></>}
                    </p>
                  )}
                  <FileChips companyId={companyId} files={byMessage.get(m.id) ?? []} onOpen={open} />
                </li>
              ))}
            </ol>
            {can.answer && <Composer companyId={companyId} requestId={requestId} path={path} emails={can.email ? r.contact?.name ?? 'the client' : null} onSent={(d) => { setProblem(null); setData(d); }} onFiles={reloadFiles} />}
            {r.status === 'closed' && <p className="small muted" style={{ margin: 0 }}>This request is closed, so nothing more is written here. If something new comes up, raise a new request.</p>}
          </section>

          <FilesSection companyId={companyId} on={{ on: 'ticket', id: requestId }} list={files} loadError={filesError} onChange={reloadFiles} here="this request" />
        </div>

        <aside className="desk-side">
          {moves.length > 0 && (
            <section className="card stack" aria-label="Next step">
              <h2 className="heading" style={{ fontSize: 16 }}>Next step</h2>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                {moves.map((s: RequestStatus) => (
                  <button key={s} className="btn btn-sm" onClick={() => (s === 'closed' ? setAsking({ kind: 'close' }) : void post('/status', { status: s }))}>{moveWords(r.status, s)}</button>
                ))}
                <button className="btn btn-sm btn-ghost" onClick={() => setMerging((x) => !x)} aria-expanded={merging}>Merge</button>
              </div>
              {merging && <MergeForm companyId={companyId} request={r} onCancel={() => setMerging(false)} onMerge={async (into) => { if (await post('/merge', { into })) setMerging(false); }} />}
            </section>
          )}
          <section className="card stack" aria-label="About this request">
            {r.timing && <p className={r.timing.late ? 'desk-late' : undefined} style={{ margin: 0, fontWeight: 600 }} title={r.timing.dueAt ? `By ${when(r.timing.dueAt)}` : undefined}>{timingWords(r.timing)}{r.timing.dueAt && !r.timing.late && <span className="small muted" style={{ display: 'block', fontWeight: 400 }}>By {when(r.timing.dueAt)}</span>}</p>}
            {can.edit ? (
              <label className="field"><span className="label">Assigned to</span>
                <select className="select" value={r.assignee?.id ?? ''} onChange={(e) => void post('/assign', { assigneeId: e.target.value || null })}>
                  <option value="">Nobody yet</option>
                  {r.assignee && !people?.people.some((p) => p.id === r.assignee!.id) && <option value={r.assignee.id}>{r.assignee.name}</option>}
                  {people?.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            ) : null}
            <dl className="desk-facts">
              {!can.edit && <div><dt>Assigned to</dt><dd>{r.assignee?.name ?? 'Nobody yet'}</dd></div>}
              <div><dt>Client</dt><dd>{r.client ? (can.openClient ? <Link href={`/c/${companyId}/clients/${r.client.id}`}>{r.client.name}</Link> : r.client.name) : 'No client'}</dd></div>
              {r.contact && (
                <div><dt>Who asked</dt>
                  <dd>
                    {r.contact.name}{r.contact.jobTitle ? `, ${r.contact.jobTitle}` : ''}
                    {r.contact.email && <span className="small muted" style={{ display: 'block' }}>{r.contact.email}</span>}
                    {r.contact.phone && <span className="small muted" style={{ display: 'block' }}>{r.contact.phone}</span>}
                  </dd>
                </div>
              )}
              {r.plan && (
                <div><dt>Support plan</dt>
                  <dd>
                    Covered by {r.plan.name}{r.plan.invoiceRepeats ? ` (invoice repeats ${r.plan.invoiceRepeats})` : ''}
                    {r.plan.owesLate && <span className="note note-warning" role="note" style={{ marginTop: 8 }}>This client has an invoice more than 30 days late. Help them as usual, and let whoever looks after their account know.</span>}
                  </dd>
                </div>
              )}
              <div><dt>Priority</dt><dd>{PRIORITY_WORDS[r.priority]}</dd></div>
              {r.category && <div><dt>Category</dt><dd>{r.category}</dd></div>}
              {r.group && <div><dt>Group</dt><dd>{r.group}</dd></div>}
              <div><dt>First reply</dt><dd>{r.firstRespondedAt ? when(r.firstRespondedAt) : 'Not yet'}{r.missed.firstReply && r.firstRespondedAt && <span className="desk-late small" style={{ display: 'block' }}>Past its target</span>}</dd></div>
              {r.resolvedAt && <div><dt>Resolved</dt><dd>{when(r.resolvedAt)}</dd></div>}
              {r.closedAt && <div><dt>Closed</dt><dd>{when(r.closedAt)}</dd></div>}
              {rating && (
                <div><dt>How the client says it went</dt>
                  <dd>
                    {rating.given ? `${SCORE_WORDS[rating.given.score]} (${rating.given.score} of 5), ${when(rating.given.at)}` : askedWords(rating, when, Date.now())}
                    {rating.given && rating.to && <span className="small muted" style={{ display: 'block' }}>Asked at {rating.to}</span>}
                    {rating.given?.comment && <PlainText text={rating.given.comment} />}
                  </dd>
                </div>
              )}
            </dl>
          </section>
          <RequestTimeCard companyId={companyId} path={path} time={data.time} onSaved={setData} />
          <section className="card stack" aria-labelledby="hist-h">
            <h2 id="hist-h" className="heading" style={{ fontSize: 16 }}>What has happened</h2>
            <ol className="desk-events">
              {/* The second step of an escalation is the miss, which has a line of its own. */}
              {events.filter((e) => e.kind !== 'escalation' || e.to === '1').reverse().map((e, i) => <li key={events.length - i}><span><b>{e.kind === 'target_missed' || e.kind === 'escalation' ? 'Axyon' : e.kind === 'rated' ? 'The client' : e.by ?? 'Axyon'}</b> {eventWords(e)}</span><span className="small muted">{when(e.at)}</span></li>)}
            </ol>
          </section>
        </aside>
      </div>

      {asking?.kind === 'close' && (
        <ConfirmDialog title={`Close ${r.number}?`} body="A closed request can’t be reopened, and takes no more messages or files. If the client may still answer, resolve it instead." confirm="Close request"
          onCancel={() => setAsking(null)} onConfirm={async () => { await post('/status', { status: 'closed' }); setAsking(null); }} />
      )}
      {asking?.kind === 'remove' && (
        <ConfirmDialog danger title="Remove this message?" body="Its words and files go from the conversation for everyone. An email that has already gone can’t be called back. That it was here, who wrote it and who removed it stay." confirm="Remove"
          onCancel={() => setAsking(null)} onConfirm={async () => { if (await post(`/messages/${asking.message.id}/remove`, {})) reloadFiles(); setAsking(null); }} />
      )}
      {viewing && <FileViewer companyId={companyId} files={viewing.files} index={viewing.index} onIndex={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />}
    </main>
  );
}

/**
 * Write a reply or a staff note. The two look different and the button says which is being sent. Files
 * wait here and go up once the message is saved, because they belong to it.
 */
function Composer({ companyId, requestId, path, emails, onSent, onFiles }: { companyId: string; requestId: string; path: string; /** Who a reply is emailed to. */ emails: string | null; onSent: (d: RequestDetail) => void; onFiles: () => void }) {
  const [kind, setKind] = useState<'reply' | 'note'>('reply');
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<{ key: number; file: File; pasted: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const seq = useRef(0);
  const add = (files: File[], pasted = false) => {
    if (picked.length + files.length > MAX_PER_POST) setProblem(`A message can carry up to ${MAX_PER_POST} files.`);
    setPicked((cur) => [...cur, ...files.map((file) => ({ key: ++seq.current, file, pasted }))].slice(0, MAX_PER_POST));
  };

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim()) return setProblem('Write something first.');
    const gap = kind === 'reply' ? unfilled(text) : null;
    if (gap) return setProblem(`Axyon had nothing to put in for ${gap}. Write it yourself or take it out.`);
    setBusy(true);
    setProblem(null);
    setSaved(null);
    try {
      const sent = await api<RequestDetail & { messageId: string; mail: 'queued' | 'held' | 'failed' | null }>(`${path}/messages`, { method: 'POST', body: { kind, body: text } });
      onSent(sent);
      if (kind === 'reply') setSaved(mailWords(sent.mail, emails));
      setText('');
      const failed: string[] = [];
      for (const p of picked) {
        try {
          await uploadFile(companyId, { on: 'ticket_message', id: sent.messageId }, await prepareFile(p.file, p.pasted), () => undefined).done;
        } catch (err) {
          failed.push(`${p.file.name}: ${problemText(err)}`);
        }
      }
      if (picked.length) onFiles();
      setPicked([]);
      if (failed.length) setProblem(`The message is saved, but not every file went with it. ${failed.join(' ')}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The message could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="desk-composer" data-kind={kind} onSubmit={send}>
      <div className="desk-composer-foot">
        <div className="segmented" role="group" aria-label="What are you writing?" style={{ justifySelf: 'start' }}>
          <button type="button" aria-pressed={kind === 'reply'} onClick={() => setKind('reply')}>Reply</button>
          <button type="button" aria-pressed={kind === 'note'} onClick={() => setKind('note')}><Lock size={12} aria-hidden /> Staff note</button>
        </div>
        {kind === 'reply' && <SavedReplyPicker companyId={companyId} requestId={requestId} onProblem={setProblem} onText={(t) => setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${t}` : t))} />}
      </div>
      <AttachZone onFiles={add} label="Drop files to add them to your message">
        <textarea className="input textarea" rows={4} maxLength={10000} value={text} onChange={(e) => setText(e.target.value)}
          aria-label={kind === 'reply' ? 'Reply to the client' : 'Staff note'} placeholder={kind === 'reply' ? 'Write what the client should know' : 'Only staff see this'} />
      </AttachZone>
      {picked.length > 0 && (
        <ul className="desk-picked" aria-label="Files to add">
          {picked.map((p) => <li key={p.key}>{p.pasted ? 'Pasted picture' : p.file.name}<button type="button" disabled={busy} aria-label={`Take out ${p.file.name}`} onClick={() => setPicked((cur) => cur.filter((x) => x.key !== p.key))}><X size={13} aria-hidden /></button></li>)}
        </ul>
      )}
      <ErrorNote message={problem} />
      {saved && <p className="small" role="status" style={{ margin: 0 }}>{saved}</p>}
      <div className="desk-composer-foot">
        <span className="small muted">{kind === 'reply' ? emails ? `Emailed to ${emails} if your company’s email is on. Files stay here.` : 'This request names nobody with an email address, so tell the client yourself.' : 'Clients never see staff notes.'}</span>
        <div className="row" style={{ gap: 8 }}>
          <AttachButton onFiles={(f) => add(f)} compact disabled={busy} />
          <button className="btn btn-primary btn-sm" disabled={busy}>{busy ? 'Saving…' : kind === 'reply' ? 'Save reply' : 'Save staff note'}</button>
        </div>
      </div>
    </form>
  );
}

function EditRequest({ companyId, request: r, onSave, onCancel }: { companyId: string; request: RequestDetail['request']; onSave: (body: object) => Promise<void>; onCancel: () => void }) {
  const before: RequestForm = { subject: r.subject, clientId: r.client?.id ?? '', contactId: r.contact?.id ?? '', priority: r.priority, group: r.group ?? '', category: r.category ?? '' };
  const [form, setForm] = useState(before);
  // Only what was changed is sent, so two people changing different things don't undo each other.
  const changed = () => Object.fromEntries((Object.keys(form) as (keyof RequestForm)[]).filter((k) => form[k] !== before[k]).map((k) => [k, form[k] || null]));
  return (
    <form className="card stack" aria-label="Change this request" onSubmit={(e) => { e.preventDefault(); void onSave(changed()); }}>
      <RequestFields companyId={companyId} form={form} onChange={setForm} autoFocus />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary">Save changes</button>
      </div>
    </form>
  );
}

/** Choose the request that covers this one: open ones from the same client. */
function MergeForm({ companyId, request: r, onMerge, onCancel }: { companyId: string; request: RequestDetail['request']; onMerge: (into: string) => Promise<void>; onCancel: () => void }) {
  const { data } = useApi<RequestList>(`/v1/companies/${companyId}/desk/requests`);
  const [into, setInto] = useState('');
  const others = data?.requests.filter((x) => x.id !== r.id && (!r.client || x.client?.id === r.client.id)) ?? [];
  if (data && others.length === 0) return <p className="small muted" style={{ margin: 0 }}>There is no other open request {r.client ? 'from this client' : ''} to merge it into.</p>;
  return (
    <form className="stack" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); void onMerge(into); }}>
      <label className="field"><span className="label">Merge into</span>
        <select className="select" required value={into} onChange={(e) => setInto(e.target.value)}>
          <option value="">Choose a request</option>
          {others.map((x) => <option key={x.id} value={x.id}>{x.number} · {x.subject}</option>)}
        </select>
        <span className="hint">This one closes for good and points to the other. Both keep their own messages.</span>
      </label>
      <div className="row" style={{ gap: 8 }}><button className="btn btn-sm btn-primary">Merge</button><button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
