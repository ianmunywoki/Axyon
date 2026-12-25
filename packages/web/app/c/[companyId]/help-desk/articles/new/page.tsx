'use client';

import { Lock } from 'lucide-react';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ArticleEditor } from '@/components/ArticleEditor';
import { BackLink } from '@/components/Connected';
import { useCompany } from '@/components/Shell';
import { api } from '@/lib/api';
import type { ArticleDetail, ArticleList, Audience } from '@/lib/article';
import { useApi } from '@/lib/useApi';

/** Start a help article. It is a draft until someone publishes it. */
export default function NewArticlePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [audience, setAudience] = useState<Audience>('staff');
  const { data } = useApi<ArticleList>(can('desk:edit') ? `/v1/companies/${companyId}/desk/articles` : null);
  const categories = [...new Set((data?.articles ?? []).map((a) => a.category).filter((c): c is string => Boolean(c)))].sort();

  // Opened by address: said at once, with nothing to fill in. The API refuses the same.
  if (!can('desk:edit')) {
    return (
      <main className="page page-narrow">
        <h1 className="title">New article</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
          <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
          <span>Your role can’t write help articles. Ask your company admin if you need to.</span>
        </p>
      </main>
    );
  }
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `/c/${companyId}/help-desk/articles`, label: 'Help articles' }} />
        <h1 className="title">New article</h1>
      </div>
      <p className="lead">It is saved as a draft, which only the people who write and publish articles can see.</p>
      <ArticleEditor initial={{ title: '', category: '', body: '' }} categories={categories} submit="Save draft"
        onSave={async (form) => {
          const { article } = await api<ArticleDetail>(`/v1/companies/${companyId}/desk/articles`, { method: 'POST', body: { ...form, audience } });
          router.replace(`/c/${companyId}/help-desk/articles/${article.id}`);
        }}>
        <AudienceChoice value={audience} onChange={setAudience} />
      </ArticleEditor>
    </main>
  );
}

function AudienceChoice({ value, onChange }: { value: Audience; onChange: (a: Audience) => void }) {
  return (
    <div className="field">
      <span className="label" id="who-for">Who it is for</span>
      <div className="segmented" role="group" aria-labelledby="who-for" style={{ justifySelf: 'start' }}>
        <button type="button" aria-pressed={value === 'staff'} onClick={() => onChange('staff')}>Staff</button>
        <button type="button" aria-pressed={value === 'clients'} onClick={() => onChange('clients')}>Clients</button>
      </div>
      <span className="hint">{value === 'staff' ? 'For people here who see the help desk.' : 'Written for clients. Someone who may publish to clients has to publish it.'}</span>
    </div>
  );
}
