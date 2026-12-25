'use client';

import { MessageSquareQuote, Plus } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-knowledge.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DeskTabs } from '@/components/DeskTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { insertAt, PLACEHOLDER_WORDS, type SavedReply, type SavedReplyList } from '@/lib/article';
import { useApi } from '@/lib/useApi';

/** Replies people keep to use again: their own, and the ones shared with everyone who answers requests. */
export default function SavedRepliesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const path = `/v1/companies/${companyId}/desk/canned`;
  const { data, error, reload } = useApi<SavedReplyList>(path);
  /** The one being changed, or 'new'. */
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SavedReply | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  if (error && !data) return <main className="page page-narrow"><DeskTabs companyId={companyId} /><h1 className="title">Saved replies</h1><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const save = async (id: string | null, form: ReplyForm) => {
    await api(id ? `${path}/${id}` : path, { method: id ? 'PUT' : 'POST', body: form });
    setEditing(null);
    reload();
  };
  const groups = [
    { key: 'shared', title: 'Shared', hint: 'Everyone who answers requests can use these.', replies: data.replies.filter((r) => r.shared) },
    { key: 'mine', title: 'Only you', hint: 'Nobody else sees these.', replies: data.replies.filter((r) => !r.shared) },
  ].filter((g) => g.replies.length > 0);

  return (
    <main className="page page-narrow">
      <DeskTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Saved replies</h1>
        {data.can.create && editing !== 'new' && <button className="btn btn-primary" onClick={() => setEditing('new')}><Plus size={18} aria-hidden /> New saved reply</button>}
      </div>
      <p className="lead">Words you use often. Pick one while answering a request, change what you like, then send it.</p>
      <ErrorNote message={problem} />
      {editing === 'new' && <ReplyEditor share={data.can.share} placeholders={data.placeholders} onSave={(f) => save(null, f)} onCancel={() => setEditing(null)} />}

      {data.replies.length === 0 && editing !== 'new' && (
        <div className="card empty">
          <MessageSquareQuote size={24} aria-hidden className="muted" />
          <p className="heading">No saved replies yet</p>
          <p className="muted">Save the answer you type most, and Axyon fills in the client’s name for you.</p>
        </div>
      )}
      {groups.map((g) => (
        <section key={g.key} className="stack" aria-labelledby={`g-${g.key}`}>
          <div><h2 id={`g-${g.key}`} className="heading">{g.title}</h2><p className="small muted" style={{ margin: 0 }}>{g.hint}</p></div>
          <ul className="reply-list">
            {g.replies.map((r) => (
              <li key={r.id}>
                {editing === r.id ? (
                  <ReplyEditor initial={r} share={data.can.share} placeholders={data.placeholders} onSave={(f) => save(r.id, f)} onCancel={() => setEditing(null)} />
                ) : (
                  <div className="card reply-item">
                    <div className="reply-head">
                      <span className="reply-name">{r.title}</span>
                      {r.shared && !r.mine && <span className="small muted">by {r.by}</span>}
                      {r.canChange && (
                        <span className="actions">
                          <button type="button" className="link-btn" onClick={() => { setProblem(null); setEditing(r.id); }}>Edit<span className="sr-only"> {r.title}</span></button>
                          <button type="button" className="link-btn" onClick={() => setRemoving(r)}>Remove<span className="sr-only"> {r.title}</span></button>
                        </span>
                      )}
                    </div>
                    <ReplyBody text={r.body} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {removing && (
        <ConfirmDialog danger title={`Remove “${removing.title}”?`} confirm="Remove" onCancel={() => setRemoving(null)}
          body={removing.shared ? 'Nobody will be able to use it any more. Replies already sent stay as they are.' : 'You won’t be able to use it any more. Replies already sent stay as they are.'}
          onConfirm={async () => {
            setProblem(null);
            try {
              await api(`${path}/${removing.id}/archive`, { method: 'POST', body: {} });
              reload();
            } catch (err) {
              setProblem(err instanceof ApiError ? err.message : 'The reply could not be removed.');
            }
            setRemoving(null);
          }} />
      )}
    </main>
  );
}

/** The text as it is kept, with the names Axyon fills in shown by what they are. */
function ReplyBody({ text }: { text: string }) {
  return (
    <p className="reply-body">
      {text.split(/\{\{(client\.name|ticket\.number|my\.name)\}\}/).map((piece, i) => (i % 2 ? <mark key={i}>{PLACEHOLDER_WORDS[piece]}</mark> : <span key={i}>{piece}</span>))}
    </p>
  );
}

interface ReplyForm { title: string; body: string; shared: boolean }
function ReplyEditor({ initial, share, placeholders, onSave, onCancel }: { initial?: SavedReply; share: boolean; placeholders: string[]; onSave: (f: ReplyForm) => Promise<void>; onCancel: () => void }) {
  const [form, setForm] = useState<ReplyForm>({ title: initial?.title ?? '', body: initial?.body ?? '', shared: initial?.shared ?? false });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const cursor = useRef<number | null>(null);
  useEffect(() => {
    if (cursor.current === null || !box.current) return;
    box.current.focus();
    box.current.setSelectionRange(cursor.current, cursor.current);
    cursor.current = null;
  }, [form.body]);

  function fill(name: string) {
    const el = box.current!;
    const next = insertAt(form.body, el.selectionStart, el.selectionEnd, `{{${name}}}`);
    cursor.current = next.at;
    setForm({ ...form, body: next.text });
  }
  return (
    <form className="card stack" aria-label={initial ? 'Change this saved reply' : 'New saved reply'}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setProblem(null);
        try {
          await onSave(form);
        } catch (err) {
          setProblem(err instanceof ApiError ? err.message : 'The reply could not be saved.');
          setBusy(false);
        }
      }}>
      <label className="field"><span className="label">Name</span>
        <input className="input" required autoFocus maxLength={120} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="We have your request" />
        <span className="hint">For you to find it by. The client never sees it.</span>
      </label>
      <label className="field"><span className="label">What it says</span>
        <textarea ref={box} className="input textarea" required rows={7} maxLength={5000} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
      </label>
      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="small muted">Put in:</span>
        {placeholders.map((p) => <button key={p} type="button" className="btn btn-sm" onClick={() => fill(p)}>{PLACEHOLDER_WORDS[p] ?? p}</button>)}
      </div>
      {share && (
        <label className="check">
          <input type="checkbox" checked={form.shared} disabled={initial?.shared} onChange={(e) => setForm({ ...form, shared: e.target.checked })} />
          <span>Share it with everyone who answers requests<span className="small muted" style={{ display: 'block' }}>Once shared, it stays shared.</span></span>
        </label>
      )}
      <ErrorNote message={problem} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}
