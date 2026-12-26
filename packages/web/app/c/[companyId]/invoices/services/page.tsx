'use client';

import { chargesVat, startingVat } from '@axyon/ledger';
import { Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { EtimsItemDialog } from '@/components/EtimsItemCodes';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { api, ApiError, type CatalogueItem, type VatCode } from '@/lib/api';
import type { EtimsCodes } from '@/lib/etims';
import { DIVISIONS, REVENUE_ACCOUNTS, VAT_OPTIONS, vatOptions } from '@/lib/labels';
import { formatMoney, parseMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'name' | 'division' | 'vat' | 'price' | 'kra', Column<CatalogueItem>> = {
  kra: { value: (i) => i.kra?.itemClass ?? null },
  name: { value: (i) => i.name },
  division: { value: (i) => i.division },
  vat: { value: (i) => VAT_OPTIONS.findIndex((v) => v.value === i.vat) },
  price: { value: (i) => i.unitPrice, first: 'desc' },
};

type Form = { id?: string; name: string; description: string; unit: string; price: string; vat: VatCode; revenueAccount: string; division: string; active: boolean };
const blank: Omit<Form, 'vat'> = { name: '', description: '', unit: '', price: '', revenueAccount: '4000', division: '', active: true };

/** The services and prices a company bills most, so invoice lines fill themselves in. */
export default function ServicesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can, vatRegistered } = useCompany();
  const { data, error, reload } = useApi<CatalogueItem[]>(`/v1/companies/${companyId}/catalogue?all=true`);
  const [form, setForm] = useState<Form>({ ...blank, vat: startingVat(vatRegistered) });
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // KRA's lists for eTIMS, and the service whose KRA codes are being set.
  const { data: kraCodes } = useApi<EtimsCodes>(`/v1/companies/${companyId}/etims/codes`);
  const [coding, setCoding] = useState<CatalogueItem | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const editable = can('invoices:edit');
  // The catalogue also holds goods, for invoice lines. They are kept under Stock, by whoever edits stock, and are not listed here.
  const services = useMemo(() => data?.filter((i) => (i.kind ?? 'service') === 'service'), [data]);
  const { sorted, sort, toggle } = useSort('services', services, COLUMNS, { key: 'name', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((i) => i.id).join());

  function edit(item?: CatalogueItem) {
    setProblem(null);
    setForm(item
      ? { id: item.id, name: item.name, description: item.description ?? '', unit: item.unit ?? '', price: (item.unitPrice / 100).toFixed(2), vat: item.vat, revenueAccount: item.revenueAccount, division: item.division ?? '', active: item.active }
      : { ...blank, vat: startingVat(vatRegistered) });
    dialog.current?.showModal();
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const unitPrice = form.price.trim() === '0' ? 0 : parseMoney(form.price);
    if (unitPrice === null) return setProblem('Enter the price before VAT, for example 4,500.');
    setBusy(true);
    try {
      const body = { name: form.name, description: form.description || null, unit: form.unit || null, unitPrice, vat: form.vat, revenueAccount: form.revenueAccount, division: form.division || null, active: form.active };
      await api(`/v1/companies/${companyId}/catalogue${form.id ? `/${form.id}` : ''}`, { method: form.id ? 'PUT' : 'POST', body });
      dialog.current?.close();
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/invoices`} className="small">← Invoices</Link>
        <div className="row-between">
          <h1 className="title">Services list</h1>
          {editable && <button className="btn btn-primary" onClick={() => edit()}><Plus size={18} aria-hidden /> Add service</button>}
        </div>
        <p className="lead" style={{ marginTop: 6 }}>What you sell and for how much. Pick one on an invoice and the description, price, VAT and division fill in. With eTIMS, each service also carries KRA’s codes.</p>
      </div>
      <ErrorNote message={error} />
      {services && services.length === 0 ? (
        <div className="card empty">
          <p className="heading">No services yet</p>
          <p className="muted">Add the services you bill most, such as monthly IT support per user or a website retainer.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Service</SortTh>
                <SortTh k="division" sort={sort} onSort={toggle}>Division</SortTh>
                <SortTh k="vat" sort={sort} onSort={toggle}>VAT</SortTh>
                <SortTh k="price" sort={sort} onSort={toggle} num>Price</SortTh>
                <SortTh k="kra" sort={sort} onSort={toggle}>KRA code</SortTh>
                <th />
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((i) => (
                <tr key={i.id} data-key={i.id} style={i.active ? undefined : { opacity: 0.55 }}>
                  <td>
                    <b style={{ fontWeight: 600 }}>{i.name}</b>{!i.active && <span className="tag" style={{ marginLeft: 8 }}>Hidden</span>}
                    {i.description && <span className="small muted" style={{ display: 'block' }}>{i.description}</span>}
                  </td>
                  <td>{i.division ?? <span className="muted">–</span>}</td>
                  <td>{vatOptions(vatRegistered, i.vat).find((v) => v.value === i.vat)?.label}{!vatRegistered && chargesVat(i.vat) && <span className="small muted" style={{ display: 'block' }}>Not added: you aren’t registered</span>}</td>
                  <td className="num figure">{formatMoney(i.unitPrice)}{i.unit && <span className="small muted"> / {i.unit}</span>}</td>
                  <td>
                    {i.kra ? <span className="mono small" title={`Item code ${i.kra.itemCode}`}>{i.kra.itemClass} · {i.kra.taxType}</span> : <span className="muted">–</span>}
                    {editable && kraCodes && <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }} onClick={() => setCoding(i)}>{i.kra ? 'Change' : 'Add'}</button>}
                  </td>
                  <td className="num">{editable && <button className="btn btn-ghost btn-sm" onClick={() => edit(i)} aria-label={`Edit ${i.name}`}><Pencil size={14} aria-hidden /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <dialog ref={dialog} className="dialog dialog-wide" aria-labelledby="svc-title">
        <form className="dialog-body" onSubmit={save}>
          <h2 id="svc-title" className="heading">{form.id ? 'Edit service' : 'Add a service'}</h2>
          <ErrorNote message={problem} />
          <div className="field">
            <label htmlFor="s-name">Name</label>
            <input id="s-name" className="input" required maxLength={200} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="IT Care, per user per month" />
          </div>
          <div className="field">
            <label htmlFor="s-desc">Description on the invoice</label>
            <textarea id="s-desc" className="input textarea" rows={2} maxLength={500} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional second line" />
          </div>
          <div className="grid-3">
            <div className="field">
              <label htmlFor="s-price">Price before VAT</label>
              <input id="s-price" className="input mono num" inputMode="decimal" required value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} placeholder="4,500" />
            </div>
            <div className="field">
              <label htmlFor="s-unit">Per</label>
              <input id="s-unit" className="input" maxLength={20} value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} placeholder="user, month, hour" />
            </div>
            <div className="field">
              <label htmlFor="s-vat">VAT</label>
              <select id="s-vat" className="select" value={form.vat} onChange={(e) => setForm({ ...form, vat: e.target.value as VatCode })}>
                {vatOptions(vatRegistered, data?.find((i) => i.id === form.id)?.vat).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="s-div">Division</label>
              <select id="s-div" className="select" value={form.division} onChange={(e) => setForm({ ...form, division: e.target.value })}>
                <option value="">None</option>
                {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="s-acct">Revenue type</label>
              <select id="s-acct" className="select" value={form.revenueAccount} onChange={(e) => setForm({ ...form, revenueAccount: e.target.value })}>
                {REVENUE_ACCOUNTS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
              </select>
            </div>
          </div>
          {form.id && (
            <label className="check"><input type="checkbox" checked={!form.active} onChange={(e) => setForm({ ...form, active: !e.target.checked })} /> Hide from new invoices</label>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => dialog.current?.close()}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
      </dialog>
      {coding && kraCodes && <EtimsItemDialog companyId={companyId} item={coding} codes={kraCodes} onClose={() => setCoding(null)} onSaved={reload} />}
    </main>
  );
}
