'use client';

import { Lock, Plus, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { RolePanel } from '@/components/RolePanel';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { grantChoices, ROLE_ORDER, ROLE_SUMMARY } from '@/lib/access';
import { api, ApiError, type RoleConflict, type RoleRecord, type RolesData } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/roles.css';
import '@/app/connections.css';

/** How far a role reaches into an area, for the overview: sees it, works in it, or decides (approves, pays, sets limits). */
function levelIn(grants: Set<string>, module: string): 'decides' | 'works' | 'sees' | null {
  if (grants.has(`${module}:admin`) || grants.has(`${module}:approve`)) return 'decides';
  if (['create', 'edit', 'export', 'delete'].some((a) => grants.has(`${module}:${a}`))) return 'works';
  if (grants.has(`${module}:view`)) return 'sees';
  return null;
}
const LEVEL_WORDS = { decides: 'Decides', works: 'Works', sees: 'Sees' } as const;

const byOrder = (a: RoleRecord, b: RoleRecord) => {
  const ia = ROLE_ORDER.indexOf(a.name);
  const ib = ROLE_ORDER.indexOf(b.name);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name);
};

/**
 * Settings › Roles, for the company's owner alone: what each role can do, at a glance and in words,
 * changed role by role. The API and the database refuse everyone else (services/roles.ts, 0024).
 */
