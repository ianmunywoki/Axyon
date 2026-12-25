'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api } from '@/lib/api';
import { ago, noticeWords, type Notice } from '@/lib/notices';
import '@/app/messages.css';

/**
 * "For you", under Needs attention on Home: what Axyon has to tell this person, newest first. Each
 * goes away once it is opened or marked done. Shows nothing when there is nothing.
 */
export function ForYou({ companyId, notices, more = 0, onChanged }: { companyId: string; notices: Notice[]; /** Unread ones from rules that are not in the list. */ more?: number; onChanged: () => void }) {
  const [gone, setGone] = useState<Record<string, true>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const shown = notices.flatMap((n) => { const w = noticeWords(n); return w && !gone[n.id] ? [{ n, w }] : []; });
  if (shown.length === 0 && !problem) return null;

  async function read(id: string, reload: boolean) {
    setProblem(null);
    setGone((g) => ({ ...g, [id]: true }));
    try {
      await api(`/v1/companies/${companyId}/notices/${id}/read`, { method: 'POST', body: {} });
      if (reload) onChanged();
    } catch {
      setGone(({ [id]: _, ...rest }) => rest);
      setProblem('That didn’t go through. Try again.');
    }
  }
  return (
    <section aria-labelledby="fy" className="for-you">
      <h3 id="fy" className="label">For you</h3>
      <ul>
        {shown.map(({ n, w }) => (
          <li key={n.id} className="todo">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{w.title}</div>
              <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>{w.detail} · <time dateTime={n.at}>{ago(n.at, Date.now())}</time></div>
            </div>
            <div className="todo-actions">
              <button type="button" className="btn btn-ghost btn-sm muted" onClick={() => read(n.id, true)} aria-label={`Done: ${w.title}`}>Done</button>
              {w.path && <Link className="btn btn-sm" href={`/c/${companyId}${w.path}`} onClick={() => void read(n.id, false)}>{w.verb}</Link>}
            </div>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="small muted" style={{ margin: '8px 4px 0' }}>And {more} more from rules. They come up here as you deal with these.</p>}
      {problem && <p className="small" role="alert" style={{ margin: '8px 0 0' }}>{problem}</p>}
    </section>
  );
}
