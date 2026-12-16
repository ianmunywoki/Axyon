'use client';

import { FolderKanban, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useRef } from 'react';
import '@/app/projects.css';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip, ProjectTabs } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { formatDate, formatMoney } from '@/lib/money';
import { BILLING, hours, PROJECT_RANK, PROJECT_STATUS, type ProjectSummary } from '@/lib/projects';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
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
  // From a client's page: only that client's projects (?client=).
  const clientFilter = useClientFilter(loaded, (p) => p.clientId, (p) => p.clientName);
  const data = clientFilter.rows;
  const { sorted, sort, toggle } = useSort('projects', data, COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((p) => p.id).join());
  const base = `/c/${companyId}/projects`;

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
      <ErrorNote message={error} />
      {data && data.length === 0 && !loading ? (
        <div className="card empty">
          <FolderKanban size={24} aria-hidden className="muted" />
          <p className="heading">No projects yet</p>
          <p className="muted">Set up a project to keep its tasks, time and budget in one place.</p>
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
                  <tr key={p.id} data-key={p.id} className="link" onClick={() => router.push(`${base}/${p.id}`)}>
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
      <p className="small muted">Budget used is the time logged, at the project’s hourly rates, against its budget.</p>
    </main>
  );
}
