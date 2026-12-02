// Calls to the payment providers, kept behind one small interface so tests use fakes and the
// rest of the code never builds a provider request by hand. Every call has a timeout.

import { randomBytes } from 'node:crypto';

export interface PaystackInit {
  email: string;
  amount: number; // KES cents, Paystack's "subunit"
  reference: string;
  callbackUrl: string;
  metadata: Record<string, string>;
}

export interface PaystackTransaction {
  status: string; // data.status: success, failed, abandoned, ...
  reference: string;
  amount: number;
  currency: string;
  id: number | string;
  paidAt: string | null;
  channel: string | null;
  fees: number | null;
  domain: string; // 'test' or 'live': which Paystack mode the payment was made in
}

export type MpesaEnv = 'sandbox' | 'production';

export interface StkPush {
  shortcode: string; // BusinessShortCode (the paybill, or the store number for a till)
  partyB: string; // paybill, or till number
  type: 'paybill' | 'till';
  passkey: string;
  amount: number; // whole shillings
  phone: string; // 2547XXXXXXXX
  callbackUrl: string;
  accountReference: string; // at most 12 characters
  description: string; // at most 13 characters
  timestamp: string; // yyyyMMddHHmmss, Kenya time
}

export interface PaymentProviders {
  /** Local demo only: an extra checkout host allowed, and a way to mark a demo payment paid. */
  demo?: { checkoutOrigin: string; pay(reference: string): boolean };
  paystack: {
    initialize(secretKey: string, init: PaystackInit): Promise<{ authorizationUrl: string; accessCode: string; reference: string }>;
    verify(secretKey: string, reference: string): Promise<PaystackTransaction | null>;
  };
  mpesa: {
    token(env: MpesaEnv, key: string, secret: string): Promise<string>;
    stkPush(env: MpesaEnv, token: string, push: StkPush): Promise<{ checkoutId: string; merchantRequestId: string; accepted: boolean; message: string }>;
    /** ResultCode once the customer has answered; null while the prompt is still open or the query was refused. */
    stkQuery(env: MpesaEnv, token: string, q: { shortcode: string; passkey: string; checkoutId: string; timestamp: string }): Promise<{ resultCode: string | null; resultDesc: string }>;
  };
}

const TIMEOUT_MS = 15_000;
const PAYSTACK = 'https://api.paystack.co';
const DARAJA: Record<MpesaEnv, string> = { sandbox: 'https://sandbox.safaricom.co.ke', production: 'https://api.safaricom.co.ke' };

async function call(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { message: 'Unreadable reply from the provider' };
  }
  return { status: res.status, body };
}

export const stkPassword = (shortcode: string, passkey: string, timestamp: string) => Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

