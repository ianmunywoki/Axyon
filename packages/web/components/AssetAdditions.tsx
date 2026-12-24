'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { Addition, AdditionList } from '@/lib/assets';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const RECENT = 30 * 86_400_000;
/** The day in Kenya, whatever the hour in the world. */
const dayOf = (at: string) => formatDate(new Date(Date.parse(at) + 3 * 3_600_000).toISOString().slice(0, 10));

/**
 * Assets with no bill waiting for a second person, for whoever can decide them and whoever asked; and
 * the asker's own that were turned down in the last 30 days, with the reason. Nothing otherwise.
 */
export function AssetAdditions({ companyId, onDone }: { companyId: string; onDone: () => void }) {
  const { data, reload } = useApi<AdditionList>(`/v1/companies/${companyId}/assets/additions`);
  const [declining, setDeclining] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = (data?.additions ?? []).filter((a) => a.status === 'pending' || (a.mine && a.status === 'declined' && Date.now() - Date.parse(a.decidedAt!) < RECENT));
  if (rows.length === 0) return null;

  async function act(a: Addition, path: string, body?: object) {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/assets/additions/${a.id}/${path}`, { method: 'POST', ...(body ? { body } : {}) });
      setDeclining(null);
      setNote('');
      reload();
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card asset-section" aria-labelledby="add-h">
      <h2 className="heading" id="add-h" style={{ fontSize: 15 }}>Assets with no bill, waiting for approval</h2>
      <p className="small muted" style={{ margin: 0 }}>Nothing is in the books or the register until someone other than the person who asked approves it.</p>
      <ErrorNote message={error} />
      <ul className="held-list">
        {rows.map((a) => (
          <li key={a.id}>
            <span style={{ minWidth: 0, flex: '1 1 260px' }}>
              <b>{a.name}</b> · <b className="figure">{fig(a.cost)}</b>
              <span className="small muted" style={{ display: 'block' }}>
                {a.kind === 'owner' ? 'Brought in by the owners' : `Paid from ${a.paidFrom}${a.reference ? `, ${a.reference}` : ''}`} on {formatDate(a.acquiredOn)}
                {a.entryDate !== a.acquiredOn && `, in the books on ${formatDate(a.entryDate)}`} · {a.category}
              </span>
              <span className="small muted" style={{ display: 'block' }}>Asked by {a.mine ? 'you' : a.requestedBy} on {dayOf(a.requestedAt)}: “{a.reason}”</span>
              {a.status === 'declined' && <span className="small" style={{ display: 'block', color: 'var(--critical)' }}>Declined by {a.decidedBy}: “{a.note}”</span>}
              {declining === a.id && (
                <label className="field" style={{ marginTop: 8 }}>
                  <span className="label">Why not</span>
                  <input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoFocus />
                </label>
              )}
            </span>
            <span className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {a.canDecide && declining !== a.id && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act(a, 'decision', { approve: true })}>Approve</button>}
              {a.canDecide && declining !== a.id && <button className="btn btn-sm" onClick={() => { setDeclining(a.id); setNote(''); }}>Decline</button>}
              {declining === a.id && <button className="btn btn-primary btn-sm" disabled={busy || note.trim().length < 3} onClick={() => act(a, 'decision', { approve: false, note: note.trim() })}>Decline</button>}
              {declining === a.id && <button className="btn btn-sm" onClick={() => setDeclining(null)}>Back</button>}
              {a.canWithdraw && declining !== a.id && <button className="btn btn-sm" disabled={busy} onClick={() => act(a, 'withdraw')}>Withdraw</button>}
              {a.status === 'declined' && <Link className="btn btn-sm" href={`/c/${companyId}/assets/new?from=${a.kind}`}>Ask again</Link>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
