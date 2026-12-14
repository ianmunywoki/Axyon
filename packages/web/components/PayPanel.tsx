'use client';

import { CircleCheck, CreditCard, Loader2, Smartphone } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { formatMoney } from '@/lib/money';

interface Options { amount: number; paystack: boolean; mpesa: boolean; mpesaAmount: number; test: { paystack: boolean; mpesa: boolean }; needsEmail: boolean }

/**
 * Pay now, on the client's invoice page: an M-Pesa prompt to their phone, or Paystack's checkout.
 * Nothing here decides a payment happened: the server confirms it with the provider.
 */
export function PayPanel({ base, token, onPaid, onOffered }: { base: string; token: string; onPaid: () => void; onOffered?: (offered: boolean) => void }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const [mode, setMode] = useState<null | 'mpesa' | 'card'>(null);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [state, setState] = useState<{ kind: 'idle' | 'waiting' | 'done' | 'error'; text?: string }>({ kind: 'idle' });
  const [busy, setBusy] = useState(false);
  const polling = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // While online payments are off on this deployment the address isn't served: nothing is offered.
    api<Options>(`${base}/pay`).then((o) => { setOpts(o); onOffered?.(o.amount > 0 && (o.paystack || o.mpesa)); }).catch(() => { setOpts(null); onOffered?.(false); });
    return () => { if (polling.current) clearTimeout(polling.current); };
  }, [base]);

  // Back from Paystack: confirm with the server, a few times while Paystack finishes.
  const confirmCard = useCallback(async (reference: string, tries = 0) => {
    setState({ kind: 'waiting', text: 'Confirming your payment with Paystack…' });
    try {
      const r = await api<{ status: string }>(`${base}/pay/paystack/verify`, { method: 'POST', body: { reference } });
      if (r.status === 'succeeded') { setState({ kind: 'done', text: 'Paid. Thank you: your receipt is on this page.' }); onPaid(); return; }
      if (r.status === 'needs_review') { setState({ kind: 'done', text: 'We received your payment and are checking it. You’ll get a receipt.' }); return; }
      if (r.status === 'failed') { setState({ kind: 'error', text: 'The payment didn’t go through. You can try again.' }); return; }
      if (tries < 5) polling.current = setTimeout(() => void confirmCard(reference, tries + 1), 3000);
      else setState({ kind: 'error', text: 'Paystack hasn’t confirmed it yet. If you were charged, it will show here shortly.' });
    } catch {
      setState({ kind: 'error', text: 'We couldn’t check the payment just now. Refresh in a minute.' });
    }
  }, [base, onPaid]);

  useEffect(() => {
    const ref = new URLSearchParams(window.location.search).get('paying');
    if (ref && /^[A-Za-z0-9_-]{8,64}$/.test(ref)) {
      window.history.replaceState(null, '', window.location.pathname);
      void confirmCard(ref);
    }
  }, [confirmCard]);

  const pollMpesa = useCallback(async (reference: string, started: number) => {
    try {
      const r = await api<{ status: string; message: string }>(`${base}/pay/mpesa/${reference}`);
      if (r.status === 'succeeded') { setState({ kind: 'done', text: 'Paid by M-Pesa. Thank you: your receipt is on this page.' }); onPaid(); return; }
      if (r.status === 'needs_review') { setState({ kind: 'done', text: r.message }); return; }
      if (r.status === 'failed' || r.status === 'expired') { setState({ kind: 'error', text: r.message }); return; }
      if (Date.now() - started > 4 * 60_000) { setState({ kind: 'error', text: 'No answer from M-Pesa yet. If you paid, it will show here shortly.' }); return; }
      // "Waiting for your PIN", then "M-Pesa has the payment. Confirming it now."
      if (r.message) setState((cur) => (cur.kind === 'waiting' && cur.text === r.message ? cur : { kind: 'waiting', text: r.message }));
      polling.current = setTimeout(() => void pollMpesa(reference, started), 3000);
    } catch {
      polling.current = setTimeout(() => void pollMpesa(reference, started), 5000);
    }
  }, [base, onPaid]);

  async function sendPrompt(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ reference: string; status: string; message: string }>(`${base}/pay/mpesa`, { method: 'POST', body: { phone } });
      if (r.status === 'pending') {
        setState({ kind: 'waiting', text: 'Check your phone and enter your M-Pesa PIN.' });
        void pollMpesa(r.reference, Date.now());
      } else setState({ kind: 'error', text: r.message });
    } catch (err) {
      setState({ kind: 'error', text: err instanceof ApiError ? err.message : 'M-Pesa couldn’t be reached. Try again.' });
    } finally {
      setBusy(false);
    }
  }

  async function payByCard(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ authorizationUrl: string; reference: string }>(`${base}/pay/paystack`, { method: 'POST', body: email ? { email } : {} });
      // Paystack returns to /pay/return with only our reference; this tab remembers which invoice it was.
      try { sessionStorage.setItem('axyon.pay', JSON.stringify({ token, reference: r.reference })); } catch { /* private mode: the webhook still records it */ }
      window.location.assign(r.authorizationUrl);
    } catch (err) {
      setState({ kind: 'error', text: err instanceof ApiError ? err.message : 'Paystack couldn’t be reached. Try again.' });
      setBusy(false);
    }
  }

  if (!opts || opts.amount <= 0 || (!opts.paystack && !opts.mpesa)) return state.kind === 'idle' ? null : <PayState state={state} />;
  if (state.kind !== 'idle') return <PayState state={state} onRetry={state.kind === 'error' ? () => setState({ kind: 'idle' }) : undefined} />;

  return (
    <div className="pay-panel">
      <div className="small" style={{ fontWeight: 600 }}>Pay now</div>
      {mode === null && (
        <div className="pay-ways">
          {opts.mpesa && <button className="btn btn-primary" onClick={() => setMode('mpesa')}><Smartphone size={16} aria-hidden /> M-Pesa</button>}
          {opts.paystack && <button className="btn" onClick={() => setMode('card')}><CreditCard size={16} aria-hidden /> Card{opts.mpesa ? '' : ' or M-Pesa'}</button>}
        </div>
      )}
      {mode === 'mpesa' && (
        <form className="stack" style={{ gap: 8 }} onSubmit={sendPrompt}>
          <label className="field"><span className="label">M-Pesa number</span><input className="input mono" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0712 345 678" required autoFocus /></label>
          {opts.mpesaAmount !== opts.amount && <span className="small muted">M-Pesa takes whole shillings: {formatMoney(opts.mpesaAmount)}. The extra cents stay as your credit.</span>}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : `Send prompt · ${formatMoney(opts.mpesaAmount)}`}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setMode(null)}>Back</button>
          </div>
        </form>
      )}
      {mode === 'card' && (
        <form className="stack" style={{ gap: 8 }} onSubmit={payByCard}>
          {opts.needsEmail && <label className="field"><span className="label">Email for the receipt</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Opening Paystack…' : `Pay ${formatMoney(opts.amount)} with Paystack`}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setMode(null)}>Back</button>
          </div>
          <span className="small muted">You’ll pay on Paystack’s secure page, then come back here.</span>
        </form>
      )}
      {(opts.test.mpesa || opts.test.paystack) && <span className="pay-test">Test mode: no real money moves.</span>}
    </div>
  );
}

function PayState({ state, onRetry }: { state: { kind: string; text?: string }; onRetry?: () => void }) {
  return (
    <div className={`pay-panel pay-${state.kind}`} role="status" aria-live="polite">
      <div className="row" style={{ gap: 10 }}>
        {state.kind === 'waiting' ? <Loader2 size={18} className="spin" aria-hidden /> : state.kind === 'done' ? <CircleCheck size={18} aria-hidden style={{ color: 'var(--success)' }} /> : null}
        <span style={{ flex: 1 }}>{state.text}</span>
      </div>
      {onRetry && <button className="btn btn-sm" onClick={onRetry}>Try again</button>}
    </div>
  );
}
