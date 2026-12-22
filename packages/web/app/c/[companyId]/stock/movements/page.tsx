'use client';

import { ArrowLeftRight, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { MOVEMENT_WORDS, parseQuantity, qty, type StockList, type StockLocation, type StockMovement } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

const COLUMNS: Record<'date' | 'item' | 'what' | 'where' | 'by' | 'quantity' | 'value', Column<StockMovement>> = {
  date: { value: (m) => m.date, first: 'desc' },
  item: { value: (m) => m.item },
  what: { value: (m) => MOVEMENT_WORDS[m.kind] ?? m.kind },
  where: { value: (m) => m.location },
  by: { value: (m) => m.by },
  quantity: { value: (m) => m.quantity, first: 'desc' },
  value: { value: (m) => m.value ?? null, first: 'desc' },
};

/** Every change to stock, newest first, and moving goods from one location to another. */
export default function MovementsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const { data, error, loading, reload } = useApi<StockMovement[]>(`/v1/companies/${companyId}/stock/movements`);
  const [q, setQ] = useState('');
  const [moving, setMoving] = useState(false);
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (data ?? []).filter((m) => !n || [m.item, m.location, m.batch ?? '', m.serial ?? '', MOVEMENT_WORDS[m.kind] ?? ''].some((s) => s.toLowerCase().includes(n)));
  }, [data, q]);
  const { sorted, sort, toggle } = useSort('stock-moves', shown, COLUMNS, { key: 'date', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((m) => m.id).join());
  const money = sorted.some((m) => m.value !== undefined);
  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Movements</h1>
        {can('inventory:create') && !moving && <button type="button" className="btn btn-primary" onClick={() => setMoving(true)}><ArrowLeftRight size={18} aria-hidden /> Move stock</button>}
      </div>
      <p className="lead">Every change to your stock is a line here: received, sold, returned, moved, counted or adjusted. Nothing is ever edited or removed.</p>
      <ErrorNote message={error} />
      {moving && <TransferForm companyId={companyId} onCancel={() => setMoving(false)} onDone={() => { setMoving(false); reload(); }} />}
      <div className="row-between viz-tools-row">
        <span className="small muted">{data && data.length >= 200 ? 'The latest 200 movements. Open an item to see all of its own.' : ' '}</span>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search movements" placeholder="Item, location, batch or serial" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      {sorted.length === 0 && !loading && !error ? (
        <div className="card empty"><ArrowLeftRight size={24} aria-hidden className="muted" /><p className="heading">{data?.length ? 'Nothing matches' : 'No movements yet'}</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
                <SortTh k="item" sort={sort} onSort={toggle}>Item</SortTh>
                <SortTh k="what" sort={sort} onSort={toggle}>What</SortTh>
                <SortTh k="where" sort={sort} onSort={toggle}>Where</SortTh>
                <SortTh k="by" sort={sort} onSort={toggle}>By</SortTh>
                <SortTh k="quantity" sort={sort} onSort={toggle} num>Quantity</SortTh>
                {money && <SortTh k="value" sort={sort} onSort={toggle} num>Value</SortTh>}
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((m) => (
                <tr key={m.id} data-key={m.id}>
                  <td>{formatDate(m.date)}</td>
                  <td><Link href={`/c/${companyId}/stock/items/${m.itemId}`}>{m.item}</Link>{(m.serial || m.batch) && <span className="code" style={{ display: 'block' }}>{m.serial ?? m.batch}</span>}</td>
                  <td>{MOVEMENT_WORDS[m.kind] ?? m.kind}</td>
                  <td>{m.location}</td>
                  <td>{m.by}</td>
                  <td className="num figure">{m.quantity > 0 ? '+' : ''}{qty(m.quantity)}</td>
                  {money && <td className="num figure">{m.value ? formatMoney(m.value) : '–'}</td>}
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={money ? 7 : 6}>{sorted.length} movement{sorted.length === 1 ? '' : 's'}</td></tr></tfoot>
          </table>
        </div>
      )}
    </main>
  );
}

function TransferForm({ companyId, onCancel, onDone }: { companyId: string; onCancel: () => void; onDone: () => void }) {
  const { data: locations } = useApi<StockLocation[]>(`/v1/companies/${companyId}/stock/locations`);
  const { data: list } = useApi<StockList>(`/v1/companies/${companyId}/stock/items`);
  const open = (locations ?? []).filter((l) => l.active);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [itemId, setItemId] = useState('');
  const [quantity, setQuantity] = useState('');
  const [serials, setSerials] = useState('');
  const [date, setDate] = useState(todayIso());
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fromId = from || open.find((l) => l.main)?.id || '';
  const there = (list?.items ?? []).filter((i) => i.kind === 'stocked' && i.locations.some((l) => l.locationId === fromId && l.quantity > 0));
  const item = there.find((i) => i.id === itemId);
  const held = item?.locations.find((l) => l.locationId === fromId)?.quantity ?? 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = parseQuantity(quantity);
    if (!item) return setError('Choose what to move.');
    if (!to || to === fromId) return setError('Choose where it is going.');
    if (!q) return setError('Enter how many to move.');
    if (q > held) return setError(`Only ${qty(held)} of ${item.name} there.`);
    setBusy(true);
    setError(null);
    try {
      const picked = serials.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      await api(`/v1/companies/${companyId}/stock/transfers`, { method: 'POST', body: { fromLocationId: fromId, toLocationId: to, date, note: note.trim() || null, lines: [{ itemId: item.id, quantity: q, ...(picked.length ? { serials: picked } : {}) }] } });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card stack" onSubmit={submit}>
      <h2 className="heading">Move stock</h2>
      <ErrorNote message={error} />
      {open.length < 2 ? <p className="muted">Add a second location first: there is nowhere to move stock to yet.</p> : (
        <>
          <div className="grid-2">
            <label className="field"><span className="label">From</span><select className="select" value={fromId} onChange={(e) => { setFrom(e.target.value); setItemId(''); }}>{open.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
            <label className="field"><span className="label">To</span><select className="select" value={to} onChange={(e) => setTo(e.target.value)} required><option value="">Choose…</option>{open.filter((l) => l.id !== fromId).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
          </div>
          <div className="grid-2">
            <label className="field"><span className="label">Item</span><select className="select" value={itemId} onChange={(e) => setItemId(e.target.value)} required><option value="">{there.length ? 'Choose…' : 'Nothing held there'}</option>{there.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>
            <label className="field"><span className="label">How many</span><input className="input mono num" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} required /><span className="hint">{item ? `${qty(held)}${item.unit ? ` ${item.unit}` : ''} there` : ' '}</span></label>
          </div>
          {item?.trackSerials && <label className="field"><span className="label">Serial numbers, one per line</span><textarea className="input textarea mono" value={serials} onChange={(e) => setSerials(e.target.value)} /><span className="hint">Leave empty to move the ones that came in first.</span></label>}
          <div className="grid-2">
            <label className="field"><span className="label">Date</span><input className="input" type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
            <label className="field"><span className="label">Note</span><input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
          </div>
        </>
      )}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        {open.length >= 2 && <button className="btn btn-primary" disabled={busy}>{busy ? 'Moving…' : 'Move it'}</button>}
      </div>
    </form>
  );
}
