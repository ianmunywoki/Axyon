'use client';

import { ListChecks } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
import '@/app/projects.css';
import { CountUp } from '@/components/CountUp';
import { ErrorNote } from '@/components/ErrorNote';
import { ProjectTabs } from '@/components/ProjectTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { useFlip } from '@/lib/motion';
import { PRIORITY, regroupMine, TASK_STATUS, type MyTasks, type Task, type TaskStatus } from '@/lib/projects';
import { useApi } from '@/lib/useApi';

/** Everyone's own list: what is late, what is due today, then the rest. */
export default function MyTasksPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, reload, setData } = useApi<MyTasks>(`/v1/companies/${companyId}/tasks/mine`);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  // The task you just changed: its status lands and, once done, it is crossed out as it arrives.
  const [changed, setChanged] = useState<string | null>(null);
  // A task you tick slides to "Done this week" (and back); new ones fade in.
  const lists = useRef<HTMLDivElement>(null);
  useFlip(lists, data ? [data.overdue, data.dueToday, data.later, data.recentlyDone].map((g) => g.map((t) => t.id).join()).join('|') : '');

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
    // Show the change at once; the server's answer then replaces it (or puts it back).
    setChanged(t.id);
    setData((d) => d && regroupMine(d, t.id, status));
    try {
      await api(`/v1/companies/${companyId}/tasks/${t.id}`, { method: 'PUT', body: { status } });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The task could not be changed.');
      reload();
    }
  }

  const open = data ? data.overdue.length + data.dueToday.length + data.later.length : 0;
  const group = (label: string, tasks: Task[], tone?: string) => tasks.length > 0 && (
    <section aria-label={label}>
      <h2 className={`task-group-title${tone ? ` ${tone}` : ''}`}>{label} · {tasks.length}</h2>
      <div className="task-list card" style={{ padding: 6 }}>
        {tasks.map((t) => <TaskRow key={t.id} companyId={companyId} task={t} today={data!.today} onMove={move} fresh={changed === t.id} />)}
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
            : <>{data.overdue.length > 0 && <><span className="tone-critical"><CountUp value={data.overdue.length} format={String} /> late</span>, </>}<CountUp value={data.dueToday.length} format={String} /> due today, <CountUp value={data.later.length} format={String} /> coming up.</>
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
      <div ref={lists} className="stack">
        {data && (
          <>
            {group('Late', data.overdue, 'tone-critical')}
            {group('Due today', data.dueToday)}
            {group('Coming up', data.later)}
            {group('Done this week', data.recentlyDone)}
          </>
        )}
      </div>
    </main>
  );
}

function TaskRow({ companyId, task: t, today, onMove, fresh }: { companyId: string; task: Task; today: string; onMove: (t: Task, s: TaskStatus) => void; fresh: boolean }) {
  const late = t.status !== 'done' && t.dueDate && t.dueDate < today;
  const href = `/c/${companyId}/tasks/${t.id}`;
  return (
    <div className={`task-row${t.status === 'done' ? ' done' : ''}${fresh ? ' is-fresh' : ''}`} data-key={t.id}>
      <input type="checkbox" checked={t.status === 'done'} onChange={(e) => onMove(t, e.target.checked ? 'done' : 'todo')} aria-label={`Mark “${t.title}” ${t.status === 'done' ? 'not done' : 'done'}`} />
      <div>
        <Link href={href} className="task-title strike">{t.title}</Link>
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
