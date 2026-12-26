'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AuthFrame } from '@/components/AuthFrame';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type PlanOffer } from '@/lib/api';
import { offerInWords } from '@/lib/plan';
import { useApi } from '@/lib/useApi';
import { useSignUpMode } from '@/lib/useSignUpMode';

// Names only: until Ian publishes a price list there is no price to show (docs/DECISIONS.md, 25 Dec 2026).
// Once he has, the plans, their prices and their number of people come from the API, and are never written here.
const PLANS = [
  { value: 'starter', label: 'Starter' },
  { value: 'growth', label: 'Growth' },
  { value: 'business', label: 'Business' },
];

export default function SignUpPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { mode, error: modeError } = useSignUpMode();
  const { data: list } = useApi<PlanOffer[]>('/v1/plans');
  const offers = (list ?? []).filter((o) => o.selfServe);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      companyName: f.get('companyName'),
      kraPin: f.get('kraPin') || undefined,
      plan: f.get('plan'),
      ownerName: f.get('ownerName'),
      email: f.get('email'),
      password: f.get('password'),
    };
    setBusy(true);
    setError(null);
    try {
      await api('/v1/signup', { method: 'POST', body });
      await api('/v1/auth/login', { method: 'POST', body: { email: body.email, password: body.password } });
      router.push('/sign-in/setup');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-up failed. Try again.');
      setBusy(false);
    }
  }

  // A private Axyon (one company, set up from the server) offers no trial and no plans.
  // Until the API has said which this is, show neither the offer nor the refusal.
  if (mode !== 'open') {
    return (
      <AuthFrame>
        <div className="auth-form">
          {mode === 'closed' && (
            <>
              <div className="stack" style={{ gap: 'var(--space-1)' }}>
                <h1 className="title">Sign-up is closed</h1>
                <p className="muted">This Axyon is private to one company. If you work there, ask its owner for an invitation, then sign in.</p>
              </div>
              <Link className="btn btn-primary btn-block" href="/sign-in">Go to sign in</Link>
            </>
          )}
          <ErrorNote message={modeError} />
        </div>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame>
      <form className="auth-form auth-form-long" onSubmit={onSubmit}>
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <h1 className="title">Create your company</h1>
          <p className="muted">It takes a few minutes. No card needed.</p>
        </div>
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor="companyName">Company name</label>
          <input id="companyName" name="companyName" className="input" required autoComplete="organization" />
        </div>
        <div className="field">
          <label htmlFor="kraPin">KRA PIN <span className="muted">(optional)</span></label>
          <input id="kraPin" name="kraPin" className="input mono" placeholder="P051234567A" pattern="[APap][0-9]{9}[A-Za-z]" />
        </div>
        <div className="field">
          <label htmlFor="plan">Plan</label>
          <select id="plan" name="plan" className="select" defaultValue="starter">
            {offers.length
              ? offers.map((o) => <option key={o.code} value={o.code}>{offerInWords(o)}</option>)
              : PLANS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
          <span className="hint">{offers.length ? `${offers[0]!.vatIncluded ? 'VAT is included.' : 'VAT is added on top.'} Choosing a plan here takes no payment.` : 'Prices aren’t published yet.'}</span>
        </div>
        <div className="field">
          <label htmlFor="ownerName">Your name</label>
          <input id="ownerName" name="ownerName" className="input" required autoComplete="name" />
        </div>
        <div className="field">
          <label htmlFor="email">Work email</label>
          <input id="email" name="email" type="email" className="input" required autoComplete="username" />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" className="input" required minLength={12} autoComplete="new-password" />
          <span className="hint">At least 12 characters. A short sentence works well.</span>
        </div>
        <button className="btn btn-primary btn-block" disabled={busy}>{busy ? 'Creating your company…' : 'Create company'}</button>
        <p className="muted">Already on Axyon? <Link href="/sign-in">Sign in</Link></p>
      </form>
    </AuthFrame>
  );
}
