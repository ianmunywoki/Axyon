'use client';

import { BadgeCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type CatalogueItem } from '@/lib/api';
import type { EtimsCodes, KraCodes } from '@/lib/etims';
import { ErrorNote } from './ErrorNote';
import '@/app/etims.css';

interface ItemClass { code: string; name: string; level: number | null; taxType: string | null }

/**
 * KRA's item classification, by typing its code or words from its name. The list is KRA's own, once
 * the company has fetched it; until then the code is typed as KRA's lists give it.
 */
export function EtimsClassPicker({ companyId, id, value, onChange, hasList }: { companyId: string; id: string; value: string; onChange: (code: string) => void; hasList: boolean }) {
  const [found, setFound] = useState<ItemClass[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    const q = value.trim();
    if (!hasList || q.length < 2 || picked === q) return setFound([]);
    let live = true;
    const t = setTimeout(() => {
      api<ItemClass[]>(`/v1/companies/${companyId}/etims/item-classes?q=${encodeURIComponent(q)}`).then((r) => live && setFound(r)).catch(() => live && setFound([]));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [value, hasList, picked, companyId]);
  return (
    <div className="etims-results">
      <input id={id} className="input mono" value={value} maxLength={80} autoComplete="off" onChange={(e) => { setPicked(null); onChange(e.target.value); }}
        placeholder={hasList ? 'Type a code, or words like “software”' : 'KRA’s code, 2 to 10 digits'} />
      {found.length > 0 && (
        <ul aria-label="KRA item classifications">
          {found.map((c) => (
            <li key={c.code}>
              <button type="button" onClick={() => { setPicked(c.code); setFound([]); onChange(c.code); }}>
                <span className="mono">{c.code}</span><span>{c.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const TAX_FOR_VAT: Record<string, KraCodes['taxType']> = { standard: 'B', reduced: 'E', zero: 'C', exempt: 'A' };

/** KRA's codes on one service: what eTIMS needs to know about it, and "Register with KRA" to check them early. */
export function EtimsItemDialog({ companyId, item, codes, onClose, onSaved }: { companyId: string; item: CatalogueItem; codes: EtimsCodes; onClose: () => void; onSaved: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const k = item.kra ?? null;
  const [itemClass, setItemClass] = useState(k?.itemClass ?? '');
  const [itemType, setItemType] = useState<string>(k?.itemType ?? '3');
  const [pkgUnit, setPkgUnit] = useState(k?.pkgUnit ?? 'NT');
  const [qtyUnit, setQtyUnit] = useState(k?.qtyUnit ?? 'U');
  const [taxType, setTaxType] = useState<string>(k?.taxType ?? '');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<KraCodes | null>(k);
  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api<{ kra: KraCodes }>(`/v1/companies/${companyId}/catalogue/${item.id}/etims`, {
        method: 'PUT', body: { codes: { itemClass: itemClass.trim(), itemType, pkgUnit, qtyUnit, ...(taxType ? { taxType } : {}) } },
      });
      setSaved(r.kra);
      setTaxType(r.kra.taxType);
      setNote(`Saved. KRA will know it as ${r.kra.itemCode}.`);
      onSaved();
    });
  };
  const register = () => run(async () => {
    await api(`/v1/companies/${companyId}/catalogue/${item.id}/etims/register`, { method: 'POST', body: {} });
    setNote('KRA has it. It goes with every invoice that uses this service.');
  });
  const clear = () => run(async () => {
    await api(`/v1/companies/${companyId}/catalogue/${item.id}/etims`, { method: 'PUT', body: { codes: null } });
    onSaved();
    onClose();
  });

  return (
    <dialog ref={ref} className="dialog dialog-wide" aria-labelledby="kra-title" onClose={onClose}>
      <form className="dialog-body" onSubmit={save}>
        <h2 id="kra-title" className="heading">KRA codes for {item.name}</h2>
        <p className="muted" style={{ marginTop: -4 }}>eTIMS needs to know what each thing you sell is. Lines on an invoice that use this service go to KRA under these codes.</p>
        <ErrorNote message={error} />
        {note && <div className="alert alert-success" role="status"><BadgeCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{note}</span></div>}
        <div className="field">
          <label htmlFor="kra-class">Item classification</label>
          <EtimsClassPicker companyId={companyId} id="kra-class" value={itemClass} onChange={setItemClass} hasList={codes.itemClasses > 0} />
          {codes.itemClasses === 0 && <span className="hint">KRA’s list isn’t fetched yet. The owner fetches it in Settings › eTIMS; until then, type the code from KRA’s portal.</span>}
        </div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="kra-type">It is a</label>
            <select id="kra-type" className="select" value={itemType} onChange={(e) => setItemType(e.target.value)}>
              {codes.productTypes.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="kra-tax">KRA tax type</label>
            <select id="kra-tax" className="select" value={taxType} onChange={(e) => setTaxType(e.target.value)}>
              <option value="">From its VAT ({TAX_FOR_VAT[item.vat] ?? 'B'} if VAT-registered, else D)</option>
              {codes.taxTypes.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="kra-pkg">Packaging unit</label>
            <select id="kra-pkg" className="select" value={pkgUnit} onChange={(e) => setPkgUnit(e.target.value)}>
              {codes.pkgUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}
            </select>
            <span className="hint">For a service: Net (NT).</span>
          </div>
          <div className="field">
            <label htmlFor="kra-qty">Quantity unit</label>
            <select id="kra-qty" className="select" value={qtyUnit} onChange={(e) => setQtyUnit(e.target.value)}>
              {codes.qtyUnits.map((u) => <option key={u.code} value={u.code}>{u.name} ({u.code})</option>)}
            </select>
            <span className="hint">For a service: Pieces/item (U).</span>
          </div>
        </div>
        {saved && <p className="small muted">Item code <span className="mono">{saved.itemCode}</span>. It changes only if the units do.</p>}
        <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {saved && <button type="button" className="btn btn-ghost" disabled={busy} onClick={clear}>Remove codes</button>}
          {saved && codes.mode !== 'off' && <button type="button" className="btn" disabled={busy} onClick={register}>Register with KRA</button>}
          <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
          <button className="btn btn-primary" disabled={busy || !itemClass.trim()}>Save codes</button>
        </div>
      </form>
    </dialog>
  );
}
