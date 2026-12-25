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

/**
 * One payout as Paystack lists it (GET /settlement). Whole cents. Paystack's page gives no definitions;
 * its samples show total_processed - total_fees = total_amount, and services/settlements.ts books
 * nothing unless that holds. A figure Paystack left out or that can't be read is null.
 */
export interface PaystackSettlement {
  id: string;
  domain: string;
  status: string; // pending, success, failed
  currency: string;
  /** total_processed: what clients paid. */
  processed: number | null;
  fees: number | null;
  /** total_amount: processed less fees. */
  amount: number | null;
  /** effective_amount: what is paid out, after any deductions. */
  effective: number | null;
  deductions: number | null;
  date: string;
}

/** One payment inside a payout. */
export interface PaystackSettled { id: string; reference: string; status: string; currency: string; amount: number | null; fees: number | null }

/** A payment a client's bank is questioning (GET /dispute). Without the client's name, email or card. */
export interface PaystackDispute {
  id: string;
  domain: string;
  status: string;
  resolution: string | null;
  /** What is in question: the refund asked for, or the whole payment. */
  amount: number | null;
  currency: string | null;
  reference: string | null;
  dueAt: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Paged<T> { items: T[]; pages: number }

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
    /** The company's own payouts since a moment, newest first, a page at a time. */
    settlements(secretKey: string, from: string, page: number): Promise<Paged<PaystackSettlement>>;
    /** The payments inside one payout, a page at a time. */
    settlementCharges(secretKey: string, settlementId: string, page: number): Promise<Paged<PaystackSettled>>;
    /** Disputes raised since a moment, a page at a time. */
    disputes(secretKey: string, from: string, page: number): Promise<Paged<PaystackDispute>>;
    /** One dispute; null when Paystack has none by that id. */
    dispute(secretKey: string, id: string): Promise<PaystackDispute | null>;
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

// ------------------------------------------- reading Paystack's payouts and disputes
//
// Checked against https://paystack.com/docs/api/settlement/ and https://paystack.com/docs/api/dispute/
// on 24 Dec 2026. Nothing here has been tried against Paystack itself.

type Json = Record<string, unknown>;
const text = (v: unknown, max = 100): string => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');
const textOrNull = (v: unknown, max = 100): string | null => text(v, max) || null;
/** Whole cents, nought or more; anything else is null, never a guess. */
const cents = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const object = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

export const readSettlement = (v: unknown): PaystackSettlement => {
  const d = object(v);
  return {
    id: text(d.id), domain: text(d.domain), status: text(d.status, 40), currency: text(d.currency, 3).toUpperCase(),
    processed: cents(d.total_processed), fees: cents(d.total_fees), amount: cents(d.total_amount), effective: cents(d.effective_amount),
    // Paystack sends null when nothing was taken off. A field that isn't there at all is not "nothing".
    deductions: d.deductions === null ? 0 : cents(d.deductions),
    date: text(d.settlement_date),
  };
};
export const readSettled = (v: unknown): PaystackSettled => {
  const d = object(v);
  return { id: text(d.id), reference: text(d.reference), status: text(d.status, 40), currency: text(d.currency, 3).toUpperCase(), amount: cents(d.amount), fees: d.fees === null ? 0 : cents(d.fees) };
};
export const readDispute = (v: unknown): PaystackDispute => {
  const d = object(v);
  const t = object(d.transaction);
  return {
    id: text(d.id), domain: text(d.domain), status: text(d.status, 60), resolution: textOrNull(d.resolution, 60),
    amount: cents(d.refund_amount) ?? cents(t.amount), currency: textOrNull(d.currency, 3)?.toUpperCase() ?? textOrNull(t.currency, 3)?.toUpperCase() ?? null,
    reference: textOrNull(t.reference) ?? textOrNull(d.transaction_reference),
    dueAt: textOrNull(d.dueAt ?? d.due_at), createdAt: text(d.createdAt ?? d.created_at), resolvedAt: textOrNull(d.resolvedAt ?? d.resolved_at),
  };
};

const PER_PAGE = 100;
async function paystackPage<T>(secretKey: string, path: string, query: Record<string, string>, page: number, read: (v: unknown) => T): Promise<Paged<T>> {
  const r = await call(`${PAYSTACK}${path}?${new URLSearchParams({ ...query, perPage: String(PER_PAGE), page: String(page) })}`, { headers: { authorization: `Bearer ${secretKey}` } });
  if (r.status !== 200 || r.body.status !== true || !Array.isArray(r.body.data)) throw new Error(`Paystack: ${String(r.body.message ?? r.status)}`);
  const pages = Number(object(r.body.meta).pageCount);
  // Without a count of the pages it can't be known that this is everything: refused, not assumed.
  if (!Number.isInteger(pages) || pages < 0) throw new Error('Paystack: the list came without its number of pages');
  return { items: (r.body.data as unknown[]).map(read), pages };
}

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
      // subaccount=none: the company's own payouts, not those of anyone it shares payments with.
      settlements: (secretKey, from, page) => paystackPage(secretKey, '/settlement', { from, subaccount: 'none' }, page, readSettlement),
      settlementCharges: (secretKey, id, page) => paystackPage(secretKey, `/settlement/${encodeURIComponent(id)}/transactions`, {}, page, readSettled),
      disputes: (secretKey, from, page) => paystackPage(secretKey, '/dispute', { from }, page, readDispute),
      async dispute(secretKey, id) {
        const r = await call(`${PAYSTACK}/dispute/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${secretKey}` } });
        if (r.status === 404 || r.status === 400) return null;
        if (r.status !== 200 || r.body.status !== true || !r.body.data) throw new Error(`Paystack: ${String(r.body.message ?? r.status)}`);
        return readDispute(r.body.data);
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
      // The demo pays nothing out and disputes nothing.
      async settlements() { return { items: [], pages: 1 }; },
      async settlementCharges() { return { items: [], pages: 1 }; },
      async disputes() { return { items: [], pages: 1 }; },
      async dispute() { return null; },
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
