'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/agents.css';
import { AgentForm, AgentsNote } from '@/components/AgentForm';
import { AgentTokens } from '@/components/AgentTokens';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { PageSkeleton } from '@/components/Skeleton';
import { AGENT_CHIP, type AgentDetail, agentSentence, records, requestWords, stoppedByWords } from '@/lib/agents';
import { api, ApiError } from '@/lib/api';
import { useApi } from '@/lib/useApi';

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
const dayWords = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** One AI agent: what it may read, its tokens, and everything it asked for, with from where. */
export default function AgentPage() {
  const { companyId, agentId } = useParams<{ companyId: string; agentId: string }>();
  const path = `/v1/companies/${companyId}/agents/${agentId}`;
  const { data: a, error, setData } = useApi<AgentDetail>(path);
  const [changing, setChanging] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const back = <BackLink fallback={{ href: `/c/${companyId}/settings/agents`, label: 'AI agents' }} />;

  if (error) return <main className="page page-narrow"><div className="stack" style={{ gap: 4 }}>{back}<h1 className="title">AI agent</h1></div><ErrorNote message={error} /></main>;
  if (!a) return <PageSkeleton narrow />;

  async function go(to: 'on' | 'off' | 'stop' | 'ready') {
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<AgentDetail>(`${path}/${to}`, { method: 'POST', body: {} }));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }
  if (changing) {
    return (
      <main className="page page-narrow">
        <div className="stack" style={{ gap: 4 }}>{back}<h1 className="title">Change “{a.name}”</h1></div>
        <p className="lead">What you untick it can’t read from the moment you save, whatever its tokens say.</p>
        <AgentForm areas={a.areas} initial={a} submit="Save" onCancel={() => setChanging(false)}
          onSave={async (body) => { setData(await api<AgentDetail>(path, { method: 'PUT', body })); setChanging(false); }} />
      </main>
    );
  }
  return (
    <main className="page page-narrow">
      <header className="stack" style={{ gap: 4 }}>
        {back}
        <div className="row-between" style={{ flexWrap: 'wrap' }}>
          <div className="row" style={{ flexWrap: 'wrap', minWidth: 0 }}><h1 className="title" style={{ overflowWrap: 'anywhere' }}>{a.name}</h1><span className="tag">AI agent</span><Chip {...AGENT_CHIP[a.status]} /></div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {a.canOwn && a.status !== 'stopped' && <button className="btn" onClick={() => setChanging(true)}>Change</button>}
            {a.canRun && a.status !== 'stopped' && <button className="btn" disabled={busy} onClick={() => setAsking(true)}>Stop</button>}
            {a.status === 'on' && a.canRun && <button className="btn" disabled={busy} onClick={() => go('off')}>Switch off</button>}
            {a.status === 'off' && a.canOwn && <button className="btn btn-primary" disabled={busy} onClick={() => go('on')}>Switch on</button>}
            {a.status === 'stopped' && a.canOwn && <button className="btn" disabled={busy} onClick={() => go('ready')}>Make ready again</button>}
          </div>
        </div>
        <p className="lead" style={{ marginTop: 4 }}>{agentSentence(a)} It can’t record, change, approve, pay or send.</p>
      </header>
      <AgentsNote running={a.running} allStopped={a.allStopped} />
      <ErrorNote message={problem} />
      {a.stopped && <p className="note note-critical" role="status" style={{ margin: 0 }}><span>{stoppedByWords(a.stopped)}</span></p>}

      <AgentTokens agent={a} path={path} onChange={setData} />

      <section className="card stack" style={{ gap: 8 }} aria-labelledby="read-h">
        <h2 className="heading" id="read-h" style={{ fontSize: 15 }}>What it read</h2>
        <p className="small muted" style={{ margin: 0 }}>It may read {records(a.rowsPerDay)} in a day. Every request is kept for a year.</p>
        {a.days.length > 0 && (
          <table className="table" aria-label="What it read each day">
            <thead><tr><th>Day</th><th className="num">Requests</th><th className="num">Records</th></tr></thead>
            <tbody>{a.days.map((d) => <tr key={d.day}><td>{dayWords(d.day)}</td><td className="num">{d.requests.toLocaleString('en-KE')}</td><td className="num">{d.rows.toLocaleString('en-KE')}</td></tr>)}</tbody>
          </table>
        )}
        {a.requests.length === 0 ? <p className="small muted" style={{ margin: 0 }}>Nothing yet.</p> : (
          <>
            <h3 className="heading" style={{ fontSize: 14, marginTop: 8 }}>Its last requests</h3>
            <ul className="agent-log">
              {a.requests.map((r, i) => (
                <li key={i}><time dateTime={r.at}>{when(r.at)}</time><div>{requestWords(r)}<div className="small muted">with “{r.token}”</div></div><span className="agent-from">{r.address ?? ''}</span></li>
              ))}
            </ul>
            {a.requests.length >= 100 && <p className="small muted" style={{ margin: 0 }}>The newest 100.</p>}
          </>
        )}
      </section>
      {asking && (
        <ConfirmDialog title={`Stop “${a.name}”?`} confirm="Stop it" danger onCancel={() => setAsking(false)} onConfirm={() => go('stop')}
          body="It can’t read anything from this moment, and its tokens are revoked for good. To pause it and keep its tokens, switch it off instead. What it has read already can’t be called back." />
      )}
    </main>
  );
}