export function realProviders(): PaymentProviders {
  return {
    paystack: {
      async initialize(secretKey, init) {
        const r = await call(`${PAYSTACK}/transaction/initialize`, {
          method: 'POST',
          headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ email: init.email, amount: String(init.amount), currency: 'KES', reference: init.reference, callback_url: init.callbackUrl, metadata: init.metadata }),
        });
        const d = r.body.data as Record<string, string> | undefined;
        if (r.status !== 200 || r.body.status !== true || !d?.authorization_url) throw new Error(`Paystack: ${String(r.body.message ?? r.status)}`);
        return { authorizationUrl: d.authorization_url, accessCode: d.access_code ?? '', reference: d.reference ?? init.reference };
      },
      async verify(secretKey, reference) {
        const r = await call(`${PAYSTACK}/transaction/verify/${encodeURIComponent(reference)}`, { headers: { authorization: `Bearer ${secretKey}` } });
        if (r.status === 404 || r.status === 400) return null;
        const d = r.body.data as Record<string, unknown> | undefined;
        if (r.status !== 200 || r.body.status !== true || !d) throw new Error(`Paystack: ${String(r.body.message ?? r.status)}`);
        return {
          status: String(d.status ?? ''),
          reference: String(d.reference ?? ''),
          amount: Number(d.amount),
          currency: String(d.currency ?? ''),
          id: d.id as number,
          paidAt: (d.paid_at ?? d.paidAt ?? null) as string | null,
          channel: (d.channel ?? null) as string | null,
          fees: typeof d.fees === 'number' ? d.fees : null,
          domain: String(d.domain ?? ''),
        };
      },
    },
    mpesa: {
      async token(env, key, secret) {
        const r = await call(`${DARAJA[env]}/oauth/v1/generate?grant_type=client_credentials`, {
          headers: { authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` },
        });
        if (r.status !== 200 || typeof r.body.access_token !== 'string') throw new Error('M-Pesa: the consumer key or secret was refused');
        return r.body.access_token;
      },
      async stkPush(env, token, p) {
        const r = await call(`${DARAJA[env]}/mpesa/stkpush/v1/processrequest`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            BusinessShortCode: p.shortcode,
            Password: stkPassword(p.shortcode, p.passkey, p.timestamp),
            Timestamp: p.timestamp,
            TransactionType: p.type === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
            Amount: p.amount,
            PartyA: p.phone,
            PartyB: p.partyB,
            PhoneNumber: p.phone,
            CallBackURL: p.callbackUrl,
            AccountReference: p.accountReference,
            TransactionDesc: p.description,
          }),
        });
        const b = r.body as Record<string, string>;
        return {
          checkoutId: b.CheckoutRequestID ?? '',
          merchantRequestId: b.MerchantRequestID ?? '',
          accepted: r.status === 200 && String(b.ResponseCode) === '0' && !!b.CheckoutRequestID,
          message: b.CustomerMessage ?? b.errorMessage ?? b.ResponseDescription ?? 'M-Pesa did not accept the request',
        };
      },
      async stkQuery(env, token, q) {
        const r = await call(`${DARAJA[env]}/mpesa/stkpushquery/v1/query`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ BusinessShortCode: q.shortcode, Password: stkPassword(q.shortcode, q.passkey, q.timestamp), Timestamp: q.timestamp, CheckoutRequestID: q.checkoutId }),
        });
        const b = r.body as Record<string, string>;
        if (r.status !== 200 || b.ResultCode === undefined) return { resultCode: null, resultDesc: b.errorMessage ?? 'Still waiting' };
        return { resultCode: String(b.ResultCode), resultDesc: b.ResultDesc ?? '' };
      },
    },
  };
}

/**
 * Local demo of both providers, for trying Pay now on a laptop without Paystack or Safaricom
 * accounts. Only dev.ts turns it on; production never builds it. Checkout is a local page; an
 * M-Pesa prompt counts as answered with the PIN eight seconds after it is sent, and, as Safaricom
 * does, the callback then arrives at the prompt's own address with an M-Pesa code.
 */
export function demoProviders(publicUrl: string, now: () => Date = () => new Date()): PaymentProviders {
  const sessions = new Map<string, { amount: number; paid: boolean; paidAt: string | null }>();
  const prompts = new Map<string, number>();
  let n = 0;
  return {
    demo: {
      checkoutOrigin: new URL(publicUrl).origin,
      pay(reference) {
        const s = sessions.get(reference);
        if (!s) return false;
        s.paid = true;
        s.paidAt = now().toISOString();
        return true;
      },
    },
    paystack: {
      async initialize(_secret, init) {
        sessions.set(init.reference, { amount: init.amount, paid: false, paidAt: null });
        return { authorizationUrl: `${new URL(publicUrl).origin}/pay/demo?reference=${encodeURIComponent(init.reference)}&amount=${init.amount}`, accessCode: 'demo', reference: init.reference };
      },
      async verify(_secret, reference) {
        const s = sessions.get(reference);
        if (!s) return null;
        return { status: s.paid ? 'success' : 'ongoing', reference, amount: s.amount, currency: 'KES', id: `demo-${reference}`, paidAt: s.paidAt, channel: 'card', fees: Math.round(s.amount * 0.029), domain: 'test' };
      },
    },
    mpesa: {
      async token() { return 'demo'; },
      async stkPush(_env, _token, p) {
        const id = `ws_CO_DEMO_${++n}_${Date.now()}`;
        prompts.set(id, now().getTime());
        const code = `TL${randomBytes(6).toString('hex').toUpperCase().slice(0, 8)}`;
        const stamp = Number(new Date(now().getTime() + 3 * 3_600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14));
        setTimeout(() => {
          const stkCallback = {
            MerchantRequestID: 'demo', CheckoutRequestID: id, ResultCode: 0, ResultDesc: 'The service request is processed successfully.',
            CallbackMetadata: { Item: [{ Name: 'Amount', Value: p.amount }, { Name: 'MpesaReceiptNumber', Value: code }, { Name: 'TransactionDate', Value: stamp }, { Name: 'PhoneNumber', Value: Number(p.phone) }] },
          };
          fetch(p.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ Body: { stkCallback } }), signal: AbortSignal.timeout(10_000) })
            .catch(() => undefined);
        }, 8_000).unref();
        return { checkoutId: id, merchantRequestId: 'demo', accepted: true, message: 'Success. Request accepted for processing' };
      },
      async stkQuery(_env, _token, q) {
        const sent = prompts.get(q.checkoutId);
        if (sent === undefined) return { resultCode: '1037', resultDesc: 'No response from user' };
        if (now().getTime() - sent < 8_000) return { resultCode: null, resultDesc: 'The transaction is being processed' };
        return { resultCode: '0', resultDesc: 'The service request is processed successfully.' };
      },
    },
  };
}
