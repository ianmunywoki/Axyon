'use client';

import { ArrowDown, ArrowUp } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { outcomeTone, type Stage } from '@/lib/crm';
import { useApi } from '@/lib/useApi';

/** The company's pipeline stages: names, chance of winning, order. Owner only (crm admin). */
export default function StagesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const { data, error, setData } = useApi<Stage[]>(`/v1/companies/${companyId}/crm/stages`);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [probability, setProbability] = useState('50');
  const url = `/v1/companies/${companyId}/crm/stages`;
  const admin = can('crm:admin');

  async function run(fn: () => Promise<Stage[]>, done: string) {
    setProblem(null);
    setSaved(null);
    try {
      setData(await fn());
      setSaved(done);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be saved.');
    }
  }

  const live = (data ?? []).filter((s) => !s.archived);
  const open = live.filter((s) => s.outcome === 'open');
  const archived = (data ?? []).filter((s) => s.archived);

  const moveStage = (i: number, by: -1 | 1) => {
    const ids = open.map((s) => s.id);
    const j = i + by;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    void run(() => api<Stage[]>(`${url}/order`, { method: 'PUT', body: { ids } }), `${open[i]!.name} moved ${by < 0 ? 'up' : 'down'}.`);
  };

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/pipeline`} className="small">← Pipeline</Link>
        <h1 className="title">Pipeline stages</h1>
        <p className="muted">The chance of winning at each stage gives the weighted total. Won is always 100% and Lost 0%; both can be renamed.</p>
      </div>
      <ErrorNote message={error ?? problem} />
      <p className="sr-only" aria-live="polite">{saved}</p>
      {!admin && <p className="muted">Only the company owner can change the stages.</p>}

      <section className="card stack" aria-label="Stages">
        {live.map((s) => {
          const i = open.findIndex((o) => o.id === s.id);
          return (
            <StageRow
              key={`${s.id}:${s.name}:${s.probability}`}
              stage={s}
              disabled={!admin}
              onUp={i > 0 ? () => moveStage(i, -1) : undefined}
              onDown={i >= 0 && i < open.length - 1 ? () => moveStage(i, 1) : undefined}
              onSave={(patch) => run(() => api<Stage[]>(`${url}/${s.id}`, { method: 'PUT', body: patch }), `${s.name} saved.`)}
            />
          );
        })}
      </section>

      {admin && (
        <form
          className="card row"
          style={{ flexWrap: 'wrap' }}
          onSubmit={async (e) => {
            e.preventDefault();
            await run(() => api<Stage[]>(url, { method: 'POST', body: { name: name.trim(), probability: Number(probability) } }), `${name.trim()} added.`);
            setName('');
          }}
        >
          <div className="field" style={{ flex: 1, minWidth: 200 }}><label htmlFor="ns-name">New stage</label><input id="ns-name" className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="For example: Pilot" /></div>
          <div className="field" style={{ width: 120 }}><label htmlFor="ns-p">Chance (%)</label><input id="ns-p" type="number" min={0} max={100} className="input mono" value={probability} onChange={(e) => setProbability(e.target.value)} /></div>
          <button className="btn" style={{ alignSelf: 'end' }} disabled={!name.trim()}>Add before Won</button>
        </form>
      )}

      {archived.length > 0 && (
        <section className="card stack" aria-labelledby="arch-h">
          <h2 className="heading" id="arch-h">Archived</h2>
          {archived.map((s) => (
            <div key={s.id} className="row-between">
              <span>{s.name} <span className="code">{s.probability}%</span></span>
              {admin && <button className="btn btn-sm" onClick={() => run(() => api<Stage[]>(`${url}/${s.id}`, { method: 'PUT', body: { archived: false } }), `${s.name} restored.`)}>Restore</button>}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}

function StageRow({ stage, disabled, onUp, onDown, onSave }: {
  stage: Stage;
  disabled: boolean;
  onUp?: () => void;
  onDown?: () => void;
  onSave: (patch: { name?: string; probability?: number; archived?: boolean }) => void;
}) {
  const [name, setName] = useState(stage.name);
  const [p, setP] = useState(String(stage.probability));
  const fixed = stage.outcome !== 'open';
  const changed = name.trim() !== stage.name || (!fixed && Number(p) !== stage.probability);
  return (
    <form className="crm-stage-row" onSubmit={(e) => { e.preventDefault(); onSave({ name: name.trim(), ...(fixed ? {} : { probability: Number(p) }) }); }}>
      <span className="row" style={{ gap: 2 }}>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={disabled || !onUp} aria-label={`Move ${stage.name} up`} onClick={onUp}><ArrowUp size={16} aria-hidden /></button>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={disabled || !onDown} aria-label={`Move ${stage.name} down`} onClick={onDown}><ArrowDown size={16} aria-hidden /></button>
      </span>
      <span className="row">
        {fixed && <span className={`dot crm-dot tone-${outcomeTone(stage.outcome)}`} aria-hidden />}
        <input className="input" aria-label={`Name of ${stage.name}`} maxLength={60} disabled={disabled} value={name} onChange={(e) => setName(e.target.value)} />
      </span>
      <input className="input mono" type="number" min={0} max={100} aria-label={`Chance of winning at ${stage.name}, in per cent`} disabled={disabled || fixed} value={p} onChange={(e) => setP(e.target.value)} />
      <span className="row" style={{ gap: 6 }}>
        <button className="btn btn-sm" disabled={disabled || !changed}>Save</button>
        {!fixed && <button type="button" className="btn btn-sm btn-ghost" disabled={disabled} onClick={() => onSave({ archived: true })}>Archive</button>}
      </span>
    </form>
  );
}
