'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import '@/app/projects.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { PRIORITY, TASK_STATUS, type Priority, type ProjectOptions, type Task, type TaskStatus } from '@/lib/projects';
import { useApi } from '@/lib/useApi';

type Detail = Omit<Task, 'comments'> & { canEdit: boolean; canMove: boolean; comments: { id: string; authorName: string; body: string; createdAt: string }[] };

export default function TaskPage() {
  const { companyId, taskId } = useParams<{ companyId: string; taskId: string }>();
  const path = `/v1/companies/${companyId}/tasks/${taskId}`;
  const { data: t, error, setData } = useApi<Detail>(path);
  const [problem, setProblem] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [newItem, setNewItem] = useState('');
  const [editing, setEditing] = useState(false);

  /** Save a change. `shown` is the task as it will look, put on screen at once (a tick, a status). */
  async function save(body: object, shown?: Detail) {
    setProblem(null);
    if (shown) setData(shown);
    try {
      await api(path, { method: 'PUT', body });
      setData(await api<Detail>(path));
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The task could not be changed.');
      if (shown) setData(await api<Detail>(path).catch(() => t));
      return false;
    }
  }

  async function addComment(e: React.FormEvent) {
    e.preventDefault();
    setProblem(null);
    try {
      setData(await api<Detail>(`${path}/comments`, { method: 'POST', body: { body: comment } }));
      setComment('');
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The comment could not be added.');
    }
  }

  if (error) return <main className="page page-narrow"><BackLink fallback={{ href: `/c/${companyId}/tasks`, label: 'My tasks' }} /><ErrorNote message={error} /></main>;
  if (!t) return <PageSkeleton narrow />;
  const back = t.projectId ? { href: `/c/${companyId}/projects/${t.projectId}`, label: t.projectName } : { href: `/c/${companyId}/tasks`, label: 'My tasks' };

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: back.href, label: back.label ?? 'My tasks' }} name={t.title} />
        <div className="row-between">
          <h1 className="title">{t.title}</h1>
          {t.canEdit && !editing && <button className="btn btn-ghost" onClick={() => setEditing(true)}>Edit</button>}
        </div>
        <div className="project-facts">
          <Chip key={t.status} {...TASK_STATUS[t.status]} />
          <span>Who <b>{t.assigneeName ?? 'Nobody yet'}</b></span>
          <span>Due <b>{t.dueDate ? formatDate(t.dueDate) : 'No date'}</b></span>
          <span>Priority <b>{PRIORITY[t.priority]}</b></span>
          {t.projectCode && <span>Project <b>{t.projectCode}</b></span>}
        </div>
      </div>
      <ErrorNote message={problem} />

      {editing ? <EditTask companyId={companyId} task={t} onCancel={() => setEditing(false)} onSave={async (b) => { if (await save(b)) setEditing(false); }} />
        : t.description && <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{t.description}</p>}

      {t.canMove && (
        <label className="field" style={{ maxWidth: 240 }}><span className="label">Status</span>
          <select className="select" value={t.status} onChange={(e) => { const status = e.target.value as TaskStatus; void save({ status }, { ...t, status }); }}>
            {(Object.keys(TASK_STATUS) as TaskStatus[]).map((s) => <option key={s} value={s}>{TASK_STATUS[s].label}</option>)}
          </select>
        </label>
      )}

      <section className="card stack" aria-labelledby="cl-h">
        <h2 id="cl-h" className="heading" style={{ fontSize: 16 }}>Checklist</h2>
        {t.checklist.length === 0 && <p className="small muted" style={{ margin: 0 }}>No steps yet.</p>}
        <div className="checklist">
          {t.checklist.map((c, i) => (
            <label key={i}>
              <input type="checkbox" checked={c.done} disabled={!t.canMove}
                onChange={() => {
                  const checklist = t.checklist.map((x, j) => (j === i ? { ...x, done: !x.done } : x));
                  void save({ checklist }, { ...t, checklist });
                }} />
              <span className={`strike${c.done ? ' done' : ''}`}>{c.text}</span>
              {t.canMove && <button type="button" className="link-btn small" onClick={() => save({ checklist: t.checklist.filter((_, j) => j !== i) })} aria-label={`Remove “${c.text}”`}>Remove</button>}
            </label>
          ))}
        </div>
        {t.canMove && (
          <form className="row" style={{ gap: 8 }} onSubmit={async (e) => { e.preventDefault(); if (await save({ checklist: [...t.checklist, { text: newItem, done: false }] })) setNewItem(''); }}>
            <input className="input" value={newItem} onChange={(e) => setNewItem(e.target.value)} placeholder="Add a step" maxLength={200} required aria-label="New checklist step" />
            <button className="btn btn-sm">Add</button>
          </form>
        )}
      </section>

      <section className="card stack" aria-labelledby="cm-h">
        <h2 id="cm-h" className="heading" style={{ fontSize: 16 }}>Comments</h2>
        <div className="comments">
          {t.comments.length === 0 && <p className="small muted" style={{ margin: 0 }}>No comments yet.</p>}
          {t.comments.map((c) => (
            <div key={c.id} className="comment">
              <span className="who">{c.authorName}<span className="when">{new Date(c.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></span>
              <p>{c.body}</p>
            </div>
          ))}
        </div>
        <form className="stack" style={{ gap: 8 }} onSubmit={addComment}>
          <textarea className="textarea" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={2000} required placeholder="Write a comment" aria-label="Comment" />
          <div><button className="btn btn-primary btn-sm">Comment</button></div>
        </form>
      </section>
    </main>
  );
}

function EditTask({ companyId, task, onSave, onCancel }: { companyId: string; task: Detail; onSave: (b: object) => void; onCancel: () => void }) {
  const [options, setOptions] = useState<ProjectOptions | null>(null);
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? '');
  const [assignee, setAssignee] = useState(task.assigneeId ?? '');
  const [due, setDue] = useState(task.dueDate ?? '');
  const [priority, setPriority] = useState<Priority>(task.priority);
  useEffect(() => { api<ProjectOptions>(`/v1/companies/${companyId}/projects/options`).then(setOptions).catch(() => undefined); }, [companyId]);
  return (
    <form className="card stack" onSubmit={(e) => { e.preventDefault(); onSave({ title, description: description || null, assigneeId: assignee || null, dueDate: due || null, priority }); }}>
      <label className="field"><span className="label">Task</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} /></label>
      <div className="grid-3">
        <label className="field"><span className="label">Who does it</span>
          <select className="select" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">Nobody yet</option>
            {task.assigneeId && !options?.people.some((p) => p.id === task.assigneeId) && <option value={task.assigneeId}>{task.assigneeName}</option>}
            {options?.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Due</span><input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label className="field"><span className="label">Priority</span>
          <select className="select" value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            {(Object.keys(PRIORITY) as Priority[]).map((k) => <option key={k} value={k}>{PRIORITY[k]}</option>)}
          </select>
        </label>
      </div>
      <label className="field"><span className="label">Description</span><textarea className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} /></label>
      <div className="row" style={{ gap: 10 }}>
        <button className="btn btn-primary">Save changes</button>
        <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
