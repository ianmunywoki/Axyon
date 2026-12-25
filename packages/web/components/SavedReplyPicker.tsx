'use client';

import { useState } from 'react';
import '@/app/desk-knowledge.css';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import type { SavedReplyList } from '@/lib/article';
import { useApi } from '@/lib/useApi';

/**
 * Put a saved reply in the box. The server fills in the names; the writer then changes the text as they
 * like, and nothing goes until they send it. Not there for someone with no saved replies to use.
 */
export function SavedReplyPicker({ companyId, requestId, onText, onProblem }: { companyId: string; requestId: string; onText: (text: string) => void; onProblem: (message: string | null) => void }) {
  const { can } = useCompany();
  const { data } = useApi<SavedReplyList>(can('desk:create') ? `/v1/companies/${companyId}/desk/canned` : null);
  const [busy, setBusy] = useState(false);
  if (!data?.replies.length) return null;

  async function use(id: string) {
    setBusy(true);
    onProblem(null);
    try {
      onText((await api<{ text: string }>(`/v1/companies/${companyId}/desk/requests/${requestId}/canned/${id}`)).text);
    } catch (err) {
      onProblem(err instanceof ApiError ? err.message : 'The saved reply could not be opened.');
    } finally {
      setBusy(false);
    }
  }
  const mine = data.replies.filter((r) => !r.shared);
  const shared = data.replies.filter((r) => r.shared);
  return (
    <select className="select reply-pick" aria-label="Use a saved reply" value="" disabled={busy} onChange={(e) => { if (e.target.value) void use(e.target.value); }}>
      <option value="">Use a saved reply</option>
      {shared.length > 0 && <optgroup label="Shared">{shared.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}</optgroup>}
      {mine.length > 0 && <optgroup label="Only you">{mine.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}</optgroup>}
    </select>
  );
}
