'use client';

import { MapPin } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { LOCATION_KINDS, type StockLocation } from '@/lib/stock';
import { useApi } from '@/lib/useApi';

/** Where goods are kept: stores, shops, vans. Stock is counted and moved by location. */
export default function LocationsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const { data, error, setData } = useApi<StockLocation[]>(`/v1/companies/${companyId}/stock/locations`);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('store');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = can('inventory:edit');
  const send = async (path: string, method: 'POST' | 'PUT', body: unknown) => {
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<StockLocation[]>(`/v1/companies/${companyId}/stock/locations${path}`, { method, body }));
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be saved.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <h1 className="title">Locations</h1>
      <p className="lead">Where your goods are kept. Stock is received into a location, moved between them and counted one at a time.</p>
      <ErrorNote message={error ?? problem} />
      {data && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Location</th><th>Kind</th><th className="num">Items held</th><th>Status</th>{edit && <th />}</tr></thead>
            <tbody>
              {data.map((l) => (
                <tr key={l.id}>
                  <td><MapPin size={14} aria-hidden className="muted" style={{ marginRight: 6, verticalAlign: -2 }} />{l.name}{l.main && <span className="small muted"> · main</span>}</td>
                  <td>{LOCATION_KINDS[l.kind] ?? l.kind}</td>
                  <td className="num figure">{l.itemsHeld}</td>
                  <td>{l.active ? <span className="chip tone-success"><span className="dot" />Open</span> : <span className="chip"><span className="dot" />Closed</span>}</td>
                  {edit && <td className="num">{!l.main && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => send(`/${l.id}`, 'PUT', { active: !l.active })}>{l.active ? 'Close' : 'Open again'}</button>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <form className="card stack" onSubmit={async (e) => { e.preventDefault(); if (await send('', 'POST', { name: name.trim(), kind })) setName(''); }}>
          <h2 className="heading">Add a location</h2>
          <div className="grid-2">
            <label className="field"><span className="label">Name</span><input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Westlands shop, Van KDA 123X" required /></label>
            <label className="field"><span className="label">Kind</span><select className="select" value={kind} onChange={(e) => setKind(e.target.value)}>{Object.entries(LOCATION_KINDS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={busy || !name.trim()}>Add location</button></div>
        </form>
      )}
    </main>
  );
}
