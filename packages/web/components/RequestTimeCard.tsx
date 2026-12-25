'use client';

import { Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import '@/app/desk-reports.css';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import type { RequestDetail, RequestTime } from '@/lib/desk';
import { formatDate, todayIso } from '@/lib/money';
import { hours, parseHours } from '@/lib/projects';
import { useApi } from '@/lib/useApi';

/** Time spent on a request: what is logged, a quick way to add one's own, and the project it goes to. Staff only. */
export function RequestTimeCard({ companyId, path, time, onSaved }: { companyId: string; path: string; time: RequestTime; onSaved: (d: RequestDetail) => void }) {
  const [adding, setAdding] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [date, setDate] = useState(todayIso());
  const [h, setH] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data: choices } = useApi<{ projects: { id: string; name: string }[] }>(choosing ? `${path}/projects` : null);
  if (!time.canLog && !time.canChoose && !time.project && time.entries.length === 0) return null;

  async function run(fn: () => Promise<RequestDetail>, otherwise: string): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    try {
      onSaved(await fn());
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : otherwise);
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function log(e: React.FormEvent) {
    e.preventDefault();
    const value = parseHours(h);
    if (value === null) return setProblem('Hours are above zero and at most 24, like 1.5 or 0.25.');
    if (await run(() => api<RequestDetail>(`${path}/time`, { method: 'POST', body: { date, hours: value, note: note || null } }), 'The time could not be saved.')) {
      setH('');
      setNote('');
      setAdding(false);
    }
  }

  return (
    <section className="card stack" aria-labelledby="time-h">
      <div className="row-between">
        <h2 id="time-h" className="heading" style={{ fontSize: 16 }}>{time.everyones ? 'Time' : 'Your time'}</h2>
        {time.canLog && !adding && <button className="btn btn-sm" onClick={() => setAdding(true)}>Log time</button>}
      </div>
      <p className="small" style={{ margin: 0 }}>
        {time.hours > 0 ? <><b className="figure">{hours(time.hours)}</b> {time.hours === 1 ? 'hour' : 'hours'} logged. </> : time.project ? 'None logged yet. ' : ''}
        {time.project ? <span className="muted">Goes to {time.project.id ? <Link href={`/c/${companyId}/projects/${time.project.id}`}>{time.project.name}</Link> : time.project.name}{time.project.open ? '.' : ', which is closed.'}</span>
          : <span className="muted">There is no project for this request’s time to go to{time.canChoose ? '. Choose one, or set one on the client’s support plan.' : ', so none can be logged.'}</span>}
        {time.canChoose && !choosing && <> <button type="button" className="link-btn" style={{ padding: 0, fontSize: 'inherit' }} onClick={() => setChoosing(true)}>{time.project ? 'Change' : 'Choose a project'}</button></>}
      </p>
      {choosing && (
        <label className="field"><span className="label">Time goes to</span>
          <select className="select" disabled={busy || !choices} value={time.project?.id ?? ''} onChange={async (e) => {
            if (await run(() => api<RequestDetail>(`${path}/project`, { method: 'PUT', body: { projectId: e.target.value || null } }), 'The project could not be changed.')) setChoosing(false);
          }}>
            <option value="">{choices && choices.projects.length === 0 ? 'This client has no open project' : time.project ? 'As the support plan says' : 'Choose a project'}</option>
            {time.project?.id && !choices?.projects.some((p) => p.id === time.project!.id) && <option value={time.project.id}>{time.project.name}</option>}
            {choices?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <span className="hint">Time already logged stays where it is.</span>
        </label>
      )}
      {adding && (
        <form className="stack" style={{ gap: 10 }} onSubmit={log} aria-label="Log your time">
          <div className="rt-pair">
            <label className="field"><span className="label">Day</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
            <label className="field"><span className="label">Hours</span><input className="input figure" inputMode="decimal" value={h} onChange={(e) => setH(e.target.value)} placeholder="1.5" required autoFocus /></label>
          </div>
          <label className="field"><span className="label">Note</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="What you did" /><span className="hint">For staff. Clients never see it, or who spent how long.</span></label>
          <div className="row" style={{ gap: 8 }}><button className="btn btn-sm btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save time'}</button><button type="button" className="btn btn-sm btn-ghost" onClick={() => { setAdding(false); setProblem(null); }}>Cancel</button></div>
        </form>
      )}
      <ErrorNote message={problem} />
      {time.entries.length > 0 && (
        <ul className="rt-list">
          {time.entries.map((e) => (
            <li key={e.id}>
              <span><b className="figure">{hours(e.hours)}</b> {time.everyones ? `${e.by.name}, ` : ''}{formatDate(e.date)}{!e.billable && ', not billable'}{e.note && <span className="small muted" style={{ display: 'block' }}>{e.note}</span>}</span>
              {e.canRemove && <button className="btn btn-ghost btn-icon" disabled={busy} aria-label={`Delete ${hours(e.hours)} hours on ${formatDate(e.date)}`} onClick={() => void run(async () => { await api(`/v1/companies/${companyId}/time/${e.id}`, { method: 'DELETE' }); return api<RequestDetail>(path); }, 'The time could not be deleted.')}><Trash2 size={15} aria-hidden /></button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
