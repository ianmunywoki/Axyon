'use client';

import { Building2, CircleCheck, Lock } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthFrame } from '@/components/AuthFrame';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';

interface Invitation {
  company: string;
  role: string;
  email: string;
  invitedBy: string;
  expiresAt: string;
  hasAccount: boolean;
  signedInAs: string | null;
}

/** Accept an invitation: create an account (then set up two-step sign-in), or join with the account you have. */
export default function JoinPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const [inv, setInv] = useState<Invitation | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const base = `/v1/public/invitations/${encodeURIComponent(token)}`;

  useEffect(() => {
    api<Invitation>(base).then(setInv).catch(() => setMissing(true));
  }, [base]);

  async function join() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ companyId: string }>(`${base}/accept`, { method: 'POST', body: {} });
      router.replace(`/c/${r.companyId}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not join. Try again.');
      setBusy(false);
    }
  }

  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get('password') !== f.get('confirm')) return setError('The two passwords don’t match.');
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/accept`, { method: 'POST', body: { name: f.get('name'), password: f.get('password') } });
      setCreated(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create your account. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame>
      <div className="auth-form">
        {missing ? (
          <div className="stack" style={{ gap: 10 }}>
            <Lock size={22} aria-hidden className="muted" />
            <h1 className="title">This invitation isn’t available</h1>
            <p className="muted">It may have been used already, withdrawn, or it expired. Ask the person who invited you for a new one.</p>
            <Link href="/sign-in">Go to sign-in</Link>
          </div>
        ) : !inv ? (
          <p className="muted" aria-busy>Opening your invitation…</p>
        ) : created ? (
          <div className="stack" style={{ gap: 12 }}>
            <CircleCheck size={24} aria-hidden style={{ color: 'var(--success)' }} />
            <h1 className="title">You’re in</h1>
            <p className="muted">Your account for <b>{inv.email}</b> is ready. Sign in now; you’ll set up your authenticator app first, as everyone at {inv.company} does.</p>
            <Link className="btn btn-primary btn-block" href="/sign-in">Sign in</Link>
          </div>
        ) : (
          <>
            <div className="stack" style={{ gap: 10 }}>
              <div className="join-company"><Building2 size={18} aria-hidden /> {inv.company}</div>
              <h1 className="title">Join {inv.company}</h1>
              <p className="muted">{inv.invitedBy} invited you as <b style={{ color: 'var(--ink)' }}>{inv.role}</b>. The invitation is for <b style={{ color: 'var(--ink)' }}>{inv.email}</b> and works until {formatDate(inv.expiresAt.slice(0, 10))}.</p>
            </div>
            <ErrorNote message={error} />
            {inv.signedInAs && inv.signedInAs.toLowerCase() === inv.email ? (
              <button className="btn btn-primary btn-block" disabled={busy} onClick={join}>{busy ? 'Joining…' : `Join as ${inv.role}`}</button>
            ) : inv.signedInAs ? (
              <div className="alert alert-critical" role="alert">You’re signed in as {inv.signedInAs}. Sign out, then open this link again and sign in as {inv.email}.</div>
            ) : inv.hasAccount ? (
              <div className="stack" style={{ gap: 10 }}>
                <p className="muted">You already have an Axyon account. Sign in as {inv.email}, then open this invitation link again to join.</p>
                <Link className="btn btn-primary btn-block" href="/sign-in">Sign in</Link>
              </div>
            ) : (
              <form className="stack auth-form-long" style={{ gap: 'var(--space-4)' }} onSubmit={create}>
                <div className="field"><label htmlFor="email">Email</label><input id="email" className="input input-static" value={inv.email} readOnly autoComplete="username" /></div>
                <div className="field"><label htmlFor="name">Your name</label><input id="name" name="name" className="input" required maxLength={120} autoComplete="name" autoFocus /></div>
                <div className="field"><label htmlFor="password">Choose a password</label><input id="password" name="password" type="password" className="input" required minLength={12} autoComplete="new-password" /><span className="hint">At least 12 characters. A short sentence works well.</span></div>
                <div className="field"><label htmlFor="confirm">Type it again</label><input id="confirm" name="confirm" type="password" className="input" required minLength={12} autoComplete="new-password" /></div>
                <button className="btn btn-primary btn-block" disabled={busy}>{busy ? 'Creating…' : 'Create account and join'}</button>
              </form>
            )}
          </>
        )}
      </div>
    </AuthFrame>
  );
}
