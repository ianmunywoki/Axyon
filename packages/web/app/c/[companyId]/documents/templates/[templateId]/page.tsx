'use client';

import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Check, FilePen, Plus, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import '@/app/documents.css';
import '@/app/templates.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { TemplateState } from '@/components/TemplateState';
import { api, ApiError } from '@/lib/api';
import { formatWhen } from '@/lib/attachments';
import { guardBack, holdPage } from '@/lib/leaveGuard';
import { formatDate, todayIso } from '@/lib/money';
import { AREA_WORDS, type Block, BLOCK_WORDS, emptyBlock, type Field, fromWords, insertField, KIND_WORDS, moveBlock, NOT_REVIEWED, type TemplateDetail, withExamples } from '@/lib/templates';
import { useApi } from '@/lib/useApi';

const LEAVE = 'Leave without saving? Your changes to this template will be lost.';
type Keyed = { key: number; block: Block };
let keys = 0;
const keyed = (blocks: Block[]): Keyed[] => blocks.map((block) => ({ key: ++keys, block }));

/** One template: its parts, to read or to write; its versions; and, for a contract or an NDA, whether an advocate has read it. */
export default function TemplatePage() {
  const { companyId, templateId } = useParams<{ companyId: string; templateId: string }>();
  const url = `/v1/companies/${companyId}/doc-templates/${templateId}`;
  const { can } = useCompany();
  const [version, setVersion] = useState<number | null>(null);
  const { data, error, setData } = useApi<TemplateDetail>(version ? `${url}?version=${version}` : url);
  const { data: catalogue } = useApi<{ fields: Field[] }>(`/v1/companies/${companyId}/doc-templates/fields`);
  const [draft, setDraft] = useState<{ name: string; parts: Keyed[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const base = `/c/${companyId}/documents`;
  const fields = catalogue?.fields ?? [];
  const old = data ? data.version !== data.newest : false;

  // Unsaved writing: ask before anything loses it.
  const dirty = draft !== null;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const onLink = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!(link instanceof HTMLAnchorElement) || link.target === '_blank' || window.confirm(LEAVE)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', onLink, true);
    const release = holdPage(LEAVE);
    const releaseBack = guardBack(LEAVE, () => window.removeEventListener('beforeunload', warn));
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', onLink, true);
      release();
      releaseBack();
    };
  }, [dirty]);

  if (error && !data) return <main className="page page-narrow"><BackLink fallback={{ href: `${base}/templates`, label: 'Templates' }} /><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;

  const canEdit = data.canEdit && !data.archived && !old;
  const now = draft ?? { name: data.name, parts: data.blocks.map((block, i) => ({ key: -1 - i, block })) };
  const gaps = now.parts.filter((x) => x.block.type === 'gap').length;
  const change = (parts: Keyed[]) => { setDone(null); setDraft({ name: now.name, parts }); };
  const setBlock = (i: number, block: Block) => change(now.parts.map((x, n) => (n === i ? { ...x, block } : x)));

  async function send(work: () => Promise<TemplateDetail>, said: string) {
    setBusy(true);
    setProblem(null);
    setDone(null);
    try {
      setData(await work());
      setDraft(null);
      setVersion(null);
      setDone(said);
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That couldn’t be saved.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  const save = () => send(() => api<TemplateDetail>(url, { method: 'PUT', body: { name: now.name, blocks: now.parts.map((x) => x.block), from: data.version } }), 'Saved.');

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 8 }}>
        <BackLink fallback={{ href: `${base}/templates`, label: 'Templates' }} name={data.name} />
        <div className="row-between">
          <h1 className="title" style={{ overflowWrap: 'anywhere' }}>{data.name}</h1>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {data.canEdit && !draft && !old && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void send(() => api<TemplateDetail>(`${url}/${data.archived ? 'restore' : 'archive'}`, { method: 'POST' }), data.archived ? 'Back in use.' : 'Put away. Documents already made from it are not touched.')}>
                {data.archived ? <><ArchiveRestore size={16} aria-hidden /> Bring back</> : <><Archive size={16} aria-hidden /> Put away</>}
              </button>
            )}
            {can('documents:create') && !draft && !old && !data.archived && data.gaps === 0 && data.cannotSee.length === 0 && <Link className="btn btn-primary" href={`${base}/new?template=${data.id}`}><FilePen size={16} aria-hidden /> Make a document</Link>}
          </div>
        </div>
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <TemplateState template={data} />
          <span className="small muted">{KIND_WORDS[data.kind]} · version {data.version} · {data.savedBy}, {formatWhen(data.savedAt)} · filled from {fromWords(data.from).toLowerCase()}</span>
        </div>
      </div>
      <ErrorNote message={problem ?? error} />
      {done && <div className="alert alert-success" role="status"><Check size={16} aria-hidden /><span>{done}</span></div>}
      {old && <p className="note note-info" role="status" style={{ margin: 0 }}><span>This is version {data.version}, kept as it was. <button type="button" className="link-btn" style={{ padding: 0 }} onClick={() => setVersion(null)}>Show the newest, version {data.newest}</button></span></p>}
      {gaps > 0 && !old && <p className="note note-warning" style={{ margin: 0 }}>Nobody can make a document from this yet: {gaps === 1 ? 'one part is' : `${gaps} parts are`} still to write.{canEdit ? ' Press “Write it here” on each, or take it out.' : ''}</p>}
      {data.review === null && !old && (
        <div className="note note-warning" style={{ margin: 0, justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span style={{ flex: '1 1 320px' }}><b>{NOT_REVIEWED}.</b> Have one read this version before anyone signs it. The mark is for your team: it never prints on the document.</span>
          {data.canReview && data.gaps === 0 && !draft && !data.archived && <button type="button" className="btn btn-sm" onClick={() => setReviewing(true)}>An advocate has read it</button>}
        </div>
      )}

      {canEdit && (
        <label className="field" style={{ maxWidth: 460 }}><span className="label">Name</span>
          <input className="input" maxLength={120} value={now.name} onChange={(e) => { setDone(null); setDraft({ name: e.target.value, parts: now.parts }); }} />
        </label>
      )}

      <section className="card" style={{ padding: 0 }} aria-label="What the document says">
        <ol className="tpl-sheet">
          {now.parts.map(({ key, block }, i) => (
            <li key={key} className="tpl-block" data-type={block.type}>
              <span className="kind">{BLOCK_WORDS[block.type]}{block.type === 'signature' && !canEdit ? `, ${block.party === 'company' ? 'yours' : 'the client’s'}` : ''}</span>
              <div className="body">{canEdit ? <BlockEditor block={block} fields={fields} onChange={(b) => setBlock(i, b)} n={i + 1} /> : <BlockText block={block} fields={fields} />}</div>
              {canEdit ? (
                <span className="tpl-tools">
                  <button type="button" className="btn btn-sm btn-ghost btn-icon" disabled={i === 0} onClick={() => change(moveBlock(now.parts, i, i - 1))} aria-label={`Move part ${i + 1} up`} title="Move up"><ArrowUp size={15} aria-hidden /></button>
                  <button type="button" className="btn btn-sm btn-ghost btn-icon" disabled={i === now.parts.length - 1} onClick={() => change(moveBlock(now.parts, i, i + 1))} aria-label={`Move part ${i + 1} down`} title="Move down"><ArrowDown size={15} aria-hidden /></button>
                  <button type="button" className="btn btn-sm btn-ghost btn-icon" disabled={now.parts.length === 1} onClick={() => change(now.parts.filter((_, n) => n !== i))} aria-label={`Take out part ${i + 1}`} title="Take out"><Trash2 size={15} aria-hidden /></button>
                </span>
              ) : <span />}
            </li>
          ))}
        </ol>
        {canEdit && (
          <div className="tpl-add" role="group" aria-label="Add a part at the end">
            {(['heading', 'paragraph', 'list', 'ask', 'quote_lines', 'signature', 'page_break'] as const).filter((t) => t !== 'quote_lines' || !now.parts.some((x) => x.block.type === t)).map((t) => (
              <button key={t} type="button" className="btn btn-sm" onClick={() => change([...now.parts, ...keyed([emptyBlock(t)])])}><Plus size={14} aria-hidden /> {BLOCK_WORDS[t]}</button>
            ))}
          </div>
        )}
      </section>
      {canEdit && <p className="small muted" style={{ margin: 0 }}>“Ask each time” is a question for whoever makes the document: what they write goes in its place. Changing the text makes a new version. Documents already made stay as they are.{data.review === undefined ? ' Only contracts and NDAs carry the advocate’s mark: if this sets terms for someone to sign, start it as one of those.' : ' What comes from a record is underlined on the document, so nobody takes it for a term.'}</p>}

      {data.versions.length > 1 && !draft && (
        <section className="card stack" style={{ gap: 6 }} aria-labelledby="v-t">
          <h2 id="v-t" className="heading" style={{ fontSize: 15 }}>Versions</h2>
          <ul className="detail-list">
            {data.versions.map((v) => (
              <li key={v.version}>
                <span className="what"><button type="button" className="link-btn" onClick={() => { setDone(null); setVersion(v.version === data.newest ? null : v.version); }}>Version {v.version}</button><span className="small muted">{v.savedBy}{v.review ? ` · read by ${v.review.advocate}, ${formatDate(v.review.on)}` : v.review === null ? ` · ${NOT_REVIEWED.toLowerCase()}` : ''}</span></span>
                <span className="when">{formatWhen(v.savedAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {draft && (
        <div className="tpl-save" role="region" aria-label="Unsaved changes">
          <span>{data.review ? 'Not saved yet. A new version has to be read by an advocate again.' : 'Not saved yet.'}</span>
          <span className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" disabled={busy} onClick={() => { if (window.confirm('Undo every change since the last save?')) { setDraft(null); setProblem(null); } }}>Undo changes</button>
            <button type="button" className="btn btn-primary" disabled={busy || !now.name.trim()} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
          </span>
        </div>
      )}
      {reviewing && <ReviewDialog onClose={() => setReviewing(false)} onSave={(advocate, on) => send(() => api<TemplateDetail>(`${url}/review`, { method: 'POST', body: { version: data.version, advocate, on } }), `Marked as read by ${advocate}.`)} />}
    </main>
  );
}

/** A part as it stands, its fields shown by name. */
function BlockText({ block: b, fields }: { block: Block; fields: Field[] }) {
  const show = (text: string) => text.split(/(\{\{[a-z_.]+\}\})/).map((part, i) => {
    const key = /^\{\{([a-z_.]+)\}\}$/.exec(part)?.[1];
    return key ? <span key={i} className="tpl-field">{fields.find((f) => f.key === key)?.label ?? key}</span> : part;
  });
  switch (b.type) {
    case 'heading': return <p className="said as-heading" data-level={b.level}>{show(b.text)}</p>;
    case 'list': return <p className="said">{b.items.map((x, i) => <span key={i}>{b.ordered ? `${i + 1}. ` : '• '}{show(x)}{'\n'}</span>)}</p>;
    case 'paragraph': return <p className="said">{show(b.text)}</p>;
    case 'quote_lines': return <p className="said muted">Each line of the quote with its price, then the subtotal, VAT and total.</p>;
    case 'signature': return <p className="said muted">Signed for {b.party === 'company' ? 'your company' : 'the client'}: signature, name, position and date.</p>;
    case 'page_break': return <p className="said muted">What follows starts on a new page.</p>;
    default: return <p className="said">{b.text}</p>;
  }
}

function BlockEditor({ block: b, fields, onChange, n }: { block: Block; fields: Field[]; onChange: (b: Block) => void; n: number }) {
  switch (b.type) {
    case 'heading':
      return (
        <TextWithFields value={b.text} fields={fields} label={`Heading, part ${n}`} className={'as-heading'} level={b.level} single onChange={(text) => onChange({ ...b, text })}>
          <select className="select select-sm" aria-label="Size of the heading" value={b.level} onChange={(e) => onChange({ ...b, level: e.target.value === '2' ? 2 : 1 })}><option value={1}>Main heading</option><option value={2}>Smaller heading</option></select>
        </TextWithFields>
      );
    case 'paragraph': return <TextWithFields value={b.text} fields={fields} label={`Text, part ${n}`} onChange={(text) => onChange({ ...b, text })} />;
    case 'list':
      return (
        <div className="tpl-list">
          {b.items.map((item, i) => (
            <div className="line" key={i}>
              <input className="input" value={item} aria-label={`Line ${i + 1} of the list, part ${n}`} maxLength={2000} onChange={(e) => onChange({ ...b, items: b.items.map((x, k) => (k === i ? e.target.value : x)) })} />
              <button type="button" className="btn btn-sm btn-ghost btn-icon" disabled={b.items.length === 1} onClick={() => onChange({ ...b, items: b.items.filter((_, k) => k !== i) })} aria-label={`Take out line ${i + 1}`}><X size={14} aria-hidden /></button>
            </div>
          ))}
          <div className="under">
            <button type="button" className="btn btn-sm" style={{ width: 'auto', padding: '0 12px' }} disabled={b.items.length >= 60} onClick={() => onChange({ ...b, items: [...b.items, ''] })}><Plus size={14} aria-hidden /> Line</button>
            <select className="select select-sm" aria-label="Kind of list" value={b.ordered ? 'n' : 'b'} onChange={(e) => onChange({ ...b, ordered: e.target.value === 'n' })}><option value="b">With dots</option><option value="n">Numbered</option></select>
            <FieldPicker fields={fields} words="Add a field as a line…" onPick={(key) => onChange({ ...b, items: b.items.at(-1) ? [...b.items, `{{${key}}}`] : [...b.items.slice(0, -1), `{{${key}}}`] })} />
          </div>
        </div>
      );
    case 'signature':
      return (
        <div className="under"><select className="select" style={{ maxWidth: 260 }} aria-label={`Who signs, part ${n}`} value={b.party} onChange={(e) => onChange({ ...b, party: e.target.value === 'client' ? 'client' : 'company' })}><option value="company">Your company</option><option value="client">The client</option></select></div>
      );
    case 'ask': case 'gap':
      return (
        <>
          <textarea className="input textarea" rows={rowsOf(b.text)} maxLength={500} value={b.text} aria-label={`${BLOCK_WORDS[b.type]}, part ${n}`} placeholder="What should they write here?" onChange={(e) => onChange({ ...b, text: e.target.value })} />
          <div className="under">
            {b.type === 'gap' && <button type="button" className="btn btn-sm" onClick={() => onChange({ type: 'paragraph', text: '' })}>Write it here</button>}
            {b.type === 'gap' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => onChange({ type: 'ask', text: b.text })}>Ask each time instead</button>}
          </div>
        </>
      );
    default: return <BlockText block={b} fields={fields} />;
  }
}

const rowsOf = (text: string, wide = 78) => Math.min(24, Math.max(1, text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / wide)), 0)));

/** Text with a choice of fields that go in where the cursor is, and how it will read. */
function TextWithFields({ value, fields, label, onChange, className = '', level, single, children }: { value: string; fields: Field[]; label: string; onChange: (text: string) => void; className?: string; level?: number; single?: boolean; children?: React.ReactNode }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  // As tall as what is in it, at any width.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => { el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; };
    fit();
    const ro = new ResizeObserver(fit);
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [value]);
  useEffect(() => {
    if (cursor === null) return;
    box.current?.focus();
    box.current?.setSelectionRange(cursor, cursor);
    setCursor(null);
  }, [cursor]);
  const reads = withExamples(value, fields);
  return (
    <>
      <textarea ref={box} className={`input textarea ${className}`} data-level={level} rows={1} value={value} aria-label={label} maxLength={single ? 200 : 8000}
        onKeyDown={(e) => { if (single && e.key === 'Enter') e.preventDefault(); }} onChange={(e) => onChange(e.target.value)} />
      <div className="under">
        <FieldPicker fields={fields} words="Put in a field…" onPick={(key) => {
          const el = box.current;
          const next = insertField(value, el?.selectionStart ?? value.length, el?.selectionEnd ?? value.length, key);
          onChange(next.text);
          setCursor(next.at);
        }} />
        {children}
      </div>
      {reads !== value && <p className="reads">Reads like: {reads}</p>}
    </>
  );
}

function FieldPicker({ fields, words, onPick }: { fields: Field[]; words: string; onPick: (key: string) => void }) {
  return (
    <select className="select select-sm" value="" aria-label={words.replace('…', '')} onChange={(e) => { if (e.target.value) onPick(e.target.value); }}>
      <option value="">{words}</option>
      {Object.entries(AREA_WORDS).map(([area, name]) => (
        <optgroup key={area} label={name}>{fields.filter((f) => f.area === area && f.example).map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</optgroup>
      ))}
    </select>
  );
}

function ReviewDialog({ onClose, onSave }: { onClose: () => void; onSave: (advocate: string, on: string) => Promise<boolean> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [advocate, setAdvocate] = useState('');
  const [on, setOn] = useState(todayIso());
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="rv-t" onClose={onClose}>
      <form className="dialog-body" onSubmit={async (e) => { e.preventDefault(); setBusy(true); await onSave(advocate, on); ref.current?.close(); }}>
        <h2 className="heading" id="rv-t">An advocate has read this version</h2>
        <p style={{ fontSize: 14, color: 'var(--ink-soft)', margin: 0 }}>Say who, and when. It stays on record in your name and can’t be changed. It is for this version alone: a new one has to be read again.</p>
        <label className="field"><span className="label">The advocate’s name</span><input className="input" required maxLength={120} value={advocate} onChange={(e) => setAdvocate(e.target.value)} /></label>
        <label className="field"><span className="label">The day they read it</span><input className="input" type="date" required max={todayIso()} value={on} onChange={(e) => setOn(e.target.value)} /></label>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !advocate.trim()}>{busy ? 'Saving…' : 'Mark as read'}</button>
        </div>
      </form>
    </dialog>
  );
}
