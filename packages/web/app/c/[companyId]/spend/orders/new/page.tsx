'use client';

import { Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SpendTabs } from '@/components/SpendTabs';
import { api, ApiError } from '@/lib/api';
import { formatMoney, parseMoney, todayIso } from '@/lib/money';
import { parseQuantity, type OrderDetail, type OrderOptions } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

interface Line { key: number; itemId: string; description: string; quantity: string; price: string; account: string }
let nextKey = 1;
const blank = (): Line => ({ key: nextKey++, itemId: '', description: '', quantity: '', price: '', account: '' });
const amount = (c: number) => (c / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Raise a purchase order. It starts as a draft and waits for someone else to approve it. */
export default function NewOrderPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { data: options, error } = useApi<OrderOptions>(`/v1/companies/${companyId}/purchase-orders/options`);
  const [supplierId, setSupplierId] = useState('');
  const [locationId, setLocationId] = useState('');
  const [orderDate, setOrderDate] = useState(todayIso());
  const [expectedOn, setExpectedOn] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>(() => [blank()]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const supplier = options?.suppliers.find((s) => s.id === supplierId);
  const net = lines.reduce((t, l) => t + Math.round((parseQuantity(l.quantity) ?? 0) * (parseMoney(l.price) ?? 0)), 0);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!supplierId) return setProblem('Choose the supplier.');
    const out = [];
    for (const [n, l] of lines.entries()) {
      const q = parseQuantity(l.quantity);
      const p = parseMoney(l.price);
      if (!l.itemId && !l.description.trim()) return setProblem(`Line ${n + 1}: choose an item, or describe what is being bought.`);
      if (!q) return setProblem(`Line ${n + 1}: enter how many.`);
      if (p === null) return setProblem(`Line ${n + 1}: enter the price each, before VAT.`);
      out.push({ ...(l.itemId ? { itemId: l.itemId } : { description: l.description.trim(), account: l.account || supplier?.defaultAccount || undefined }), quantity: q, unitPrice: p });
    }
    setBusy(true);
    setProblem(null);
    try {
      const made = await api<OrderDetail>(`/v1/companies/${companyId}/purchase-orders`, {
        method: 'POST', body: { supplierId, locationId: locationId || undefined, orderDate, expectedOn: expectedOn || null, notes: notes.trim() || null, lines: out },
      });
      router.push(`/c/${companyId}/spend/orders/${made.id}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The order could not be saved.');
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <Link className="small" href={`/c/${companyId}/spend/orders`}>← Purchase orders</Link>
      <h1 className="title">New purchase order</h1>
      <p className="lead">Say what you are buying, from whom and at what price. Someone else approves it before it goes to the supplier.</p>
      <ErrorNote message={error ?? problem} />
      {options && (
        <form className="card stack" onSubmit={submit}>
          <div className="grid-2">
            <label className="field">
              <span className="label">Supplier</span>
              <select className="select" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required>
                <option value="">Choose…</option>
                {options.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              {options.suppliers.length === 0 && <span className="hint">Add the supplier under Spend › Suppliers first.</span>}
            </label>
            <label className="field">
              <span className="label">Deliver to</span>
              <select className="select" value={locationId || options.locations.find((l) => l.main)?.id || ''} onChange={(e) => setLocationId(e.target.value)}>
                {options.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </label>
          </div>
          <div className="grid-2">
            <label className="field"><span className="label">Order date</span><input className="input" type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} required /></label>
            <label className="field"><span className="label">Expected by</span><input className="input" type="date" value={expectedOn} min={orderDate} onChange={(e) => setExpectedOn(e.target.value)} /></label>
          </div>
          <div className="st-lines">
            {lines.map((l, n) => {
              const item = options.items.find((i) => i.id === l.itemId);
              return (
                <div className="st-line" key={l.key}>
                  <label className="field">
                    <span className="label">Item</span>
                    <select className="select" value={l.itemId} aria-label={`Line ${n + 1} item`} onChange={(e) => {
                      const picked = options.items.find((i) => i.id === e.target.value);
                      set(l.key, { itemId: e.target.value, ...(picked?.purchasePrice !== null && picked?.purchasePrice !== undefined ? { price: amount(picked.purchasePrice) } : {}) });
                    }}>
                      <option value="">Something else (describe it)</option>
                      {options.items.map((i) => <option key={i.id} value={i.id}>{i.name}{i.sku ? ` · ${i.sku}` : ''}</option>)}
                    </select>
                  </label>
                  <label className="field"><span className="label">Quantity{item?.unit ? ` (${item.unit})` : ''}</span><input className="input mono num" inputMode="decimal" aria-label={`Line ${n + 1} quantity`} value={l.quantity} onChange={(e) => set(l.key, { quantity: e.target.value })} /></label>
                  <label className="field"><span className="label">Price each, before VAT</span><input className="input mono num" inputMode="decimal" aria-label={`Line ${n + 1} price`} value={l.price} onChange={(e) => set(l.key, { price: e.target.value })} placeholder="0.00" /></label>
                  <div className="field st-amount"><span className="label">Amount</span><span className="figure num" style={{ minHeight: 40, display: 'grid', alignItems: 'center' }}>{amount(Math.round((parseQuantity(l.quantity) ?? 0) * (parseMoney(l.price) ?? 0)))}</span></div>
                  <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove line ${n + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 size={16} /></button>
                  {!l.itemId && (
                    <div className="st-extra">
                      <label className="field"><span className="label">Description</span><input className="input" value={l.description} maxLength={300} onChange={(e) => set(l.key, { description: e.target.value })} placeholder="Delivery, installation, a one-off purchase" /></label>
                      <label className="field">
                        <span className="label">What it is for</span>
                        <select className="select" value={l.account || supplier?.defaultAccount || ''} onChange={(e) => set(l.key, { account: e.target.value })}>
                          <option value="">Choose…</option>
                          {options.accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
                        </select>
                      </label>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="row-between">
            <button type="button" className="btn btn-sm" onClick={() => setLines((ls) => [...ls, blank()])}><Plus size={14} aria-hidden /> Add a line</button>
            <span className="small muted">Before VAT: <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(net)}</b></span>
          </div>
          <label className="field"><span className="label">Note to the supplier</span><textarea className="input textarea" value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} /></label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Raise the order'}</button>
          </div>
        </form>
      )}
    </main>
  );
}
