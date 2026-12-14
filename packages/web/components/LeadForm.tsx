'use client';

import { CircleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Modal } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { SOURCES, type Duplicate, type Lead, type Person } from '@/lib/crm';
import { DIVISIONS } from '@/lib/labels';

/** Add or edit a lead. The same email or phone as another lead or client is shown as a warning; saving it anyway is a choice. */
export function LeadForm({ companyId, people, meId, lead, onClose, onSaved }: {
  companyId: string;
  people: Person[];
  meId: string;
  lead?: Lead;
  onClose: () => void;
  onSaved: (l: Lead) => void;
}) {
  const [f, setF] = useState({
    personName: lead?.personName ?? '',
    companyName: lead?.companyName ?? '',
    email: lead?.email ?? '',
    phone: lead?.phone ?? '',
    source: lead?.source ?? 'referral',
    ownerId: lead?.ownerId ?? meId,
    division: lead?.division ?? '',
    notes: lead?.notes ?? '',
  });
  const [dups, setDups] = useState<Duplicate[]>([]);
  const [confirmDup, setConfirmDup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setF((x) => ({ ...x, [k]: e.target.value }));
    if (k === 'email' || k === 'phone') setConfirmDup(false);
  };

  async function check() {
    const qs = new URLSearchParams();
    if (f.email.trim()) qs.set('email', f.email.trim());
    if (f.phone.trim()) qs.set('phone', f.phone.trim());
    if (lead) qs.set('except', lead.id);
    if (!f.email.trim() && !f.phone.trim()) return setDups([]);
    const r = await api<{ duplicates: Duplicate[] }>(`/v1/companies/${companyId}/crm/leads/duplicates?${qs}`).catch(() => ({ duplicates: [] }));
    setDups(r.duplicates);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!f.personName.trim() && !f.companyName.trim()) return setError("Enter the person's name or their company.");
    setBusy(true);
    setError(null);
    const body = {
      personName: f.personName || null, companyName: f.companyName || null, email: f.email || null, phone: f.phone || null,
      source: f.source, ownerId: f.ownerId, division: f.division || null, notes: f.notes || null, ...(confirmDup ? { allowDuplicate: true } : {}),
    };
    try {
      const r = await api<{ lead: Lead }>(`/v1/companies/${companyId}/crm/leads${lead ? `/${lead.id}` : ''}`, { method: lead ? 'PUT' : 'POST', body });
      onSaved(r.lead);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'POSSIBLE_DUPLICATE') {
        await check();
        setConfirmDup(true);
        setError(null);
      } else setError(err instanceof ApiError ? err.message : 'The lead could not be saved.');
      setBusy(false);
    }
  }

  return (
    <Modal title={lead ? 'Edit lead' : 'New lead'} onClose={onClose} labelId="lead-t">
      <form className="stack" onSubmit={submit} style={{ minWidth: 'min(560px, 80vw)' }}>
        <ErrorNote message={error} />
        <div className="grid-2">
          <div className="field"><label htmlFor="ld-person">Person</label><input id="ld-person" className="input" autoFocus maxLength={120} value={f.personName} onChange={set('personName')} /></div>
          <div className="field"><label htmlFor="ld-company">Company</label><input id="ld-company" className="input" maxLength={200} value={f.companyName} onChange={set('companyName')} /></div>
          <div className="field"><label htmlFor="ld-email">Email</label><input id="ld-email" type="email" className="input" maxLength={200} value={f.email} onChange={set('email')} onBlur={check} /></div>
          <div className="field"><label htmlFor="ld-phone">Phone</label><input id="ld-phone" type="tel" className="input" maxLength={40} value={f.phone} onChange={set('phone')} onBlur={check} placeholder="0712 345 678" /></div>
          <div className="field">
            <label htmlFor="ld-source">Came from</label>
            <select id="ld-source" className="input" value={f.source} onChange={set('source')}>
              {SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ld-owner">Looked after by</label>
            <select id="ld-owner" className="input" value={f.ownerId} onChange={set('ownerId')}>
              {lead && !people.some((p) => p.id === lead.ownerId) && <option value={lead.ownerId}>{lead.owner}</option>}
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ld-div">Division</label>
            <select id="ld-div" className="input" value={f.division} onChange={set('division')}>
              <option value="">None</option>
              {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        </div>
        <div className="field"><label htmlFor="ld-notes">Notes</label><textarea id="ld-notes" className="input" rows={3} maxLength={2000} value={f.notes} onChange={set('notes')} /></div>
        {dups.length > 0 && (
          <div className="alert alert-warning" role="status">
            <CircleAlert size={16} aria-hidden />
            <span>
              Same {dups[0]!.match} as{' '}
              {dups.map((d, i) => (
                <span key={`${d.kind}${d.id}`}>
                  {i > 0 && ', '}
                  <Link href={d.kind === 'lead' ? `/c/${companyId}/pipeline/leads/${d.id}` : `/c/${companyId}/clients/${d.id}`} target="_blank">{d.name}</Link>
                  {d.kind === 'client' ? ` (client ${d.code})` : ' (lead)'}
                </span>
              ))}
              . {confirmDup ? 'Save again to add it anyway.' : 'Check it isn’t the same person.'}
            </span>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : confirmDup ? 'Save anyway' : lead ? 'Save' : 'Add lead'}</button>
        </div>
      </form>
    </Modal>
  );
}
