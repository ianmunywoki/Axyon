'use client';

import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import '@/app/agents.css';
import { AgentsNote } from '@/components/AgentForm';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { AGENT_CHIP, type AgentList, agentSentence, stoppedByWords, todayWords } from '@/lib/agents';
import { api, ApiError } from '@/lib/api';
import { useApi } from '@/lib/useApi';

/**
 * Settings › AI agents: each agent as one sentence, what it read today, and "Stop every agent". An agent reads
 * what the owner ticked, with a token, and does nothing (services/agents.ts).
 */
export default function AgentsPage() {
  const { companyId } = useCompany();
  const path = `/v1/companies/${companyId}/agents`;
  const { data, error, setData } = useApi<AgentList>(path);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <main className="page page-narrow"><h1 className="title">AI agents</h1><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;

  async function every(stop: boolean) {
    setProblem(null);
    try {
      setData(await api<AgentList>(`${path}/${stop ? 'stop-all' : 'start'}`, { method: 'POST', body: {} }));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setAsking(false);
    }
  }
  const working = data.agents.filter((a) => a.status !== 'stopped').length;

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · Company</div>
        <div className="row-between" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          <h1 className="title">AI agents</h1>
          <div className="row" style={{ gap: 8 }}>
            {data.allStopped ? data.canStart && <button className="btn" onClick={() => every(false)}>Let agents work again</button>
              : data.canStopAll && data.agents.length > 0 && <button className="btn" onClick={() => setAsking(true)}>Stop every agent</button>}
            {data.canMake && working < data.most && <Link className="btn btn-primary" href={`/c/${companyId}/settings/agents/new`}><Plus size={16} aria-hidden /> New agent</Link>}
          </div>
        </div>
        <p className="lead" style={{ marginTop: 8 }}>Let an AI helper read a little of your books. It can never record, approve, pay or send.</p>
      </header>
      <AgentsNote running={data.running} allStopped={data.allStopped} />
      <ErrorNote message={problem} />
      {data.agents.length === 0 ? (
        <section className="card stack" style={{ gap: 6 }}>
          <h2 className="heading" style={{ fontSize: 15 }}>No agents yet</h2>
          <p className="small muted" style={{ margin: 0 }}>{data.canMake ? 'For example: one that reads invoices, to tell you each morning who is late.' : 'They appear here once the company’s owner sets one up.'}</p>
        </section>
      ) : (
        <section className="card" style={{ padding: 0 }} aria-label="AI agents">
          <ul className="agent-list">
            {data.agents.map((a) => (
              <li key={a.id}>
                <div style={{ minWidth: 0 }}>
                  <div className="agent-name"><Link href={`/c/${companyId}/settings/agents/${a.id}`}>{a.name}</Link><Chip {...AGENT_CHIP[a.status]} /></div>
                  <p className="agent-says">{agentSentence(a)}</p>
                  {a.stopped ? <p className="agent-meta is-stopped">{stoppedByWords(a.stopped)}</p>
                    : <p className="agent-meta">{[`Read ${todayWords(a.today)}`, a.tokens.length === 0 ? 'no token' : a.tokens.length === 1 ? '1 token' : `${a.tokens.length} tokens`].join(' · ')}</p>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {asking && (
        <ConfirmDialog title="Stop every agent?" confirm="Stop every agent" danger onCancel={() => setAsking(false)} onConfirm={() => every(true)}
          body="None can read anything from this moment, and every token is revoked for good. The company’s owner can let them work again, with new tokens. What they have read already can’t be called back." />
      )}
    </main>
  );
}
