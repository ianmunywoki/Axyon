'use client';

import { LayoutTemplate, Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import '@/app/projects.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink, LinkedCard, LinkedRow } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { FilesSection } from '@/components/FilesSection';
import { ProjectForm } from '@/components/ProjectForm';
import { Chip } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { canOpen } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import type { AttachmentList } from '@/lib/attachments';
import { forClient, type ProjectConnections } from '@/lib/connections';
import { CHANNELS, STATUS } from '@/lib/labels';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { projectDates,
  BILLING, hours, PRIORITY, PRIORITY_RANK, PROJECT_STATUS, TASK_RANK, TASK_STATUS,
  type Priority, type ProjectDetail, type ProjectOptions, type Task, type TimeBill, type TimeEntry,
} from '@/lib/projects';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

const kes = (c: number) => formatMoney(c).replace(/\.00$/, '');

const TASK_COLUMNS: Record<'title' | 'who' | 'due' | 'priority' | 'status', Column<Task>> = {
  title: { value: (t) => t.title },
  who: { value: (t) => t.assigneeName },
  due: { value: (t) => t.dueDate },
  priority: { value: (t) => PRIORITY_RANK[t.priority] },
  status: { value: (t) => TASK_RANK[t.status] },
};
const TIME_COLUMNS: Record<'date' | 'who' | 'task' | 'hours' | 'billing', Column<TimeEntry>> = {
  date: { value: (e) => e.date, first: 'desc' },
  who: { value: (e) => e.userName },
  task: { value: (e) => e.taskTitle },
  hours: { value: (e) => e.hours, first: 'desc' },
  billing: { value: (e) => (e.billing === 'invoiced' ? 3 : e.billing === 'draft' ? 2 : e.billable ? 0 : 1) },
};

export default function ProjectPage() {
  const { companyId, projectId } = useParams<{ companyId: string; projectId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data: p, error, reload } = useApi<ProjectDetail>(`/v1/companies/${companyId}/projects/${projectId}`);
  // The client, the deal it came from, its invoices and payments: each only if this person may see it.
  const linked = useApi<ProjectConnections>(`/v1/companies/${companyId}/projects/${projectId}/connections`);
  // Every file on the project, its tasks and their comments.
  const { data: files, reload: reloadFiles } = useApi<AttachmentList>(`/v1/companies/${companyId}/attachments?on=project&id=${projectId}`);
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const today = todayIso();

  const back = <BackLink fallback={{ href: `/c/${companyId}/projects`, label: 'Projects' }} name={p?.name} />;
  if (error) return <main className="page">{back}<ErrorNote message={error} /></main>;
  if (!p) return <PageSkeleton />;
  const refresh = () => {
    reload();
    linked.reload();
  };

  const share = p.budget ? p.timeValue / p.budget : null;

  return (
    <main className="page">
      <div className="stack" style={{ gap: 4 }}>
        {back}
        <div className="row-between">
          <h1 className="title">{p.name}</h1>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {can('documents:create') && !editing && <Link className="btn btn-ghost" href={`/c/${companyId}/documents/new?project=${projectId}`}><LayoutTemplate size={16} aria-hidden /> Make a document</Link>}
            {can('projects:edit') && !editing && <button className="btn btn-ghost" onClick={() => setEditing(true)}><Pencil size={16} aria-hidden /> Edit</button>}
          </div>
        </div>
        <div className="row" style={{ gap: 10 }}>
          <span className="code">{p.code}</span>
          <Chip {...PROJECT_STATUS[p.status]} />
        </div>
      </div>

      {editing ? (
        <div className="card">
          <ProjectForm companyId={companyId} project={p} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />
        </div>
      ) : (
        <>
          <div className="project-facts">
            <span>Client <b>{p.clientId && can('clients:view') ? <Link href={`/c/${companyId}/clients/${p.clientId}`}>{p.clientName}</Link> : p.clientName ?? 'Internal'}</b></span>
            {linked.data?.deal && <span>From deal <b><Link href={`/c/${companyId}/pipeline/deals/${linked.data.deal.id}`}>{linked.data.deal.title}</Link></b></span>}
            <span>Owner <b>{p.ownerName}</b></span>
            {p.division && <span>Division <b>{p.division}</b></span>}
            <span>Dates <b>{projectDates(p.startDate, p.endDate)}</b></span>
            <span>Billing <b>{BILLING[p.billingType]}</b></span>
          </div>
          {p.description && <p className="muted" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{p.description}</p>}
        </>
      )}

      <section className="card budget-line" aria-labelledby="budget-h">
        <h2 id="budget-h" className="heading" style={{ fontSize: 16 }}>Time and budget</h2>
        <p style={{ margin: 0 }}>
          <b className="figure">{hours(p.hours)}</b> hours logged, <span className="figure">{hours(p.billableHours)}</span> of them billable
          {p.billingType === 'time_and_materials' && <>; <span className="figure">{hours(p.unbilledHours)}</span> not billed yet</>}.
        </p>
        {share !== null ? (
          <>
            <div className="budget-track" role="img" aria-label={`${Math.round(share * 100)}% of the budget used`}>
              <div className={`budget-fill${share > 1 ? ' over' : ''}`} style={{ width: `${Math.min(100, share * 100)}%` }} />
            </div>
            <p className="small" style={{ margin: 0 }}>
              <span className={share > 1 ? 'tone-critical' : undefined}><b className="figure">{kes(p.timeValue)}</b> of the <span className="figure">{kes(p.budget!)}</span> budget used</span>
              {share > 1 ? <> · <span className="tone-critical">over by <span className="figure">{kes(p.timeValue - p.budget!)}</span></span></> : <> · <span className="figure">{kes(p.budget! - p.timeValue)}</span> left</>}
            </p>
          </>
        ) : (
          <p className="small muted" style={{ margin: 0 }}>No budget set{p.timeValue > 0 ? <>. Time so far comes to <span className="figure">{kes(p.timeValue)}</span> at your rates.</> : '.'}</p>
        )}
        {p.someTimeUnrated && <p className="small muted" style={{ margin: 0 }}>Some time has no hourly rate, so it isn’t counted against the budget. Set rates in Edit.</p>}
      </section>

      {linked.data && <ProjectLinks c={linked.data} companyId={companyId} projectName={p.name} />}

      <ErrorNote message={problem} />
      <TasksSection companyId={companyId} project={p} today={today} onChange={refresh} />
      <FilesSection companyId={companyId} on={{ on: 'project', id: p.id }} list={files} onChange={reloadFiles} here="this project" />
      <TimeSection companyId={companyId} project={p} onChange={refresh} onProblem={setProblem}
        onDraft={(id) => router.push(`/c/${companyId}/invoices/new?timeBill=${id}`)} />
      {p.canBill && p.bills.length > 0 && <BillsSection companyId={companyId} project={p} onChange={refresh} onProblem={setProblem} />}
    </main>
  );
}

function TasksSection({ companyId, project, today, onChange }: { companyId: string; project: ProjectDetail; today: string; onChange: () => void }) {
  const router = useRouter();
  const { can } = useCompany();
  const { sorted, sort, toggle } = useSort('project-tasks', project.tasks, TASK_COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((t) => t.id).join());
  const [adding, setAdding] = useState(false);
  const { data: options } = useApi<ProjectOptions>(adding ? `/v1/companies/${companyId}/projects/options` : null);
  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [priority, setPriority] = useState<Priority>('normal');
  const [error, setError] = useState<string | null>(null);
  const open = project.tasks.filter((t) => t.status !== 'done').length;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/tasks`, { method: 'POST', body: { title, projectId: project.id, assigneeId: assignee || null, dueDate: due || null, priority } });
      setTitle('');
      setDue('');
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The task could not be added.');
    }
  }

  return (
    <section className="stack" aria-labelledby="tasks-h">
      <div className="row-between">
        <h2 id="tasks-h" className="heading" style={{ fontSize: 18 }}>Tasks <span className="muted small">{open} open</span></h2>
        {can('projects:create') && !adding && ['planned', 'active', 'on_hold'].includes(project.status) && (
          <button className="btn btn-ghost btn-sm" onClick={() => setAdding(true)}><Plus size={16} aria-hidden /> Add task</button>
        )}
      </div>
      {adding && (
        <form className="card inline-form" onSubmit={add}>
          <label className="field" style={{ gridColumn: 'span 2' }}><span className="label">Task</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} autoFocus /></label>
          <label className="field"><span className="label">Who does it</span>
            <select className="select" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">Nobody yet</option>
              {options?.people.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
          <label className="field"><span className="label">Due</span><input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
          <label className="field"><span className="label">Priority</span>
            <select className="select" value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
              {(Object.keys(PRIORITY) as Priority[]).map((k) => <option key={k} value={k}>{PRIORITY[k]}</option>)}
            </select>
          </label>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary btn-sm">Add</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>Done</button>
          </div>
          <div style={{ gridColumn: '1 / -1' }}><ErrorNote message={error} /></div>
        </form>
      )}
      {project.tasks.length === 0 ? <p className="muted small">No tasks yet.</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <SortTh k="title" sort={sort} onSort={toggle}>Task</SortTh>
                <SortTh k="who" sort={sort} onSort={toggle}>Who</SortTh>
                <SortTh k="due" sort={sort} onSort={toggle}>Due</SortTh>
                <SortTh k="priority" sort={sort} onSort={toggle}>Priority</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((t) => {
                const late = t.status !== 'done' && t.dueDate && t.dueDate < today;
                const href = `/c/${companyId}/tasks/${t.id}`;
                return (
                  <tr key={t.id} data-key={t.id} className="link" onClick={() => router.push(href)}>
                    <td><Link href={href}>{t.title}</Link>{t.checklist.length > 0 && <span className="small muted" style={{ display: 'block' }}>{t.checklist.filter((c) => c.done).length} of {t.checklist.length} done</span>}</td>
                    <td className="small">{t.assigneeName ?? <span className="muted">Nobody yet</span>}</td>
                    <td className={`small${late ? ' tone-critical' : ''}`}>{t.dueDate ? formatDate(t.dueDate) : <span className="muted">No date</span>}{late && ' · late'}</td>
                    <td className="small">{PRIORITY[t.priority]}</td>
                    <td><Chip {...TASK_STATUS[t.status]} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function TimeSection({ companyId, project, onChange, onProblem, onDraft }: {
  companyId: string; project: ProjectDetail; onChange: () => void; onProblem: (m: string | null) => void; onDraft: (id: string) => void;
}) {
  const { sorted, sort, toggle } = useSort('project-time', project.time, TIME_COLUMNS, { key: 'date', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((e) => e.id).join());
  const billing = project.canBill && project.billingType === 'time_and_materials';
  const canSeeInvoices = useCompany().can('invoices:view');
  const billable = useMemo(() => project.time.filter((e) => e.billable && !e.billing), [project.time]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [groupBy, setGroupBy] = useState<'task' | 'person'>('task');
  const [busy, setBusy] = useState(false);
  const pickedHours = billable.filter((e) => picked.has(e.id)).reduce((t, e) => t + e.hours, 0);
  const flip = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function bill() {
    setBusy(true);
    onProblem(null);
    try {
      const draft = await api<TimeBill>(`/v1/companies/${companyId}/projects/${project.id}/time-bills`, { method: 'POST', body: { entryIds: [...picked], groupBy } });
      onDraft(draft.id);
    } catch (err) {
      onProblem(err instanceof ApiError ? err.message : 'The draft invoice could not be made.');
      setBusy(false);
      onChange();
    }
  }

  return (
    <section className="stack" aria-labelledby="time-h">
      <div className="row-between">
        <h2 id="time-h" className="heading" style={{ fontSize: 18 }}>Time</h2>
        <Link className="btn btn-ghost btn-sm" href={`/c/${companyId}/timesheet`}><Plus size={16} aria-hidden /> Log time</Link>
      </div>
      {billing && billable.length > 0 && (
        <div className="bill-bar">
          <span className="small">
            {picked.size === 0
              ? <>Pick billable time below to put it on an invoice for {project.clientName ?? 'the client'}.</>
              : <><b className="figure">{hours(pickedHours)}</b> hours picked</>}
          </span>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="link-btn small" onClick={() => setPicked(picked.size === billable.length ? new Set() : new Set(billable.map((e) => e.id)))}>
              {picked.size === billable.length ? 'Clear' : 'Pick all unbilled'}
            </button>
            <label className="small row" style={{ gap: 6 }}>One line per
              <select className="select task-status" value={groupBy} onChange={(e) => setGroupBy(e.target.value as 'task' | 'person')}>
                <option value="task">task</option>
                <option value="person">person</option>
              </select>
            </label>
            <button className="btn btn-primary btn-sm" disabled={picked.size === 0 || busy} onClick={bill}>Make a draft invoice</button>
          </div>
        </div>
      )}
      {project.time.length === 0 ? <p className="muted small">No time logged yet.</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                {billing && <th style={{ width: 36 }}><span className="sr-only">Pick</span></th>}
                <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
                <SortTh k="who" sort={sort} onSort={toggle}>Who</SortTh>
                <SortTh k="task" sort={sort} onSort={toggle}>Task and note</SortTh>
                <SortTh k="billing" sort={sort} onSort={toggle}>Billing</SortTh>
                <SortTh k="hours" sort={sort} onSort={toggle} num>Hours</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((e) => (
                <tr key={e.id} data-key={e.id}>
                  {billing && (
                    <td>{e.billable && !e.billing && (
                      <input type="checkbox" checked={picked.has(e.id)} onChange={() => flip(e.id)} aria-label={`Bill ${hours(e.hours)} hours by ${e.userName} on ${formatDate(e.date)}`} />
                    )}</td>
                  )}
                  <td className="small">{formatDate(e.date)}</td>
                  <td className="small">{e.userName}</td>
                  <td className="small">{e.taskTitle ?? <span className="muted">No task</span>}{e.note && <span className="muted" style={{ display: 'block' }}>{e.note}</span>}</td>
                  <td className="small">
                    {e.billing === 'invoiced' ? (canSeeInvoices ? <Link href={`/c/${companyId}/invoices/${e.invoiceId}`}>{e.invoiceNumber}</Link> : 'Invoiced')
                      : e.billing === 'draft' ? 'On a draft invoice'
                      : e.billable ? 'Billable' : <span className="muted">Not billable</span>}
                  </td>
                  <td className="num figure">{hours(e.hours)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={billing ? 5 : 4}>{project.time.length} entr{project.time.length === 1 ? 'y' : 'ies'}</td>
                <td className="num figure">{hours(project.time.reduce((t, e) => t + e.hours, 0))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

function BillsSection({ companyId, project, onChange, onProblem }: {
  companyId: string; project: ProjectDetail; onChange: () => void; onProblem: (m: string | null) => void;
}) {
  const [confirm, setConfirm] = useState<string | null>(null);
  async function remove(id: string) {
    setConfirm(null);
    try {
      await api(`/v1/companies/${companyId}/time-bills/${id}`, { method: 'DELETE' });
      onChange();
    } catch (err) {
      onProblem(err instanceof ApiError ? err.message : 'The draft could not be deleted.');
    }
  }
  return (
    <section className="stack" aria-labelledby="bills-h">
      <h2 id="bills-h" className="heading" style={{ fontSize: 18 }}>Invoices from time</h2>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Invoice</th><th>Started</th><th className="num">Hours</th><th className="num">Amount</th><th /></tr></thead>
          <tbody>
            {project.bills.map((b) => (
              <tr key={b.id}>
                <td>{b.status === 'invoiced' ? <Link href={`/c/${companyId}/invoices/${b.invoiceId}`}>{b.invoiceNumber}</Link> : <Chip label="Draft" tone="neutral" />}</td>
                <td className="small">{formatDate(b.createdAt.slice(0, 10))}</td>
                <td className="num figure">{hours(b.hours)}</td>
                <td className="num figure">{b.invoiceTotal === null ? <span className="muted">Not issued</span> : formatMoney(b.invoiceTotal)}</td>
                <td className="num">
                  {b.status === 'draft' && (
                    <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                      <Link className="btn btn-ghost btn-sm" href={`/c/${companyId}/invoices/new?timeBill=${b.id}`}>Open draft</Link>
                      <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(b.id)}>Delete draft</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {confirm && (
        <ConfirmDialog
          title="Delete this draft?"
          body="Its time goes back to unbilled, ready to put on another invoice."
          confirm="Delete draft"
          danger
          onConfirm={() => remove(confirm)}
          onCancel={() => setConfirm(null)}
        />
      )}
      <p className="small muted">{project.code}: time on an issued invoice stays with it. Correct an issued invoice with a credit note.</p>
    </section>
  );
}

const kesShort = (c: number) => formatMoney(c).replace(/\.00$/, '');

/** Where the project meets the other modules: its client's money, the deal it came from, and its time. */
function ProjectLinks({ c, companyId, projectName }: { c: ProjectConnections; companyId: string; projectName: string }) {
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const t = c.time;
  const billable = t.unbilled + t.onDraft + t.invoiced;
  return (
    <section className="linked-grid" aria-label={`Linked to ${projectName}`}>
      <LinkedCard id="pj-time" title="Time billed" summary={`${hours(t.hours)} hours logged`} empty="No time logged yet.">
        {t.hours > 0 && [
          <LinkedRow key="inv" title="Invoiced" right={hours(t.invoiced)} />,
          t.onDraft > 0 ? <LinkedRow key="draft" title="On a draft invoice" right={hours(t.onDraft)} /> : null,
          <LinkedRow key="unb" title="Billable, not billed yet" right={hours(t.unbilled)} status={t.unbilled > 0 && billable > 0 ? { label: `${Math.round((t.unbilled / billable) * 100)}% of billable`, tone: 'warning' } : null} />,
          t.notBillable > 0 ? <LinkedRow key="nb" title="Not billable" right={hours(t.notBillable)} /> : null,
        ]}
      </LinkedCard>
      {c.invoices && (
        <LinkedCard
          id="pj-invoices"
          title="Invoices"
          summary={c.invoices.count ? `${kesShort(c.invoices.invoiced)} invoiced${c.invoices.owed > 0 ? `, ${kesShort(c.invoices.owed)} still owed` : ', all paid'}` : undefined}
          empty="No invoices yet. Invoices from this project’s time, or from its deal’s quote, show here."
          more={c.client && c.invoices.count > 0 && canOpen('invoices', can) ? { href: forClient(`${base}/invoices`, c.client.id), label: `Every invoice for ${c.client.name ?? 'the client'}` } : null}
        >
          {c.invoices.items.slice(0, 5).map((i) => (
            <LinkedRow key={i.id} href={`${base}/invoices/${i.id}`} title={<span className="mono">{i.number}</span>}
              meta={`${i.source === 'time' ? 'From time' : 'From the deal’s quote'} · ${formatDate(i.issueDate)}`} right={kesShort(i.gross)}
              status={i.overdue ? { label: 'Overdue', tone: 'critical' } : STATUS[i.status] ?? null} />
          ))}
        </LinkedCard>
      )}
      {c.payments && (
        <LinkedCard id="pj-payments" title="Money in" summary={c.payments.items.length ? `${kesShort(c.payments.total)} received` : undefined} empty="Nothing received yet.">
          {c.payments.items.slice(0, 5).map((x) => (
            <LinkedRow key={x.id} href={`${base}/money-in/${x.id}`} title={`${CHANNELS[x.channel as keyof typeof CHANNELS] ?? x.channel} · ${formatDate(x.date)}`}
              meta={<>For <span className="mono">{x.invoiceNumber}</span>{x.fromCredit && ', not counted as received'}</>} right={kesShort(x.amount)} />
          ))}
        </LinkedCard>
      )}
      {c.deal && (
        <LinkedCard id="pj-deal" title="The deal it came from">
          <LinkedRow href={`${base}/pipeline/deals/${c.deal.id}`} title={c.deal.title}
            meta={c.deal.closedAt && c.deal.outcome === 'won' ? `Won ${formatDate(c.deal.closedAt.slice(0, 10))}` : c.deal.stage} right={kesShort(c.deal.value)}
            status={{ label: c.deal.stage, tone: c.deal.outcome === 'won' ? 'success' : c.deal.outcome === 'lost' ? 'critical' : 'neutral' }} />
        </LinkedCard>
      )}
    </section>
  );
}
