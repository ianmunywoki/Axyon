'use client';

import { Check, Copy, Crown, Mail, Palette, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type TeamData } from '@/lib/api';
import { initials } from '@/lib/brand';
import { formatDate } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

const ROLE_HINT: Record<string, string> = {
  Owner: 'Everything, including the books lock and payment details',
  Admin: 'Runs the company day to day, settings included',
  Accountant: 'Books, reports, journals and payments',
  Sales: 'Clients, quotes and invoices',
  Viewer: 'Can look, can’t change anything',
};

export default function PeoplePage() {
  const { companyId, companyName } = useCompany();
  const { data: t, error, reload } = useApi<TeamData>(`/v1/companies/${companyId}/team`);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<TeamData['members'][number] | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const base = `/v1/companies/${companyId}/team`;

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!t) return <PageSkeleton narrow />;
  const active = t.members.filter((m) => m.status === 'active');

  async function changeRole(userId: string, roleId: string) {
    setActionError(null);
    try {
      await api(`${base}/members/${userId}`, { method: 'PUT', body: { roleId } });
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The role could not be changed.');
    }
  }

  async function revoke(id: string) {
    try {
      await api(`${base}/invitations/${id}`, { method: 'DELETE' });
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'The invitation could not be withdrawn.');
    }
  }

  return (
    <main className="page page-narrow">
      <header className="row-between" style={{ alignItems: 'flex-end' }}>
        <div>
          <div className="eyebrow">Settings · Company</div>
          <h1 className="title" style={{ marginTop: 8 }}>People</h1>
          <p className="lead" style={{ marginTop: 8 }}>{active.length} {active.length === 1 ? 'person has' : 'people have'} access to {companyName}. Everyone signs in with two steps.</p>
        </div>
        {t.canInvite && <button className="btn btn-primary" onClick={() => setInviting(true)}><UserPlus size={17} aria-hidden /> Invite someone</button>}
      </header>
      <ErrorNote message={actionError} />

      <section className="people-list" aria-label="People">
        {t.members.map((m) => (
          <div key={m.id} className={`person ${m.status !== 'active' ? 'person-gone' : ''}`}>
            <span className="person-avatar" aria-hidden>{initials(m.name)}</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <b>{m.name}</b>
                {m.isYou && <span className="chip">You</span>}
                {m.isOwner && <span className="chip tone-axis"><Crown size={12} aria-hidden /> Owner</span>}
                {m.isBrandManager && <span className="chip"><Palette size={12} aria-hidden /> Brand manager</span>}
                {m.status !== 'active' && <span className="chip">Removed</span>}
              </div>
              <div className="small muted">{m.email} · joined {formatDate(m.joined.slice(0, 10))}</div>
            </div>
            {m.status === 'active' && (
              t.canManage && !m.isOwner && !m.isYou ? (
                <select className="select select-sm" aria-label={`Role for ${m.name}`} value={m.roleId} onChange={(e) => changeRole(m.id, e.target.value)} style={{ width: 150 }}>
                  {t.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              ) : (
                <span className="small" style={{ width: 150, textAlign: 'right', fontWeight: 600 }}>{m.role}</span>
              )
            )}
            {m.status === 'active' && t.canManage && !m.isOwner && !m.isYou ? (
              <button className="btn btn-ghost btn-icon" aria-label={`Remove ${m.name}`} title="Remove from the company" onClick={() => setRemoving(m)}><X size={16} /></button>
            ) : <span style={{ width: 36 }} />}
          </div>
        ))}
      </section>

      {t.invitations.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Waiting to join</h2>
          <div className="people-list">
            {t.invitations.map((i) => (
              <div key={i.id} className="person">
                <span className="person-avatar person-pending" aria-hidden><Mail size={15} /></span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <b>{i.email}</b>
                  <div className="small muted">Invited as {i.role} by {i.by} · link works until {formatDate(i.expiresAt.slice(0, 10))}</div>
                </div>
                {t.canInvite && <button className="btn btn-sm btn-ghost" onClick={() => revoke(i.id)}>Withdraw</button>}
              </div>
            ))}
          </div>
        </section>
      )}

      <p className="small muted">The owner can’t be removed, and nobody can give a role that can do more than their own. Removing someone closes {companyName} to them at once; their other companies are not affected.</p>

      {inviting && <InviteDialog companyId={companyId} companyName={companyName} roles={t.roles} onClose={() => { setInviting(false); reload(); }} />}
      {removing && (
        <ConfirmDialog
          danger
          title={`Remove ${removing.name}?`}
          body={<>{removing.name} loses access to {companyName} straight away. Everything they did stays in the books and the audit log.</>}
          confirm="Remove"
          onCancel={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await api(`${base}/members/${removing.id}`, { method: 'DELETE' });
            } catch (err) {
              setActionError(err instanceof ApiError ? err.message : 'Could not remove them.');
            }
            setRemoving(null);
            reload();
          }}
        />
      )}
    </main>
  );
}

