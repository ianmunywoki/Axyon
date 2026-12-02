'use client';

import { Copy } from 'lucide-react';
import { useRouter } from 'next/navigation';
import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { AuthFrame } from '@/components/AuthFrame';
import { CodeForm } from '@/components/CodeForm';
import { ErrorNote } from '@/components/ErrorNote';
import { RecoveryCodesPanel } from '@/components/RecoveryCodesPanel';
import { api, ApiError, type Me, type MfaVerifyResult } from '@/lib/api';

export default function SetupPage() {
  const router = useRouter();
  const [secret, setSecret] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The first recovery codes, handed over once when the authenticator is turned on.
  const [codes, setCodes] = useState<string[] | null>(null);
  const [email, setEmail] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api<{ secret: string; otpauthUri: string }>('/v1/auth/mfa/setup', { method: 'POST', body: {} })
      .then(async (r) => {
        setSecret(r.secret);
        // The QR code is drawn here in the browser; the secret never goes to a third-party service.
        setQr(await QRCode.toDataURL(r.otpauthUri, { margin: 0, width: 168, errorCorrectionLevel: 'M' }));
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) return router.replace('/sign-in');
        if (err instanceof ApiError && err.code === 'MFA_ALREADY_ENABLED') return router.replace('/sign-in/verify');
        setError(err instanceof ApiError ? err.message : 'Could not start setup.');
      });
  }, [router]);

  function onVerified(result: MfaVerifyResult) {
    if (!result.recoveryCodes?.length) return router.replace('/');
    // The seed is no longer needed on screen; the codes take its place.
    setSecret(null);
    setQr(null);
    setCodes(result.recoveryCodes);
    // Fully signed in now: the address goes at the top of the downloaded file.
    api<Me>('/v1/me').then((me) => setEmail(me.email), () => undefined);
  }

  return (
    <AuthFrame>
      <div className="auth-form">
        <div className="steps" aria-label="Progress">
          <span>1 Password</span>·<span aria-current={codes ? undefined : 'step'}>2 Authenticator</span>·
          <span aria-current={codes ? 'step' : undefined}>3 Recovery codes</span>
        </div>
        {codes ? (
          <RecoveryCodesPanel codes={codes} email={email} heading="page" onDone={() => router.replace('/')} />
        ) : (
          <>
            <div className="stack" style={{ gap: 'var(--space-1)' }}>
              <h1 className="title">Set up two-step sign-in</h1>
              <p className="muted">
                Everyone on Axyon confirms sign-in with an authenticator app, such as Google Authenticator, Microsoft Authenticator,
                Authy or 1Password.
              </p>
            </div>
            <ErrorNote message={error} />
            <ol className="stack" style={{ paddingLeft: 18, margin: 0 }}>
              <li>
                <p>Scan this code with the app.</p>
                <div style={{ marginTop: 'var(--space-2)' }}>
                  {qr ? <img className="qr" src={qr} alt="QR code for your authenticator app" /> : <div className="qr" aria-busy />}
                </div>
                {secret && (
                  <div className="small muted" style={{ marginTop: 'var(--space-2)' }}>
                    Can’t scan? Enter this key:{' '}
                    <span className="secret">{secret.match(/.{1,4}/g)?.join(' ')}</span>{' '}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ minHeight: 28, padding: '0 6px' }}
                      onClick={() => navigator.clipboard.writeText(secret).then(() => setCopied(true))}
                    >
                      <Copy size={14} aria-hidden /> {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
              </li>
              <li>
                <p>Enter the 6-digit code the app shows.</p>
              </li>
            </ol>
            <CodeForm submitLabel="Turn on and continue" onVerified={onVerified} />
          </>
        )}
      </div>
    </AuthFrame>
  );
}
