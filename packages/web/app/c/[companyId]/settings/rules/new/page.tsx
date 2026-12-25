'use client';

import { useRouter } from 'next/navigation';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { RuleForm } from '@/components/RuleForm';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api } from '@/lib/api';
import type { RuleChoices, RuleDetail } from '@/lib/rules';
import { useApi } from '@/lib/useApi';

/** A new rule. It is saved switched off; its own page has "Switch on". */
export default function NewRulePage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const path = `/v1/companies/${companyId}/rules`;
  const back = `/c/${companyId}/settings/rules`;
  const { data, error } = useApi<RuleChoices>(`${path}/choices`);
  if (!data && !error) return <PageSkeleton narrow />;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: back, label: 'Rules' }} />
        <h1 className="title">New rule</h1>
      </div>
      <p className="lead">It runs as you, and can only look at what you can see. It is saved switched off, so you can read it through first.</p>
      <ErrorNote message={error} />
      {data && (data.triggers.length ? (
        <RuleForm choices={data} submit="Save rule" onCancel={() => router.push(back)}
          onSave={async (body) => { const r = await api<RuleDetail>(path, { method: 'POST', body }); router.replace(`${back}/${r.id}`); }} />
      ) : <p className="note note-info"><span>Your role doesn’t show you anything a rule can wait for: invoices, bills, deals or clients’ requests.</span></p>)}
    </main>
  );
}
