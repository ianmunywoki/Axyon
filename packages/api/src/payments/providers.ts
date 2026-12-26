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
  /** The mark this Axyon put on the checkout (payments.ts, originMark), when there is one. */
  origin?: string | null;
}

/** Paystack said this key is not one of its own any more (401). Nothing is known about what was asked. */
export class PaystackKeyRefused extends Error {
  constructor() { super('Paystack refused the key'); this.name = 'PaystackKeyRefused'; }
}
/** Paystack answered, and said no (a 4xx with its reason): what was asked for was not done. */
export class PaystackSaidNo extends Error {
  constructor(message: string) { super(message); this.name = 'PaystackSaidNo'; }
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
    /** What Paystack says of one payment, by our reference. Null only when Paystack says there is no such payment. */
    verify(secretKey: string, reference: string): Promise<PaystackTransaction | null>;
    /** The same, by Paystack's own number. */
    transaction(secretKey: string, id: string): Promise<PaystackTransaction | null>;
    /** Payments made since a moment, a page at a time. One that can't be read is null. */
    transactions(secretKey: string, from: string, page: number): Promise<Paged<PaystackTransaction | null>>;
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
const MAX_REPLY = 1024 * 1024;
const PAYSTACK = 'https://api.paystack.co';
const DARAJA: Record<MpesaEnv, string> = { sandbox: 'https://sandbox.safaricom.co.ke', production: 'https://api.safaricom.co.ke' };

async function call(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  // More than this is no answer Axyon knows how to read.
  if (Number(res.headers.get('content-length') ?? 0) > MAX_REPLY) throw new Error('The provider’s reply was too long');
  const text = await res.text();
  if (text.length > MAX_REPLY) throw new Error('The provider’s reply was too long');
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

const TX_STATUS = new Set(['success', 'failed', 'reversed', 'abandoned', 'ongoing', 'pending', 'processing', 'queued']);
/**
 * One payment, read strictly: this decides what goes in the books. Anything that isn't what a payment looks
 * like is no answer at all (it throws, and Axyon asks again), never a guess. Paystack's own page for these
 * fields has not been tried against Paystack (docs/DECISIONS.md, P15 to P22).
 */
export const readTransaction = (v: unknown): PaystackTransaction => {
  const d = object(v);
  const amount = cents(d.amount);
  const id = typeof d.id === 'number' && Number.isSafeInteger(d.id) && d.id > 0 ? String(d.id) : typeof d.id === 'string' && /^[1-9]\d{0,19}$/.test(d.id) ? d.id : null;
  const status = text(d.status, 40).toLowerCase();
  const currency = text(d.currency, 10).toUpperCase();
  const domain = text(d.domain, 10);
  const reference = typeof d.reference === 'string' ? d.reference : '';
  if (amount === null || id === null || !TX_STATUS.has(status) || !/^[A-Z]{3}$/.test(currency) || (domain !== 'test' && domain !== 'live') || !reference || reference.length > 100) {
    throw new Error('Paystack: that payment could not be read');
  }
  const at = d.paid_at ?? d.paidAt;
  const fees = d.fees === null || d.fees === undefined ? null : cents(d.fees);
  return {
    status, reference, amount, currency, id, domain, channel: textOrNull(d.channel, 40), fees: fees !== null && fees <= amount ? fees : null,
    paidAt: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : null, origin: textOrNull(object(d.metadata).axyon, 64),
  };
};

/** One reply about one payment: the payment, null when Paystack says there is none, and anything else thrown. */
export function readPaystackAnswer(r: { status: number; body: Record<string, unknown> }): PaystackTransaction | null {
  if (r.status === 401) throw new PaystackKeyRefused();
  // P17: which words Paystack uses for this is still to be proved. Until then only these count as "there is none".
  if (r.status === 404 || (r.status === 400 && /not found/i.test(text(r.body.message, 200)))) return null;
  if (r.status !== 200 || r.body.status !== true || !r.body.data) throw new Error(`Paystack: ${text(r.body.message, 200) || r.status}`);
  return readTransaction(r.body.data);
}

/** A reference or number put in an address: never one that would lead somewhere else. */
const inPath = (v: string) => {
  if (!v || v === '.' || v === '..') throw new Error('Paystack: that is not a reference');
  return encodeURIComponent(v);
};
const PER_PAGE = 100;
async function paystackPage<T>(secretKey: string, path: string, query: Record<string, string>, page: number, read: (v: unknown) => T): Promise<Paged<T>> {
  const r = await call(`${PAYSTACK}${path}?${new URLSearchParams({ ...query, perPage: String(PER_PAGE), page: String(page) })}`, { headers: { authorization: `Bearer ${secretKey}` } });
  if (r.status === 401) throw new PaystackKeyRefused();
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
        if (r.status === 401) throw new PaystackKeyRefused();
        if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) throw new PaystackSaidNo(`Paystack: ${text(r.body.message, 200) || r.status}`);
        if (r.status !== 200 || r.body.status !== true || !d?.authorization_url) throw new Error(`Paystack: ${text(r.body.message, 200) || r.status}`);
        return { authorizationUrl: d.authorization_url, accessCode: d.access_code ?? '', reference: d.reference ?? init.reference };
      },
      async verify(secretKey, reference) {
        return readPaystackAnswer(await call(`${PAYSTACK}/transaction/verify/${inPath(reference)}`, { headers: { authorization: `Bearer ${secretKey}` } }));
      },
      async transaction(secretKey, id) {
        return readPaystackAnswer(await call(`${PAYSTACK}/transaction/${inPath(id)}`, { headers: { authorization: `Bearer ${secretKey}` } }));
      },
      transactions: (secretKey, from, page) => paystackPage(secretKey, '/transaction', { from, status: 'success' }, page, (v) => {
        try {
          return readTransaction(v);
        } catch {
          return null;
        }
      }),
      // subaccount=none: the company's own payouts, not those of anyone it shares payments with.
      settlements: (secretKey, from, page) => paystackPage(secretKey, '/settlement', { from, subaccount: 'none' }, page, readSettlement),
      settlementCharges: (secretKey, id, page) => paystackPage(secretKey, `/settlement/${encodeURIComponent(id)}/transactions`, {}, page, readSettled),
      disputes: (secretKey, from, page) => paystackPage(secretKey, '/dispute', { from }, page, readDispute),
      async dispute(secretKey, id) {
        const r = await call(`${PAYSTACK}/dispute/${inPath(id)}`, { headers: { authorization: `Bearer ${secretKey}` } });
        if (r.status === 401) throw new PaystackKeyRefused();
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
  const sessions = new Map<string, { id: string; amount: number; paid: boolean; paidAt: string | null }>();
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
        sessions.set(init.reference, { id: String(BigInt(`0x${randomBytes(6).toString('hex')}`) + 1n), amount: init.amount, paid: false, paidAt: null });
        return { authorizationUrl: `${new URL(publicUrl).origin}/pay/demo?reference=${encodeURIComponent(init.reference)}&amount=${init.amount}`, accessCode: 'demo', reference: init.reference };
      },
      async verify(_secret, reference) {
        const s = sessions.get(reference);
        if (!s) return null;
        // `live`: the demo's own made-up keys are live ones (sample/online.ts), so that its payments reach the demo's books.
        return { status: s.paid ? 'success' : 'ongoing', reference, amount: s.amount, currency: 'KES', id: s.id, paidAt: s.paidAt, channel: 'card', fees: Math.round(s.amount * 0.029), domain: 'live' };
      },
      async transaction() { return null; },
      async transactions() { return { items: [], pages: 1 }; },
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
