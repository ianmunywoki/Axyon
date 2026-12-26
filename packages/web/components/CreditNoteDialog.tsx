'use client';

import { applyRate, rulesFor, vatRate } from '@axyon/ledger';
import { FileMinus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type CreditNoteDetail, type InvoiceDetail } from '@/lib/api';
import { rateWords } from '@/lib/dollars';
import { CREDIT_REASONS } from '@/lib/etims';
import { formatMoney, parseMoney, todayIso } from '@/lib/money';
import { ErrorNote } from './ErrorNote';
import '@/app/goods.css';

/**
 * Correct an issued invoice with a credit note: all of what is still owed, or amounts against
 * chosen lines. The effect on what the client owes, and on VAT, is shown before anything posts.
 */
export function CreditNoteDialog({ open, onClose, companyId, invoice, onIssued }: {
  open: boolean;
  onClose: () => void;
  companyId: string;
  invoice: InvoiceDetail;
  onIssued: (note: CreditNoteDetail) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'full' | 'lines'>('full');
  const [amounts, setAmounts] = useState<string[]>(() => invoice.lines.map(() => ''));
  // Goods coming back into stock, by item: only what this invoice took out and has not had back.
  // One row for an item at the place it left from, where it goes back to.
  const goods = (invoice.goods ?? []).flatMap((g) => g.places.map((p) => ({
    key: `${g.itemId}.${p.locationId}`, itemId: g.itemId, name: g.name, unit: g.unit, locationId: p.locationId, place: p.name, left: Math.round((p.sold - p.returned) * 1000) / 1000,
    serials: p.serials.filter((s) => !s.returned).map((s) => s.serial),
  }))).filter((g) => g.left > 0);
  const [back, setBack] = useState<Record<string, string>>({});
  const [backSerials, setBackSerials] = useState<string[]>([]);
  const serialKey = (itemId: string, serial: string) => `${itemId}.${serial}`;
  const mileage = (invoice.mileage ?? []).some((m) => !m.freed);
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // When the invoice went to KRA through eTIMS, the credit note goes too, with KRA's reason for it.
  const viaEtims = !!invoice.etims?.submission && invoice.etims.submission.mode === invoice.etims.mode;
  const [etimsReason, setEtimsReason] = useState('');

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  // A dollar invoice is credited in dollars, at its own rate: the shillings follow.
  const usd = invoice.foreign;
  const owed = usd ? usd.owed! : invoice.outstanding;
  const said = (cents: number) => formatMoney(cents, invoice.currency);
  const upTo = (l: InvoiceDetail['lines'][number]) => l.fx?.net ?? l.net;
  const effect = useMemo(() => {
    if (mode === 'full' && usd) return { gross: usd.owed!, vat: Math.round((usd.vat * usd.owed!) / Math.max(1, usd.gross)), ok: usd.owed! > 0 };
    if (mode === 'full') return { gross: invoice.outstanding, vat: Math.round((invoice.vat * invoice.outstanding) / Math.max(1, invoice.gross)), ok: invoice.outstanding > 0 };
    let pack;
    try {
      pack = rulesFor(invoice.issueDate);
    } catch {
      return { gross: 0, vat: 0, ok: false };
    }
    let gross = 0;
    let vat = 0;
    let ok = true;
    let any = false;
    amounts.forEach((a, i) => {
      if (!a.trim()) return;
      const net = parseMoney(a);
      const line = invoice.lines[i]!;
      if (net === null || net <= 0 || net > upTo(line)) {
        ok = false;
        return;
      }
      any = true;
      const v = applyRate(net, vatRate(pack, line.vat));
      vat += v;
      gross += net + v;
    });
    return { gross, vat, ok: ok && any && gross <= owed };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, amounts, invoice]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 3) return setError('Say why the invoice is being credited. It is printed on the credit note.');
    if (viaEtims && !etimsReason) return setError('Choose KRA’s reason for the credit note. It goes to eTIMS with it.');
    const returns: { line: number; quantity: number; serials?: string[] }[] = [];
    for (const g of goods) {
      // The line it was sold on: by its serial number, or its place. Invoices from before lines kept them match by item.
      const at = (l: InvoiceDetail['lines'][number]) => l.itemId === g.itemId && (!l.locationId || l.locationId === g.locationId);
      if (g.serials.length > 0) {
        const chosen = g.serials.filter((s) => backSerials.includes(serialKey(g.itemId, s)));
        const byLine = new Map<number, string[]>();
        for (const s of chosen) {
          const line = invoice.lines.findIndex((l) => at(l) && (!l.serials || l.serials.includes(s)));
          byLine.set(line, [...(byLine.get(line) ?? []), s]);
        }
        for (const [line, serials] of byLine) returns.push({ line, quantity: serials.length, serials });
        continue;
      }
      const text = (back[g.key] ?? '').trim();
      if (!text) continue;
      const q = Number(text.replace(/,/g, ''));
      if (!Number.isFinite(q) || q <= 0 || q > g.left) return setError(`${g.name}: between 0 and ${g.left} can come back.`);
      returns.push({ line: invoice.lines.findIndex(at), quantity: q });
    }
    if (!effect.ok) return setError(mode === 'lines' ? 'Enter amounts before VAT, no more than each line and in total no more than what is owed.' : 'Nothing is owed on this invoice.');
    setBusy(true);
    setError(null);
    try {
      const body = mode === 'full'
        ? { date, reason: reason.trim(), full: true, returns, ...(viaEtims ? { etimsReason } : {}) }
        : { date, reason: reason.trim(), lines: amounts.map((a, i) => ({ line: i, net: parseMoney(a) })).filter((l) => l.net), returns, ...(viaEtims ? { etimsReason } : {}) };
      const note = await api<CreditNoteDetail>(`/v1/companies/${companyId}/invoices/${invoice.id}/credit-notes`, { method: 'POST', body });
      onIssued(note);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The credit note could not be issued.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog dialog-wide" ref={ref} aria-labelledby="cn-title" onClose={onClose}>
      <form className="dialog-body" onSubmit={submit}>
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 className="heading" id="cn-title">Credit note for {invoice.number}</h2>
            <p className="small muted" style={{ marginTop: 4 }}>Issued invoices are never edited. A credit note reduces what the client owes and reverses the revenue and VAT in your books.</p>
          </div>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <ErrorNote message={error} />
        <div className="segmented" role="group" aria-label="How much to credit">
          <button type="button" aria-pressed={mode === 'full'} onClick={() => setMode('full')}>All that’s owed</button>
          <button type="button" aria-pressed={mode === 'lines'} onClick={() => setMode('lines')}>Part, by line</button>
        </div>
        {mode === 'lines' && (
          <div className="stack" style={{ gap: 8 }}>
            {invoice.lines.map((l, i) => (
              <div key={i} className="row" style={{ gap: 12 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13 }}>{l.description.split('\n')[0]}<span className="small muted figure" style={{ display: 'block' }}>Up to {said(upTo(l))} before VAT</span></span>
                <input className="input mono num" style={{ width: 150 }} inputMode="decimal" placeholder="0.00" aria-label={`Credit for line ${i + 1}, before VAT`}
                  value={amounts[i]} onChange={(e) => setAmounts((a) => a.map((x, n) => (n === i ? e.target.value : x)))} />
              </div>
            ))}
          </div>
        )}
        {goods.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            <div className="row-between" style={{ gap: 12, alignItems: 'flex-start' }}>
              <p className="small muted" style={{ margin: 0 }}>Are goods coming back? Say how many, or which ones: they go back to where they left. Leave empty if none are (a price allowance, say).</p>
              <button type="button" className="link-btn small" style={{ flex: 'none' }} onClick={() => {
                setBack(Object.fromEntries(goods.map((g) => [g.key, String(g.left)])));
                setBackSerials(goods.flatMap((g) => g.serials.map((s) => serialKey(g.itemId, s))));
              }}>All came back</button>
            </div>
            {goods.map((g) => g.serials.length > 0 ? (
              <fieldset key={g.key} className="serials">
                <legend style={{ fontSize: 13 }}>{g.name}, to {g.place}</legend>
                <div className="serial-list">
                  {g.serials.map((s) => {
                    const k = serialKey(g.itemId, s);
                    return (
                      <label key={s} className="serial" data-on={backSerials.includes(k) || undefined}>
                        <input type="checkbox" checked={backSerials.includes(k)} onChange={() => setBackSerials((all) => (all.includes(k) ? all.filter((x) => x !== k) : [...all, k]))} />
                        <span className="mono">{s}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : (
              <div key={g.key} className="row" style={{ gap: 12 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13 }}>{g.name}<span className="small muted figure" style={{ display: 'block' }}>Up to {g.left}{g.unit ? ` ${g.unit}` : ''}, to {g.place}</span></span>
                <input className="input mono num" style={{ width: 150 }} inputMode="decimal" placeholder="0" aria-label={`${g.name} coming back to ${g.place}`}
                  value={back[g.key] ?? ''} onChange={(e) => setBack((b) => ({ ...b, [g.key]: e.target.value }))} />
              </div>
            ))}
          </div>
        )}
        {mileage && <p className="small muted">Mileage credited in full can go on another invoice.</p>}
        <div className="grid-2">
          <label className="field">
            <span className="label">Reason, printed on the credit note</span>
            <input className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="For example: Milestone 3 cancelled by agreement" required />
          </label>
          <label className="field">
            <span className="label">Date</span>
            <input className="input" type="date" value={date} min={invoice.issueDate} max={todayIso()} onChange={(e) => setDate(e.target.value)} required />
          </label>
        </div>
        {viaEtims && (
          <label className="field">
            <span className="label">KRA’s reason (this credit note goes to eTIMS with its invoice)</span>
            <select className="select" value={etimsReason} onChange={(e) => setEtimsReason(e.target.value)} required>
              <option value="">Choose…</option>
              {CREDIT_REASONS.map((r) => <option key={r.code} value={r.code}>{r.name}</option>)}
            </select>
          </label>
        )}
        <div className="soft-box" style={{ fontSize: 13 }}>
          Owed goes from <b className="figure">{said(owed)}</b> to <b className="figure">{said(Math.max(0, owed - effect.gross))}</b>
          {effect.vat > 0 && <> · output VAT falls by about <span className="figure">{said(effect.vat)}</span></>}
          {usd?.rate && <>. Your books take it back at the invoice’s own rate, {rateWords(usd.rate)}</>}
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !effect.ok}>
            <FileMinus size={16} aria-hidden /> {busy ? 'Issuing…' : `Issue credit note · ${said(effect.gross)}`}
          </button>
        </div>
      </form>
    </dialog>
  );
}
