'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AuthFrame } from '@/components/AuthFrame';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { useSignUpMode } from '@/lib/useSignUpMode';

export default function SignInPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { mode } = useSignUpMode();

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
