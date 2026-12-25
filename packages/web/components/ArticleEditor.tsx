'use client';

import { Bold, Heading2, Link2, List, ListOrdered } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import '@/app/desk-knowledge.css';
import { ArticleText } from '@/components/ArticleText';
import { ErrorNote } from '@/components/ErrorNote';
import { ApiError } from '@/lib/api';
import { applyMark, ARTICLE_MAX, type Mark } from '@/lib/article';
import { holdPage } from '@/lib/leaveGuard';

export interface ArticleForm { title: string; category: string; body: string }

const MARKS: { mark: Mark; label: string; icon: typeof Bold }[] = [
  { mark: 'heading', label: 'Heading', icon: Heading2 },
  { mark: 'bold', label: 'Bold', icon: Bold },
  { mark: 'list', label: 'List', icon: List },
  { mark: 'steps', label: 'Steps', icon: ListOrdered },
  { mark: 'link', label: 'Link', icon: Link2 },
];

/** Write an article: its title, category and text, with buttons for the few marks there are, and how it will read. */
export function ArticleEditor({ initial, categories, children, submit, onSave, onCancel }: {
  initial: ArticleForm;
  /** Categories already used, offered as the person types. */
  categories: string[];
  children?: React.ReactNode;
  submit: string;
  /** Saves it; a thrown error is shown here and the words stay. */
  onSave: (form: ArticleForm) => Promise<void>;
  onCancel?: () => void;
}) {
  const [form, setForm] = useState(initial);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const select = useRef<[number, number] | null>(null);
  const id = useId();
  const dirty = form.title !== initial.title || form.category !== initial.category || form.body !== initial.body;

  // Leaving with words not saved asks first.
  useEffect(() => {
    if (!dirty) return;
    const release = holdPage('Leave without saving what you wrote?');
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => {
      release();
      window.removeEventListener('beforeunload', ask);
    };
  }, [dirty]);
  // After a button: back to the text, with what comes next selected.
  useEffect(() => {
    if (!select.current || !box.current) return;
    box.current.focus();
    box.current.setSelectionRange(...select.current);
    select.current = null;
  }, [form.body]);

  function put(mark: Mark) {
    const el = box.current;
    if (!el) return;
    const next = applyMark(form.body, el.selectionStart, el.selectionEnd, mark);
    if (next.text.length > ARTICLE_MAX) return;
    select.current = [next.start, next.end];
    setForm({ ...form, body: next.text });
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form.body.trim()) return setProblem('Write the article first.');
    setBusy(true);
    setProblem(null);
    try {
      await onSave(form);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The article could not be saved. Your words are still here.');
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={save}>
      <div className="article-two">
        <label className="field"><span className="label">Title</span>
          <input className="input" required maxLength={200} autoFocus value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Set up email on a phone" />
        </label>
        <label className="field"><span className="label">Category</span>
          <input className="input" maxLength={60} list={`${id}-cat`} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="Email" />
          <datalist id={`${id}-cat`}>{categories.map((c) => <option key={c} value={c} />)}</datalist>
        </label>
      </div>
      {children}
      <div className="article-editor">
        <div className="article-bar">
          <div className="segmented" role="group" aria-label="Write or read it">
            <button type="button" aria-pressed={!reading} onClick={() => setReading(false)}>Write</button>
            <button type="button" aria-pressed={reading} onClick={() => setReading(true)}>See how it reads</button>
          </div>
          {!reading && (
            <div className="article-marks" role="group" aria-label="Add to the text">
              {MARKS.map(({ mark, label, icon: Icon }) => <button key={mark} type="button" className="btn btn-sm btn-ghost" onClick={() => put(mark)}><Icon size={15} strokeWidth={1.8} aria-hidden /> {label}</button>)}
            </div>
          )}
        </div>
        {reading
          ? <div className="article-preview">{form.body.trim() ? <ArticleText text={form.body} /> : <p className="muted">Nothing written yet.</p>}</div>
          : <textarea ref={box} className="input textarea" maxLength={ARTICLE_MAX} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} aria-label="The article" aria-describedby={`${id}-hint`}
              placeholder="Say first what the reader will be able to do. Then the steps, one to a line." />}
        <span id={`${id}-hint`} className="small muted">Links open only addresses that start with https://. Never write a password or a client’s details in an article.</span>
      </div>
      <ErrorNote message={problem} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {onCancel && <button type="button" className="btn" onClick={() => { if (!dirty || window.confirm('Leave without saving what you wrote?')) onCancel(); }}>Cancel</button>}
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : submit}</button>
      </div>
    </form>
  );
}
