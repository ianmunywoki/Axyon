'use client';

import { useCompany } from '@/components/Shell';
import type { ClientSummary } from '@/lib/api';
import type { Contact } from '@/lib/contacts';
import { PRIORITIES, PRIORITY_WORDS, type Priority } from '@/lib/desk';
import { useApi } from '@/lib/useApi';

export interface RequestForm { subject: string; clientId: string; contactId: string; priority: Priority; group: string; category: string }

/** What a request says about itself, for raising one and for changing one. The client and contact need clients:view. */
export function RequestFields({ companyId, form, onChange, autoFocus, children }: {
  companyId: string;
  form: RequestForm;
  onChange: (f: RequestForm) => void;
  autoFocus?: boolean;
  children?: React.ReactNode;
}) {
  const { can } = useCompany();
  const seesClients = can('clients:view');
  const { data: clients } = useApi<ClientSummary[]>(seesClients ? `/v1/companies/${companyId}/clients?limit=500` : null);
  const { data: people } = useApi<{ contacts: Contact[] }>(seesClients && form.clientId ? `/v1/companies/${companyId}/clients/${form.clientId}/contacts` : null);
  const set = (p: Partial<RequestForm>) => onChange({ ...form, ...p });
  return (
    <>
      <label className="field"><span className="label">What is needed</span>
        <input className="input" required maxLength={200} value={form.subject} onChange={(e) => set({ subject: e.target.value })} placeholder="Email stopped working at reception" autoFocus={autoFocus} />
      </label>
      {children}
      <div className="grid-3">
        {seesClients && (
          <label className="field"><span className="label">Client</span>
            <select className="select" value={form.clientId} onChange={(e) => set({ clientId: e.target.value, contactId: '' })}>
              <option value="">No client</option>
              {clients?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        {seesClients && (
          <label className="field"><span className="label">Who asked</span>
            <select className="select" value={form.contactId} disabled={!form.clientId} onChange={(e) => set({ contactId: e.target.value })}>
              <option value="">{form.clientId ? 'Not said' : 'Choose the client first'}</option>
              {form.clientId && people?.contacts.map((p) => <option key={p.id} value={p.id}>{p.name}{p.jobTitle ? `, ${p.jobTitle}` : ''}</option>)}
            </select>
          </label>
        )}
        <label className="field"><span className="label">Priority</span>
          <select className="select" value={form.priority} onChange={(e) => set({ priority: e.target.value as Priority })}>
            {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_WORDS[p]}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Category (optional)</span><input className="input" maxLength={60} value={form.category} onChange={(e) => set({ category: e.target.value })} placeholder="Email" /></label>
        <label className="field"><span className="label">Group (optional)</span><input className="input" maxLength={60} value={form.group} onChange={(e) => set({ group: e.target.value })} placeholder="On-site team" /></label>
      </div>
    </>
  );
}
