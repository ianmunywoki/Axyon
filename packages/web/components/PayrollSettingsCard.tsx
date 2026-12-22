'use client';

import { useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { PayrollSettings } from '@/lib/people';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';
import '@/app/payroll-rules.css';

/**
 * Where NSSF Tier II is paid: to NSSF (the usual), or to the company's own pension scheme when it has
 * contracted out. Everyone who sees payroll sees the choice; only the company's owner changes it.
 */
export function PayrollSettingsCard({ companyId }: { companyId: string }) {
  const path = `/v1/companies/${companyId}/payroll/settings`;
  const { data, error, setData } = useApi<PayrollSettings>(path);
  const [on, setOn] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    setOn(data.nssfTier2ContractedOut);
    setName(data.pensionSchemeName ?? '');
  }, [data]);

  if (error || !data) return null;
  const dirty = on !== data.nssfTier2ContractedOut || (on && name.trim() !== (data.pensionSchemeName ?? ''));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (on && name.trim().length < 2) return setProblem('Name the pension scheme that Tier II goes to.');
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<PayrollSettings>(path, { method: 'PUT', body: { nssfTier2ContractedOut: on, ...(on ? { pensionSchemeName: name.trim() } : {}) } }));
      setSaved(true);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack payroll-settings" aria-labelledby="nssf-t2">
      <h2 id="nssf-t2" className="heading">Where NSSF Tier II goes</h2>
      {!data.canChange ? (
        <p className="muted">
          {data.nssfTier2ContractedOut
            ? <>Tier II goes to your pension scheme, <b style={{ color: 'var(--ink)' }}>{data.pensionSchemeName}</b>, and Tier I to NSSF. Each pay run shows the scheme on its own line.</>
            : 'All NSSF, Tier I and Tier II, goes to NSSF.'}{' '}
          Only the company owner can change this.
        </p>
      ) : (
        <form className="stack" style={{ gap: 12 }} onSubmit={save}>
          <p className="muted">Most companies pay all of it to NSSF. If the Retirement Benefits Authority has approved your own pension scheme for Tier II, say so here: each pay run then owes Tier II to the scheme on its own line, and NSSF’s return shows Tier I only.</p>
          <ErrorNote message={problem} />
          <div className="segmented" role="group" aria-label="Where NSSF Tier II goes" style={{ alignSelf: 'start' }}>
            <button type="button" aria-pressed={!on} onClick={() => { setOn(false); setSaved(false); }}>To NSSF</button>
            <button type="button" aria-pressed={on} onClick={() => { setOn(true); setSaved(false); }}>To our pension scheme</button>
          </div>
          {on && (
            <label className="field" style={{ maxWidth: 420 }}><span className="label">The scheme’s name</span>
              <input className="input" required minLength={2} maxLength={120} value={name} onChange={(e) => { setName(e.target.value); setSaved(false); }} placeholder="Your company’s staff pension scheme" />
              <span className="hint">As it is registered with the Retirement Benefits Authority. Keep the approval letter with your payroll papers.</span>
            </label>
          )}
          <div className="row">
            <button className="btn btn-primary" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save'}</button>
            <span className="small muted" role="status">{saved && !dirty ? 'Saved. It applies to pay runs you create or work out again from now on; approved runs stay as they are.' : dirty ? 'A draft pay run follows this once you work it out again.' : ''}</span>
          </div>
        </form>
      )}
    </section>
  );
}
