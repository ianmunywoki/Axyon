'use client';

import { Check, Copy, Crown, Mail, Palette, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { RolePanel, roleLine } from '@/components/RolePanel';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type TeamData } from '@/lib/api';
import { initials } from '@/lib/brand';
import { formatDate } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';


export default function PeoplePage() {
  const { companyId, companyName } = useCompany();
  const { data: t, error, reload } = useApi<TeamData>(`/v1/companies/${companyId}/team`);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<TeamData['members'][number] | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // A role change waits for a second look at what the new role can do.
  const [changing, setChanging] = useState<{ member: TeamData['members'][number]; roleId: string } | null>(null);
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
            <div className="person-who">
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
                <select className="select select-sm person-role" aria-label={`Role for ${m.name}`} value={m.roleId} onChange={(e) => setChanging({ member: m, roleId: e.target.value })}>
                  {t.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              ) : (
                <span className="small person-role">{m.role}</span>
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
                <div className="person-who">
                  <b>{i.email}</b>
                  <div className="small muted">Invited as {i.role} by {i.by}{i.closed ? '' : ` · link works until ${formatDate(i.expiresAt.slice(0, 10))}`}</div>
                  {i.closed && <div className="small" style={{ color: 'var(--warning)' }}>This link doesn’t work: Axyon no longer accepts this address. Withdraw it, and invite the person at their own work address, without a plus sign.</div>}
                </div>
                {t.canInvite && <button className="btn btn-sm btn-ghost" onClick={() => revoke(i.id)}>Withdraw</button>}
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="stack" style={{ gap: 10 }} aria-labelledby="roles-h">
        <h2 className="heading" id="roles-h">What each role can do</h2>
        <div className="stack" style={{ gap: 8 }}>
          {t.roles.map((r) => (
            <details key={r.id} className="card" style={{ padding: '12px 16px' }}>
              <summary style={{ cursor: 'pointer' }}><b>{r.name}</b> <span className="small muted">· {roleLine(r)}</span></summary>
              <div style={{ marginTop: 10 }}><RolePanel role={r} /></div>
            </details>
          ))}
        </div>
      </section>

      <p className="small muted">The owner can’t be removed, and nobody can give a role that can do more than their own. Removing someone closes {companyName} to them at once; their other companies are not affected.</p>

      {changing && (
        <RoleChangeDialog
          name={changing.member.name}
          from={changing.member.role}
          role={t.roles.find((r) => r.id === changing.roleId)!}
          onCancel={() => setChanging(null)}
          onConfirm={async () => {
            await changeRole(changing.member.id, changing.roleId);
            setChanging(null);
          }}
        />
      )}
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
                    <span style={{ flex: 1 }}><b>{r.name}</b><span className="small muted" style={{ display: 'block' }}>{roleLine(r)}</span></span>
                    {roleId === r.id && <Check size={16} aria-hidden />}
                  </button>
                ))}
              </div>
            </div>
            {roles.find((r) => r.id === roleId) && <RolePanel role={roles.find((r) => r.id === roleId)!} />}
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

/** Changing someone's role: what the new role can do, before it takes effect. */
function RoleChangeDialog({ name, from, role, onCancel, onConfirm }: { name: string; from: string; role: TeamData['roles'][number]; onCancel: () => void; onConfirm: () => Promise<void> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog className="dialog" ref={ref} onClose={onCancel} aria-labelledby="rc-t">
      <div className="dialog-body">
        <h2 className="heading" id="rc-t">Make {name} {/^([aeiou]|hr\b)/i.test(role.name) ? 'an' : 'a'} {role.name}?</h2>
        <p className="small muted" style={{ margin: 0 }}>Now: {from}. The change applies from their next click.</p>
        <RolePanel role={role} />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={async () => { setBusy(true); await onConfirm(); setBusy(false); }}>{busy ? 'Changing…' : 'Change role'}</button>
        </div>
      </div>
    </dialog>
  );
}
