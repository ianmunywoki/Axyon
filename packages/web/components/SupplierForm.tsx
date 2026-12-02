'use client';

import { useState } from 'react';
import { api, ApiError, type ChartAccount, type Supplier } from '@/lib/api';
import { COUNTRIES, TERMS, WHT_CATEGORIES } from '@/lib/labels';
import { ErrorNote } from './ErrorNote';

const PIN = /^[AP][0-9]{9}[A-Z]$/;

/** Add or edit a supplier. The withholding category decides what is kept back for KRA when you pay them. */
export function SupplierForm({ companyId, supplier, accounts, onSaved, onCancel, initialName }: {
  companyId: string;
  supplier?: Supplier;
  accounts: ChartAccount[];
  onSaved: (s: Supplier) => void;
  onCancel?: () => void;
  initialName?: string;
}) {
  const [f, setF] = useState<Partial<Supplier>>(supplier ?? { name: initialName ?? '', country: 'KE', resident: true, whtCategory: 'none', paymentTermsDays: 30 });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Supplier>) => setF((x) => ({ ...x, ...p }));
  const kenyan = (f.country ?? 'KE') === 'KE';
  const pin = (f.kraPin ?? '').toUpperCase().replace(/\s/g, '');

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (kenyan && pin && !PIN.test(pin)) return setError('A KRA PIN is a letter, nine digits and a letter, like P051234567A.');
    setBusy(true);
    setError(null);
    const body = {
      name: f.name, country: f.country ?? 'KE', kraPin: kenyan ? pin || null : null, taxId: kenyan ? null : f.taxId || null,
      email: f.email || null, phone: f.phone || null, contactName: f.contactName || null,
      resident: kenyan ? true : Boolean(f.resident), whtCategory: f.whtCategory ?? 'none',
      defaultAccount: f.defaultAccount || null, paymentTermsDays: Number(f.paymentTermsDays ?? 30), notes: f.notes || null,
    };
    try {
      const saved = supplier
        ? await api<Supplier>(`/v1/companies/${companyId}/suppliers/${supplier.id}`, { method: 'PUT', body })
        : await api<Supplier>(`/v1/companies/${companyId}/suppliers`, { method: 'POST', body });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The supplier could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save}>
      <ErrorNote message={error} />
      <div className="grid-2">
        <label className="field"><span className="label">Supplier name</span><input className="input" value={f.name ?? ''} onChange={(e) => set({ name: e.target.value })} required maxLength={200} autoFocus /></label>
        <label className="field"><span className="label">Country</span>
          <select className="select" value={f.country ?? 'KE'} onChange={(e) => set({ country: e.target.value })}>
            {COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
        </label>
      </div>
      <div className="grid-2">
        {kenyan ? (
          <label className="field"><span className="label">KRA PIN</span><input className="input mono" value={pin} onChange={(e) => set({ kraPin: e.target.value })} placeholder="P051234567A" maxLength={11} />
            <span className="hint">Without it, their bills can’t claim VAT and may be disallowed as an expense.</span></label>
        ) : (
          <label className="field"><span className="label">Their tax number</span><input className="input" value={f.taxId ?? ''} onChange={(e) => set({ taxId: e.target.value })} maxLength={50} /></label>
        )}
        <label className="field"><span className="label">Usual account</span>
          <select className="select" value={f.defaultAccount ?? ''} onChange={(e) => set({ defaultAccount: e.target.value || null })}>
            <option value="">Choose on each bill</option>
            {accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
          </select>
        </label>
      </div>
      <div className="field">
        <span className="label">Withholding tax when you pay them</span>
        <div className="stack" style={{ gap: 6 }}>
          {WHT_CATEGORIES.map((w) => (
            <button key={w.value} type="button" className="option" aria-pressed={f.whtCategory === w.value} onClick={() => set({ whtCategory: w.value })}>
              <span style={{ flex: 1 }}><b>{w.label}</b><span className="small muted" style={{ display: 'block' }}>{w.hint}</span></span>
            </button>
          ))}
        </div>
        {!kenyan && (
          <label className="row small" style={{ gap: 8, marginTop: 6 }}><input type="checkbox" checked={Boolean(f.resident)} onChange={(e) => set({ resident: e.target.checked })} /> They are tax resident in Kenya</label>
        )}
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Contact</span><input className="input" value={f.contactName ?? ''} onChange={(e) => set({ contactName: e.target.value })} maxLength={120} /></label>
        <label className="field"><span className="label">Usual terms</span>
          <select className="select" value={f.paymentTermsDays ?? 30} onChange={(e) => set({ paymentTermsDays: Number(e.target.value) })}>
            {TERMS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </label>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Email</span><input className="input" type="email" value={f.email ?? ''} onChange={(e) => set({ email: e.target.value })} maxLength={200} /></label>
        <label className="field"><span className="label">Phone</span><input className="input" value={f.phone ?? ''} onChange={(e) => set({ phone: e.target.value })} maxLength={40} /></label>
      </div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : supplier ? 'Save supplier' : 'Add supplier'}</button>
      </div>
    </form>
  );
}

/** Accounts a bill can go to: costs, and equipment bought. */
export const costAccounts = (all: ChartAccount[] | null | undefined) => (all ?? []).filter((a) => !a.contra && (a.type === 'expense' || (a.type === 'asset' && /^1[5-6]/.test(a.code))));
