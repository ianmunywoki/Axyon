'use client';

import { TrendingDown } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { type DepreciationData, monthName } from '@/lib/assets';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

/**
 * Depreciation, a month at a time: what the next run will charge, asset by asset, a button to run
 * it (one journal dated the month's last day), and the runs so far. Only the latest can be undone.
 */
export default function DepreciationPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const api0 = `/v1/companies/${companyId}/assets/depreciation`;
  const { data, error, setData } = useApi<DepreciationData>(api0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [reason, setReason] = useState('');

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const p = data.preview;

  async function runMonth(month: string) {
    setBusy(true);
    setActionError(null);
    setDone(null);
    try {
      const r = await api<DepreciationData & { ran: { month: string; total: number }[]; alreadyRun: boolean }>(`${api0}/runs`, { method: 'POST', body: { month } });
      setData(r);
      setDone(r.alreadyRun ? `${monthName(month)} was already run. Nothing changed.` : `${r.ran.map((x) => monthName(x.month)).join(' and ')} run: ${fig(r.ran.reduce((t, x) => t + x.total, 0))} charged.`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The run could not be made.');
    } finally {
      setBusy(false);
    }
  }
  async function undo(e: React.FormEvent) {
    e.preventDefault();
    if (!undoing) return;
    setBusy(true);
    setActionError(null);
    setDone(null);
    try {
      setData(await api<DepreciationData>(`${api0}/runs/${undoing}/undo`, { method: 'POST', body: { reason: reason.trim() } }));
      setDone('Undone. Its journal was reversed, and the month can be run again.');
      setUndoing(null);
      setReason('');
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The run could not be undone.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <h1 className="title">Depreciation</h1>
      <p className="lead">
        {data.latest ? <>Run up to <b style={{ color: 'var(--ink)' }}>{monthName(data.latest)}</b>.</> : 'Not run yet.'} Each month’s run posts one journal on the month’s last day. A month is run once it has ended; an asset is charged from the month it was bought.
      </p>
      <ErrorNote message={actionError} />
      {done && <div className="alert alert-success" role="status"><span>{done}</span></div>}

      {p ? (
        <section className="card asset-section" aria-labelledby="next-h">
          <div className="row-between" style={{ alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <h2 className="heading" id="next-h" style={{ fontSize: 15 }}>Next: {monthName(p.month)}</h2>
            <span className="figure" style={{ fontSize: 22, fontWeight: 600 }}>{fig(p.total)}</span>
          </div>
          {p.locked && <p className="note note-warning" role="note">The books are locked through {data.lockedThrough ? formatDate(data.lockedThrough) : 'this month'}, so {monthName(p.month)} can’t be run. The owner can reopen them under Reports.</p>}
          {p.assets.length === 0 ? (
            <p className="small muted" style={{ margin: 0 }}>Nothing to charge for {monthName(p.month)}. Running it still records the month as done.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">What the run for {monthName(p.month)} will charge</caption>
                <thead><tr><th>Asset</th><th>Category</th><th className="num">Charge</th></tr></thead>
                <tbody>
                  {p.assets.map((a) => (
                    <tr key={a.id}>
                      <td><Link href={`/c/${companyId}/assets/${a.id}`}>{a.name}</Link><span className="code" style={{ display: 'block' }}>{a.tag}</span></td>
                      <td className="small">{a.category}</td>
                      <td className="num figure">{fig(a.amount)}{a.months > 1 && <span className="small muted" style={{ display: 'block' }}>{a.months} months, catching up</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.can.run && (
            <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
              <span className="small muted">The same month is never charged twice, however often this is pressed.</span>
              <button className="btn btn-primary" disabled={busy || p.locked} onClick={() => runMonth(p.month)}><TrendingDown size={16} aria-hidden /> {busy ? 'Running…' : `Run ${monthName(p.month)}`}</button>
            </div>
          )}
        </section>
      ) : (
        <section className="card asset-section">
          <p style={{ margin: 0 }}>{data.next ? `Up to date. ${monthName(data.next)} can be run once it has ended.` : 'Nothing to depreciate yet. Add an asset to the register first.'}</p>
        </section>
      )}

      {undoing && (
        <form className="card asset-section" onSubmit={undo} aria-label="Undo the latest run">
          <label className="field">
            <span className="label">Why is {monthName(data.runs.find((r) => r.id === undoing)?.month ?? '')} being undone?</span>
            <input className="input" required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus placeholder="An asset’s life was wrong" />
          </label>
          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            <span className="small muted">Its journal is reversed, not deleted. Both stay in the books.</span>
            <div className="row" style={{ gap: 8 }}><button type="button" className="btn" onClick={() => setUndoing(null)}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? 'Undoing…' : 'Undo the run'}</button></div>
          </div>
        </form>
      )}

      {data.runs.length > 0 && (
        <section className="asset-section" aria-labelledby="runs-h">
          <h2 className="heading" id="runs-h">Runs</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Month</th><th className="num">Charged</th><th className="num">Assets</th><th>Run by</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id}>
                    <td>{monthName(r.month)}</td>
                    <td className="num figure">{fig(r.total)}</td>
                    <td className="num figure">{r.assets}</td>
                    <td className="small">{r.by}<div className="muted">{formatDate(r.at.slice(0, 10))}</div></td>
                    <td className="small">{r.status === 'undone' ? <><span className="tag">Undone</span>{r.undoReason && <div className="muted">“{r.undoReason}”</div>}</> : <span className="tag tag-success">In the books</span>}</td>
                    <td>{r.canUndo && !undoing && <button className="btn btn-sm" onClick={() => setUndoing(r.id)}>Undo</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
