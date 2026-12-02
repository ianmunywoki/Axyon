'use client';

import { useEffect, useState } from 'react';

/**
 * Paystack sends the client back here with our reference only (their invoice link never goes to
 * Paystack). This tab remembers which invoice it was paying, and goes back to it to confirm.
 */
export default function PayReturn() {
  const [lost, setLost] = useState(false);
  useEffect(() => {
    const ref = new URLSearchParams(window.location.search).get('reference') ?? new URLSearchParams(window.location.search).get('trxref');
    let saved: { token?: string; reference?: string } = {};
    try {
      saved = JSON.parse(sessionStorage.getItem('axyon.pay') ?? '{}') as typeof saved;
      sessionStorage.removeItem('axyon.pay');
    } catch { /* nothing kept */ }
    if (ref && saved.token && saved.reference === ref && /^[A-Za-z0-9_-]{40,60}$/.test(saved.token) && /^[A-Za-z0-9_-]{8,64}$/.test(ref)) {
      window.location.replace(`/d/${saved.token}?paying=${encodeURIComponent(ref)}`);
    } else {
      setLost(true);
    }
  }, []);
  return (
    <main className="public-missing">
      <div className="card stack" style={{ maxWidth: 440, gap: 10, textAlign: 'center', padding: 32 }}>
        {lost ? (
          <>
            <h1 className="heading">Thank you</h1>
            <p className="muted">If your payment went through, it will show on your invoice link shortly. You can close this page.</p>
          </>
        ) : <p className="muted" aria-busy>Taking you back to your invoice…</p>}
      </div>
    </main>
  );
}