function InviteDialog({ companyId, companyName, roles, onClose }: { companyId: string; companyName: string; roles: TeamData['roles']; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState(roles.find((r) => r.name === 'Viewer')?.id ?? roles[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ url: string; email: string; role: string } | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => ref.current?.showModal(), []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ token: string; email: string; role: string }>(`/v1/companies/${companyId}/team/invitations`, { method: 'POST', body: { email: email.trim(), roleId } });
      setMade({ url: `${window.location.origin}/join/${r.token}`, email: r.email, role: r.role });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The invitation could not be made.');
    } finally {
      setBusy(false);
    }
  }

  const mail = made && `mailto:${encodeURIComponent(made.email)}?subject=${encodeURIComponent(`Join ${companyName} on Axyon`)}&body=${encodeURIComponent(`Hello,\n\nI've invited you to ${companyName} on Axyon as ${made.role}. Open this link to set up your account (it works once, for 7 days):\n${made.url}\n`)}`;

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="inv-t">
      <div className="dialog-body">
        <div className="row-between"><h2 className="heading" id="inv-t">{made ? 'Invitation ready' : 'Invite someone'}</h2><button className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        {made ? (
          <>
            <p className="muted">Send this link to <b style={{ color: 'var(--ink)' }}>{made.email}</b>. It works once, for 7 days, and only for that email address. It is shown only now.</p>
            <div className="row" style={{ gap: 8 }}>
              <input className="input mono" readOnly value={made.url} onFocus={(e) => e.currentTarget.select()} aria-label="Invitation link" />
              <button className="btn" onClick={async () => { await navigator.clipboard.writeText(made.url).catch(() => undefined); setCopied(true); setTimeout(() => setCopied(false), 1600); }}>{copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />} {copied ? 'Copied' : 'Copy'}</button>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <a className="btn" href={mail!}><Mail size={16} aria-hidden /> Email it</a>
              <button className="btn btn-primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <form className="stack" onSubmit={submit}>
            <ErrorNote message={error} />
            <label className="field"><span className="label">Their work email</span><input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
            <div className="field">
              <span className="label">Role</span>
              <div className="stack" style={{ gap: 6 }}>
                {roles.map((r) => (
                  <button key={r.id} type="button" className="option" aria-pressed={roleId === r.id} onClick={() => setRoleId(r.id)}>
                    <span style={{ flex: 1 }}><b>{r.name}</b>{ROLE_HINT[r.name] && <span className="small muted" style={{ display: 'block' }}>{ROLE_HINT[r.name]}</span>}</span>
                    {roleId === r.id && <Check size={16} aria-hidden />}
                  </button>
                ))}
              </div>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
              <button className="btn btn-primary" disabled={busy}>{busy ? 'Making link…' : 'Make invitation link'}</button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
