'use client';

import { ListChecks } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/projects.css';
import { ErrorNote } from '@/components/ErrorNote';
import { ProjectTabs } from '@/components/ProjectTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { PRIORITY, TASK_STATUS, type Task, type TaskStatus } from '@/lib/projects';
import { useApi } from '@/lib/useApi';

interface Mine { today: string; overdue: Task[]; dueToday: Task[]; later: Task[]; recentlyDone: Task[] }

/** Everyone's own list: what is late, what is due today, then the rest. */
export default function MyTasksPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, reload } = useApi<Mine>(`/v1/companies/${companyId}/tasks/mine`);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setProblem(null);
    try {
      // A personal task: no project, for yourself. Anyone may add one.
      await api(`/v1/companies/${companyId}/tasks`, { method: 'POST', body: { title, dueDate: due || null } });
      setTitle('');
      setDue('');
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The task could not be added.');
    }
  }

  async function move(t: Task, status: TaskStatus) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/tasks/${t.id}`, { method: 'PUT', body: { status } });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The task could not be changed.');
    }
  }

  const open = data ? data.overdue.length + data.dueToday.length + data.later.length : 0;
  const group = (label: string, tasks: Task[], tone?: string) => tasks.length > 0 && (
    <section aria-label={label}>
      <h2 className={`task-group-title${tone ? ` ${tone}` : ''}`}>{label} · {tasks.length}</h2>
      <div className="task-list card" style={{ padding: 6 }}>
        {tasks.map((t) => <TaskRow key={t.id} companyId={companyId} task={t} today={data!.today} onMove={move} />)}
      </div>
    </section>
  );

  return (
    <main className="page page-narrow">
      <ProjectTabs companyId={companyId} />
      <h1 className="title">My tasks</h1>
      <p className="lead">
        {data ? (
          open === 0 ? 'Nothing on your list. Enjoy the quiet.'
            : <>{data.overdue.length > 0 && <><span className="tone-critical">{data.overdue.length} late</span>, </>}{data.dueToday.length} due today, {data.later.length} coming up.</>
        ) : ' '}
      </p>
      <ErrorNote message={error ?? problem} />
      <form className="card inline-form" onSubmit={add} aria-label="Add a task for yourself">
        <label className="field" style={{ gridColumn: 'span 2' }}><span className="label">Add a task for yourself</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} placeholder="Call the landlord about the lease" />
        </label>
        <label className="field"><span className="label">Due</span><input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <button className="btn btn-primary">Add</button>
      </form>
      {data && open === 0 && data.recentlyDone.length === 0 && (
        <div className="card empty"><ListChecks size={24} aria-hidden className="muted" /><p className="heading">No tasks</p><p className="muted">Tasks given to you in a project show up here, with your own.</p></div>
      )}
      {data && (
        <>
          {group('Late', data.overdue, 'tone-critical')}
          {group('Due today', data.dueToday)}
          {group('Coming up', data.later)}
          {group('Done this week', data.recentlyDone)}
        </>
      )}
    </main>
  );
}

function TaskRow({ companyId, task: t, today, onMove }: { companyId: string; task: Task; today: string; onMove: (t: Task, s: TaskStatus) => void }) {
  const late = t.status !== 'done' && t.dueDate && t.dueDate < today;
  const href = `/c/${companyId}/tasks/${t.id}`;
  return (
    <div className={`task-row${t.status === 'done' ? ' done' : ''}`}>
      <input type="checkbox" checked={t.status === 'done'} onChange={(e) => onMove(t, e.target.checked ? 'done' : 'todo')} aria-label={`Mark “${t.title}” ${t.status === 'done' ? 'not done' : 'done'}`} />
      <div>
        <Link href={href} className="task-title">{t.title}</Link>
        <div className="task-meta">
          {t.projectName ? `${t.projectCode} · ${t.projectName}` : 'Personal'}
          {t.dueDate && <> · <span className={late ? 'tone-critical' : undefined}>due {formatDate(t.dueDate)}</span></>}
          {t.priority !== 'normal' && <> · {PRIORITY[t.priority]}</>}
          {t.checklist.length > 0 && <> · {t.checklist.filter((c) => c.done).length}/{t.checklist.length}</>}
        </div>
      </div>
      <select className="select task-status" value={t.status} onChange={(e) => onMove(t, e.target.value as TaskStatus)} aria-label="Status">
        {(Object.keys(TASK_STATUS) as TaskStatus[]).map((s) => <option key={s} value={s}>{TASK_STATUS[s].label}</option>)}
      </select>
    </div>
  );
}
