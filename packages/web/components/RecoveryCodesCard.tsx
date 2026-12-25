'use client';

import { KeyRound, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { RecoveryCodesPanel } from '@/components/RecoveryCodesPanel';
import { api, ApiError, signInRedirect, type RecoveryCodeStatus } from '@/lib/api';
import { useApi } from '@/lib/useApi';

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Settings › Sign-in and security: how many recovery codes are left, and a way to make a new set. */
export function RecoveryCodesCard({ email }: { email: string }) {
  const router = useRouter();
  const { data, error: loadError, setData, reload } = useApi<RecoveryCodeStatus>('/v1/me/recovery-codes');
  const [asking, setAsking] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ codes: string[]; createdAt: string } | null>(null);

  const remaining = data?.remaining ?? 0;
  const none = data !== undefined && remaining === 0;
  const low = data !== undefined && remaining > 0 && remaining <= 2;

  function startOver() {
    setAsking(false);
    setCode('');
    setError(null);
  }

  async function make(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ codes: string[]; remaining: number; createdAt: string }>('/v1/me/recovery-codes', { method: 'POST', body: { code } });
      setFresh({ codes: r.codes, createdAt: r.createdAt });
      setData({ remaining: r.remaining, total: r.codes.length, createdAt: r.createdAt });
      startOver();
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  if (fresh) {
    return (
      <section className="card" style={{ maxWidth: 760 }}>
        <RecoveryCodesPanel
          codes={fresh.codes}
          email={email}
          createdAt={fresh.createdAt}
          doneLabel="Done"
          onDone={() => {
            setFresh(null);
            reload();
          }}
        />
      </section>
    );
  }

  const tone = none ? 'critical' : low ? 'warning' : 'success';
  return (
    <section className="card stack" style={{ maxWidth: 760, gap: 16 }} aria-labelledby="rc-card-title">
      <div className="row" style={{ gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <span
          style={{
            width: 40, height: 40, borderRadius: 12, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: `var(--${tone}-soft)`, color: tone === 'warning' ? 'var(--warning-ink)' : `var(--${tone})`,
          }}
        >
          <KeyRound size={20} aria-hidden />
        </span>
        <div style={{ flex: '1 1 220px', minWidth: 0 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <h2 id="rc-card-title" style={{ fontWeight: 600, fontSize: 'inherit', margin: 0 }}>Recovery codes</h2>
            {data && !none && <span className={`tag ${low ? 'tag-warning' : 'tag-success'}`}>{remaining} of {data.total} left</span>}
          </div>
          <div className="small muted" style={{ marginTop: 2 }}>
            {data === undefined
              ? loadError ?? 'Checking…'
              : none
                ? 'If you lose your phone, a recovery code lets you sign in once.'
                : `If you lose your phone, each code lets you sign in once. Made ${data.createdAt ? shortDate(data.createdAt) : 'earlier'}.`}
          </div>
        </div>
        {data && !none && !asking && (
          <button type="button" className="btn btn-sm" onClick={() => setAsking(true)}>
            Make new codes
          </button>
        )}
      </div>

      {none && !asking && (
        <div className="alert alert-warning" role="status">
          <TriangleAlert size={16} aria-hidden />
          <div className="stack" style={{ gap: 10, flex: 1 }}>
            <span>
              {data?.total === 0
                ? 'You don’t have any recovery codes yet. Without them, losing your phone would lock you out of Axyon.'
                : 'You’ve used all your recovery codes. Without them, losing your phone would lock you out of Axyon.'}{' '}
              Make a set now and keep it somewhere safe.
            </span>
            <button type="button" className="btn btn-sm btn-primary" style={{ justifySelf: 'start' }} onClick={() => setAsking(true)}>
              Make recovery codes
            </button>
          </div>
        </div>
      )}

      {low && !asking && (
        <p className="small" style={{ color: 'var(--warning-ink)' }}>
          Only {remaining} left. Make a new set so you always have a way in.
        </p>
      )}

      {asking && (
        <form className="stack soft-box" style={{ gap: 12, padding: 16 }} onSubmit={make}>
          <p className="small" style={{ color: 'var(--ink-soft)' }}>
            To make new codes, enter the 6-digit code from your authenticator app.
            {remaining > 0 && ' Your current codes stop working as soon as the new ones are made.'} Don’t have your phone? Use “Move to a
            new phone” above instead: it gives you new codes too.
          </p>
          <ErrorNote message={error} />
          <div className="field" style={{ maxWidth: 240 }}>
            <label htmlFor="rc-step-up">Authenticator code</label>
            <input
              id="rc-step-up"
              className="input code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              aria-invalid={Boolean(error)}
            />
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || code.length !== 6}>
              {busy ? 'Making codes…' : 'Make new codes'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={startOver} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
