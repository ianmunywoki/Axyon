'use client';

import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type ClientSummary } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { parseMoney } from '@/lib/money';
import { BILLING, PROJECT_STATUS, type BillingType, type Project, type ProjectOptions, type ProjectStatus } from '@/lib/projects';

const cents = (v: number | null | undefined) => (v == null ? '' : (v / 100).toLocaleString('en-KE', { maximumFractionDigits: 2 }));

/** A won deal a new project starts from (lib/crm.ts Deal, the parts the form needs). */
export interface DealStart { id: string; title: string; client: { id: string; name: string | null }; value: number; division: string | null }

/**
 * Add or change a project. Rates show only for time and materials, where they price the time billed.
 * Started from a won deal, it is filled with the deal's title, client, value (as the budget) and
 * division; the client stays the deal's, and the project keeps the deal it came from.
 */
export function ProjectForm({ companyId, project, fromDeal, onSaved, onCancel }: {
  companyId: string;
  project?: Project;
  fromDeal?: DealStart;
  onSaved: (p: Project) => void;
  onCancel?: () => void;
}) {
  const { can, me } = useCompany();
  const [clients, setClients] = useState<ClientSummary[]>([]);
  const [people, setPeople] = useState<ProjectOptions['people']>([]);
  const [name, setName] = useState(project?.name ?? fromDeal?.title ?? '');
  const [clientId, setClientId] = useState(project?.clientId ?? fromDeal?.client.id ?? '');
  const [division, setDivision] = useState(project?.division ?? fromDeal?.division ?? '');
  const [ownerId, setOwnerId] = useState(project?.ownerId ?? me.id);
  const [startDate, setStartDate] = useState(project?.startDate ?? '');
  const [endDate, setEndDate] = useState(project?.endDate ?? '');
  const [status, setStatus] = useState<ProjectStatus>(project?.status ?? 'planned');
  const [budget, setBudget] = useState(cents(project?.budget ?? fromDeal?.value));
  const [billingType, setBillingType] = useState<BillingType>(project?.billingType ?? 'fixed_price');
  const [rate, setRate] = useState(cents(project?.rate));
  const [personRates, setPersonRates] = useState<Record<string, string>>(
    Object.fromEntries(Object.entries(project?.personRates ?? {}).map(([k, v]) => [k, cents(v)])),
  );
  const [description, setDescription] = useState(project?.description ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const seeClients = can('clients:view');
  useEffect(() => {
    if (seeClients) api<ClientSummary[]>(`/v1/companies/${companyId}/clients?limit=500`).then(setClients).catch(() => undefined);
    api<ProjectOptions>(`/v1/companies/${companyId}/projects/options`).then((o) => setPeople(o.people)).catch(() => undefined);
  }, [companyId, seeClients]);

  const money = (s: string, label: string): number | null | false => {
    if (!s.trim()) return null;
    const v = parseMoney(s);
    if (v === null) {
      setError(`${label}: enter an amount like 45,000`);
      return false;
    }
    return v;
  };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const b = money(budget, 'Budget');
    const r = money(rate, 'Hourly rate');
    if (b === false || r === false) return;
    const rates: Record<string, number> = {};
    for (const [id, s] of Object.entries(personRates)) {
      const v = money(s, 'Rate per person');
      if (v === false) return;
      if (v !== null) rates[id] = v;
    }
    if (startDate && endDate && endDate < startDate) return setError('The end date is before the start date.');
    setBusy(true);
    const body = {
      name, clientId: clientId || null, division: division || null, ownerId, startDate: startDate || null, endDate: endDate || null,
      status, budget: b, billingType, rate: r, personRates: rates, description: description.trim() || null,
    };
    try {
      const saved = project
        ? await api<Project>(`/v1/companies/${companyId}/projects/${project.id}`, { method: 'PUT', body })
        : fromDeal
          // The server always uses the deal's client, whatever is sent.
          ? await api<Project>(`/v1/companies/${companyId}/crm/deals/${fromDeal.id}/project`, { method: 'POST', body: { ...body, clientId: undefined } })
          : await api<Project>(`/v1/companies/${companyId}/projects`, { method: 'POST', body });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The project could not be saved.');
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save}>
      <ErrorNote message={error} />
      <label className="field"><span className="label">Project name</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} autoFocus={!project} />
      </label>
      <div className="grid-2">
        {fromDeal ? (
          <div className="field"><span className="label">Client</span>
            <p style={{ margin: '8px 0 0' }}><b>{fromDeal.client.name}</b> <span className="small muted">· from the deal</span></p>
          </div>
        ) : <label className="field"><span className="label">Client <span className="muted">(optional)</span></span>
          <select className="select" value={clientId} onChange={(e) => setClientId(e.target.value)}>
            <option value="">No client: internal work</option>
            {project?.clientId && !clients.some((c) => c.id === project.clientId) && <option value={project.clientId}>{project.clientName}</option>}
            {clients.filter((c) => !c.archived || c.id === project?.clientId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>}
        <label className="field"><span className="label">Division</span>
          <select className="select" value={division} onChange={(e) => setDivision(e.target.value)}>
            <option value="">None</option>
            {[...new Set([...DIVISIONS, ...(project?.division ? [project.division] : [])])].map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Owner</span>
          <select className="select" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            {people.length === 0 && <option value={ownerId}>{project?.ownerName ?? me.name}</option>}
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Status</span>
          <select className="select" value={status} onChange={(e) => setStatus(e.target.value as ProjectStatus)}>
            {(Object.keys(PROJECT_STATUS) as ProjectStatus[]).map((s) => <option key={s} value={s}>{PROJECT_STATUS[s].label}</option>)}
          </select>
        </label>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Starts</span><input className="input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></label>
        <label className="field"><span className="label">Ends</span><input className="input" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} /></label>
      </div>
      <div className="grid-2">
        <label className="field"><span className="label">Budget in KES <span className="muted">(optional)</span></span>
          <input className="input figure" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="250,000" />
        </label>
        <label className="field"><span className="label">Billing</span>
          <select className="select" value={billingType} onChange={(e) => setBillingType(e.target.value as BillingType)}>
            {(Object.keys(BILLING) as BillingType[]).map((b) => <option key={b} value={b}>{BILLING[b]}</option>)}
          </select>
        </label>
      </div>
      {billingType === 'time_and_materials' && (
        <fieldset className="card stack project-rates">
          <legend className="label">Hourly rates for billing time</legend>
          <p className="small muted">A person’s own rate comes first; anyone without one is billed at the project rate.</p>
          <label className="field"><span className="label">Project rate per hour, KES</span>
            <input className="input figure" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="5,000" />
          </label>
          {people.map((p) => (
            <label key={p.id} className="field project-rate-row"><span className="label">{p.name}</span>
              <input className="input figure" inputMode="decimal" value={personRates[p.id] ?? ''} placeholder="Project rate"
                onChange={(e) => setPersonRates((r) => ({ ...r, [p.id]: e.target.value }))} />
            </label>
          ))}
        </fieldset>
      )}
      <label className="field"><span className="label">Description</span>
        <textarea className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} />
      </label>
      <div className="row" style={{ gap: 10 }}>
        <button className="btn btn-primary" disabled={busy}>{project ? 'Save changes' : 'Add project'}</button>
        {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}
