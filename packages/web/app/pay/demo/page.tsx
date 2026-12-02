'use client';

import { CreditCard, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';

/** Local demo of a Paystack checkout (development only: the API refuses it anywhere else). */
export default function DemoCheckout() {
  // Read after the first render, so the server's page and the browser's first frame match.
  const [order, setOrder] = useState<{ reference: string; amount: number } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const amount = Number(params.get('amount') ?? 0);
    setOrder({ reference: params.get('reference') ?? '', amount: Number.isFinite(amount) && amount > 0 ? amount : 0 });
  }, []);
  const reference = order?.reference ?? '';
  const amount = order?.amount ?? 0;
  const [failed, setFailed] = useState(false);
  async function pay() {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean }>('/v1/dev/pay-demo', { method: 'POST', body: { reference } });
      if (!r.ok) throw new Error('unknown');
      window.location.replace(`/pay/return?reference=${encodeURIComponent(reference)}`);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <main className="public-missing">
      <div className="card stack" style={{ maxWidth: 400, width: '100%', gap: 14, padding: 28 }}>
        <span className="pay-test">Demo checkout: no real money moves</span>
        <div className="row" style={{ gap: 10 }}><CreditCard size={20} aria-hidden /><b>Paystack (demo)</b></div>
        <div className="big-figure"><span className="cur">KES</span>{order ? formatMoney(amount).replace('KES ', '') : '…'}</div>
        <div className="field"><span className="label">Card number</span><input className="input mono" value="4084 0840 8408 4081" readOnly /></div>
        {failed && <div className="alert alert-critical">This demo payment is no longer open. Start again from the invoice.</div>}
        <button className="btn btn-primary btn-block" disabled={busy || !order?.reference} onClick={pay}>{busy ? 'Paying…' : `Pay ${formatMoney(amount)}`}</button>
        <button className="btn btn-ghost btn-block" onClick={() => window.history.back()}>Cancel</button>
        <span className="small muted row" style={{ gap: 6 }}><Lock size={12} aria-hidden /> On the real service, this page is Paystack’s own.</span>
      </div>
    </main>
  );
}
