'use client';

import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { COUNT_STATUS, nameList, parseQuantity, qty, type StockCount, type StockList } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

const key = (l: { itemId: string; batch: string | null; serial: string | null }) => `${l.itemId}|${l.batch ?? ''}|${l.serial ?? ''}`;
interface AdjLine { itemId: string; difference: string; batch: string; serial: string; expiresOn: string }

export default function CountPage() {
  const { companyId, countId } = useParams<{ companyId: string; countId: string }>();
  const url = `/v1/companies/${companyId}/stock/counts/${countId}`;
  const { data: count, error, setData } = useApi<StockCount>(url);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [adj, setAdj] = useState<AdjLine[]>([]);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adjusting = count?.kind === 'adjustment' && count.status === 'draft';
  const { data: list } = useApi<StockList>(adjusting ? `/v1/companies/${companyId}/stock/items` : null);
  const loaded = count?.id;
  useEffect(() => {
    if (!count?.lines) return;
    setCounted(Object.fromEntries(count.lines.map((l) => [key(l), l.counted === null ? '' : String(l.counted)])));
    setAdj(count.lines.map((l) => ({ itemId: l.itemId, difference: String(l.difference), batch: l.batch ?? '', serial: l.serial ?? '', expiresOn: l.expiresOn ?? '' })));
    // Only when the count first loads: later saves keep what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  if (error) return <main className="page page-narrow"><StockTabs companyId={companyId} /><ErrorNote message={error} /></main>;
  if (!count?.lines) return <PageSkeleton />;
  const lines = count.lines;
  const draft = count.status === 'draft';
  const money = count.value !== undefined;
  const stocked = (list?.items ?? []).filter((i) => i.kind === 'stocked');

  const run = async (fn: () => Promise<StockCount>) => {
    setBusy(true);
    setProblem(null);
    try {
      setData(await fn());
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be saved.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const body = () => {
    if (count.kind === 'count') {
      return { lines: lines.map((l) => ({ itemId: l.itemId, batch: l.batch, serial: l.serial, counted: counted[key(l)]?.trim() ? parseQuantity(counted[key(l)]!) ?? -1 : null })) };
    }
    return { lines: adj.map((a) => ({ itemId: a.itemId, difference: Number(a.difference.replace(/,/g, '')), batch: a.batch.trim() || null, serial: a.serial.trim() || null, expiresOn: a.expiresOn || null })) };
  };
  const save = () => run(() => api<StockCount>(url, { method: 'PUT', body: body() }));
  const submit = async () => {
    if (count.kind === 'adjustment' && adj.length === 0) return setProblem('Add what is being adjusted first.');
    if (await save()) await run(() => api<StockCount>(`${url}/submit`, { method: 'POST', body: {} }));
  };
  const decide = (approve: boolean) => run(() => api<StockCount>(`${url}/decision`, { method: 'POST', body: { approve, note: note.trim() || null } }));

  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <Link className="small" href={`/c/${companyId}/stock/counts`}>← Counts</Link>
      <div className="row-between">
        <h1 className="title">{count.kind === 'count' ? 'Count' : 'Adjustment'} {count.number}</h1>
        <span className={`chip ${COUNT_STATUS[count.status].tone}`}><span className="dot" />{COUNT_STATUS[count.status].label}</span>
      </div>
      <p className="lead">
        {count.location}, {formatDate(count.date)}, by {count.countedBy}{count.changedBy.length ? `, changed by ${nameList(count.changedBy)}` : ''}{count.handedInBy ? `, handed in by ${count.handedInBy}` : ''}.{count.reason ? ` ${count.reason}.` : ''}
        {!draft && <> {count.differences === 0 ? 'Everything matched.' : `${count.differences} difference${count.differences === 1 ? '' : 's'}`}{money && count.differences > 0 && <>, <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(count.value ?? 0)}</b> at cost.</>}{!money && count.differences > 0 && '.'}</>}
        {count.decidedBy && <> {count.status === 'approved' ? 'Approved' : 'Rejected'} by {count.decidedBy}{count.note ? `: ${count.note}` : '.'}</>}
      </p>
      <ErrorNote message={problem} />
      {count.status === 'submitted' && count.overLimit && (
        <div className="alert alert-warning" role="note"><span>These differences are above the stock adjustment limit, so someone who didn’t start, change or hand in this {count.kind === 'count' ? 'count' : 'adjustment'}{count.mine ? ' (you did)' : ''} must approve them (the owner may approve their own).</span></div>
      )}

      {adjusting ? (
        <section className="card stack">
          <div className="st-lines">
            {adj.map((a, n) => {
              const item = stocked.find((i) => i.id === a.itemId);
              const set = (patch: Partial<AdjLine>) => setAdj((all) => all.map((x, i) => (i === n ? { ...x, ...patch } : x)));
              return (
                <div className="st-line st-4" key={n}>
                  <label className="field"><span className="label">Item</span><select className="select" value={a.itemId} onChange={(e) => set({ itemId: e.target.value })}><option value="">Choose…</option>{stocked.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>
                  <label className="field"><span className="label">More (+) or fewer (−)</span><input className="input mono num" value={a.difference} onChange={(e) => set({ difference: e.target.value })} placeholder="-2" /></label>
                  <span className="small muted">{item ? `${qty(item.locations.find((l) => l.locationId === count.locationId)?.quantity ?? 0)} held here` : ''}</span>
                  <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove line ${n + 1}`} onClick={() => setAdj((all) => all.filter((_, i) => i !== n))}><Trash2 size={16} /></button>
                  {item && (item.trackBatches || item.trackSerials) && (
                    <div className="st-extra">
                      {item.trackBatches && <label className="field"><span className="label">Batch number</span><input className="input mono" value={a.batch} onChange={(e) => set({ batch: e.target.value })} /></label>}
                      {item.trackExpiry && <label className="field"><span className="label">Expires (for a find)</span><input className="input" type="date" value={a.expiresOn} onChange={(e) => set({ expiresOn: e.target.value })} /></label>}
                      {item.trackSerials && <label className="field"><span className="label">Serial number</span><input className="input mono" value={a.serial} onChange={(e) => set({ serial: e.target.value })} /></label>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div><button type="button" className="btn btn-sm" onClick={() => setAdj((all) => [...all, { itemId: '', difference: '', batch: '', serial: '', expiresOn: '' }])}><Plus size={14} aria-hidden /> Add an item</button></div>
        </section>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Item</th>{count.kind === 'count' && <><th className="num">Axyon holds</th><th className="num">Counted</th></>}<th className="num">Difference</th>{money && !draft && <th className="num">At cost</th>}</tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={key(l)}>
                  <td>{l.item}{(l.sku || l.batch || l.serial) && <span className="code" style={{ display: 'block' }}>{[l.sku, l.serial ?? l.batch].filter(Boolean).join(' · ')}</span>}</td>
                  {count.kind === 'count' && <td className="num figure">{l.expected === null ? '–' : qty(l.expected)}</td>}
                  {count.kind === 'count' && (
                    <td className="num">
                      {draft && count.canEdit
                        ? <input className="input mono num" style={{ width: 110 }} inputMode="decimal" aria-label={`${l.item} counted`} value={counted[key(l)] ?? ''} onChange={(e) => setCounted((c) => ({ ...c, [key(l)]: e.target.value }))} />
                        : <span className="figure">{l.counted === null ? '–' : qty(l.counted)}</span>}
                    </td>
                  )}
                  <td className="num figure" style={l.difference < 0 ? { color: 'var(--critical)' } : undefined}>{draft && count.kind === 'count' ? '–' : l.difference === 0 ? '0' : `${l.difference > 0 ? '+' : ''}${qty(l.difference)}`}</td>
                  {money && !draft && <td className="num figure">{l.value ? formatMoney(l.value) : '–'}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {draft && count.canEdit && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" disabled={busy} onClick={() => run(() => api<StockCount>(`${url}/cancel`, { method: 'POST', body: {} }))}>Cancel this {count.kind === 'count' ? 'count' : 'adjustment'}</button>
          <button type="button" className="btn" disabled={busy} onClick={save}>Save for later</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={submit}>Hand in for approval</button>
        </div>
      )}
      {draft && count.kind === 'count' && <p className="small muted">Leave a line empty if you didn’t count it: it is left out. Handing in works out the differences against what Axyon holds at that moment.</p>}
      {count.canDecide && (
        <section className="card stack">
          <h2 className="heading">Decide</h2>
          <p className="small muted">Approving changes stock by these differences and posts them to stock adjustments in the books. Rejecting changes nothing.</p>
          <label className="field"><span className="label">Note</span><input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Optional: what was found, or why it is rejected" /></label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" disabled={busy} onClick={() => decide(false)}>Reject</button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => decide(true)}>Approve</button>
          </div>
        </section>
      )}
    </main>
  );
}
