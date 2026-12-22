'use client';

import { PackageCheck } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, todayIso } from '@/lib/money';
import { ORDER_STATUS, parseQuantity, qty, type ReceivingOrder, type StockLocation } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

interface Entry { quantity: string; batch: string; expiresOn: string; serials: string }
const blank = (): Entry => ({ quantity: '', batch: '', expiresOn: '', serials: '' });

/** Orders waiting for goods. Quantities only: whoever receives sees what was ordered, not what it costs. */
export default function ReceivePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data: orders, error, loading, reload } = useApi<ReceivingOrder[]>(`/v1/companies/${companyId}/stock/receiving`);
  const { data: locations } = useApi<StockLocation[]>(`/v1/companies/${companyId}/stock/locations`);
  const [openId, setOpenId] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <h1 className="title">Receive goods</h1>
      <p className="lead">{orders ? (orders.length === 0 ? 'No orders are waiting for goods.' : `${orders.length} order${orders.length === 1 ? ' is' : 's are'} waiting for goods. Check what arrived against what was ordered.`) : ' '}</p>
      <ErrorNote message={error} />
      {done && <div className="alert alert-success" role="status"><PackageCheck size={16} aria-hidden /><span>{done}</span></div>}
      {orders?.length === 0 && !loading && (
        <div className="card empty"><PackageCheck size={24} aria-hidden className="muted" /><p className="heading">Nothing to receive</p><p className="muted">Approved purchase orders show here until everything on them has arrived.</p></div>
      )}
      {orders?.map((o) => (
        <section className="card stack" key={o.id}>
          <div className="row-between">
            <div>
              <h2 className="heading">{o.supplier} <span className="code">{o.number}</span></h2>
              <p className="small muted" style={{ marginTop: 2 }}>Ordered {formatDate(o.orderDate)}{o.expectedOn ? ` · expected ${formatDate(o.expectedOn)}` : ''} · for {o.deliverTo}</p>
            </div>
            <span className={`chip ${ORDER_STATUS[o.status].tone}`}><span className="dot" />{ORDER_STATUS[o.status].label}</span>
          </div>
          {openId === o.id ? (
            <ReceiveForm companyId={companyId} order={o} locations={(locations ?? []).filter((l) => l.active)} onCancel={() => setOpenId(null)}
              onDone={(text) => { setOpenId(null); setDone(text); reload(); }} />
          ) : (
            <>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Item</th><th className="num">Ordered</th><th className="num">Received</th><th className="num">Still to come</th></tr></thead>
                  <tbody>{o.lines.map((l) => (
                    <tr key={l.line}><td>{l.description}{l.sku && <span className="code" style={{ display: 'block' }}>{l.sku}</span>}</td><td className="num figure">{qty(l.ordered)}</td><td className="num figure">{qty(l.received)}</td><td className="num figure">{l.toCome > 0 ? qty(l.toCome) : '–'}</td></tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-primary" onClick={() => { setDone(null); setOpenId(o.id); }}>Receive goods</button></div>
            </>
          )}
        </section>
      ))}
    </main>
  );
}

function ReceiveForm({ companyId, order, locations, onCancel, onDone }: { companyId: string; order: ReceivingOrder; locations: StockLocation[]; onCancel: () => void; onDone: (text: string) => void }) {
  const waiting = order.lines.filter((l) => l.toCome > 0);
  const [entries, setEntries] = useState<Record<number, Entry>>(() => Object.fromEntries(waiting.map((l) => [l.line, blank()])));
  const [locationId, setLocationId] = useState(order.locationId);
  const [date, setDate] = useState(todayIso());
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (line: number, patch: Partial<Entry>) => setEntries((e) => ({ ...e, [line]: { ...e[line]!, ...patch } }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const lines = [];
    for (const l of waiting) {
      const en = entries[l.line]!;
      if (!en.quantity.trim()) continue;
      const q = parseQuantity(en.quantity);
      if (!q) return setError(`${l.description}: enter how many arrived, or leave it empty.`);
      if (q > l.toCome) return setError(`${l.description}: only ${qty(l.toCome)} still to come. Extra goods need their own order.`);
      lines.push({
        line: l.line, quantity: q,
        ...(l.trackBatches ? { batch: en.batch.trim(), ...(l.trackExpiry ? { expiresOn: en.expiresOn } : {}) } : {}),
        ...(l.trackSerials ? { serials: en.serials.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) } : {}),
      });
    }
    if (lines.length === 0) return setError('Enter what arrived on at least one line.');
    setBusy(true);
    setError(null);
    try {
      const grn = await api<{ number: string; orderStatus: string }>(`/v1/companies/${companyId}/purchase-orders/${order.id}/receipts`, { method: 'POST', body: { date, locationId, note: note.trim() || null, lines } });
      onDone(`${grn.number} recorded against ${order.number}. ${grn.orderStatus === 'part_received' ? 'The rest is still to come.' : 'Everything on the order has arrived.'}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={submit}>
      <ErrorNote message={error} />
      <div className="st-lines">
        {waiting.map((l) => {
          const en = entries[l.line]!;
          return (
            <div className="st-line st-4" key={l.line}>
              <div><b>{l.description}</b><span className="small muted" style={{ display: 'block' }}>{qty(l.toCome)}{l.unit ? ` ${l.unit}` : ''} still to come of {qty(l.ordered)}</span></div>
              <label className="field"><span className="label">Arrived</span><input className="input mono num" inputMode="decimal" value={en.quantity} onChange={(e) => set(l.line, { quantity: e.target.value })} placeholder="0" /></label>
              <button type="button" className="btn btn-sm" onClick={() => set(l.line, { quantity: String(l.toCome) })}>All {qty(l.toCome)}</button>
              <span />
              {(l.trackBatches || l.trackSerials) && en.quantity.trim() && (
                <div className="st-extra">
                  {l.trackBatches && <label className="field"><span className="label">Batch number</span><input className="input mono" value={en.batch} onChange={(e) => set(l.line, { batch: e.target.value })} required /></label>}
                  {l.trackExpiry && <label className="field"><span className="label">Expires</span><input className="input" type="date" value={en.expiresOn} onChange={(e) => set(l.line, { expiresOn: e.target.value })} required /></label>}
                  {l.trackSerials && <label className="field"><span className="label">Serial numbers, one per line</span><textarea className="input textarea mono" value={en.serials} onChange={(e) => set(l.line, { serials: e.target.value })} required /></label>}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Received at</span><select className="select" value={locationId} onChange={(e) => setLocationId(e.target.value)}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} min={order.orderDate} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
      </div>
      <label className="field"><span className="label">Note</span><input className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Delivery note number, damage, anything missing" /></label>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Record what arrived'}</button>
      </div>
    </form>
  );
}
