'use client';

import { Check, Circle, CircleCheck, Eye, EyeOff, LockKeyhole } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, signInRedirect, type PasswordChanged, type PasswordStatus } from '@/lib/api';
import { passwordChecks } from '@/lib/passwordRules';
import { useApi } from '@/lib/useApi';

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** A password field with a show/hide button. */
function SecretInput({
  id,
  value,
  onChange,
  autoComplete,
  describedBy,
  invalid,
  autoFocus,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: 'current-password' | 'new-password';
  describedBy?: string;
  invalid?: boolean;
  autoFocus?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="row" style={{ gap: 6 }}>
      <input
        id={id}
        className="input"
        type={shown ? 'text' : 'password'}
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        required
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        style={{ flex: 1, minWidth: 0 }}
      />
      <button
        type="button"
        className="btn btn-ghost btn-icon"
        aria-label="Show password"
        aria-pressed={shown}
        aria-controls={id}
        title={shown ? 'Hide password' : 'Show password'}
        onClick={() => setShown((s) => !s)}
      >
        {shown ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
      </button>
    </div>
  );
}

/**
 * Settings › Sign-in and security: change your password. Needs the current password, and a code from
 * the authenticator app once this session signed in more than 10 minutes ago (the API says which).
 * Every other device is signed out; this one stays signed in.
 */
export function PasswordCard({ email, onChanged }: { email: string; onChanged: () => void }) {
  const router = useRouter();
  const { data: status, setData: setStatus } = useApi<PasswordStatus>('/v1/me/password');
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [codeFreeFor, setCodeFreeFor] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [signedOut, setSignedOut] = useState<number | null>(null);

  // The 10 minutes after signing in can run out while the form is open: ask for the code from then on.
  useEffect(() => {
    if (!open || needCode || codeFreeFor <= 0) return;
    const t = setTimeout(() => setNeedCode(true), codeFreeFor * 1000);
    return () => clearTimeout(t);
  }, [open, needCode, codeFreeFor]);

  const checks = passwordChecks(next, email, current);
  const ready = current !== '' && checks.every((c) => c.met) && (!needCode || code.length === 6);

  function close() {
    setOpen(false);
    setCurrent('');
    setNext('');
    setCode('');
    setError(null);
  }

  async function start() {
    setSignedOut(null);
    setError(null);
    setOpening(true);
    try {
      // Asked afresh each time: whether a code is needed depends on when this session signed in.
      const s = await api<PasswordStatus>('/v1/me/password');
      setStatus(s);
      setNeedCode(s.codeNeeded);
      setCodeFreeFor(s.codeFreeForSeconds);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setNeedCode(true);
    } finally {
      setOpening(false);
    }
    setOpen(true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = needCode ? { currentPassword: current, newPassword: next, code } : { currentPassword: current, newPassword: next };
      const r = await api<PasswordChanged>('/v1/me/password', { method: 'POST', body });
      close();
      setSignedOut(r.signedOutOthers);
      setStatus((s) => (s ? { ...s, setAt: new Date().toISOString() } : s));
      onChanged();
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      if (err instanceof ApiError && err.code === 'CODE_REQUIRED') setNeedCode(true);
      if (err instanceof ApiError && err.code === 'INVALID_PASSWORD') setCurrent('');
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack" style={{ maxWidth: 760, gap: 16 }} aria-labelledby="pw-card-title">
      <div className="row" style={{ gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <span style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--surface)', color: 'var(--ink-soft)', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}>
          <LockKeyhole size={20} aria-hidden />
        </span>
        <div style={{ flex: 1, minWidth: 220 }}>
          <h2 id="pw-card-title" style={{ fontWeight: 600, fontSize: 'inherit', margin: 0 }}>Password</h2>
          <div className="small muted">
            {status?.setAt ? `Last set ${shortDate(status.setAt)}. ` : ''}Changing it signs you out on your other devices.
          </div>
        </div>
        {!open && (
          <button type="button" className="btn btn-sm" onClick={start} disabled={opening}>
            {opening ? 'Opening…' : 'Change password'}
          </button>
        )}
      </div>

      {signedOut !== null && !open && (
        <div className="alert alert-success" role="status">
          <CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden />
          <span>
            Your password has been changed.{' '}
            {signedOut > 0
              ? `You’ve been signed out on ${signedOut} other device${signedOut === 1 ? '' : 's'}; you’re still signed in here.`
              : 'No other devices were signed in, so nothing else changed.'}
          </span>
        </div>
      )}

      {open && (
        <form className="stack soft-box" style={{ gap: 14, padding: 16 }} onSubmit={submit} aria-label="Change password">
          {/* Lets a password manager tell which account the new password belongs to. */}
          <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
          <p className="small" style={{ color: 'var(--ink-soft)' }}>
            Every other device signed in to Axyon will be signed out. You stay signed in here.
          </p>
          <ErrorNote message={error} />
          <div className="field">
            <label htmlFor="pw-current">Current password</label>
            <SecretInput id="pw-current" value={current} onChange={setCurrent} autoComplete="current-password" invalid={Boolean(error) && current === ''} autoFocus />
          </div>
          <div className="field">
            <label htmlFor="pw-new">New password</label>
            <SecretInput id="pw-new" value={next} onChange={setNext} autoComplete="new-password" describedBy="pw-rules" />
            <ul id="pw-rules" className="small" style={{ listStyle: 'none', margin: '2px 0 0', padding: 0, display: 'grid', gap: 4 }}>
              {checks.map((c) => (
                <li key={c.id} className="row" style={{ gap: 6, color: c.met ? 'var(--success)' : 'var(--ink-muted)' }}>
                  {c.met ? <Check size={14} aria-hidden /> : <Circle size={14} aria-hidden />}
                  <span>{c.label}</span>
                  <span className="sr-only">{c.met ? '(done)' : '(not yet)'}</span>
                </li>
              ))}
            </ul>
            <span className="hint">A short sentence you’ll remember works well.</span>
          </div>
          {needCode && (
            <div className="field" style={{ maxWidth: 260 }}>
              <label htmlFor="pw-code">Authenticator code</label>
              <input
                id="pw-code"
                className="input code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                aria-describedby="pw-code-hint"
              />
              <span id="pw-code-hint" className="hint">You signed in more than 10 minutes ago, so enter the 6-digit code from your app as well.</span>
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !ready}>
              {busy ? 'Changing…' : 'Change password'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={close} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
