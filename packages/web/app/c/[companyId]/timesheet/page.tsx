'use client';

import { ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import '@/app/projects.css';
import { ErrorNote } from '@/components/ErrorNote';
import { ProjectTabs } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { addDaysIso, formatDate, todayIso } from '@/lib/money';
import { hours, parseHours, type ProjectOptions, type Task, type TimeEntry } from '@/lib/projects';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

interface Week {
  userId: string;
  weekStart: string;
  days: string[];
  rows: { projectId: string; projectCode: string; projectName: string; taskId: string | null; taskTitle: string | null; request: TimeEntry['request']; hours: number[]; total: number }[];
  dayTotals: number[];
  total: number;
  entries: TimeEntry[];
}

const dayName = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });

/** The task or the help desk request time was spent on. */
function WorkedOn({ companyId, of }: { companyId: string; of: { taskTitle: string | null; request: TimeEntry['request'] } }) {
  if (!of.request) return <>{of.taskTitle ?? 'No task'}</>;
  return of.request.number ? <Link href={`/c/${companyId}/help-desk/${of.request.id}`}>Request {of.request.number}</Link> : <>A request that is no longer yours</>;
}

export default function TimesheetPage() {
  return <Suspense fallback={<PageSkeleton />}><Timesheet /></Suspense>;
}

