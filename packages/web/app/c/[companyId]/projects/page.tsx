'use client';

import { FolderKanban, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef } from 'react';
import '@/app/projects.css';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip, ProjectTabs } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { Load } from '@/components/viz/Load';
import { LATE_PICK, OVER_PICK, Pace } from '@/components/viz/Pace';
import { PickChip } from '@/components/viz/VizFrame';
import { useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { BILLING, hours, PROJECT_RANK, PROJECT_STATUS, type ProjectSummary, type Task } from '@/lib/projects';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { NOBODY, PACE_PICKS, projectMatches } from '@/lib/viz/pace';
import { parseKey, usePickFilter } from '@/lib/viz/pick';
import { addDays, mondayOf } from '@/lib/viz/time';
import { ClientFilterChip } from '@/components/Connected';
import { useClientFilter } from '@/lib/clientFilter';

type Key = 'name' | 'client' | 'owner' | 'status' | 'ends' | 'hours' | 'budget' | 'tasks';
const used = (p: ProjectSummary) => (p.budget ? p.timeValue / p.budget : null);
const COLUMNS: Record<Key, Column<ProjectSummary>> = {
  name: { value: (p) => p.name },
  client: { value: (p) => p.clientName },
  owner: { value: (p) => p.ownerName },
  status: { value: (p) => PROJECT_RANK[p.status] },
  ends: { value: (p) => p.endDate },
  hours: { value: (p) => p.hours, first: 'desc' },
  budget: { value: (p) => used(p), first: 'desc' },
  tasks: { value: (p) => p.openTasks, first: 'desc' },
};

export default function ProjectsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data: loaded, error, loading } = useApi<ProjectSummary[]>(`/v1/companies/${companyId}/projects`);
  // From a client's page: only that client's projects (?client=), in Pace, Load and the table alike.
  const clientFilter = useClientFilter(loaded, (p) => p.clientId, (p) => p.clientName);
  const data = clientFilter.rows;
  const today = todayIso();
  const seesAll = can('projects:view');
  // Everyone's open tasks (projects:view), and this week's hours by person, for Load.
  const { data: openTasks } = useApi<Task[]>(seesAll ? `/v1/companies/${companyId}/tasks?open=true` : null);
  const monday = mondayOf(today);
  const { data: byPerson } = useApi<{ userId: string; name: string; hours: number; billableHours: number }[]>(
    seesAll ? `/v1/companies/${companyId}/time/by-person?from=${monday}&to=${addDays(monday, 6)}` : null,
  );
  const tasks = useMemo(() => {
    const shown = clientFilter.clientId && data ? new Set(data.map((p) => p.id)) : null;
    return (openTasks ?? []).filter((t) => t.projectId !== null && (!shown || shown.has(t.projectId)));
  }, [openTasks, data, clientFilter.clientId]);
  const hoursBy = useMemo(() => new Map((byPerson ?? []).map((r) => [r.userId, r.hours])), [byPerson]);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const reduce = useReducedMotion();
  const { rows: picked, chipLabel, pick } = usePickFilter(linked, {
    kinds: PACE_PICKS,
    rows: data,
    matches: (p, row) => projectMatches(p, row, tasks),
    label: (p) => {
      if (p.kind === 'project') return data?.find((x) => x.id === p.id)?.name ?? null;
      if (p.kind === 'state') return p.id === 'over' ? OVER_PICK.label : p.id === 'late' ? LATE_PICK.label : null;
      if (p.kind === 'person') {
        if (p.id === NOBODY) return 'Tasks nobody has yet';
        const who = tasks.find((t) => t.assigneeId === p.id)?.assigneeName;
        return who ? `${who}’s projects` : null;
      }
      return null;
    },
    ready: (!seesAll || !!openTasks) && clientFilter.ready,
    depends: tasks,
  });
  const { sorted, sort, toggle } = useSort('projects', picked, COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((p) => p.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);
  const base = `/c/${companyId}/projects`;
  const hk = parseKey(hover);
  const lit = (p: ProjectSummary) => !!hk && projectMatches(hk, p, tasks);

  const active = (data ?? []).filter((p) => p.status === 'active').length;
  const late = (data ?? []).filter((p) => p.overdueTasks > 0 && p.status !== 'done' && p.status !== 'cancelled').length;
  const over = (data ?? []).filter((p) => p.budget && p.timeValue > p.budget).length;

  return (
    <main className="page">
      <ProjectTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Projects</h1>
        {can('projects:create') && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New project</Link>}
      </div>
      <ClientFilterChip filter={clientFilter} />
      <p className="lead">
        {data && data.length > 0 ? (
          <>
            {active === 0 ? 'No projects are active.' : `${active} project${active === 1 ? ' is' : 's are'} active.`}
            {late > 0 && <> {late} {late === 1 ? 'has' : 'have'} tasks past their due date.</>}
            {over > 0 && <> {over} {over === 1 ? 'has' : 'have'} used more than the budget.</>}
          </>
        ) : ' '}
      </p>
      {data && data.length > 0 && (
        <Pace projects={data} tasks={tasks} today={today} linked={linked} onPick={setPick} base={base} tableProjects={picked ?? []} />
      )}
      <ErrorNote message={error} />
      <PickChip pick={pick} label={chipLabel} onClear={() => setPick(null)} />
      {data && data.length === 0 && !loading ? (
        <div className="card empty">
          <FolderKanban size={24} aria-hidden className="muted" />
          <p className="heading">No projects yet</p>
          <p className="muted">Set up a project to keep its tasks, time and budget in one place.</p>
          {can('projects:create') && <Link className="btn btn-primary" href={`${base}/new`}>New project</Link>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Project</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="owner" sort={sort} onSort={toggle}>Owner</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="ends" sort={sort} onSort={toggle}>Ends</SortTh>
                <SortTh k="tasks" sort={sort} onSort={toggle} num>Open tasks</SortTh>
                <SortTh k="hours" sort={sort} onSort={toggle} num>Hours</SortTh>
                <SortTh k="budget" sort={sort} onSort={toggle} num>Budget used</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((p) => {
                const share = used(p);
                return (
                  <tr key={p.id} data-key={p.id} className="link" data-hot={lit(p) || undefined}
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`project:${p.id}`); }} onPointerLeave={() => setHover(null)}
                    onClick={() => router.push(`${base}/${p.id}`)}>
                    <td><Link href={`${base}/${p.id}`}>{p.name}</Link><span className="code" style={{ display: 'block' }}>{p.code} · {BILLING[p.billingType]}</span></td>
                    <td className="small">{p.clientName ?? <span className="muted">Internal</span>}</td>
                    <td className="small">{p.ownerName}</td>
                    <td><Chip {...PROJECT_STATUS[p.status]} /></td>
                    <td className="small">{p.endDate ? formatDate(p.endDate) : <span className="muted">Not set</span>}</td>
                    <td className="num figure">
                      {p.openTasks}
                      {p.overdueTasks > 0 && <span className="small tone-critical" style={{ display: 'block' }}>{p.overdueTasks} late</span>}
                    </td>
                    <td className="num figure">{hours(p.hours)}</td>
                    <td className="num figure">
                      {share === null ? <span className="muted">No budget</span> : (
                        <>
                          <span className={share > 1 ? 'tone-critical' : undefined}>{Math.round(share * 100)}%</span>
                          <span className="small muted" style={{ display: 'block' }}>of {formatMoney(p.budget!).replace(/\.00$/, '')}</span>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={5}>{sorted.length} project{sorted.length === 1 ? '' : 's'}</td>
                  <td className="num figure">{sorted.reduce((t, p) => t + p.openTasks, 0)}</td>
                  <td className="num figure">{hours(sorted.reduce((t, p) => t + p.hours, 0))}</td>
                  <td />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      {data && data.length > 0 && <p className="small muted">Budget used is the time logged, at the project’s hourly rates, against its budget.</p>}
      {data && data.length > 0 && tasks.length > 0 && (
        <Load tasks={tasks} hoursBy={hoursBy} projects={data} today={today} linked={linked} onPick={setPick} taskHref={(id) => `/c/${companyId}/tasks/${id}`} />
      )}
    </main>
  );
}
