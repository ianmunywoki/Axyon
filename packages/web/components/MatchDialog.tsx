'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { asked, type BookMove, difference, HELD, type LineChoices, lineSays, type MatchLine, type MatchPlan } from '@/lib/matching';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { newKey } from '@/lib/requestKey';
import { useApi } from '@/lib/useApi';
import '@/app/matching.css';

// What one statement line is, in the books: choose it, see what matching will do in the server's words,
// then match. Amounts and days are never the page's to send.

const OFFLINE = 'Not saved: Axyon couldn’t be reached. Try again: it won’t be done twice.';

export function MatchDialog({ companyId, lineId, onClose, onDone }: { companyId: string; lineId: string; onClose: () => void; onDone: (words: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const root = `/v1/companies/${companyId}`;
  const { data: c, error: failed } = useApi<LineChoices>(`${root}/statement-lines/${lineId}/choices`);
  const [moves, setMoves] = useState<BookMove[]>([]);
  const [more, setMore] = useState<MatchLine[]>([]);
  const [plan, setPlan] = useState<MatchPlan | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key for this match, kept through retries, so it is made once.
  const [requestKey, setRequestKey] = useState(newKey);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);

  // What Axyon is sure of is chosen for them, once; they see what it would do before anything is saved.
  const started = useRef(false);
  useEffect(() => {
    if (!c || started.current) return;
    started.current = true;
    const m = c.looks?.sure ? c.same.find((x) => x.key === c.looks!.key) : undefined;
    if (m) setMoves([m]);
  }, [c]);

  const line = c?.line;
  const bank = (line?.amount ?? 0) + more.reduce((t, l) => t + l.amount, 0);
  const d = difference(bank, moves.reduce((t, m) => t + m.amount, 0));
  const body = asked([lineId, ...more.map((l) => l.id)], moves);
  const toggle = <T,>(list: T[], x: T, same: (y: T) => boolean) => (list.some(same) ? list.filter((y) => !same(y)) : [...list, x]);
  const what = line ? `${kes(Math.abs(line.amount))} ${line.amount > 0 ? 'in' : 'out'}` : '';

  /** Run one request; what goes wrong is said here, and nothing chosen is lost. */
  async function send(work: () => Promise<void>, fallback: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      const offline = err instanceof ApiError && err.code === 'OFFLINE';
      if (err instanceof ApiError && !offline) setRequestKey(newKey());
      if (err instanceof ApiError && err.code === 'CHANGED_LOOK_AGAIN') setPlan(null);
      setError(offline ? OFFLINE : err instanceof ApiError ? err.message : fallback);
    }
    setBusy(false);
  }
  const look = () => send(async () => setPlan(await api<MatchPlan>(`${root}/statement-matches/plan`, { method: 'POST', body })), 'Axyon couldn’t work this out. Try again.');
  const match = () => send(async () => {
    if (plan!.needsNote && note.trim().length < 3) return setError('Say why they are the same money. It stays on the record.');
    await api(`${root}/statement-matches`, { method: 'POST', body: { ...body, stamp: plan!.stamp, requestKey, ...(note.trim() ? { note: note.trim() } : {}) } });
    onDone(`${kes(Math.abs(plan!.amount))} matched.`);
  }, 'Not saved. Try again: it won’t be done twice.');
  const none = () => send(async () => {
    await api(`${root}/statement-lines/${lineId}/none-of-these`, { method: 'POST', body: {} });
    onDone(`${what} waits to be confirmed, under Payments to check.`);
  }, 'Not saved. Try again.');

  const choice = (m: BookMove) => (
    <li key={m.key}>
      <label>
        <input type="checkbox" checked={moves.some((x) => x.key === m.key)} onChange={() => setMoves((l) => toggle(l, m, (x) => x.key === m.key))} />
        <span className="what">{m.detail ?? m.what}<span className="small muted" style={{ display: 'block' }}>{m.detail ? `${m.what} · ` : ''}{formatDate(m.date)}</span></span>
        <span className="figure">{kes(Math.abs(m.amount))}</span>
      </label>
    </li>
  );

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <div className="dialog-body">
        <h2 className="heading" id={`${id}-t`}>{plan ? 'Match these?' : 'What is this line?'}</h2>
        {line && <p className="ml-line"><b>{what}</b> on {formatDate(line.date)}. {line.description}{lineSays(line) && <span className="small muted" style={{ display: 'block' }}>{lineSays(line)}</span>}</p>}
        <ErrorNote message={error ?? failed} />
        {!c && !failed && <p className="small muted">Looking in your books…</p>}
        {c && !plan && (
          <>
            {c.looks?.sure && moves.some((m) => m.key === c.looks!.key) && <p className="small muted" style={{ margin: 0 }}>Axyon has chosen what this looks like. Change it if it’s wrong.</p>}
            {!c.looks?.sure && c.held && <p className="small muted" style={{ margin: 0 }}>{HELD[c.held]}</p>}
            {c.same.length > 0 ? (
              <section className="stack" style={{ gap: 8 }} aria-labelledby={`${id}-s`}>
                <h3 className="small" style={{ fontWeight: 600 }} id={`${id}-s`}>The same amount in your books</h3>
                <ul className="ml-choices">{c.same.map(choice)}</ul>
              </section>
            ) : <p className="muted" style={{ margin: 0 }}>Nothing in your books on this account is for this amount. If it isn’t recorded yet, record it first, then match it here.</p>}
            {c.other.length > 0 && (
              <details className="ml-more">
                <summary>It is several things together</summary>
                <ul className="ml-choices">{c.other.map(choice)}</ul>
              </details>
            )}
            {c.lines.length > 0 && (
              <details className="ml-more">
                <summary>It is part of something, with other lines</summary>
                <ul className="ml-choices">
                  {c.lines.map((l) => (
                    <li key={l.id}>
                      <label>
                        <input type="checkbox" checked={more.some((x) => x.id === l.id)} onChange={() => setMore((s) => toggle(s, l, (x) => x.id === l.id))} />
                        <span className="what">{l.description || 'No details'}<span className="small muted" style={{ display: 'block' }}>{[formatDate(l.date), lineSays(l)].filter(Boolean).join(' · ')}</span></span>
                        <span className="figure">{kes(Math.abs(l.amount))}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {(moves.length > 0 || more.length > 0) && (
              <p className="ml-sum small" role="status">
                <span>On the statement <b>{kes(Math.abs(bank))}</b></span><span>In your books <b>{kes(Math.abs(bank) - d.left)}</b></span>
                <span>{d.even ? 'They are the same.' : d.left > 0 ? `${kes(d.left)} still to find.` : `${kes(-d.left)} too much.`}</span>
              </p>
            )}
          </>
        )}
        {plan && (
          <section className="soft-box" aria-label="What will happen">
            <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
            <ul className="held-plan small" style={{ color: 'var(--ink-soft)', margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 4 }}>{plan.words.map((w) => <li key={w}>{w.replace(/KES (?=\d)/g, 'KES\u00a0')}</li>)}</ul>
          </section>
        )}
        {plan && (
          <div className="field">
            <label htmlFor={`${id}-n`}>{plan.needsNote ? 'Why are they the same?' : 'Note, if you want one'}</label>
            <input id={`${id}-n`} className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {plan ? <button className="btn" disabled={busy} onClick={() => { setPlan(null); setError(null); }}>Back</button> : <button className="btn" onClick={() => ref.current?.close()}>{c ? 'Cancel' : 'Close'}</button>}
          {c && !plan && c.canMatch && c.line.amount > 0 && c.held !== 'opening' && !(c.waits && c.waits.cleared) && moves.length === 0 && more.length === 0 && (
            <button className="btn" disabled={busy} onClick={() => void none()}>It’s none of these</button>
          )}
          {c && !plan && c.canMatch && <button className="btn btn-primary" disabled={busy || moves.length === 0 || !d.even} onClick={() => void look()}>{busy ? 'Working it out…' : 'Next'}</button>}
          {plan && <button className="btn btn-primary" disabled={busy} onClick={() => void match()}>{busy ? 'Saving…' : 'Match'}</button>}
        </div>
      </div>
    </dialog>
  );
}
