'use client';

import { useRouter } from 'next/navigation';
import '@/app/agents.css';
import { AgentForm } from '@/components/AgentForm';
import { BackLink } from '@/components/Connected';
import { useCompany } from '@/components/Shell';
import { type AgentDetail, AGENT_AREAS } from '@/lib/agents';
import { api } from '@/lib/api';

/** A new AI agent. It is saved switched off and without a token; its own page has both. */
export default function NewAgentPage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const back = `/c/${companyId}/settings/agents`;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: back, label: 'AI agents' }} />
        <h1 className="title">New agent</h1>
      </div>
      <p className="lead">It is saved switched off. Then give it a token, and switch it on.</p>
      <AgentForm areas={AGENT_AREAS} submit="Save agent" onCancel={() => router.push(back)}
        onSave={async (body) => { const a = await api<AgentDetail>(`/v1/companies/${companyId}/agents`, { method: 'POST', body }); router.replace(`${back}/${a.id}`); }} />
    </main>
  );
}
