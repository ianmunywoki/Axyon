'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type MfaVerifyResult } from '@/lib/api';

/**
 * Six-digit authenticator code. On success the server issues a fresh session and we go to the app,
 * unless `onVerified` takes over (setup uses it to show the first recovery codes).
 */
export function CodeForm({ submitLabel = 'Verify and continue', onVerified }: { submitLabel?: string; onVerified?: (result: MfaVerifyResult) => void }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api<MfaVerifyResult>('/v1/auth/mfa/verify', { method: 'POST', body: { code } });
      if (onVerified) onVerified(result);
      else router.replace('/');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'UNAUTHENTICATED') return router.replace('/sign-in');
      setError(err instanceof ApiError ? err.message : 'That did not work. Try again.');
      setCode('');
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={onSubmit}>
      <ErrorNote message={error} />
      <div className="field">
        <label htmlFor="code">6-digit code</label>
        <input
          id="code"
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
      <button className="btn btn-primary btn-block" disabled={busy || code.length !== 6}>
        {busy ? 'Checking…' : submitLabel}
      </button>
    </form>
  );
}
