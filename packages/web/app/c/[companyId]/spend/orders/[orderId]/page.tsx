'use client';

import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { SpendTabs } from '@/components/SpendTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { nameList, ORDER_STATUS, parseQuantity, qty, type OrderDetail } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import '@/app/stock.css';

const amount = (c: number) => (c / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function OrderPage() {
  const { companyId, orderId } = useParams<{ companyId: string; orderId: string }>();
  const router = useRouter();
  const url = `/v1/companies/${companyId}/purchase-orders/${orderId}`;
  const { data: order, error, setData, reload } = useApi<OrderDetail>(url);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [billing, setBilling] = useState(false);
  if (error) return <main className="page page-narrow"><SpendTabs companyId={companyId} /><ErrorNote message={error} /></main>;
  if (!order) return <PageSkeleton />;
  const act = async (path: string, body: unknown = {}) => {
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<OrderDetail>(`${url}/${path}`, { method: 'POST', body }));
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const s = ORDER_STATUS[order.status];
  const anyIn = order.lines.some((l) => l.received > 0);

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <Link className="small" href={`/c/${companyId}/spend/orders`}>← Purchase orders</Link>
      <div className="row-between">
        <h1 className="title">{order.number}</h1>
        <span className={`chip ${s.tone}`}><span className="dot" />{s.label}</span>
      </div>
      <p className="lead">
        <b style={{ color: 'var(--ink)' }}>{order.supplier}</b>, <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(order.gross)}</b> with VAT, for {order.deliverTo}.
        Raised by {order.raisedBy} on {formatDate(order.orderDate)}{order.changedBy.length ? `, changed by ${nameList(order.changedBy)}` : ''}{order.approvedBy ? `, approved by ${order.approvedBy}` : ''}{order.expectedOn ? `; expected ${formatDate(order.expectedOn)}` : ''}.
        {order.cancelReason && ` Cancelled: ${order.cancelReason}.`}
      </p>
      <ErrorNote message={problem} />
      {order.status === 'draft' && !order.can.approve && (
        <div className="alert" role="note"><span>{order.raisedByYou ? 'You raised this order, so someone else must approve it before it goes to the supplier.'
          : order.changedByYou ? 'You changed this order, so someone else must approve it before it goes to the supplier.'
          : 'Waiting for someone allowed to approve orders.'}</span></div>
      )}

      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Item</th><th className="num">Ordered</th><th className="num">Price each</th><th className="num">Amount</th><th className="num">Received</th><th className="num">Billed</th></tr></thead>
          <tbody>
            {order.lines.map((l) => (
              <tr key={l.line}>
                <td>{l.itemId ? <Link href={`/c/${companyId}/stock/items/${l.itemId}`}>{l.description}</Link> : l.description}{!l.stocked && <span className="small muted" style={{ display: 'block' }}>Not kept in stock</span>}</td>
                <td className="num figure">{qty(l.quantity)}</td>
                <td className="num figure">{amount(l.unitPrice)}</td>
                <td className="num figure">{amount(l.net)}</td>
                <td className="num figure" style={l.received > 0 && l.received < l.quantity ? { color: 'var(--warning-ink)' } : undefined}>{qty(l.received)}</td>
                <td className="num figure" style={l.billed > l.received ? { color: 'var(--warning-ink)' } : undefined}>{qty(l.billed)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={3}>Before VAT</td><td className="num figure">{amount(order.net)}</td><td colSpan={2} /></tr>
            <tr><td colSpan={3}>VAT</td><td className="num figure">{amount(order.vat)}</td><td colSpan={2} /></tr>
            <tr><td colSpan={3}><b>Total</b></td><td className="num figure"><b>{amount(order.gross)}</b></td><td colSpan={2} /></tr>
          </tfoot>
        </table>
      </div>
      {order.notes && <p className="soft-box">{order.notes}</p>}

      <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        {order.can.cancel && !cancelling && <button type="button" className="btn" disabled={busy} onClick={() => setCancelling(true)}>Cancel order</button>}
        {order.can.receive && <Link className="btn" href={`/c/${companyId}/stock/receive`}>Receive goods</Link>}
        {order.can.bill && !billing && <button type="button" className="btn" disabled={busy} onClick={() => setBilling(true)}>Record the supplier’s bill</button>}
        {order.can.send && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act('send')}>Mark as sent to the supplier</button>}
        {order.can.approve && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act('approve')}>Approve</button>}
      </div>
      {cancelling && (
        <form className="card stack" onSubmit={async (e) => { e.preventDefault(); if (await act('cancel', { reason: reason.trim() })) setCancelling(false); }}>
          <label className="field"><span className="label">Why is it being cancelled?</span><input className="input" value={reason} maxLength={300} minLength={3} onChange={(e) => setReason(e.target.value)} required autoFocus /></label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setCancelling(false)}>Keep the order</button>
            <button className="btn btn-primary" disabled={busy}>Cancel the order</button>
          </div>
        </form>
      )}
      {billing && <BillForm companyId={companyId} order={order} anyIn={anyIn} onCancel={() => setBilling(false)} onDone={(billId) => { reload(); router.push(`/c/${companyId}/spend/bills/${billId}`); }} />}

      {order.receipts.length > 0 && (
        <section className="stack" style={{ gap: 8 }}>
          <h2 className="heading">Goods received</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Note</th><th>Date</th><th>At</th><th>By</th><th className="num">Value</th></tr></thead>
              <tbody>{order.receipts.map((g) => <tr key={g.id}><td className="code">{g.number}</td><td>{formatDate(g.date)}</td><td>{g.location}</td><td>{g.by}</td><td className="num figure">{formatMoney(g.value)}</td></tr>)}</tbody>
            </table>
          </div>
        </section>
      )}
      {order.bills.length > 0 && (
        <section className="stack" style={{ gap: 8 }}>
          <h2 className="heading">Bills</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Bill</th><th>Date</th><th>Match</th><th className="num">Amount</th></tr></thead>
              <tbody>{order.bills.map((b) => (
                <tr key={b.id}>
                  <td><Link href={`/c/${companyId}/spend/bills/${b.id}`}>{b.number}</Link></td>
                  <td>{formatDate(b.date)}</td>
                  <td>{b.matchStatus === 'needs_approval' ? <span className="chip tone-warning"><span className="dot" />Differs: waiting for approval</span> : b.matchStatus === 'approved' ? <span className="chip tone-success"><span className="dot" />Differs: approved</span> : <span className="chip tone-success"><span className="dot" />Matches the order</span>}</td>
                  <td className="num figure">{formatMoney(b.gross)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}

/** The supplier's invoice against this order. What it bills is checked against what was ordered and what arrived. */
function BillForm({ companyId, order, anyIn, onCancel, onDone }: { companyId: string; order: OrderDetail; anyIn: boolean; onCancel: () => void; onDone: (billId: string) => void }) {
  const { vatRegistered } = useCompany();
  const [rows, setRows] = useState(() => order.lines.map((l) => ({ line: l.line, quantity: Math.max(0, l.received - l.billed) > 0 ? String(Math.max(0, l.received - l.billed)) : '', price: amount(l.unitPrice) })));
  const [billDate, setBillDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [etims, setEtims] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (line: number, patch: { quantity?: string; price?: string }) => setRows((rs) => rs.map((r) => (r.line === line ? { ...r, ...patch } : r)));
  // The same three checks the server makes, shown before saving.
  const warnings: string[] = [];
  for (const r of rows) {
    const l = order.lines.find((x) => x.line === r.line)!;
    const q = parseQuantity(r.quantity);
    const p = parseMoney(r.price);
    if (!q) continue;
    if (p !== null && p !== l.unitPrice) warnings.push(`${l.description}: billed at ${amount(p)} each, ordered at ${amount(l.unitPrice)}.`);
    if (l.billed + q > l.quantity) warnings.push(`${l.description}: ${qty(l.billed + q)} billed, ${qty(l.quantity)} ordered.`);
    else if (l.billed + q > l.received) warnings.push(`${l.description}: ${qty(l.billed + q)} billed, ${qty(l.received)} received.`);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const lines = [];
    for (const r of rows) {
      if (!r.quantity.trim()) continue;
      const q = parseQuantity(r.quantity);
      const p = parseMoney(r.price);
      const l = order.lines.find((x) => x.line === r.line)!;
      if (!q) return setError(`${l.description}: enter the quantity on the supplier’s invoice, or leave it empty.`);
      if (p === null) return setError(`${l.description}: enter the price each on the supplier’s invoice.`);
      lines.push({ orderLine: r.line, quantity: q, unitPrice: p });
    }
    if (lines.length === 0) return setError('Enter what the supplier’s invoice bills.');
    setBusy(true);
    setError(null);
    try {
      const bill = await api<{ id: string }>(`/v1/companies/${companyId}/purchase-orders/${order.id}/bill`, {
        method: 'POST', body: { billDate, supplierReference: reference.trim() || null, etimsInvoiceNumber: etims.trim() || null, lines },
      });
      onDone(bill.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The bill could not be recorded.');
      setBusy(false);
    }
  }
  return (
    <form className="card stack" onSubmit={submit}>
      <div>
        <h2 className="heading">The supplier’s bill</h2>
        <p className="small muted" style={{ marginTop: 4 }}>Enter what their invoice says. Axyon checks it against what you ordered and what arrived{anyIn ? '' : ' (nothing has arrived yet)'}.</p>
      </div>
      <ErrorNote message={error} />
      <div className="st-lines">
        {rows.map((r) => {
          const l = order.lines.find((x) => x.line === r.line)!;
          return (
            <div className="st-line st-4" key={r.line}>
              <div><b>{l.description}</b><span className="small muted" style={{ display: 'block' }}>{qty(l.quantity)} ordered · {qty(l.received)} received · {qty(l.billed)} billed before</span></div>
              <label className="field"><span className="label">Quantity billed</span><input className="input mono num" inputMode="decimal" value={r.quantity} onChange={(e) => set(r.line, { quantity: e.target.value })} /></label>
              <label className="field"><span className="label">Price each, before VAT</span><input className="input mono num" inputMode="decimal" value={r.price} onChange={(e) => set(r.line, { price: e.target.value })} /></label>
              <span />
            </div>
          );
        })}
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Bill date</span><input className="input" type="date" value={billDate} max={todayIso()} onChange={(e) => setBillDate(e.target.value)} required /></label>
        <label className="field"><span className="label">Their invoice number</span><input className="input mono" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} /></label>
      </div>
      <label className="field"><span className="label">eTIMS invoice number</span><input className="input mono" value={etims} maxLength={80} onChange={(e) => setEtims(e.target.value)} /><span className="hint">As printed on their invoice. {vatRegistered ? 'Without it, the VAT can’t be claimed and is added to the cost.' : 'You aren’t registered for VAT, so any VAT is added to the cost.'}</span></label>
      {warnings.length > 0 && (
        <div className="alert alert-warning" role="note">
          <AlertTriangle size={16} aria-hidden />
          <div className="stack" style={{ gap: 4 }}>
            <b>This bill doesn’t match the order. It can be recorded, but it waits for approval before it can be paid.</b>
            {warnings.map((w) => <span key={w}>{w}</span>)}
          </div>
        </div>
      )}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Recording…' : 'Record the bill'}</button>
      </div>
    </form>
  );
}
