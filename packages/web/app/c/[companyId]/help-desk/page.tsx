'use client';

import { LifeBuoy, Lock, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import '@/app/help-desk.css';
import { DeskTabs } from '@/components/DeskTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { ClockLine, REQUEST_PICKS } from '@/components/viz/ClockLine';
import { PickChip } from '@/components/viz/VizFrame';
import { ageWords, missedWords, PRIORITIES, PRIORITY_WORDS, STATUS_WORDS, STATUSES, summary, timingShort, timingWords, type RequestList, type RequestSummary } from '@/lib/desk';
import { useLinked } from '@/lib/linked';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';

const COLUMNS: Record<'request' | 'client' | 'priority' | 'status' | 'assignee' | 'opened' | 'target', Column<RequestSummary>> = {
  request: { value: (r) => r.number },
  client: { value: (r) => r.client?.name },
  priority: { value: (r) => PRIORITIES.indexOf(r.priority) },
  status: { value: (r) => STATUSES.indexOf(r.status) },
  assignee: { value: (r) => r.assignee?.name },
  opened: { value: (r) => r.openedAt, first: 'desc' },
  // Nearest its target first; those whose clock stands still after them; the closed by whether they missed.
  target: { value: (r) => (r.timing ? (r.timing.paused ? 1e9 : r.timing.left) : Number(!r.missed.firstReply) + Number(!r.missed.resolution)) },
};

/** Clients' requests: every one for people who see the help desk, one's own for everyone else. */
export default function HelpDeskPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { me, can } = useCompany();
  const [show, setShow] = useState<'open' | 'closed'>('open');
  const [whose, setWhose] = useState<'all' | 'mine' | 'nobody'>('all');
  const [client, setClient] = useState('');
  const { data, error, loading } = useApi<RequestList>(`/v1/companies/${companyId}/desk/requests?show=${show}`);
  const linked = useLinked();
  // The time the list was read: ages and the line agree with each other until it is read again.
  const now = useMemo(() => Date.now(), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const all = data?.requests;
  const clients = useMemo(() => [...new Map((all ?? []).filter((r) => r.client).map((r) => [r.client!.id, r.client!.name ?? ''])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [all]);
  const filtered = useMemo(() => all?.filter((r) =>
    (whose === 'all' || (whose === 'mine' ? r.assignee?.id === me.id : !r.assignee)) && (!client || r.client?.id === client)), [all, whose, client, me.id]);
  const { rows, chipLabel, pick } = usePickFilter(linked, {
    kinds: REQUEST_PICKS, rows: filtered, matches: (p, r) => r.id === p.id,
    label: (p) => { const r = all?.find((x) => x.id === p.id); return r ? `${r.number} · ${r.subject}` : null; },
  });
  const { sorted, sort, toggle } = useSort('requests', rows, COLUMNS, { key: 'target', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());
  const href = (id: string) => `/c/${companyId}/help-desk/${id}`;
  const narrowed = whose !== 'all' || Boolean(client);
  const seesAll = data?.seesAll ?? can('desk:view');

  // Not for them, or not reachable: said alone. Asked of the API, not the menu's answer from when the
  // app was opened, so a request assigned or raised since then shows.
  if (error && !data) {
    return (
      <main className="page page-narrow">
        <h1 className="title">{seesAll ? 'Help desk' : 'My requests'}</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
          <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
          <span>{error}</span>
        </p>
        {can('desk:create') && <Link className="btn btn-primary" style={{ justifySelf: 'start' }} href={`/c/${companyId}/help-desk/new`}><Plus size={18} aria-hidden /> New request</Link>}
      </main>
    );
  }
  return (
    <main className="page">
      <DeskTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">{seesAll ? 'Help desk' : 'My requests'}</h1>
        {can('desk:create') && <Link className="btn btn-primary" href={`/c/${companyId}/help-desk/new`}><Plus size={18} aria-hidden /> New request</Link>}
      </div>
      <p className="lead">{!data ? ' ' : show === 'closed' ? 'Closed requests, latest first.' : summary(data.requests)}</p>
      <ErrorNote message={error} />

      <div className="desk-filters">
        <div className="segmented" role="group" aria-label="Open or closed requests">
          <button type="button" aria-pressed={show === 'open'} onClick={() => { linked.setPick(null); setShow('open'); }}>Open</button>
          <button type="button" aria-pressed={show === 'closed'} onClick={() => { linked.setPick(null); setShow('closed'); }}>Closed</button>
        </div>
        {seesAll && (
          <div className="segmented" role="group" aria-label="Whose requests">
            <button type="button" aria-pressed={whose === 'all'} onClick={() => setWhose('all')}>Everyone’s</button>
            <button type="button" aria-pressed={whose === 'mine'} onClick={() => setWhose('mine')}>Mine</button>
            <button type="button" aria-pressed={whose === 'nobody'} onClick={() => setWhose('nobody')}>Unassigned</button>
          </div>
        )}
        {(clients.length > 1 || client) && (
          <select className="select select-sm" value={client} onChange={(e) => setClient(e.target.value)} aria-label="Show one client">
            <option value="">Every client</option>
            {clients.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
      </div>

      {show === 'open' && filtered && <ClockLine requests={filtered} linked={linked} onPick={linked.setPick} hrefOf={href} />}
      <PickChip pick={pick} label={chipLabel} onClear={() => linked.setPick(null)} />

      {data && sorted.length === 0 ? (
        <div className="card empty">
          <LifeBuoy size={24} aria-hidden className="muted" />
          <p className="heading">{narrowed ? 'Nothing matches' : show === 'open' ? 'No requests are open' : 'Nothing has been closed yet'}</p>
          <p className="muted">{narrowed ? 'Choose everyone’s requests and every client to see the rest.' : show === 'open' ? 'When a client asks for something, raise it here so it isn’t lost.' : 'A request moves here once it is closed.'}</p>
        </div>
      ) : data && (
        <div className="table-wrap">
          <table className="table desk-table" aria-busy={loading}>
            <caption className="sr-only">Requests. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="request" sort={sort} onSort={toggle}>Request</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="priority" sort={sort} onSort={toggle}>Priority</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="assignee" sort={sort} onSort={toggle}>Assigned to</SortTh>
                <SortTh k="opened" sort={sort} onSort={toggle}>Opened</SortTh>
                <SortTh k="target" sort={sort} onSort={toggle}>Target</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((r) => (
                <tr key={r.id} data-key={r.id} data-hot={linked.hover === r.id || undefined} style={{ cursor: 'pointer' }}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') linked.setHover(r.id); }} onPointerLeave={() => linked.setHover(null)}
                  onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) router.push(href(r.id)); }}>
                  <td><span className="desk-subject"><Link href={href(r.id)} onFocus={() => linked.setHover(r.id)} onBlur={() => linked.setHover(null)}>{r.subject}</Link><span className="code small">{r.number}{r.category ? ` · ${r.category}` : ''}</span>{r.timing && <span className={`desk-narrow${r.timing.late ? ' desk-late' : ' muted'}`}>{timingShort(r.timing)}</span>}</span></td>
                  <td className="desk-client">{r.client?.name ?? <span className="muted">None</span>}{r.contact?.name && r.contact.name !== r.client?.name && <span className="small muted" style={{ display: 'block' }}>{r.contact.name}</span>}</td>
                  <td>{PRIORITY_WORDS[r.priority]}</td>
                  <td><Chip key={r.status} {...STATUS_WORDS[r.status]} /></td>
                  <td>{r.assignee?.name ?? <span className="muted">Nobody yet</span>}</td>
                  <td className="desk-age" title={new Date(r.openedAt).toLocaleString('en-GB')}>{ageWords(r.openedAt, now)}</td>
                  <td className="desk-age" title={r.timing ? timingWords(r.timing) : undefined}>{r.timing ? <span className={r.timing.late ? 'desk-late' : r.timing.paused ? 'muted' : undefined}>{timingShort(r.timing)}</span> : missedWords(r.missed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data?.more && <p className="small muted">Showing the first 500. Search from the command bar to find another.</p>}
    </main>
  );
}
