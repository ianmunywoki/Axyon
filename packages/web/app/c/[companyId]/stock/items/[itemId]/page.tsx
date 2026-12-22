'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { StockItemForm } from '@/components/StockItemForm';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { coverWords, MOVEMENT_WORDS, parseQuantity, qty, qtyUnit, type StockItemDetail, type StockLocation } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

export default function StockItemPage() {
  const { companyId, itemId } = useParams<{ companyId: string; itemId: string }>();
  const { data: item, error, setData, reload } = useApi<StockItemDetail>(`/v1/companies/${companyId}/stock/items/${itemId}`);
  const { data: locations } = useApi<StockLocation[]>(`/v1/companies/${companyId}/stock/locations`);
  const [editing, setEditing] = useState(false);
  const base = `/c/${companyId}/stock`;
  if (error) return <main className="page page-narrow"><StockTabs companyId={companyId} /><ErrorNote message={error} /></main>;
  if (!item) return <PageSkeleton />;
  const where = (id: string) => locations?.find((l) => l.id === id)?.name ?? 'A location';
  const stocked = item.kind === 'stocked';
  const money = item.seesMoney;

  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <Link className="small" href={base}>← Stock</Link>
      <div className="row-between">
        <h1 className="title">{item.name}{item.sku && <span className="code" style={{ marginLeft: 10, fontSize: 15 }}>{item.sku}</span>}</h1>
        {item.can.edit && !editing && <button type="button" className="btn" onClick={() => setEditing(true)}>Change</button>}
      </div>
      <p className="lead">
        {!stocked ? 'Bought and sold, but not kept in stock.'
          : item.onHand <= 0 ? <>None on hand{item.onOrder > 0 ? <>; <b className="figure">{qtyUnit(item.onOrder, item.unit)}</b> on order.</> : '.'}</>
          : <><b className="figure" style={{ color: 'var(--ink)' }}>{qtyUnit(item.onHand, item.unit)}</b> on hand{money && <>, worth <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(item.value ?? 0)}</b></>}
            {item.daysLeft !== null ? <>; at the rate it sold in the last 90 days it will last {coverWords(item.daysLeft)}.</> : '; none sold in the last 90 days.'}</>}
        {!item.active && ' No longer in use.'}
      </p>
      {stocked && item.belowReorder && item.active && (
        <div className="alert alert-warning" role="note">
          <span>At or below its reorder level of {qtyUnit(item.reorderLevel ?? 0, item.unit)}{item.onOrder > 0 ? `; ${qtyUnit(item.onOrder, item.unit)} already on order.` : item.reorderQuantity ? `. The usual order is ${qtyUnit(item.reorderQuantity, item.unit)}.` : '.'}</span>
        </div>
      )}

      {editing ? (
        <StockItemForm companyId={companyId} item={item} onSaved={(i) => { setData(i); setEditing(false); }} />
      ) : (
        <section className="card">
          <dl className="st-facts">
            {money && <><div><dt>Selling price</dt><dd className="figure">{formatMoney(item.salePrice ?? 0)}</dd></div>
              <div><dt>Usual buying price</dt><dd className="figure">{item.purchasePrice === null || item.purchasePrice === undefined ? '–' : formatMoney(item.purchasePrice)}</dd></div>
              {stocked && item.onHand > 0 && <div><dt>Cost each, on average</dt><dd className="figure">{formatMoney(Math.round((item.value ?? 0) / item.onHand))}</dd></div>}</>}
            {stocked && <div><dt>Reorder at</dt><dd className="figure">{item.reorderLevel === null ? 'Not set' : qtyUnit(item.reorderLevel, item.unit)}</dd></div>}
            {stocked && <div><dt>Sold in the last 90 days</dt><dd className="figure">{qtyUnit(item.soldInWindow, item.unit)}</dd></div>}
            {stocked && <div><dt>Tracked by</dt><dd>{item.trackSerials ? 'Serial number' : item.trackExpiry ? 'Batch and expiry date' : item.trackBatches ? 'Batch' : 'Quantity only'}</dd></div>}
            {item.kra && <div><dt>KRA item code (eTIMS)</dt><dd className="mono">{item.kra.itemCode}</dd></div>}
          </dl>
        </section>
      )}

      {stocked && item.locations.length > 0 && (
        <section className="stack" style={{ gap: 8 }}>
          <h2 className="heading">Where it is</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Location</th>{item.lots.length > 0 && <><th>{item.trackSerials ? 'Serial number' : 'Batch'}</th>{item.trackExpiry && <th>Expires</th>}</>}<th className="num">On hand</th></tr></thead>
              <tbody>
                {item.lots.length > 0
                  ? item.lots.map((l, n) => (
                    <tr key={n}><td>{where(l.locationId)}</td><td className="mono small">{l.serial ?? l.batch}</td>{item.trackExpiry && <td style={l.expiresOn && l.expiresOn < todayIso() ? { color: 'var(--critical)' } : undefined}>{l.expiresOn ? formatDate(l.expiresOn) : '–'}</td>}<td className="num figure">{qty(l.quantity)}</td></tr>
                  ))
                  : item.locations.map((l) => <tr key={l.locationId}><td>{where(l.locationId)}</td><td className="num figure">{qty(l.quantity)}</td></tr>)}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {stocked && item.can.opening && locations && <OpeningStock companyId={companyId} item={item} locations={locations.filter((l) => l.active)} onDone={reload} />}

      {stocked && (
        <section className="stack" style={{ gap: 8 }}>
          <h2 className="heading">What has happened to it</h2>
          {item.movements.length === 0 ? <p className="muted">Nothing yet. Receive it against a purchase order{item.can.opening ? ', or bring in what you already hold above' : ''}.</p> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Date</th><th>What</th><th>Where</th><th>By</th><th className="num">Quantity</th>{money && <th className="num">Value</th>}</tr></thead>
                <tbody>
                  {item.movements.map((m) => (
                    <tr key={m.id}>
                      <td>{formatDate(m.date)}</td>
                      <td>{MOVEMENT_WORDS[m.kind] ?? m.kind}{(m.serial || m.batch) && <span className="code" style={{ display: 'block' }}>{m.serial ?? m.batch}</span>}</td>
                      <td>{m.location}</td>
                      <td>{m.by}</td>
                      <td className="num figure">{m.quantity > 0 ? '+' : ''}{qty(m.quantity)}</td>
                      {money && <td className="num figure">{m.value ? formatMoney(m.value) : '–'}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

/** Stock already held when the company started using Axyon. The owner alone, as with every opening balance. */
function OpeningStock({ companyId, item, locations, onDone }: { companyId: string; item: StockItemDetail; locations: StockLocation[]; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [locationId, setLocationId] = useState(locations.find((l) => l.main)?.id ?? locations[0]?.id ?? '');
  const [quantity, setQuantity] = useState('');
  const [cost, setCost] = useState('');
  const [date, setDate] = useState(todayIso());
  const [batch, setBatch] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [serials, setSerials] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!open) return <div><button type="button" className="btn" onClick={() => setOpen(true)}>Bring in stock you already hold</button></div>;
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = parseQuantity(quantity);
    const c = parseMoney(cost);
    if (!q) return setError('Enter how many you hold.');
    if (c === null) return setError('Enter what each one cost you, like 400.00.');
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/stock/opening`, {
        method: 'POST',
        body: { date, lines: [{ itemId: item.id, locationId, quantity: q, unitCost: c, ...(item.trackBatches ? { batch, ...(item.trackExpiry ? { expiresOn } : {}) } : {}), ...(item.trackSerials ? { serials: serials.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) } : {}) }] },
      });
      setOpen(false);
      setQuantity('');
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card stack" onSubmit={submit}>
      <div>
        <h2 className="heading">Stock you already hold</h2>
        <p className="small muted" style={{ marginTop: 4 }}>For what was on the shelf before Axyon. It goes into the books as opening stock, not as a purchase. New deliveries are received against purchase orders.</p>
      </div>
      <ErrorNote message={error} />
      <div className="st-line">
        <label className="field"><span className="label">Where</span><select className="select" value={locationId} onChange={(e) => setLocationId(e.target.value)}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="field"><span className="label">How many</span><input className="input mono num" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} required /></label>
        <label className="field"><span className="label">Cost each (KES)</span><input className="input mono num" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" required /></label>
        <label className="field"><span className="label">As at</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
        <span />
        {(item.trackBatches || item.trackSerials) && (
          <div className="st-extra">
            {item.trackBatches && <label className="field"><span className="label">Batch number</span><input className="input mono" value={batch} onChange={(e) => setBatch(e.target.value)} required /></label>}
            {item.trackExpiry && <label className="field"><span className="label">Expires</span><input className="input" type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} required /></label>}
            {item.trackSerials && <label className="field"><span className="label">Serial numbers, one per line</span><textarea className="input textarea mono" value={serials} onChange={(e) => setSerials(e.target.value)} required /></label>}
          </div>
        )}
      </div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Bring it in'}</button>
      </div>
    </form>
  );
}
