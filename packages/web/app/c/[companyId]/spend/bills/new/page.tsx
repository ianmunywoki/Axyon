'use client';

import { applyRate, billTotals, rulesFor, startingVat, vatRate, withholdingOnBill, type Bill } from '@axyon/ledger';
import { AlertTriangle, BadgeCheck, Plus, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { costAccounts, SupplierForm } from '@/components/SupplierForm';
import { api, ApiError, type BillDetail, type ChartAccount, type SupplierSummary, type VatCode } from '@/lib/api';
import { DIVISIONS, VAT_OPTIONS, whtLabel } from '@/lib/labels';
import { addDaysIso, formatDate, formatMoney, moneyDigits, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

interface Row { key: number; description: string; amount: string; vat: VatCode; account: string; division: string }
let k = 1;

/** Record a supplier's invoice: what it was for, the VAT you can claim, and the withholding tax you'll keep back. */
export default function NewBillPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can, vatRegistered } = useCompany();
  const { data: suppliers, reload } = useApi<SupplierSummary[]>(`/v1/companies/${companyId}/suppliers`);
  const { data: chart } = useApi<ChartAccount[]>(`/v1/companies/${companyId}/accounts`);
  const accounts = costAccounts(chart);
  const [supplierId, setSupplierId] = useState('');
  const [billDate, setBillDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState('');
  const [ref, setRef] = useState('');
  const [hasEtims, setHasEtims] = useState(true);
  const [etims, setEtims] = useState('');
  const [exclusion, setExclusion] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<Row[]>([{ key: k++, description: '', amount: '', vat: startingVat(vatRegistered), account: '', division: '' }]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const supplier = suppliers?.find((s) => s.id === supplierId) ?? null;
  const set = (key: number, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));

  // A supplier's usual account and terms fill in what's empty.
  useEffect(() => {
    if (!supplier) return;
    setRows((rs) => rs.map((r) => (r.account ? r : { ...r, account: supplier.defaultAccount ?? '' })));
    setDueDate(addDaysIso(billDate, supplier.paymentTermsDays));
  }, [supplier, billDate]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (adding && !d.open) d.showModal();
    if (!adding && d.open) d.close();
  }, [adding]);

  const calc = useMemo(() => {
    if (!supplier) return null;
    const lines = rows.map((r) => ({ net: parseMoney(r.amount) ?? 0, vat: r.vat, expenseAccount: r.account || '6300', description: r.description || 'Line' })).filter((l) => l.net > 0);
    if (!lines.length) return null;
    try {
      const pack = rulesFor(billDate);
      const bill: Bill = {
        id: 'preview', date: billDate, supplier: supplier.name, supplierResident: supplier.resident, wht: supplier.whtCategory, lines, preparedBy: 'me',
        ...(supplier.kraPin ? { supplierPin: supplier.kraPin } : {}), ...(hasEtims && etims.trim() ? { etimsInvoiceNumber: etims.trim() } : {}),
      };
      const t = billTotals(bill, pack);
      const wht = withholdingOnBill(bill, pack);
      const claim = vatRegistered && Boolean(supplier.kraPin && hasEtims && etims.trim().length >= 4);
      return { ...t, wht, claim, lineVat: lines.map((l) => applyRate(l.net, vatRate(pack, l.vat))) };
    } catch {
      return null;
    }
  }, [supplier, rows, billDate, hasEtims, etims, vatRegistered]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!supplier) return setError('Choose the supplier.');
    const lines = rows.filter((r) => r.description.trim() || r.amount.trim());
    if (!lines.length) return setError('Add what the bill was for.');
    for (const [i, r] of lines.entries()) {
      if (!r.description.trim()) return setError(`Line ${i + 1} needs a description.`);
      if (!parseMoney(r.amount)) return setError(`Line ${i + 1}: enter the amount before VAT.`);
      if (!r.account) return setError(`Line ${i + 1}: choose what it was for.`);
    }
    setBusy(true);
    setError(null);
    try {
      const bill = await api<BillDetail>(`/v1/companies/${companyId}/bills`, {
        method: 'POST',
        body: {
          supplierId, billDate, dueDate: dueDate || undefined, supplierReference: ref.trim() || null,
          etimsInvoiceNumber: hasEtims ? etims.trim() || null : null, etimsExclusion: hasEtims ? null : exclusion.trim() || null, notes: notes.trim() || null,
          lines: lines.map((r) => ({ description: r.description.trim(), net: parseMoney(r.amount), vat: r.vat, account: r.account, ...(r.division ? { division: r.division } : {}) })),
        },
      });
      router.push(`/c/${companyId}/spend/bills/${bill.id}?recorded=1`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The bill could not be recorded.');
      setBusy(false);
    }
  }

  if (!can('bills:create')) return <main className="page page-narrow"><p className="muted">You can see bills but not record them.</p></main>;

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/spend`} className="small">← Bills</Link>
        <h1 className="title">Record a bill</h1>
        <p className="muted">A supplier’s invoice you have to pay. It goes into your books today; paying it is a separate step.</p>
      </div>
      <ErrorNote message={error} />
      <form className="bill-layout" onSubmit={submit}>
        <div className="stack" style={{ gap: 18 }}>
          <section className="card stack">
            <div className="grid-2">
              <label className="field"><span className="label">Supplier</span>
                <div className="row" style={{ gap: 8 }}>
                  <select className="select" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required style={{ flex: 1 }}>
                    <option value="">Choose a supplier</option>
                    {(suppliers ?? []).map((s) => <option key={s.id} value={s.id}>{s.name} · {s.code}</option>)}
                  </select>
                  <button type="button" className="btn btn-icon" aria-label="New supplier" title="New supplier" onClick={() => setAdding(true)}><Plus size={17} /></button>
                </div>
                {supplier && <span className="hint">{supplier.kraPin ? `KRA PIN ${supplier.kraPin}` : 'No KRA PIN on file'} · {whtLabel(supplier.whtCategory)}</span>}
              </label>
              <label className="field"><span className="label">Their invoice number</span><input className="input mono" value={ref} onChange={(e) => setRef(e.target.value)} maxLength={80} placeholder="As printed on their invoice" /><span className="hint">The same number twice from one supplier is refused.</span></label>
            </div>
            <div className="grid-2">
              <label className="field"><span className="label">Bill date</span><input className="input" type="date" value={billDate} max={todayIso()} onChange={(e) => e.target.value && setBillDate(e.target.value)} required /></label>
              <label className="field"><span className="label">Due</span><input className="input" type="date" value={dueDate} min={billDate} onChange={(e) => setDueDate(e.target.value)} /></label>
            </div>
          </section>

          <section className="card stack">
            <h2 className="heading" style={{ fontSize: 15 }}>eTIMS</h2>
            <div className="segmented" role="group" aria-label="eTIMS invoice">
              <button type="button" aria-pressed={hasEtims} onClick={() => setHasEtims(true)}>They gave an eTIMS invoice</button>
              <button type="button" aria-pressed={!hasEtims} onClick={() => setHasEtims(false)}>No eTIMS invoice</button>
            </div>
            {hasEtims ? (
              <label className="field"><span className="label">eTIMS invoice number</span><input className="input mono" value={etims} onChange={(e) => setEtims(e.target.value.toUpperCase())} maxLength={80} placeholder="From the QR code or the CU invoice number" /></label>
            ) : (
              <>
                <div className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>Without an eTIMS invoice, KRA may disallow this expense for income tax, and the VAT can’t be claimed. Ask the supplier for one.</span></div>
                <label className="field"><span className="label">Reason, if the law exempts it <span className="muted">(optional)</span></span><input className="input" value={exclusion} onChange={(e) => setExclusion(e.target.value)} maxLength={300} placeholder="For example: imported service, invoice from abroad" /></label>
              </>
            )}
          </section>

          <section className="card" style={{ padding: '10px 18px 14px' }}>
            <div className="brow bhead" aria-hidden><span>What it was for</span><span>Account</span><span>VAT</span><span className="num">Before VAT</span><span /></div>
            {rows.map((r, i) => (
              <div key={r.key} className="brow">
                <input className="input" aria-label={`Line ${i + 1} description`} value={r.description} onChange={(e) => set(r.key, { description: e.target.value })} maxLength={300} placeholder="Description" />
                <select className="select" aria-label={`Line ${i + 1} account`} value={r.account} onChange={(e) => set(r.key, { account: e.target.value })}>
                  <option value="">Choose</option>
                  {accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
                </select>
                <select className="select" aria-label={`Line ${i + 1} VAT`} value={r.vat} onChange={(e) => set(r.key, { vat: e.target.value as VatCode })}>
                  {VAT_OPTIONS.map((v) => <option key={v.value} value={v.value}>{v.label}</option>)}
                </select>
                <input className="input mono num" inputMode="decimal" aria-label={`Line ${i + 1} amount before VAT`} placeholder="0.00" value={r.amount} onChange={(e) => set(r.key, { amount: e.target.value })} />
                <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove line ${i + 1}`} disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 size={16} /></button>
                <select className="select select-sm brow-div" aria-label={`Line ${i + 1} division`} value={r.division} onChange={(e) => set(r.key, { division: e.target.value })}>
                  <option value="">No division</option>
                  {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
            ))}
            <button type="button" className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setRows((rs) => [...rs, { key: k++, description: '', amount: '', vat: rs.at(-1)?.vat ?? startingVat(vatRegistered), account: rs.at(-1)?.account ?? '', division: '' }])}><Plus size={15} aria-hidden /> Add line</button>
          </section>

          {!vatRegistered && <p className="small muted">Company details say you aren’t registered for VAT, so lines start with none, and any VAT you enter stays in the cost.</p>}
          <label className="field"><span className="label">Note <span className="muted">(only for your team)</span></span><textarea className="input textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} /></label>
        </div>

        <aside className="bill-summary card">
          <div className="small muted">{supplier ? supplier.name : 'Choose a supplier'}</div>
          <div className="big-figure"><span className="cur">KES</span>{moneyDigits(calc?.gross ?? 0)}</div>
          <dl className="bill-dl">
            <div><dt>Before VAT</dt><dd className="figure">{formatMoney(calc?.net ?? 0)}</dd></div>
            <div><dt>VAT</dt><dd className="figure">{formatMoney(calc?.vat ?? 0)}</dd></div>
            {calc && calc.vat > 0 && (
              <div className="bill-claim">{calc.claim ? <><BadgeCheck size={14} aria-hidden /> You can claim this VAT</> : <><AlertTriangle size={14} aria-hidden /> VAT stays in the cost: {!vatRegistered ? 'you aren’t registered' : supplier?.kraPin ? 'no eTIMS invoice' : 'no supplier KRA PIN'}</>}</div>
            )}
            {calc && calc.wht > 0 && <div><dt>Withholding tax kept back</dt><dd className="figure">−{formatMoney(calc.wht)}</dd></div>}
            <div className="bill-pay"><dt>You’ll pay the supplier</dt><dd className="figure">{formatMoney((calc?.gross ?? 0) - (calc?.wht ?? 0))}</dd></div>
          </dl>
          {calc && calc.wht > 0 && <p className="small muted">The {formatMoney(calc.wht)} goes to KRA within five working days of paying the supplier, and you give the supplier a withholding certificate.</p>}
          {dueDate && <p className="small muted">Due {formatDate(dueDate)}</p>}
          <button className="btn btn-primary btn-block" disabled={busy || !calc}>{busy ? 'Recording…' : 'Record bill'}</button>
        </aside>
      </form>

      <dialog className="dialog dialog-wide" ref={dialog} onClose={() => setAdding(false)} aria-labelledby="ns-t">
        <div className="dialog-body">
          <div className="row-between"><h2 className="heading" id="ns-t">New supplier</h2><button className="btn btn-ghost btn-icon" aria-label="Close" onClick={() => setAdding(false)}><X size={18} /></button></div>
          {adding && <SupplierForm companyId={companyId} accounts={accounts} onCancel={() => setAdding(false)} onSaved={(s) => { setAdding(false); reload(); setSupplierId(s.id); }} />}
        </div>
      </dialog>
    </main>
  );
}
