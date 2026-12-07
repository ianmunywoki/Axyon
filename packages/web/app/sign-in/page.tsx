'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthFrame } from '@/components/AuthFrame';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { useSignUpMode } from '@/lib/useSignUpMode';

export default function SignInPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { mode } = useSignUpMode();
  // Set by sign-out when the server couldn't be told (read here, not with useSearchParams, so the page stays static).
  const [unconfirmed, setUnconfirmed] = useState(false);
  useEffect(() => setUnconfirmed(new URLSearchParams(window.location.search).get('signedOut') === 'unconfirmed'), []);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const { next } = await api<{ next: 'mfa' | 'mfa_setup' }>('/v1/auth/login', {
        method: 'POST',
        body: { email: form.get('email'), password: form.get('password') },
      });
      router.push(next === 'mfa_setup' ? '/sign-in/setup' : '/sign-in/verify');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed. Try again.');
      setBusy(false);
    }
  }

  return (
    <AuthFrame>
      <form className="auth-form" onSubmit={onSubmit} noValidate={false}>
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <h1 className="title">Sign in</h1>
          <p className="muted">Then confirm with your authenticator app.</p>
        </div>
        {unconfirmed && (
          <div className="alert alert-warning" role="status">
            <span>Axyon couldn't be reached to end your session, so it stays open until an hour passes without use. On a shared computer, close the browser now.</span>
          </div>
        )}
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor="email">Work email</label>
          <input id="email" name="email" type="email" className="input" autoComplete="username" required autoFocus />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" className="input" autoComplete="current-password" required />
        </div>
        <button className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Signing in…' : 'Continue'}
        </button>
        {mode === 'open' && (
          <p className="muted">
            New to Axyon? <Link href="/signup">Start a one-month trial</Link>
          </p>
        )}
        {/* A private Axyon takes no sign-ups: no trial, no plans, nothing to pay. */}
        {mode === 'closed' && <p className="muted">New here? Ask the owner of this Axyon for an invitation.</p>}
      </form>
    </AuthFrame>
  );
}
