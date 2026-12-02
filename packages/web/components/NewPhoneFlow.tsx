'use client';

import { CircleCheck, Copy } from 'lucide-react';
import { useRouter } from 'next/navigation';
import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { RecoveryCodesPanel } from '@/components/RecoveryCodesPanel';
import { api, ApiError, signInRedirect, type NewPhoneDone, type NewPhoneStart } from '@/lib/api';

const MONO = "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * Move two-step sign-in to a new phone: prove it's you (password, plus a code from the old phone, a
 * recovery code, or a recovery sign-in in the last few minutes), scan the new key, confirm a code
 * from the new phone, then save the new recovery codes. The old phone keeps working until the
 * new one is confirmed.
 */
export function NewPhoneFlow({
  email,
  recentRecovery,
  heading = 'section',
  onCancel,
  onFinished,
}: {
  email: string;
  /** This session signed in with a recovery code a few minutes ago: the password is enough. */
  recentRecovery: boolean;
  heading?: 'page' | 'section';
  onCancel: () => void;
  onFinished: () => void;
}) {
  const router = useRouter();
  const [stage, setStage] = useState<'prove' | 'scan' | 'codes'>('prove');
  const [passwordOnly, setPasswordOnly] = useState(recentRecovery);
  const [proof, setProof] = useState<'app' | 'recovery'>('app');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<NewPhoneStart | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [done, setDone] = useState<NewPhoneDone | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => titleRef.current?.focus(), [stage]);

  function fail(err: unknown, fallback: string) {
    const to = signInRedirect(err);
    if (to) {
      router.replace(to);
      return;
    }
    setError(err instanceof ApiError ? err.message : fallback);
  }

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = passwordOnly ? { password } : proof === 'app' ? { password, code } : { password, recoveryCode };
      const r = await api<NewPhoneStart>('/v1/me/authenticator/replace', { method: 'POST', body });
      // Drawn here in the browser; the key never goes to another service.
      setQr(await QRCode.toDataURL(r.otpauthUri, { margin: 0, width: 168, errorCorrectionLevel: 'M' }));
      setStarted(r);
      setPassword('');
      setCode('');
      setRecoveryCode('');
      setStage('scan');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PROOF_REQUIRED') setPasswordOnly(false);
      fail(err, 'That did not work. Try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<NewPhoneDone>('/v1/me/authenticator/replace/confirm', { method: 'POST', body: { code: newCode } });
      setStarted(null);
      setQr(null);
      setDone(r);
      setStage('codes');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NO_NEW_PHONE_PENDING') {
        setStarted(null);
        setQr(null);
        setStage('prove');
      }
      fail(err, 'That did not work. Try again.');
      setNewCode('');
    } finally {
      setBusy(false);
    }
  }

  const page = heading === 'page';
  const Title = page ? 'h1' : 'h2';
  const titleClass = page ? 'title' : 'heading';

  if (stage === 'codes' && done) {
    return (
      <div className="stack" style={{ gap: 'var(--space-4)' }}>
        <div className="alert alert-success" role="status">
          <CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden />
          <span>
            Your new phone is set up. Your old phone and your old recovery codes no longer work for Axyon
            {done.signedOutOthers > 0 ? `, and you’ve been signed out on ${done.signedOutOthers} other device${done.signedOutOthers === 1 ? '' : 's'}` : ''}.
          </span>
        </div>
        <RecoveryCodesPanel codes={done.recoveryCodes} email={email} createdAt={done.createdAt} heading={heading} doneLabel="Done" onDone={onFinished} />
      </div>
    );
  }

  if (stage === 'scan' && started) {
    return (
      <form className="stack" style={{ gap: 'var(--space-4)' }} onSubmit={confirm} aria-labelledby="np-title">
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <Title id="np-title" ref={titleRef} tabIndex={-1} className={titleClass} style={{ outline: 'none' }}>
            Scan with your new phone
          </Title>
          <p className="muted">
            Open the authenticator app on the new phone, add an account, and scan this code. Your old phone keeps working until you
            confirm.
          </p>
        </div>
        <div>{qr ? <img className="qr" src={qr} alt="QR code for your new authenticator app" /> : <div className="qr" aria-busy />}</div>
        <div className="small muted">
          Can’t scan? Enter this key: <span className="secret">{started.secret.match(/.{1,4}/g)?.join(' ')}</span>{' '}
          <button
            type="button"
            className="btn btn-ghost"
            style={{ minHeight: 28, padding: '0 6px' }}
            onClick={() => navigator.clipboard.writeText(started.secret).then(() => setCopied(true), () => undefined)}
          >
            <Copy size={14} aria-hidden /> {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <ErrorNote message={error} />
        <div className="field" style={{ maxWidth: 260 }}>
          <label htmlFor="np-new-code">6-digit code from the new phone</label>
          <input
            id="np-new-code"
            className="input code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            value={newCode}
            onChange={(e) => setNewCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            aria-invalid={Boolean(error)}
            aria-describedby="np-expiry"
          />
          <span id="np-expiry" className="hint">Confirm by {timeOf(started.expiresAt)}, or start again.</span>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="submit" className={`btn btn-primary${page ? ' btn-block' : ''}`} disabled={busy || newCode.length !== 6}>
            {busy ? 'Checking…' : 'Confirm new phone'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    );
  }

  const ready = password.length > 0 && (passwordOnly || (proof === 'app' ? code.length === 6 : recoveryCode.replace(/[^0-9a-z]/gi, '').length === 10));
  return (
    <form className="stack" style={{ gap: 'var(--space-4)' }} onSubmit={start} aria-labelledby="np-title">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <Title id="np-title" ref={titleRef} tabIndex={-1} className={titleClass} style={{ outline: 'none' }}>
          Move to a new phone
        </Title>
        <p className="muted">
          First, check it’s you. Then you’ll scan a new code with the new phone. Once it’s confirmed, your old phone stops working
          for Axyon and you get a fresh set of recovery codes.
        </p>
      </div>
      <ErrorNote message={error} />
      <div className="field">
        <label htmlFor="np-password">Your Axyon password</label>
        <input id="np-password" className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>

      {passwordOnly ? (
        <p className="small soft-box" style={{ color: 'var(--ink-soft)' }}>
          You signed in with a recovery code a few minutes ago, so your password is all that’s needed.
        </p>
      ) : proof === 'app' ? (
        <div className="field">
          <label htmlFor="np-code">6-digit code from your old phone</label>
          <input
            id="np-code"
            className="input code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            aria-invalid={Boolean(error)}
            style={{ maxWidth: 260 }}
          />
        </div>
      ) : (
        <div className="field">
          <label htmlFor="np-recovery">A recovery code</label>
          <input
            id="np-recovery"
            className="input"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={24}
            placeholder="XXXXX-XXXXX"
            value={recoveryCode}
            onChange={(e) => setRecoveryCode(e.target.value.toUpperCase())}
            aria-invalid={Boolean(error)}
            aria-describedby="np-recovery-hint"
            style={{ fontFamily: MONO, fontSize: 18, letterSpacing: '0.08em', maxWidth: 260 }}
          />
          <span id="np-recovery-hint" className="hint">This uses up the code.</span>
        </div>
      )}
      {!passwordOnly && (
        <p className="small muted" style={{ marginTop: -8 }}>
          <button
            type="button"
            className="link-btn"
            style={{ color: 'inherit', fontWeight: 500, padding: 0, textDecoration: 'underline', textUnderlineOffset: 3 }}
            onClick={() => {
              setProof(proof === 'app' ? 'recovery' : 'app');
              setError(null);
            }}
          >
            {proof === 'app' ? 'Don’t have your old phone? Use a recovery code instead' : 'Use a code from your old phone instead'}
          </button>
        </p>
      )}

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="submit" className={`btn btn-primary${page ? ' btn-block' : ''}`} disabled={busy || !ready}>
          {busy ? 'Checking…' : 'Continue'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
          {page ? 'Not now' : 'Cancel'}
        </button>
      </div>
    </form>
  );
}
