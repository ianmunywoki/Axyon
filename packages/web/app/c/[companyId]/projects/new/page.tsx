'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import '@/app/projects.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { type DealStart, ProjectForm } from '@/components/ProjectForm';
import { api, ApiError } from '@/lib/api';
import type { Deal } from '@/lib/crm';
import { formatMoney } from '@/lib/money';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A new project, or (with ?deal=) one started from a won deal and kept linked to it. */
export default function NewProjectPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const base = `/c/${companyId}/projects`;
  const [deal, setDeal] = useState<{ state: 'none' | 'loading' | 'ready' | 'failed'; deal?: DealStart; problem?: string }>({ state: 'loading' });

  // ?deal= is read in the browser; only an id is taken from the address, the rest from the deal itself.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('deal');
    if (!id || !UUID.test(id)) return setDeal({ state: 'none' });
    api<{ deal: Deal }>(`/v1/companies/${companyId}/crm/deals/${id}`)
      .then(({ deal: d }) => {
        if (d.stage.outcome !== 'won') return setDeal({ state: 'failed', problem: 'Only a won deal can start a project.' });
        if (d.project) return setDeal({ state: 'failed', problem: `This deal already has project ${d.project.code}.` });
        if (!d.client) return setDeal({ state: 'failed', problem: 'Turn the lead into a client first, then start the project.' });
        setDeal({ state: 'ready', deal: { id: d.id, title: d.title, client: { id: d.client.id, name: d.client.name }, value: d.value, division: d.division } });
      })
      .catch((err) => setDeal({ state: 'failed', problem: err instanceof ApiError ? err.message : 'The deal could not be opened.' }));
  }, [companyId]);

  const from = deal.deal;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: base, label: 'Projects' }} />
        <h1 className="title">{from ? 'Start the project' : 'New project'}</h1>
        {from && <p className="muted">From the won deal <b>{from.title}</b>: {from.client.name}, {formatMoney(from.value).replace(/\.00$/, '')} as the budget. The project and the deal stay linked.</p>}
      </div>
      <ErrorNote message={deal.state === 'failed' ? deal.problem ?? null : null} />
      {(deal.state === 'none' || deal.state === 'ready') && (
        <div className="card">
          <ProjectForm
            key={from?.id ?? 'new'}
            companyId={companyId}
            {...(from ? { fromDeal: from } : {})}
            onSaved={(p) => router.push(`${base}/${p.id}`)}
            onCancel={() => router.push(from ? `/c/${companyId}/pipeline/deals/${from.id}` : base)}
          />
        </div>
      )}
    </main>
  );
}
