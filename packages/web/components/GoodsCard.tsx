'use client';

import { CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { StockSettings } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';

/**
 * "We sell or hold goods": switches on Stock and purchase orders for the company. Companies that
 * don't hold goods never see either. How stock is valued is chosen here, before the first movement.
 */
export function GoodsCard({ companyId, admin }: { companyId: string; admin: boolean }) {
  const { data, setData } = useApi<StockSettings>(`/v1/companies/${companyId}/stock/settings`);
  const [draft, setDraft] = useState<StockSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(data ?? null), [data]);
  if (!draft || !data) return null;
  // Someone who can't change it sees nothing here unless the company holds goods.
  if (!admin && !data.enabled) return null;
  const changed = draft.enabled !== data.enabled || draft.valuation !== data.valuation || draft.allowNegative !== data.allowNegative
    || draft.invoiceSerials !== data.invoiceSerials || draft.invoiceLocation !== data.invoiceLocation;
  const set = (patch: Partial<StockSettings>) => { setSaved(false); setDraft({ ...draft, ...patch }); };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api<StockSettings>(`/v1/companies/${companyId}/stock/settings`, { method: 'PUT', body: { enabled: draft!.enabled, valuation: draft!.valuation, allowNegative: draft!.allowNegative, invoiceSerials: draft!.invoiceSerials, invoiceLocation: draft!.invoiceLocation } });
      // Switching it on or off changes what everyone's menu shows: load the app afresh.
      if (next.enabled !== data!.enabled) return window.location.reload();
      setData(next);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={save} aria-labelledby="goods-h">
      <div>
        <h2 className="heading" id="goods-h">Goods and stock</h2>
        <p className="small muted" style={{ marginTop: 4 }}>For companies that buy, hold or sell goods: items, stock by location, purchase orders, goods received and stock counts. Leave it off if you only sell services.</p>
      </div>
      <ErrorNote message={error} />
      <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
        <input type="checkbox" checked={draft.enabled} disabled={!admin} onChange={(e) => set({ enabled: e.target.checked })} style={{ marginTop: 4 }} />
        <span><b>We sell or hold goods</b><span className="small muted" style={{ display: 'block' }}>Adds Stock to the menu and Orders under Spend, for the people whose roles include them.</span></span>
      </label>
      {draft.enabled && (
        <>
          <label className="field">
            <span className="label">How stock is valued</span>
            <select className="select" value={draft.valuation} disabled={!admin || data.valuationFixed} onChange={(e) => set({ valuation: e.target.value as StockSettings['valuation'] })}>
              <option value="average">Weighted average cost</option>
              <option value="fifo">First in, first out (FIFO)</option>
            </select>
            <span className="hint">{data.valuationFixed ? 'Stock has moved, so this can’t change now.' : 'Choose before your first stock comes in: it can’t change afterwards. Most small companies use weighted average. Ask your accountant if unsure.'}</span>
          </label>
          <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
            <input type="checkbox" checked={draft.allowNegative} disabled={!admin || !data.canAllowNegative} onChange={(e) => set({ allowNegative: e.target.checked })} style={{ marginTop: 4 }} />
            <span><b>Let stock go below zero</b><span className="small muted" style={{ display: 'block' }}>Off, an invoice is refused when there isn’t enough stock. On, it goes through, and the cost is set right when the goods are received.{admin && !data.canAllowNegative ? ' Only the company owner can change this.' : ''}</span></span>
          </label>
          <fieldset className="stack" style={{ gap: 8, border: 0, margin: 0, padding: 0 }}>
            <legend className="label" style={{ padding: 0, marginBottom: 8 }}>On invoices, under each line of goods, print</legend>
            <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={draft.invoiceSerials} disabled={!admin} onChange={(e) => set({ invoiceSerials: e.target.checked })} style={{ marginTop: 4 }} />
              <span>The serial numbers sold<span className="small muted" style={{ display: 'block' }}>Useful for warranty claims. Credit notes print the ones that came back.</span></span>
            </label>
            <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={draft.invoiceLocation} disabled={!admin} onChange={(e) => set({ invoiceLocation: e.target.checked })} style={{ marginTop: 4 }} />
              <span>Where the goods left from<span className="small muted" style={{ display: 'block' }}>Both are always kept on the invoice in Axyon. A change here applies to invoices issued from now on.</span></span>
            </label>
          </fieldset>
        </>
      )}
      {admin && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {saved && <span className="small" style={{ color: 'var(--success)' }}><CircleCheck size={14} aria-hidden style={{ verticalAlign: -2 }} /> Saved</span>}
          <button className="btn btn-primary" disabled={busy || !changed}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      )}
    </form>
  );
}
