'use client';

import { CircleAlert, Plus, UserCheck } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { BackLink } from '@/components/Connected';
import { Activities, LeadStatusChip, Modal, NewDealDialog } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { FilesSection } from '@/components/FilesSection';
import { LeadForm } from '@/components/LeadForm';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import type { AttachmentList } from '@/lib/attachments';
import { LEAD_STATUS, outcomeTone, sourceLabel, type Activity, type Deal, type Duplicate, type Lead, type Person, type Stage } from '@/lib/crm';
import { COUNTRIES } from '@/lib/labels';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { CardSkeleton } from '@/components/Skeleton';

interface LeadDetail { lead: Lead; deals: Deal[]; activities: Activity[]; duplicates: Duplicate[] }

export default function LeadPage() {
  const { companyId, leadId } = useParams<{ companyId: string; leadId: string }>();
  const { can, me } = useCompany();
  const { data, error, reload } = useApi<LeadDetail>(`/v1/companies/${companyId}/crm/leads/${leadId}`);
  const { data: people } = useApi<Person[]>(`/v1/companies/${companyId}/crm/people`);
  const { data: stages } = useApi<Stage[]>(`/v1/companies/${companyId}/crm/stages`);
  // Files on the lead, its notes, and its deals.
  const { data: files, reload: reloadFiles } = useApi<AttachmentList>(`/v1/companies/${companyId}/attachments?on=lead&id=${leadId}`);
  const [editing, setEditing] = useState(false);
  const [disqualifying, setDisqualifying] = useState(false);
  const [converting, setConverting] = useState(false);
  const [addingDeal, setAddingDeal] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const base = `/c/${companyId}`;
  const canEdit = can('crm:edit');

  if (!data) return <main className="page page-narrow"><BackLink fallback={{ href: `${base}/pipeline/leads`, label: 'Leads' }} /><ErrorNote message={error} />{!error && <CardSkeleton />}</main>;
  const l = data.lead;

  async function setStatus(status: Lead['status'], disqualifiedReason?: string) {
    setActionError(null);
    try {
      await api(`/v1/companies/${companyId}/crm/leads/${l.id}`, { method: 'PUT', body: { status, ...(disqualifiedReason ? { disqualifiedReason } : {}) } });
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The lead could not be changed.');
    }
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `${base}/pipeline/leads`, label: 'Leads' }} name={l.name} />
        <div className="row-between">
          <h1 className="title">{l.name}</h1>
          <LeadStatusChip status={l.status} />
        </div>
        {l.status === 'disqualified' && l.disqualifiedReason && <p className="muted">Disqualified: {l.disqualifiedReason}</p>}
      </div>

      <ErrorNote message={actionError} />
      {data.duplicates.length > 0 && (
        <div className="alert alert-warning" role="status">
          <CircleAlert size={16} aria-hidden />
          <span>
            Same {data.duplicates[0]!.match} as{' '}
            {data.duplicates.map((d, i) => (
              <span key={`${d.kind}${d.id}`}>{i > 0 && ', '}<Link href={d.kind === 'lead' ? `${base}/pipeline/leads/${d.id}` : `${base}/clients/${d.id}`}>{d.name}</Link>{d.kind === 'client' ? ` (client ${d.code})` : ''}</span>
            ))}
            . It may be the same person.
          </span>
        </div>
      )}

      {l.client && (
        <div className="alert alert-success" role="status">
          <UserCheck size={16} aria-hidden />
          <span>Now a client: <Link href={`${base}/clients/${l.client.id}`}>{l.client.name} ({l.client.code})</Link>{l.convertedAt && `, since ${formatDate(l.convertedAt.slice(0, 10))}`}.</span>
        </div>
      )}

      <section className="card stack">
        <dl className="crm-facts">
          <div><dt>Person</dt><dd>{l.personName ?? '—'}</dd></div>
          <div><dt>Company</dt><dd>{l.companyName ?? '—'}</dd></div>
          <div><dt>Email</dt><dd>{l.email ? <a href={`mailto:${l.email}`}>{l.email}</a> : '—'}</dd></div>
          <div><dt>Phone</dt><dd>{l.phone ? <a href={`tel:${l.phone.replace(/\s/g, '')}`}>{l.phone}</a> : '—'}</dd></div>
          <div><dt>Came from</dt><dd>{sourceLabel(l.source)}</dd></div>
          <div><dt>Looked after by</dt><dd>{l.owner}</dd></div>
          <div><dt>Division</dt><dd>{l.division ?? '—'}</dd></div>
          <div><dt>Added</dt><dd>{formatDate(l.createdAt.slice(0, 10))}</dd></div>
        </dl>
        {l.notes && <p style={{ whiteSpace: 'pre-wrap' }}>{l.notes}</p>}
        {canEdit && (
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button className="btn btn-sm" onClick={() => setEditing(true)}>Edit details</button>
            {!l.client && (
              <div className="crm-stage-steps" role="group" aria-label="Status">
                {(['new', 'contacted', 'qualified'] as const).map((s) => (
                  <button key={s} type="button" className={`btn btn-sm${l.status === s ? ' btn-primary' : ''}`} aria-pressed={l.status === s} onClick={() => l.status !== s && setStatus(s)}>
                    {LEAD_STATUS[s].label}
                  </button>
                ))}
                {l.status !== 'disqualified' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDisqualifying(true)}>Disqualify…</button>}
              </div>
            )}
          </div>
        )}
      </section>

      {!l.client && l.status === 'qualified' && canEdit && can('clients:create') && (
        <section className="card row-between">
          <p>Qualified. Make {l.name} a client: they get a client ID, and their deals follow.</p>
          <button className="btn btn-primary" onClick={() => setConverting(true)}><UserCheck size={18} aria-hidden /> Make them a client</button>
        </section>
      )}

      <section className="card stack" aria-labelledby="deals-h">
        <div className="row-between">
          <h2 className="heading" id="deals-h">Deals</h2>
          {can('crm:create') && l.status !== 'disqualified' && <button className="btn btn-sm" onClick={() => setAddingDeal(true)}><Plus size={16} aria-hidden /> New deal</button>}
        </div>
        {data.deals.length === 0 ? (
          <p className="muted small">No deals yet.</p>
        ) : (
          <div className="table-wrap" style={{ boxShadow: 'none' }}>
            <table className="table">
              <thead><tr><th>Deal</th><th>Stage</th><th>Expected close</th><th className="num">Value</th></tr></thead>
              <tbody>
                {data.deals.map((d) => (
                  <tr key={d.id}>
                    <td><Link href={`${base}/pipeline/deals/${d.id}`}>{d.title}</Link>{d.quote && <span className="code" style={{ display: 'block' }}>Quote {d.quote.number}</span>}</td>
                    <td><span className={`chip tone-${outcomeTone(d.stage.outcome)}`}><span className="dot" aria-hidden />{d.stage.name}</span></td>
                    <td>{d.expectedClose ? formatDate(d.expectedClose) : <span className="muted">Not set</span>}</td>
                    <td className="num figure">{formatMoney(d.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {people && (
        <Activities companyId={companyId} on={{ leadId: l.id }} items={data.activities} canAdd={can('crm:create')} canEdit={canEdit} people={people} meId={me.id} onChange={reload} files={{ list: files, reload: reloadFiles }} />
      )}
      <FilesSection companyId={companyId} on={{ on: 'lead', id: l.id }} list={files} onChange={reloadFiles} here="this lead" />

      {editing && people && (
        <LeadForm companyId={companyId} people={people} meId={me.id} lead={l} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />
      )}
      {disqualifying && (
        <ReasonDialog
          name={l.name}
          onCancel={() => setDisqualifying(false)}
          onConfirm={async (reason) => {
            setDisqualifying(false);
            await setStatus('disqualified', reason);
          }}
        />
      )}
      {converting && (
        <ConvertDialog companyId={companyId} lead={l} onClose={() => setConverting(false)} onDone={() => { setConverting(false); reload(); }} />
      )}
      {addingDeal && people && stages && (
        <NewDealDialog
          companyId={companyId}
          stages={stages}
          people={people}
          meId={me.id}
          lead={l}
          onClose={() => setAddingDeal(false)}
          onCreated={() => { setAddingDeal(false); reload(); }}
        />
      )}
    </main>
  );
}

function ReasonDialog({ name, onCancel, onConfirm }: { name: string; onCancel: () => void; onConfirm: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  return (
    <Modal title={`Disqualify ${name}?`} onClose={onCancel} labelId="dq-t">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) void onConfirm(reason.trim()); }}>
        <div className="field">
          <label htmlFor="dq-reason">Why?</label>
          <input id="dq-reason" className="input" autoFocus required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: no budget this year" />
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn btn-danger" disabled={!reason.trim()}>Disqualify</button>
        </div>
      </form>
    </Modal>
  );
}

/** A qualified lead becomes a client: the client's details from the lead, plus the tax number the client record needs. */
function ConvertDialog({ companyId, lead, onClose, onDone }: { companyId: string; lead: Lead; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(lead.companyName ?? lead.personName ?? '');
  const [country, setCountry] = useState('KE');
  const [kraPin, setKraPin] = useState('');
  const [taxId, setTaxId] = useState('');
  const [terms, setTerms] = useState(30);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const kenyan = country === 'KE';

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (kenyan && !/^[AP][0-9]{9}[A-Z]$/i.test(kraPin.trim())) return setError('A KRA PIN is a letter, nine digits and a letter, like P051234567A.');
    if (!kenyan && !taxId.trim()) return setError("Enter the client's tax number in their country.");
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/crm/leads/${lead.id}/convert`, {
        method: 'POST',
        body: { name: name.trim(), country, ...(kenyan ? { kraPin: kraPin.trim() } : { taxId: taxId.trim() }), paymentTermsDays: terms },
      });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The client could not be added.');
      setBusy(false);
    }
  }

  return (
    <Modal title={`Make ${lead.name} a client`} onClose={onClose} labelId="cv-t">
      <form className="stack" onSubmit={submit} style={{ minWidth: 'min(480px, 80vw)' }}>
        <p className="small muted">They get a client ID (CL-…). Email, phone, contact and division come from the lead; you can change them later on the client.</p>
        <ErrorNote message={error} />
        <div className="field"><label htmlFor="cv-name">Client name</label><input id="cv-name" className="input" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="cv-country">Country</label>
            <select id="cv-country" className="input" value={country} onChange={(e) => setCountry(e.target.value)}>
              {COUNTRIES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select>
          </div>
          {kenyan ? (
            <div className="field"><label htmlFor="cv-pin">KRA PIN</label><input id="cv-pin" className="input mono" autoFocus required maxLength={11} value={kraPin} onChange={(e) => setKraPin(e.target.value.toUpperCase())} placeholder="P051234567A" /></div>
          ) : (
            <div className="field"><label htmlFor="cv-tax">Tax number</label><input id="cv-tax" className="input mono" required maxLength={50} value={taxId} onChange={(e) => setTaxId(e.target.value)} /></div>
          )}
          <div className="field">
            <label htmlFor="cv-terms">Payment terms (days)</label>
            <input id="cv-terms" type="number" min={0} max={365} className="input mono" value={terms} onChange={(e) => setTerms(Number(e.target.value))} />
          </div>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Adding…' : 'Make them a client'}</button>
        </div>
      </form>
    </Modal>
  );
}
