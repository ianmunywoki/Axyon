'use client';

import { ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, ApiError, type BrandControl, type Member } from '@/lib/api';
import { ErrorNote } from './ErrorNote';

/** Who may change the logo, colours, letterhead and document design: the owner and one person they appoint. */
export function BrandControlCard({ companyId }: { companyId: string }) {
  const [control, setControl] = useState<BrandControl | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<BrandControl>(`/v1/companies/${companyId}/settings/brand`).then((c) => {
      setControl(c);
      setChoice(c.brandManager?.id ?? '');
      if (c.isOwner) api<Member[]>(`/v1/companies/${companyId}/members`).then(setMembers).catch(() => undefined);
    }).catch(() => undefined);
  }, [companyId]);

  if (!control) return null;
  const others = members.filter((m) => m.id !== control.owner?.id);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      setControl(await api<BrandControl>(`/v1/companies/${companyId}/settings/brand`, { method: 'PUT', body: { brandManagerId: choice || null } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack" aria-labelledby="bc" style={{ gap: 12 }}>
      <div className="row" style={{ gap: 10 }}>
        <span className="report-icon" aria-hidden><ShieldCheck size={18} /></span>
        <div>
          <h2 id="bc" className="heading" style={{ fontSize: 15 }}>Who can change the brand</h2>
          <p className="small muted">Logo, colours, letterhead and document design. Nobody else can, whatever their role.</p>
        </div>
      </div>
      <dl className="brand-people">
        <div><dt>Owner</dt><dd>{control.owner?.name ?? '–'}</dd></div>
        <div><dt>Brand manager</dt><dd>{control.brandManager?.name ?? <span className="muted">Nobody appointed</span>}</dd></div>
      </dl>
      <ErrorNote message={error} />
      {control.isOwner && (
        others.length === 0 ? (
          <p className="small muted">When you add people to the company, you can appoint one of them to look after the brand.</p>
        ) : (
          <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1 1 220px' }}>
              <label htmlFor="bm">Appoint a brand manager</label>
              <select id="bm" className="select" value={choice} onChange={(e) => setChoice(e.target.value)}>
                <option value="">Nobody</option>
                {others.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}
              </select>
            </div>
            <button className="btn" disabled={busy || choice === (control.brandManager?.id ?? '')} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        )
      )}
    </section>
  );
}
