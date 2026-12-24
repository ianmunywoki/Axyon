'use client';

import { Lock } from 'lucide-react';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import '@/app/help-desk.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { RequestFields, type RequestForm } from '@/components/RequestFields';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import type { RequestDetail } from '@/lib/desk';
import { useApi } from '@/lib/useApi';

/** Raise a request for a client, or for the company itself. */
export default function NewRequestPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [form, setForm] = useState<RequestForm>({ subject: '', clientId: '', contactId: '', priority: 'normal', group: '', category: '' });
  const [description, setDescription] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data: people } = useApi<{ people: { id: string; name: string }[] }>(can('desk:edit') ? `/v1/companies/${companyId}/desk/people` : null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const { request } = await api<RequestDetail>(`/v1/companies/${companyId}/desk/requests`, {
        method: 'POST',
        body: { ...form, clientId: form.clientId || null, contactId: form.contactId || null, description, ...(assigneeId ? { assigneeId } : {}) },
      });
      router.replace(`/c/${companyId}/help-desk/${request.id}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The request could not be saved.');
      setBusy(false);
    }
  }

  // Opened by address: said at once, with nothing to fill in. The API refuses the same.
  if (!can('desk:create')) {
    return (
      <main className="page page-narrow">
        <h1 className="title">New request</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
          <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
          <span>Your role can’t raise requests. Ask your company admin if you need to.</span>
        </p>
      </main>
    );
  }
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `/c/${companyId}/help-desk`, label: 'Help desk' }} />
        <h1 className="title">New request</h1>
      </div>
      <p className="lead">Write down what the client asked for. If they have an email address and your company’s email is on, they are told you have it. You can add files once it is saved.</p>
      <ErrorNote message={problem} />
      <form className="card stack" onSubmit={save}>
        <RequestFields companyId={companyId} form={form} onChange={setForm} autoFocus>
          <label className="field"><span className="label">Details</span>
            <textarea className="input textarea" rows={6} maxLength={10000} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What happened, since when, and who it affects" />
            <span className="hint">Kept as you write it. Later news goes in the conversation.</span>
          </label>
        </RequestFields>
        {can('desk:edit') && (
          <label className="field" style={{ maxWidth: 360 }}><span className="label">Assign to</span>
            <select className="select" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
              <option value="">Nobody yet</option>
              {people?.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Raise request'}</button>
        </div>
      </form>
    </main>
  );
}