/** One person's week, Monday to Sunday, and a quick way to log time. */
function Timesheet() {
  const { companyId } = useParams<{ companyId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const { can, me } = useCompany();
  const today = todayIso();
  const week = /^\d{4}-\d{2}-\d{2}$/.test(params.get('week') ?? '') ? params.get('week')! : today;
  const person = can('projects:view') && params.get('person') ? params.get('person')! : me.id;
  const { data, error, reload } = useApi<Week>(`/v1/companies/${companyId}/timesheet?week=${week}${person !== me.id ? `&userId=${encodeURIComponent(person)}` : ''}`);
  const { data: options } = useApi<ProjectOptions>(`/v1/companies/${companyId}/projects/options`);
  const mine = person === me.id;
  const go = (w: string, p = person) => router.replace(`/c/${companyId}/timesheet?week=${w}${p !== me.id ? `&person=${p}` : ''}`);

  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [date, setDate] = useState(today);
  const [h, setH] = useState('');
  const [note, setNote] = useState('');
  const [billable, setBillable] = useState(true);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    setTaskId('');
    if (!projectId) return setTasks([]);
    // Only the open tasks someone can see: all of them with projects:view, otherwise their own.
    api<Task[]>(`/v1/companies/${companyId}/tasks?open=true`).then((all) => setTasks(all.filter((t) => t.projectId === projectId))).catch(() => setTasks([]));
  }, [companyId, projectId]);

  async function log(e: React.FormEvent) {
    e.preventDefault();
    const value = parseHours(h);
    if (value === null) return setProblem('Hours are above zero and at most 24, like 1.5 or 0.25.');
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/time`, { method: 'POST', body: { projectId, taskId: taskId || null, date, hours: value, note: note || null, billable } });
      setH('');
      setNote('');
      if (date < data!.weekStart || date > data!.days[6]!) go(date);
      else reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The time could not be saved.');
    }
  }

  async function remove(id: string) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/time/${id}`, { method: 'DELETE' });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The time could not be deleted.');
    }
  }

  const who = options?.people.find((p) => p.id === person)?.name ?? (mine ? me.name : '');

  return (
    <main className="page">
      <ProjectTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Timesheet</h1>
        <div className="week-nav">
          {can('projects:view') && options && (
            <select className="select task-status" value={person} onChange={(e) => go(data?.weekStart ?? week, e.target.value)} aria-label="Whose week">
              {options.people.map((p) => <option key={p.id} value={p.id}>{p.id === me.id ? 'You' : p.name}</option>)}
            </select>
          )}
          <button className="btn btn-ghost btn-icon" onClick={() => data && go(addDaysIso(data.weekStart, -7))} aria-label="Week before"><ChevronLeft size={18} aria-hidden /></button>
          <button className="btn btn-ghost btn-sm" onClick={() => go(today)}>This week</button>
          <button className="btn btn-ghost btn-icon" onClick={() => data && go(addDaysIso(data.weekStart, 7))} aria-label="Week after"><ChevronRight size={18} aria-hidden /></button>
        </div>
      </div>
      <p className="lead">
        {data ? <>{mine ? 'You logged' : `${who} logged`} <b className="figure">{hours(data.total)}</b> hours in the week of {formatDate(data.weekStart)}.</> : ' '}
      </p>
      <ErrorNote message={error ?? problem} />

      {mine && (
        <form className="card inline-form time-form" onSubmit={log} aria-label="Log time">
          <label className="field"><span className="label">Project</span>
            <select className="select" value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
              <option value="">Choose…</option>
              {options?.projects.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.code}</option>)}
            </select>
          </label>
          <label className="field"><span className="label">Task <span className="muted">(optional)</span></span>
            <select className="select" value={taskId} onChange={(e) => setTaskId(e.target.value)} disabled={!projectId}>
              <option value="">No task</option>
              {tasks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
            </select>
          </label>
          <label className="field"><span className="label">Day</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
          <label className="field"><span className="label">Hours</span><input className="input figure" inputMode="decimal" value={h} onChange={(e) => setH(e.target.value)} placeholder="1.5" required /></label>
          <label className="field time-note"><span className="label">Note</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="What you worked on" /></label>
          <label className="row small time-billable" style={{ gap: 8 }}><input type="checkbox" checked={billable} onChange={(e) => setBillable(e.target.checked)} /> Billable</label>
          <button className="btn btn-primary">Log time</button>
        </form>
      )}
      {mine && options && options.projects.length === 0 && (
        <p className="small muted">There are no open projects you can log time on yet. Time goes against a project you work on.</p>
      )}

      {data && (
        <div className="table-wrap">
          <table className="table timesheet">
            <thead>
              <tr>
                <th>Project and task</th>
                {data.days.map((d) => <th key={d} className={`day num${d === today ? ' today' : ''}`}>{dayName(d)}</th>)}
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.length === 0 && <tr><td colSpan={9} className="muted small">No time this week.</td></tr>}
              {data.rows.map((r) => (
                <tr key={`${r.projectId}:${r.taskId ?? r.request?.id ?? ''}`}>
                  <td>
                    {can('projects:view') ? <Link href={`/c/${companyId}/projects/${r.projectId}`}>{r.projectName}</Link> : r.projectName}
                    <span className="small muted" style={{ display: 'block' }}><WorkedOn companyId={companyId} of={r} /></span>
                  </td>
                  {r.hours.map((x, i) => <td key={i} className={`day num figure${x ? '' : ' empty-day'}${data.days[i] === today ? ' today' : ''}`}>{x ? hours(x) : '·'}</td>)}
                  <td className="num figure"><b>{hours(r.total)}</b></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Each day</td>
                {data.dayTotals.map((x, i) => <td key={i} className={`day num figure${data.days[i] === today ? ' today' : ''}`}>{x ? hours(x) : '·'}</td>)}
                <td className="num figure">{hours(data.total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {data && data.entries.length > 0 && (
        <section className="stack" aria-labelledby="entries-h">
          <h2 id="entries-h" className="heading" style={{ fontSize: 16 }}>Entries this week</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Day</th><th>Project and task</th><th>Note</th><th>Billing</th><th className="num">Hours</th><th /></tr></thead>
              <tbody>
                {data.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="small">{formatDate(e.date)}</td>
                    <td className="small">{e.projectName}<span className="muted" style={{ display: 'block' }}><WorkedOn companyId={companyId} of={e} /></span></td>
                    <td className="small">{e.note ?? <span className="muted">None</span>}</td>
                    <td className="small">{e.billing === 'invoiced' ? `On ${e.invoiceNumber}` : e.billing === 'draft' ? 'On a draft invoice' : e.billable ? 'Billable' : 'Not billable'}</td>
                    <td className="num figure">{hours(e.hours)}</td>
                    <td className="num">
                      {!e.billing && (mine || can('projects:edit')) && (
                        <button className="btn btn-ghost btn-icon" onClick={() => remove(e.id)} aria-label={`Delete ${hours(e.hours)} hours on ${formatDate(e.date)}`}><Trash2 size={16} aria-hidden /></button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
