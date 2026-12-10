'use client';

import { CircleCheck, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { CodeForm } from '@/components/CodeForm';
import { ErrorNote } from '@/components/ErrorNote';
import { NewPhoneFlow } from '@/components/NewPhoneFlow';
import { api, ApiError, type Me, type RecoverySignInResult, type SinceLastSignIn } from '@/lib/api';
import { securityPage, wrongCodesSentence } from '@/lib/signInNotice';

const MONO = "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** The second step of sign-in: the authenticator code, or one recovery code instead. */
export function VerifyStep() {
  const router = useRouter();
  const [mode, setMode] = useState<'app' | 'recovery'>('app');
  const [used, setUsed] = useState<RecoverySignInResult | null>(null);
  const [since, setSince] = useState<SinceLastSignIn | null>(null);

  if (used) return <RecoveryUsed result={used} onContinue={() => router.replace('/')} />;
  if (since) return <WrongCodesSince since={since} onContinue={() => router.replace('/')} />;

  const app = mode === 'app';
  return (
    <div className="auth-form">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <h1 className="title">{app ? 'Enter your code' : 'Use a recovery code'}</h1>
        <p className="muted">
          {app
            ? 'Open your authenticator app and enter the 6-digit code for Axyon.'
            : 'Enter one of the recovery codes you saved when you set up two-step sign-in. Each code works once.'}
        </p>
      </div>
      {app ? <CodeForm onVerified={(r) => (r.sinceLastSignIn ? setSince(r.sinceLastSignIn) : router.replace('/'))} /> : <RecoveryCodeForm onSignedIn={setUsed} />}
      <p className="small muted">
        <button
          type="button"
          className="link-btn"
          style={{ color: 'inherit', fontWeight: 500, padding: 0, textDecoration: 'underline', textUnderlineOffset: 3 }}
          onClick={() => setMode(app ? 'recovery' : 'app')}
        >
          {app ? 'Use a recovery code instead' : 'Use your authenticator app instead'}
        </button>
        {' · '}
        <Link href="/sign-in">Use a different account</Link>
      </p>
    </div>
  );
}

/** Go to Sign-in and security, where the password can be changed (no code needed for 10 minutes). */
function useChangePassword() {
  const router = useRouter();
  return () => api<Me>('/v1/me').then((me) => router.replace(securityPage(me.companies)), () => router.replace('/'));
}

/** The warning itself: how many wrong codes, and what to do if they weren't yours. */
function WrongCodesNote({ since }: { since: SinceLastSignIn }) {
  return (
    <div className="alert alert-warning" role="status">
      <TriangleAlert size={16} aria-hidden />
      <span>
        {wrongCodesSentence(since)} If that wasn’t you, someone may know your password. Change it in Settings › Sign-in and security: that also signs out every other device.
      </span>
    </div>
  );
}

/**
 * After the authenticator code, when wrong codes were entered for this account since the last sign-in
 * (review of 34d7183, L15): say so before going on, with changing the password as the way out.
 */
function WrongCodesSince({ since, onContinue }: { since: SinceLastSignIn; onContinue: () => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const changePassword = useChangePassword();
  useEffect(() => titleRef.current?.focus(), []);
  return (
    <div className="auth-form">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <h1 className="title" ref={titleRef} tabIndex={-1} style={{ outline: 'none' }}>
          You’re signed in
        </h1>
        <p className="muted">Before you carry on, one thing to check.</p>
      </div>
      <WrongCodesNote since={since} />
      <button type="button" className="btn btn-primary btn-block" onClick={() => void changePassword()}>
        Change my password
      </button>
      <button type="button" className="btn btn-ghost btn-block" onClick={onContinue}>
        It was me, continue to Axyon
      </button>
    </div>
  );
}

function RecoveryCodeForm({ onSignedIn }: { onSignedIn: (result: RecoverySignInResult) => void }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The server does the real reading (O as 0, I and L as 1); here, just enough to enable the button.
  const ready = code.replace(/[^0-9a-z]/gi, '').length === 10;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<RecoverySignInResult>('/v1/auth/mfa/recovery-code', { method: 'POST', body: { code } });
      setCode('');
      onSignedIn(r);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'UNAUTHENTICATED') return router.replace('/sign-in');
      if (err instanceof ApiError && err.code === 'MFA_NOT_STARTED') return router.replace('/sign-in/setup');
      // Keep what was typed: one wrong character is easier to fix than ten to retype.
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={onSubmit}>
      <ErrorNote message={error} />
      <div className="field">
        <label htmlFor="recovery-code">Recovery code</label>
        <input
          id="recovery-code"
          name="recovery-code"
          className="input"
          type="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={24}
          placeholder="XXXXX-XXXXX"
          required
          autoFocus
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          aria-invalid={Boolean(error)}
          aria-describedby="recovery-code-hint"
          style={{ fontFamily: MONO, fontSize: 20, letterSpacing: '0.08em', textAlign: 'center', minHeight: 56 }}
        />
        <span id="recovery-code-hint" className="hint">10 letters and numbers. Capitals, spaces and dashes don’t matter.</span>
      </div>
      <button className="btn btn-primary btn-block" disabled={busy || !ready}>
        {busy ? 'Checking…' : 'Sign in with this code'}
      </button>
    </form>
  );
}

