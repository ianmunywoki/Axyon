'use client';

import { Headphones, Plus } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { CustodyDialog, type CustodyTarget } from '@/components/CustodyDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark } from '@/components/PeopleTabs';
import { SortTh } from '@/components/SortTh';
import { api, ApiError } from '@/lib/api';
import { CONDITION, type Condition, CONDITIONS, type EquipmentItem, type EquipmentList, toCents } from '@/lib/assets';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const COLUMNS: Record<'name' | 'holder' | 'cost' | 'bought' | 'condition', Column<EquipmentItem>> = {
  name: { value: (i) => i.name },
  holder: { value: (i) => i.holder?.name },
  cost: { value: (i) => i.cost, first: 'desc' },
  bought: { value: (i) => i.acquiredOn, first: 'desc' },
  condition: { value: (i) => (i.status === 'retired' ? 9 : CONDITIONS.indexOf(i.condition)) },
};
const BLANK = { name: '', serialNumber: '', cost: '', acquiredOn: '', location: '', condition: 'good' as Condition, notes: '' };

/** Small items: equipment under the capitalisation limit. Tracked, and handed out like assets, but never depreciated. */
export default function EquipmentPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const api0 = `/v1/companies/${companyId}`;
  const { data, error, loading, reload, setData } = useApi<EquipmentList>(`${api0}/equipment`);
  const [form, setForm] = useState<{ id: string | null } & typeof BLANK | null>(null);
  const [custody, setCustody] = useState<CustodyTarget | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const all = useMemo(() => data?.items ?? [], [data]);
  const retired = all.filter((i) => i.status === 'retired').length;
  const shown = useMemo(() => (showRetired ? all : all.filter((i) => i.status === 'in_use')), [all, showRetired]);
  const { sorted, sort, toggle } = useSort('equipment', data ? shown : undefined, COLUMNS, { key: 'name', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((i) => i.id).join());
  const inUse = all.length - retired;
  const out = all.filter((i) => i.status === 'in_use' && i.holder).length;
  const set = (k: keyof typeof BLANK) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm((f) => (f ? { ...f, [k]: e.target.value } : f));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setActionError(null);
    const body = {
      name: form.name.trim(), serialNumber: form.serialNumber.trim() || null, cost: form.cost.trim() ? (toCents(form.cost) ?? -1) : null, acquiredOn: form.acquiredOn || null,
      location: form.location.trim() || null, condition: form.condition, notes: form.notes.trim() || null,
    };
    try {
      setData(await api<EquipmentList>(form.id ? `${api0}/equipment/${form.id}` : `${api0}/equipment`, { method: form.id ? 'PUT' : 'POST', body }));
      setForm(null);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The item could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  async function retire(i: EquipmentItem, retiredNow: boolean) {
    setActionError(null);
    try {
      setData(await api<EquipmentList>(`${api0}/equipment/${i.id}`, { method: 'PUT', body: { retired: retiredNow } }));
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'That could not be done.');
    }
  }
  const edit = (i: EquipmentItem) => setForm({
    id: i.id, name: i.name, serialNumber: i.serialNumber ?? '', cost: i.cost !== null ? String(i.cost / 100) : '', acquiredOn: i.acquiredOn ?? '', location: i.location ?? '', condition: i.condition, notes: i.notes ?? '',
  });

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Small items</h1>
        {data?.can.add && !form && <button className="btn btn-primary" onClick={() => setForm({ id: null, ...BLANK })}><Plus size={18} aria-hidden /> New item</button>}
      </div>
      <p className="lead">
        {data && <>Equipment that cost {fig(data.limit)} or less: headsets, chargers, tools. It is expensed when bought, so there is no depreciation; this list is for knowing what you have and who holds it.</>}
        {data && inUse > 0 && <> <b className="figure" style={{ color: 'var(--ink)' }}>{inUse}</b> in use, {out} handed out.</>}
      </p>
      <ErrorNote message={error ?? actionError} />

      {form && (
        <form className="card asset-section" onSubmit={save} aria-label={form.id ? 'Change this item' : 'New small item'}>
          <div className="asset-form">
            <label className="field"><span className="label">Name</span><input className="input" required maxLength={120} value={form.name} onChange={set('name')} placeholder="Logitech headset" autoFocus /></label>
            <label className="field"><span className="label">Serial number (optional)</span><input className="input" maxLength={80} value={form.serialNumber} onChange={set('serialNumber')} /></label>
            <label className="field"><span className="label">Cost (KES, optional)</span><input className="input figure" inputMode="decimal" value={form.cost} onChange={set('cost')} />
              {data && <span className="hint">Up to {fig(data.limit)}. Anything dearer is an asset: start from its bill.</span>}
            </label>
            <label className="field"><span className="label">Bought on (optional)</span><input className="input" type="date" max={todayIso()} value={form.acquiredOn} onChange={set('acquiredOn')} /></label>
            <label className="field"><span className="label">Kept at (optional)</span><input className="input" maxLength={120} value={form.location} onChange={set('location')} /></label>
            <label className="field"><span className="label">Condition</span>
              <select className="select" value={form.condition} onChange={set('condition')}>{CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION[c].label}</option>)}</select>
            </label>
            <label className="field wide"><span className="label">Notes (optional)</span><input className="input" maxLength={1000} value={form.notes} onChange={set('notes')} /></label>
          </div>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : form.id ? 'Save' : 'Add item'}</button>
          </div>
        </form>
      )}

      {data && all.length === 0 && !loading ? (
        <div className="card empty"><Headphones size={24} aria-hidden className="muted" /><p className="heading">No small items yet</p><p className="muted">Add the equipment you hand out but don’t depreciate, so you know who has what when someone leaves.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Small items. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Item</SortTh>
                <SortTh k="holder" sort={sort} onSort={toggle}>Held by</SortTh>
                <SortTh k="cost" sort={sort} onSort={toggle} num>Cost</SortTh>
                <SortTh k="bought" sort={sort} onSort={toggle}>Bought</SortTh>
                <SortTh k="condition" sort={sort} onSort={toggle}>Condition</SortTh>
                {data?.can.edit && <th><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((i) => (
                <tr key={i.id} data-key={i.id}>
                  <td>{i.name}{(i.serialNumber || i.location) && <span className="small muted" style={{ display: 'block' }}>{[i.serialNumber, i.location].filter(Boolean).join(' · ')}</span>}</td>
                  <td className="small">{i.holder ? <>{i.holder.name}<span className="muted" style={{ display: 'block' }}>since {formatDate(i.holder.since)}</span></> : '–'}</td>
                  <td className="num figure">{i.cost !== null ? fig(i.cost) : '–'}</td>
                  <td className="small">{i.acquiredOn ? formatDate(i.acquiredOn) : '–'}</td>
                  <td>{i.status === 'retired' ? <Mark tone="neutral">Retired</Mark> : <Mark tone={CONDITION[i.condition].tone}>{CONDITION[i.condition].label}</Mark>}</td>
                  {data?.can.edit && (
                    <td>
                      <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        {i.status === 'in_use' && (i.holder
                          ? <button className="btn btn-sm" onClick={() => setCustody({ mode: 'return', custodyId: i.holder!.custodyId, name: i.name, holder: i.holder!.name, since: formatDate(i.holder!.since), condition: i.condition })}>Take back</button>
                          : <button className="btn btn-sm" onClick={() => setCustody({ mode: 'assign', itemId: i.id, name: i.name, condition: i.condition })}>Hand out</button>)}
                        <button className="btn btn-sm" onClick={() => edit(i)}>Change</button>
                        {!i.holder && <button className="btn btn-sm btn-ghost" onClick={() => retire(i, i.status === 'in_use')}>{i.status === 'in_use' ? 'Retire' : 'Bring back'}</button>}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {retired > 0 && <div><button className="btn btn-ghost" onClick={() => setShowRetired((s) => !s)}>{showRetired ? 'Hide' : 'Show'} {retired} retired</button></div>}
      <CustodyDialog companyId={companyId} target={custody} onClose={() => setCustody(null)} onDone={() => { setCustody(null); reload(); }} />
    </main>
  );
}
