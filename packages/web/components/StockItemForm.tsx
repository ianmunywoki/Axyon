'use client';

import { startingVat } from '@axyon/ledger';
import { useState } from 'react';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import type { EtimsCodes } from '@/lib/etims';
import { parseMoney } from '@/lib/money';
import { parseQuantity, type StockItemDetail } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';
import { EtimsClassPicker } from './EtimsItemCodes';

const money = (c: number | null | undefined) => (c === null || c === undefined ? '' : (c / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const VAT = [['standard', 'Standard (16%)'], ['reduced', 'Reduced (8%)'], ['zero', 'Zero-rated'], ['exempt', 'Exempt']] as const;

/** Add an item, or change one: what it is, its prices, when to reorder, how it is tracked and where it posts. */
export function StockItemForm({ companyId, item, onSaved }: { companyId: string; item?: StockItemDetail; onSaved: (item: StockItemDetail) => void }) {
  const { vatRegistered } = useCompany();
  const moved = (item?.movements.length ?? 0) > 0;
  const [name, setName] = useState(item?.name ?? '');
  const [sku, setSku] = useState(item?.sku ?? '');
  const [unit, setUnit] = useState(item?.unit ?? '');
  const [kind, setKind] = useState<'stocked' | 'non_stocked'>(item?.kind ?? 'stocked');
  const [salePrice, setSalePrice] = useState(money(item?.salePrice));
  const [purchasePrice, setPurchasePrice] = useState(money(item?.purchasePrice));
  const [vat, setVat] = useState<string>(item?.vat ?? startingVat(vatRegistered));
  const [reorderLevel, setReorderLevel] = useState(item?.reorderLevel?.toString() ?? '');
  const [reorderQuantity, setReorderQuantity] = useState(item?.reorderQuantity?.toString() ?? '');
  const [tracking, setTracking] = useState<'none' | 'batch' | 'expiry' | 'serial'>(item?.trackSerials ? 'serial' : item?.trackExpiry ? 'expiry' : item?.trackBatches ? 'batch' : 'none');
  const [incomeAccount, setIncomeAccount] = useState(item?.incomeAccount ?? '4050');
  const [inventoryAccount, setInventoryAccount] = useState(item?.inventoryAccount ?? '1200');
  const [costAccount, setCostAccount] = useState(item?.costAccount ?? '5050');
  const [active, setActive] = useState(item?.active ?? true);
  // KRA's codes for eTIMS: the same fields, lists and picker as on a service (Sales › Services).
  const k = item?.kra ?? null;
  const [kraClass, setKraClass] = useState(k?.itemClass ?? '');
  const [kraType, setKraType] = useState<string>(k?.itemType ?? '2');
  const [kraPkg, setKraPkg] = useState(k?.pkgUnit ?? 'NT');
  const [kraQty, setKraQty] = useState(k?.qtyUnit ?? 'U');
  const [kraTax, setKraTax] = useState<string>(k?.taxType ?? '');
  // KRA's lists come with sight of invoices. Without it the section stays closed and the codes are left as they are.
  const { data: kraLists } = useApi<EtimsCodes>(`/v1/companies/${companyId}/etims/codes`);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The chart of accounts, for people who may see it; otherwise the usual accounts are used.
  const { data: accounts } = useApi<{ code: string; name: string; type: string; contra: boolean }[]>(`/v1/companies/${companyId}/accounts`);
  const pickAccount = (label: string, value: string, set: (v: string) => void, ok: (a: { code: string; type: string }) => boolean, hint: string) => (
    <label className="field">
      <span className="label">{label}</span>
      <select className="select" value={value} onChange={(e) => set(e.target.value)}>
        {(accounts ?? []).filter((a) => !a.contra && ok(a)).map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
        {!accounts?.some((a) => a.code === value) && <option value={value}>{value}</option>}
      </select>
      <span className="hint">{hint}</span>
    </label>
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const sale = salePrice.trim() ? parseMoney(salePrice) : 0;
    const buy = purchasePrice.trim() ? parseMoney(purchasePrice) : null;
    const level = reorderLevel.trim() ? parseQuantity(reorderLevel) : null;
    const reQty = reorderQuantity.trim() ? parseQuantity(reorderQuantity) : null;
    if (!name.trim()) return setError('Give the item a name.');
    if (sale === null || (purchasePrice.trim() && buy === null)) return setError('Enter prices as amounts, like 450.00.');
    if ((reorderLevel.trim() && level === null) || (reorderQuantity.trim() && reQty === null)) return setError('Enter reorder figures as quantities, like 20 or 2.5.');
    if (kraLists && kraClass.trim() && !/^\d{2,10}$/.test(kraClass.trim())) return setError('KRA’s item classification is a code of 2 to 10 digits. Pick one from the list, or leave it empty.');
    // Sent only when KRA's lists were shown: codes typed go with the item; emptied, they are removed; untouched, nothing changes.
    const kra = !kraLists ? {}
      : kraClass.trim() ? { kra: { itemClass: kraClass.trim(), itemType: kraType, pkgUnit: kraPkg, qtyUnit: kraQty, ...(kraTax ? { taxType: kraTax } : {}) } }
      : k ? { kra: null } : {};
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: name.trim(), sku: sku.trim() || null, unit: unit.trim() || null, kind, salePrice: sale, purchasePrice: buy, vat,
        reorderLevel: kind === 'stocked' ? level : null, reorderQuantity: kind === 'stocked' ? reQty : null,
        trackBatches: kind === 'stocked' && (tracking === 'batch' || tracking === 'expiry'), trackExpiry: kind === 'stocked' && tracking === 'expiry', trackSerials: kind === 'stocked' && tracking === 'serial',
        incomeAccount, costAccount, ...(kind === 'stocked' ? { inventoryAccount } : {}), active, ...kra,
      };
      const saved = await api<StockItemDetail>(`/v1/companies/${companyId}/stock/items${item ? `/${item.id}` : ''}`, { method: item ? 'PUT' : 'POST', body });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The item could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <ErrorNote message={error} />
      <div className="grid-2">
        <label className="field"><span className="label">Name</span><input className="input" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} required autoFocus={!item} /></label>
        <label className="field"><span className="label">Code</span><input className="input mono" value={sku} maxLength={40} onChange={(e) => setSku(e.target.value)} placeholder="PAPER-A4" /><span className="hint">Your own code or the one on the shelf. Optional.</span></label>
      </div>
      <div className="grid-2">
        <label className="field">
          <span className="label">Kept in stock?</span>
          <select className="select" value={kind} disabled={moved} onChange={(e) => setKind(e.target.value as 'stocked' | 'non_stocked')}>
            <option value="stocked">Yes: count it and value it</option>
            <option value="non_stocked">No: bought and sold, never counted</option>
          </select>
          {moved && <span className="hint">It has stock movements, so this stays as it is.</span>}
        </label>
        <label className="field"><span className="label">Unit</span><input className="input" value={unit} maxLength={20} onChange={(e) => setUnit(e.target.value)} placeholder="ream, kg, box" /></label>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Selling price, before VAT (KES)</span><input className="input mono num" inputMode="decimal" value={salePrice} onChange={(e) => setSalePrice(e.target.value)} placeholder="0.00" /></label>
        <label className="field"><span className="label">Usual buying price, before VAT (KES)</span><input className="input mono num" inputMode="decimal" value={purchasePrice} onChange={(e) => setPurchasePrice(e.target.value)} placeholder="0.00" /><span className="hint">Fills in purchase orders. What stock is worth comes from what you actually paid.</span></label>
      </div>
      <div className="grid-2">
        <label className="field">
          <span className="label">VAT</span>
          <select className="select" value={vat} onChange={(e) => setVat(e.target.value)}>{VAT.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </label>
        {kind === 'stocked' && (
          <label className="field">
            <span className="label">Tracked by</span>
            <select className="select" value={tracking} disabled={moved} onChange={(e) => setTracking(e.target.value as typeof tracking)}>
              <option value="none">Quantity only</option>
              <option value="batch">Batch number</option>
              <option value="expiry">Batch number and expiry date</option>
              <option value="serial">Serial number, one per unit</option>
            </select>
            <span className="hint">{tracking === 'expiry' ? 'The batch that expires first is sold first.' : tracking === 'serial' ? 'For laptops, phones and the like.' : ' '}</span>
          </label>
        )}
      </div>
      {kind === 'stocked' && (
        <div className="grid-2">
          <label className="field"><span className="label">Reorder when it falls to</span><input className="input mono num" inputMode="decimal" value={reorderLevel} onChange={(e) => setReorderLevel(e.target.value)} placeholder="20" /></label>
          <label className="field"><span className="label">Usual quantity to order</span><input className="input mono num" inputMode="decimal" value={reorderQuantity} onChange={(e) => setReorderQuantity(e.target.value)} placeholder="100" /></label>
        </div>
      )}
      {accounts && (
        <details>
          <summary className="small" style={{ cursor: 'pointer' }}>Where it goes in the books</summary>
          <div className="grid-2" style={{ marginTop: 12 }}>
            {pickAccount('Income from selling it', incomeAccount, setIncomeAccount, (a) => a.type === 'revenue', 'Usually 4050, sale of goods.')}
            {pickAccount(kind === 'stocked' ? 'Cost when it is sold' : 'Cost when it is bought', costAccount, setCostAccount, (a) => a.type === 'expense', 'Usually 5050, cost of goods sold.')}
            {kind === 'stocked' && pickAccount('Held as', inventoryAccount, setInventoryAccount, (a) => a.code.startsWith('12'), moved ? 'Fixed once it has moved.' : 'Usually 1200, inventory.')}
          </div>
        </details>
      )}
      {kraLists && (
        <details open={Boolean(k) || kraLists.mode !== 'off'}>
          <summary className="small" style={{ cursor: 'pointer' }}>KRA codes, for eTIMS</summary>
          <p className="small muted" style={{ margin: '10px 0 0' }}>
            eTIMS needs to know what each thing you sell is. With these, an invoice line for this item goes to KRA under its own codes.
            {kraLists.mode !== 'off' && !k && ' Without them, an invoice with this item waits until they are added.'}
          </p>
          <div className="field" style={{ marginTop: 12 }}>
            <label htmlFor="item-kra-class">Item classification</label>
            <EtimsClassPicker companyId={companyId} id="item-kra-class" value={kraClass} onChange={setKraClass} hasList={kraLists.itemClasses > 0} />
            <span className="hint">{kraLists.itemClasses === 0 ? 'KRA’s list isn’t fetched yet (the owner fetches it in Settings › eTIMS). Until then, type the code from KRA’s portal. ' : ''}Leave it empty for no KRA codes.</span>
          </div>
          <div className="grid-2" style={{ marginTop: 12 }}>
            <label className="field">
              <span className="label">It is a</span>
              <select className="select" value={kraType} onChange={(e) => setKraType(e.target.value)}>
                {kraLists.productTypes.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
              </select>
            </label>
            <label className="field">
              <span className="label">KRA tax type</span>
              <select className="select" value={kraTax} onChange={(e) => setKraTax(e.target.value)}>
                <option value="">From its VAT</option>
                {kraLists.taxTypes.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
              </select>
            </label>
            <label className="field">
              <span className="label">Packaging unit</span>
              <select className="select" value={kraPkg} onChange={(e) => setKraPkg(e.target.value)}>
                {kraLists.pkgUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}
              </select>
              <span className="hint">How it is packed: a box, a bag, a carton.</span>
            </label>
            <label className="field">
              <span className="label">Quantity unit</span>
              <select className="select" value={kraQty} onChange={(e) => setKraQty(e.target.value)}>
                {kraLists.qtyUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}
              </select>
              <span className="hint">What one of it is counted in: pieces, kilograms, litres.</span>
            </label>
          </div>
          {k && <p className="small muted" style={{ margin: '10px 0 0' }}>Item code <span className="mono">{k.itemCode}</span>. It changes only if the units do.</p>}
        </details>
      )}
      {item && (
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> <span>Still in use</span>
        </label>
      )}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : item ? 'Save changes' : 'Add item'}</button>
      </div>
    </form>
  );
}