/**
 * After a recovery code: say it's spent, how many are left (louder when few remain) and that other
 * devices were signed out; then offer the clear next step, moving to a new phone.
 */
function RecoveryUsed({ result, onContinue }: { result: RecoverySignInResult; onContinue: () => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [moving, setMoving] = useState(false);
  const [email, setEmail] = useState('');
  useEffect(() => {
    if (!moving) titleRef.current?.focus();
  }, [moving]);
  useEffect(() => {
    api<Me>('/v1/me').then((me) => setEmail(me.email), () => undefined);
  }, []);

  if (moving) {
    return (
      <div className="auth-form">
        <NewPhoneFlow email={email} recentRecovery heading="page" onCancel={() => setMoving(false)} onFinished={onContinue} />
      </div>
    );
  }

  const left = result.recoveryCodesLeft;
  const low = left <= 2;
  const plural = left === 1 ? '' : 's';
  const others = result.signedOutOthers;
  return (
    <div className="auth-form">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <h1 className="title" ref={titleRef} tabIndex={-1} style={{ outline: 'none' }}>
          You’re signed in
        </h1>
        <p className="muted">
          That recovery code has now been used and won’t work again.
          {others > 0 && ` To be safe, you’ve been signed out on ${others} other device${others === 1 ? '' : 's'}.`}
        </p>
      </div>
      <div className={`alert ${low ? 'alert-warning' : 'alert-success'}`} role="status">
        {low ? <TriangleAlert size={16} aria-hidden /> : <CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden />}
        <span>
          {left === 0 ? 'That was your last recovery code.' : low ? `Only ${left} recovery code${plural} left.` : `You have ${left} recovery code${plural} left.`}{' '}
          {low ? 'Moving to a new phone gives you a fresh set.' : 'Each one works once.'}
        </span>
      </div>
      {result.sinceLastSignIn && <WrongCodesNote since={result.sinceLastSignIn} />}
      <section className="soft-box stack" style={{ gap: 'var(--space-2)', padding: 16 }} aria-labelledby="next-step">
        <h2 id="next-step" style={{ fontWeight: 600, fontSize: 'inherit', margin: 0 }}>Next: move to your new phone</h2>
        <p className="small" style={{ color: 'var(--ink-soft)' }}>
          If your phone is lost or replaced, set up two-step sign-in on the new one now. Your old phone stops working for Axyon and
          you get a fresh set of recovery codes. For the next 10 minutes you only need your password.
        </p>
      </section>
      <button type="button" className="btn btn-primary btn-block" onClick={() => setMoving(true)}>
        Move to a new phone
      </button>
      <button type="button" className="btn btn-ghost btn-block" onClick={onContinue}>
        Not now, continue to Axyon
      </button>
    </div>
  );
}