export default function RolesPage() {
  const { companyId, companyName } = useCompany();
  const { data, error, reload } = useApi<RolesData>(`/v1/companies/${companyId}/roles`);
  const [editing, setEditing] = useState<RoleRecord | null>(null);
  const [adding, setAdding] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const roles = useMemo(() => (data ? [...data.roles].sort(byOrder) : []), [data]);
  const choices = useMemo(() => (data ? grantChoices(data.editable) : []), [data]);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const base = `/v1/companies/${companyId}/roles`;
  const lastAt = data.lastReview?.at ?? null;
  const reviewDue = !lastAt || Date.now() - new Date(lastAt).getTime() > data.reviewEveryDays * 86_400_000;
  const grantSets = new Map(roles.map((r) => [r.id, new Set(r.grants)]));

  return (
    <main className="page">
      <header className="row-between" style={{ alignItems: 'flex-end' }}>
        <div>
          <div className="eyebrow">Settings · Company</div>
          <h1 className="title" style={{ marginTop: 8 }}>Roles</h1>
          <p className="lead" style={{ marginTop: 8, maxWidth: 680 }}>
            What each role can do in {companyName}. Each starts from common practice: people get only what their job needs, and whoever records something isn’t the one who approves or pays it. Only you, as the owner, can change them.
          </p>
        </div>
        <button className="btn" onClick={() => setAdding(true)}><Plus size={16} aria-hidden /> Add a role</button>
      </header>
      <ErrorNote message={actionError} />

      <div className={`alert ${reviewDue ? 'alert-warning' : 'alert-success'}`} role="status">
        <ShieldCheck size={16} aria-hidden />
        <span style={{ flex: 1 }}>
          {lastAt ? <>Last reviewed {formatDate(lastAt.slice(0, 10))} by {data.lastReview!.by}. </> : <>Not reviewed yet. </>}
          Look over who holds each role, and what it can do, at least every {data.reviewEveryDays} days, and whenever someone changes job or leaves.
        </span>
        <button className="btn btn-sm" onClick={() => setReviewing(true)}>Mark as reviewed</button>
      </div>

      <section className="card stack" style={{ gap: 12 }} aria-labelledby="grid-h">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 className="heading" id="grid-h" style={{ fontSize: 15 }}>Who can do what</h2>
          <div className="roles-key" aria-hidden>
            <span className="roles-grid"><span className="lvl lvl-sees">Sees</span></span>
            <span className="roles-grid"><span className="lvl lvl-works">Works: records and changes</span></span>
            <span className="roles-grid"><span className="lvl lvl-decides">Decides: approves, pays, sets limits</span></span>
          </div>
        </div>
        <div className="table-wrap">
          <table className="roles-grid">
            <caption className="sr-only">For each area, how far each role reaches: sees, works or decides.</caption>
            <thead>
              <tr><th scope="col">Area</th>{roles.map((r) => <th scope="col" key={r.id}>{r.name}</th>)}</tr>
            </thead>
            <tbody>
              {choices.map((c) => (
                <tr key={c.module}>
                  <th scope="row" style={{ fontWeight: 500 }}>{c.area}</th>
                  {roles.map((r) => {
                    const l = r.locked ? 'decides' : levelIn(grantSets.get(r.id)!, c.module);
                    return <td key={r.id}>{l ? <span className={`lvl lvl-${l}`}>{LEVEL_WORDS[l]}</span> : <span className="none" aria-label="No access">·</span>}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card" style={{ padding: 0 }} aria-label="Roles">
        {roles.map((r) => {
          const watch = r.conflicts.filter((c) => c.level !== 'stopped');
          return (
            <div key={r.id} className="role-row">
              <div className="grow">
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <b>{r.name}</b>
                  {r.locked ? <span className="chip"><Lock size={12} aria-hidden /> Always everything</span> : r.isSystem ? <span className="chip">Standard</span> : <span className="chip tone-axis">Your own</span>}
                  {r.changed && <span className="chip">Changed from recommended</span>}
                  {watch.length > 0 && <span className="chip tone-warning"><TriangleAlert size={12} aria-hidden /> {watch.length} to watch</span>}
                </div>
                <div className="small muted">{r.isSystem && ROLE_SUMMARY[r.name] ? ROLE_SUMMARY[r.name] : `${r.grants.length} things it can do`}</div>
              </div>
              <span className="small muted holders">{r.members} {r.members === 1 ? 'person' : 'people'}{r.invited ? ` · ${r.invited} invited` : ''}</span>
              {r.locked ? <span style={{ width: 64 }} /> : <button className="btn btn-sm" onClick={() => { setActionError(null); setEditing(r); }} style={{ width: 64 }}>Edit</button>}
            </div>
          );
        })}
      </section>

      <p className="small muted">Changes apply from each holder’s next click, and are kept in the audit log with what was added and removed. Some things stay with you alone, whoever else holds the Owner role: changing roles, the brand, online payments, reopening locked books and linking someone’s sign-in to their employee record.</p>

      {editing && (
        <RoleEditor
          role={editing}
          data={data}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
          base={base}
        />
      )}
      {adding && <AddRole roles={roles} base={base} onClose={() => setAdding(false)} onAdded={(r) => { setAdding(false); reload(); setEditing(r); }} />}
      {reviewing && (
        <ConfirmDialog
          title="Mark roles as reviewed?"
          body={<>Confirm you have looked over every role, what it can do and who holds it, and taken away anything someone no longer needs. The review is kept in the audit log.</>}
          confirm="Mark as reviewed"
          onCancel={() => setReviewing(false)}
          onConfirm={async () => {
            try {
              await api(`${base}/review`, { method: 'POST', body: { confirm: true } });
              reload();
            } catch (err) {
              setActionError(err instanceof ApiError ? err.message : 'Could not record the review.');
            }
            setReviewing(false);
          }}
        />
      )}
    </main>
  );
}

/** The duties a set of grants joins, worked out as boxes are ticked (the API says the same on save). */
function conflictsFor(rules: RolesData['conflictRules'], grants: Set<string>): RoleConflict[] {
  const has = (g: string) => grants.has(g) || grants.has(`${g.split(':')[0]}:admin`);
  return rules.filter((c) => c.needs.every(has)).map(({ id, level, words }) => ({ id, level, words }));
}

function RoleEditor({ role, data, base, onClose, onSaved }: { role: RoleRecord; data: RolesData; base: string; onClose: () => void; onSaved: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const choices = useMemo(() => grantChoices(data.editable), [data.editable]);
  const editable = useMemo(() => new Set(choices.flatMap((c) => c.actions.map((a) => a.grant))), [choices]);
  const [grants, setGrants] = useState(() => new Set(role.grants.filter((g) => editable.has(g))));
  const [name, setName] = useState(role.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'reset' | 'delete' | null>(null);
  useEffect(() => ref.current?.showModal(), []);
  const duties = conflictsFor(data.conflictRules, grants);

  function toggle(module: string, grant: string, on: boolean) {
    const next = new Set(grants);
    const view = `${module}:view`;
    if (on) {
      next.add(grant);
      // Doing anything in an area means seeing it.
      if (data.editable[module]?.includes('view')) next.add(view);
      if (data.grantNeeds[grant]) next.add(data.grantNeeds[grant]);
    } else {
      next.delete(grant);
      // Not seeing an area means doing nothing in it.
      if (grant === view) for (const g of [...next]) if (g.startsWith(`${module}:`)) next.delete(g);
      for (const [g, needs] of Object.entries(data.grantNeeds)) if (needs === grant) next.delete(g);
    }
    setGrants(next);
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/${role.id}`, { method: 'PUT', body: { grants: [...grants], ...(role.isSystem ? {} : { name }) } });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The role could not be saved.');
      setBusy(false);
    }
  }

  async function act(kind: 'reset' | 'delete') {
    setError(null);
    try {
      if (kind === 'reset') await api(`${base}/${role.id}/reset`, { method: 'POST' });
      else await api(`${base}/${role.id}`, { method: 'DELETE' });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be done.');
      setConfirming(null);
    }
  }

  const preview = { name: role.isSystem ? role.name : name || role.name, isSystem: false, grants: [...grants] };

  return (
    <dialog className="dialog role-dialog" ref={ref} onClose={onClose} aria-labelledby="re-t">
      <div className="dialog-body stack" style={{ gap: 16 }}>
        <div className="row-between">
          <h2 className="heading" id="re-t">Edit {role.name}</h2>
          <button className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          {role.members} {role.members === 1 ? 'person holds' : 'people hold'} this role{role.invited ? `, and ${role.invited} ${role.invited === 1 ? 'is' : 'are'} invited with it` : ''}. Give it only what the job needs.
        </p>
        {!role.isSystem && (
          <label className="field" style={{ maxWidth: 360 }}>
            <span className="label">Name</span>
            <input className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        <ErrorNote message={error} />

        <div className="role-editor">
          {choices.map((c) => {
            const admin = grants.has(`${c.module}:admin`);
            return (
              <fieldset key={c.module}>
                <legend>{c.area}</legend>
                {c.actions.map((a) => {
                  const implied = admin && a.action !== 'admin';
                  return (
                    <label key={a.grant} className="check">
                      <input type="checkbox" checked={grants.has(a.grant) || implied} disabled={implied} onChange={(e) => toggle(c.module, a.grant, e.target.checked)} />
                      <span>{a.words}{implied ? <span className="muted"> (comes with the limit)</span> : null}</span>
                    </label>
                  );
                })}
              </fieldset>
            );
          })}
        </div>

        {duties.length > 0 && (
          <div className="role-duties">
            <h3 className="small" style={{ margin: 0, fontWeight: 600 }}>Duties this role joins</h3>
            <ul>
              {duties.map((d) => (
                <li key={d.id}>
                  <span className={`tag ${d.level === 'stopped' ? 'tag-success' : 'tag-warning'}`} style={{ marginRight: 6 }}>
                    {d.level === 'stopped' ? 'Guarded' : d.level === 'privileged' ? 'Privileged' : 'Watch'}
                  </span>
                  {d.words}
                </li>
              ))}
            </ul>
          </div>
        )}

        <RolePanel role={preview} />

        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div className="row" style={{ gap: 8 }}>
            {role.isSystem && role.changed && <button className="btn btn-sm" onClick={() => setConfirming('reset')}>Reset to recommended</button>}
            {!role.isSystem && <button className="btn btn-sm btn-danger" onClick={() => setConfirming('delete')}>Delete role</button>}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </div>
      {confirming === 'reset' && (
        <ConfirmDialog
          title={`Reset ${role.name} to recommended?`}
          body={<>{role.name} goes back to what Axyon recommends{role.isSystem && ROLE_SUMMARY[role.name] ? `: ${ROLE_SUMMARY[role.name]!.charAt(0).toLowerCase()}${ROLE_SUMMARY[role.name]!.slice(1)}` : '.'}</>}
          confirm="Reset"
          onCancel={() => setConfirming(null)}
          onConfirm={() => act('reset')}
        />
      )}
      {confirming === 'delete' && (
        <ConfirmDialog
          danger
          title={`Delete ${role.name}?`}
          body="Only a role nobody has ever held can be deleted. A role someone held stays on their record; untick everything instead."
          confirm="Delete"
          onCancel={() => setConfirming(null)}
          onConfirm={() => act('delete')}
        />
      )}
    </dialog>
  );
}

function AddRole({ roles, base, onClose, onAdded }: { roles: RoleRecord[]; base: string; onClose: () => void; onAdded: (r: RoleRecord) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [from, setFrom] = useState(roles.find((r) => r.name === 'Employee')?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => ref.current?.showModal(), []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onAdded(await api<RoleRecord>(base, { method: 'POST', body: { name: name.trim(), copyFrom: from || null } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The role could not be added.');
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="ar-t">
      <form className="dialog-body stack" onSubmit={submit}>
        <div className="row-between"><h2 className="heading" id="ar-t">Add a role</h2><button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        <ErrorNote message={error} />
        <label className="field"><span className="label">Name</span><input className="input" required maxLength={40} value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="Office manager" /></label>
        <label className="field">
          <span className="label">Start from</span>
          <select className="select" value={from} onChange={(e) => setFrom(e.target.value)}>
            {roles.filter((r) => !r.locked).map((r) => <option key={r.id} value={r.id}>{r.name}{r.name === 'Employee' ? ' (nothing beyond their own)' : ''}</option>)}
          </select>
        </label>
        <p className="small muted" style={{ margin: 0 }}>You choose exactly what it can do next.</p>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Adding…' : 'Add role'}</button>
        </div>
      </form>
    </dialog>
  );
}
