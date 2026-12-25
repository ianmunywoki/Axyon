'use client';

import { CircleCheck, Lock } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import '@/app/desk-reports.css';
import { api, ApiError } from '@/lib/api';
import { SCORE_WORDS } from '@/lib/desk';

interface Asked { company: string; number: string; actionColor: string | null }

/**
 * Where a client says how a request went. No sign-in: the link in their email is the key, and it takes one
 * answer. Opening the page answers nothing, so a mail scanner that follows the link can't use it up.
 */
export default function RatePage() {
  const { token } = useParams<{ token: string }>();
  const path = `/v1/public/ratings/${encodeURIComponent(token)}`;
  const [asked, setAsked] = useState<Asked | null>(null);
  const [state, setState] = useState<'opening' | 'asking' | 'sending' | 'done' | 'gone' | 'busy'>('opening');
  const [score, setScore] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    // Always light, as every page a client opens is.
    document.documentElement.setAttribute('data-theme', 'light');
    api<Asked>(path).then((a) => { setAsked(a); setState('asking'); }).catch((err) => setState(err instanceof ApiError && err.status === 404 ? 'gone' : 'busy'));
  }, [path]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (score === null) return setProblem('Choose one of the five first.');
    setProblem(null);
    setState('sending');
    try {
      await api(path, { method: 'POST', body: { score, comment: comment.trim() || null } });
      setState('done');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return setState('gone');
      setProblem(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
      setState('asking');
    }
  }

  if (state === 'opening') return <main className="public-missing muted" aria-busy>Opening…</main>;
  if (state === 'gone' || state === 'busy' || state === 'done') {
    const [Icon, title, words] = state === 'done'
      ? [CircleCheck, 'Thank you', `${asked!.company} has your answer.`] as const
      : state === 'gone'
        ? [Lock, 'This link isn’t available', 'It takes one answer, for 30 days. It may have been used already, or run out.'] as const
        : [Lock, 'The page couldn’t open', 'Wait a minute, then open the link again.'] as const;
    return (
      <main className="public-missing">
        <div className="card stack rate-end" role="status">
          <Icon size={22} aria-hidden className={state === 'done' ? 'rate-done' : 'muted'} />
          <h1 className="heading">{title}</h1>
          <p className="muted">{words}</p>
        </div>
      </main>
    );
  }
  return (
    <main className="public-missing" style={asked!.actionColor ? ({ '--action': asked!.actionColor } as React.CSSProperties) : undefined}>
      <form className="card rate-card" onSubmit={send}>
        <div className="stack" style={{ gap: 6 }}>
          <p className="small muted" style={{ margin: 0 }}>{asked!.company} · <span className="code">{asked!.number}</span></p>
          <h1 className="title">How did we do?</h1>
        </div>
        <fieldset className="rate-scale">
          <legend className="sr-only">Your rating, from 1 to 5</legend>
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n}>
              <input type="radio" name="score" value={n} checked={score === n} onChange={() => { setScore(n); setProblem(null); }} />
              <b className="figure">{n}</b><span>{SCORE_WORDS[n]}</span>
            </label>
          ))}
        </fieldset>
        <label className="field"><span className="label">Anything we should know? (optional)</span>
          <textarea className="input textarea" rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
        </label>
        {problem && <div className="alert alert-critical" role="alert">{problem}</div>}
        <button className="btn btn-primary" disabled={state === 'sending'}>{state === 'sending' ? 'Sending…' : 'Send'}</button>
        <p className="small muted" style={{ margin: 0 }}>{asked!.company} sees your answer with this request. You can send it once, and it can’t be changed after.</p>
      </form>
    </main>
  );
}
