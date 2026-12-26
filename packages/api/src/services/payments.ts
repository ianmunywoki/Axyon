import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { matchReceipt, receiptEntry, type Invoice, type ReceiptMatch } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { newToken, tokenHash } from '../security/crypto.js';
import { addArrivalEvent, allocate, arrivalByRef, cleanRef, createArrival, refScope, type RefKind, arrivalElsewhere } from './arrivals.js';
import { addEvent, nextNumber, ruleDate } from './documents.js';
import { moneyAccountFor } from './money-accounts.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { arriveHeldPayment, lateWord } from './inbox.js';
import { assertCan, type Actor } from './permissions.js';
import { isUuid, kenyaDate, optionalText } from './validate.js';
import { PaystackKeyRefused, PaystackSaidNo, type PaystackTransaction } from '../payments/providers.js';
import { askWith, assertOwner, ensureSettings, openKeys, paystackSettings, stateOf, switchRow, type PaymentKey } from './payment-keys.js';
import { disputeFromPaystack } from './settlements.js';
import { runJobBody, type DueItem, type JobResult, type JobSpec, type RunBudget } from '../worker.js';

// Clients paying an invoice online, from their document link: Paystack (cards, M-Pesa through
// Paystack) or M-Pesa directly (an STK prompt on their phone). Each company connects its own
// accounts. Nothing is posted until the provider confirms the payment to us directly:
//   Paystack: the webhook signature is checked, then the transaction is re-read from Paystack and
//             must match our reference, KES, the exact amount and the mode it was started in. A payment
//             made in test mode ends as `tested` and never reaches the books (0081).
//   M-Pesa:   callbacks are unsigned, so the address carries a one-off token, the checkout id must
//             match, and the result is confirmed with Safaricom's status query. The amount is ours.
// Settling is idempotent (the attempt row is locked, and receipts are unique by reference), and a
// payment that arrives after the invoice was paid another way is kept as the client's credit.

const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
const REF = /^[A-Za-z0-9_-]{8,64}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PAYSTACK_TTL_MS = 24 * 3_600_000;
const MPESA_TTL_MS = 5 * 60_000;
const QUERY_BACKOFF_S = [15, 20, 40, 90];
// Daraja result codes that end a prompt for good. Anything else (such as 4999, still processing)
// leaves it waiting, and the next query asks again.
const MPESA_FINAL_CODES = new Set(['1', '17', '1019', '1025', '1032', '1037', '2001', '9999']);
// When the status query says paid before the callback has brought the M-Pesa code, wait this long
// for the code, so the receipt carries the number the client and the bank statement show.
const RECEIPT_WAIT_MS = 120_000;
// How long Paystack is left alone about one payment, whoever asks; the most a company's clients may make Axyon ask
// it in a minute; and how many checkouts may be open on one invoice (the database holds the last).
const ASK_GAP_S = 3;
const ASKS_A_MINUTE = 60;
const SAME_CHECKOUT_MS = 60 * 60_000;
// A message from Paystack is worked on until it has one of these answers. Every other one is tried again.
const FINAL_OUTCOMES = new Set(['succeeded', 'tested', 'needs_review', 'resolved', 'dismissed']);
const EVENT_GAPS_MIN = [2, 5, 30];
const EVENT_TRIES = 75;
/** New messages kept for one company in an hour. More than this is not a business being paid. */
export const EVENTS_AN_HOUR = 2000;
const DISPUTE_EVENTS = new Set(['charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve']);
// An attempt a person has dealt with, or that was posted, or a test that was paid: nothing automatic changes it again.
const SETTLED = new Set(['succeeded', 'tested', 'needs_review', 'resolved', 'dismissed']);

// Capitals and digits only (120 random bits), so the reference reads the same in Axyon, on the
// receipt (stored in capitals) and in Paystack's dashboard.
const newReference = (prefix: 'AXP' | 'AXM') => `${prefix}${randomBytes(15).toString('hex').toUpperCase()}`;
const seal = (deps: Deps, companyId: string, name: string, value: string) => deps.box.seal(value, `payments:${companyId}:${name}`);
const unseal = (deps: Deps, companyId: string, name: string, value: string) => deps.box.open(value, `payments:${companyId}:${name}`);
const inCompany = <T>(deps: Deps, companyId: string, fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);
const publicRun = <T>(deps: Deps, fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_public', {}, fn);

// ------------------------------------------------------------------ settings

interface SettingsRow {
  hook_id: string;
  mpesa_enabled: boolean;
  mpesa_live: boolean;
  mpesa_live_since: string | null;
  mpesa_type: 'paybill' | 'till';
  mpesa_shortcode: string | null;
  mpesa_till: string | null;
  mpesa_key_sealed: string | null;
  mpesa_secret_sealed: string | null;
  mpesa_passkey_sealed: string | null;
  mpesa_key_last4: string | null;
}

async function settingsRow(sql: Sql): Promise<SettingsRow | null> {
  const { rows } = await sql.query<SettingsRow>(`select * from payment_settings where company_id = app_company_id()`);
  return rows[0] ?? null;
}

export async function getPaymentSettings(sql: Sql, deps: Deps, actor: Actor) {
  const s = await settingsRow(sql);
  // While online payments are off on this deployment, nothing is on, whatever was saved before.
  const available = deps.onlinePayments;
  const mpesaOn = available && deps.mpesaPrompt && !!s?.mpesa_enabled;
  if (!actor.isOwner) {
    return { available, canEdit: false, paystack: { enabled: available && stateOf(await switchRow(sql)) !== 'off' }, mpesa: { enabled: mpesaOn } };
  }
  return {
    available,
    canEdit: true,
    publicUrl: deps.publicUrl,
    reachable: deps.publicUrl.startsWith('https://'),
    paystack: await paystackSettings(sql, deps),
    mpesa: {
      /** Safaricom's own prompt isn't served yet; clients pay by M-Pesa on Paystack's page. */
      offered: deps.mpesaPrompt,
      enabled: mpesaOn,
      live: !!s?.mpesa_live,
      type: s?.mpesa_type ?? 'paybill',
      shortcode: s?.mpesa_shortcode ?? null,
      till: s?.mpesa_till ?? null,
      keyLast4: s?.mpesa_key_last4 ?? null,
      hasPasskey: !!s?.mpesa_passkey_sealed,
    },
  };
}

async function auditSystem(sql: Sql, actorId: string | null, action: string, targetType: string, targetId: string, detail: Record<string, unknown>) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (app_company_id(), $1::uuid, $2, $3, $4, $5::jsonb)`,
    [actorId, action, targetType, targetId, JSON.stringify(detail)],
  );
}

export async function updateMpesa(
  sql: Sql,
  deps: Deps,
  actor: Actor,
  input: { enabled?: unknown; live?: unknown; type?: unknown; shortcode?: unknown; till?: unknown; consumerKey?: unknown; consumerSecret?: unknown; passkey?: unknown },
) {
  assertOwner(deps, actor);
  await lockCompany(sql, actor.companyId);
  await ensureSettings(sql, actor);
  const cur = (await settingsRow(sql))!;
  const type = input.type === undefined ? cur.mpesa_type : input.type;
  if (type !== 'paybill' && type !== 'till') throw badRequest('INVALID_TYPE', 'Choose paybill or till');
  const code = (v: unknown, fallback: string | null) => (v === undefined ? fallback : String(v ?? '').trim() || null);
  const shortcode = code(input.shortcode, cur.mpesa_shortcode);
  const till = type === 'till' ? code(input.till, cur.mpesa_till) : null;
  if (shortcode && !/^[0-9]{5,7}$/.test(shortcode)) throw badRequest('INVALID_SHORTCODE', 'The business short code is 5 to 7 digits');
  if (till && !/^[0-9]{5,7}$/.test(till)) throw badRequest('INVALID_TILL', 'The till number is 5 to 7 digits');
  if (type === 'till' && !till) throw badRequest('TILL_REQUIRED', 'Enter the till number customers pay to');
  const secretInput = (v: unknown, label: string) => {
    if (typeof v !== 'string' || !v.trim()) return null;
    const t = v.trim();
    if (t.length < 8 || t.length > 200 || /\s/.test(t)) throw badRequest('INVALID_KEY', `${label} doesn’t look right`);
    return t;
  };
  const key = secretInput(input.consumerKey, 'The consumer key');
  const secret = secretInput(input.consumerSecret, 'The consumer secret');
  const passkey = secretInput(input.passkey, 'The passkey');
  const live = input.live === undefined ? cur.mpesa_live : input.live === true;
  const enabled = input.enabled === undefined ? cur.mpesa_enabled : input.enabled === true;
  if (enabled && !(shortcode && (key || cur.mpesa_key_sealed) && (secret || cur.mpesa_secret_sealed) && (passkey || cur.mpesa_passkey_sealed))) {
    throw badRequest('KEYS_REQUIRED', 'Add the short code, consumer key, consumer secret and passkey before turning M-Pesa on');
  }
  await sql.query(
    `update payment_settings set mpesa_enabled = $2, mpesa_live = $3, mpesa_type = $4, mpesa_shortcode = $5, mpesa_till = $6,
            mpesa_key_sealed = coalesce($7, mpesa_key_sealed), mpesa_key_last4 = coalesce($8, mpesa_key_last4),
            mpesa_secret_sealed = coalesce($9, mpesa_secret_sealed), mpesa_passkey_sealed = coalesce($10, mpesa_passkey_sealed),
            updated_by = $11::uuid, updated_at = now()
      where company_id = $1::uuid`,
    [actor.companyId, enabled, live, type, shortcode, till, key ? seal(deps, actor.companyId, 'mpesa_key', key) : null, key ? key.slice(-4) : null,
      secret ? seal(deps, actor.companyId, 'mpesa_secret', secret) : null, passkey ? seal(deps, actor.companyId, 'mpesa_passkey', passkey) : null, actor.userId],
  );
  await auditSystem(sql, actor.userId, 'payments.mpesa_updated', 'payment_settings', actor.companyId, { enabled, live, type, shortcode, keysChanged: !!(key || secret || passkey) });
  return getPaymentSettings(sql, deps, actor);
}

// -------------------------------------------------------- the invoice to pay

interface Target { companyId: string; invoiceId: string }

async function target(deps: Deps, token: string): Promise<Target> {
  if (!TOKEN.test(token)) throw notFound('Document');
  const rows = await publicRun(deps, async (sql) => (await sql.query<{ company_id: string; doc_type: string; doc_id: string }>(
    `select company_id, doc_type, doc_id from public_link_target($1::bytea)`, [tokenHash(token)],
  )).rows);
  const r = rows[0];
  if (!r || r.doc_type !== 'invoice') throw notFound('Document');
  return { companyId: r.company_id, invoiceId: r.doc_id };
}

interface InvoiceState {
  id: string;
  number: string;
  issueDate: string;
  status: string;
  clientId: string | null;
  currency: string;
  clientCode: string;
  clientEmail: string | null;
  lines: Invoice['lines'];
  createdBy: string;
  gross: number;
  outstanding: number;
  ownerId: string;
}

async function invoiceState(sql: Sql, invoiceId: string, forUpdate = false): Promise<InvoiceState> {
  const { rows } = await sql.query<{
    id: string; number: string; issue_date: string; status: string; client_id: string | null; client_details: { code?: string; email?: string | null } | null;
    client: string; currency: string; lines: Invoice['lines']; created_by: string; gross: string; settled: string; owner: string;
  }>(
    `select i.id, i.number, i.issue_date::text as issue_date, i.status, i.client_id, i.client_details, i.client, coalesce(to_jsonb(i)->>'currency', 'KES') as currency, i.lines, i.created_by,
            i.gross_minor::text as gross,
            (i.credited_minor + coalesce((select sum(r.amount_minor + r.withheld_income_tax_minor + r.withheld_vat_minor) from receipts r where r.invoice_id = i.id and r.reversed_at is null), 0))::text as settled,
            (select owner_user_id from companies where id = i.company_id)::text as owner
       from invoices i where i.id = $1::uuid${forUpdate ? ' for update of i' : ''}`,
    [invoiceId],
  );
  const r = rows[0];
  if (!r) throw notFound('Document');
  return {
    id: r.id, number: r.number, issueDate: r.issue_date, status: r.status, clientId: r.client_id, currency: r.currency,
    clientCode: r.client_details?.code ?? r.client, clientEmail: r.client_details?.email ?? null,
    lines: r.lines, createdBy: r.created_by, gross: Number(r.gross), outstanding: Math.max(0, Number(r.gross) - Number(r.settled)), ownerId: r.owner,
  };
}

const payable = (inv: InvoiceState) => inv.outstanding > 0 && inv.status !== 'void' && inv.status !== 'credited';
/** In shillings, for a client Axyon has a record of: anything they pay beyond what is owed needs somebody to belong to (0081). */
const online = (inv: InvoiceState) => inv.clientId !== null && inv.currency === 'KES';

/** Whoever has the link open, when they are fully signed in to Axyon in the same browser: only the company's owner is told of tests. */
export interface Viewer { userId: string }

/** Whether Paystack is offered on this invoice, to this viewer, and as what. The database asks the same as a payment starts. */
async function paystackOffer(sql: Sql, deps: Deps, companyId: string, inv: InvoiceState, viewer: Viewer | null): Promise<{ key: PaymentKey } | null> {
  if (!payable(inv) || !online(inv)) return null;
  const s = await switchRow(sql);
  const state = stateOf(s);
  if (state === 'off') return null;
  if (state === 'test' && !(viewer?.userId === inv.ownerId && s!.test_invoice_id === inv.id)) return null;
  if (state === 'trial' && !s!.trial_invoice_ids.includes(inv.id)) return null;
  const key = (await openKeys(sql, deps, companyId, state === 'test' ? { mode: 'test', present: true } : { id: s!.live_key! }))[0];
  return key && !key.refusedAt ? { key } : null;
}

/** What the client's page offers: which ways to pay, and how much. Never which key, or a word about it. */
export async function publicPayOptions(deps: Deps, token: string, viewer: Viewer | null = null) {
  const t = await target(deps, token);
  const options = await inCompany(deps, t.companyId, async (sql) => {
    const s = await settingsRow(sql);
    const inv = await invoiceState(sql, t.invoiceId);
    const offer = await paystackOffer(sql, deps, t.companyId, inv, viewer);
    const mpesa = deps.mpesaPrompt && !!s?.mpesa_enabled && payable(inv) && online(inv);
    const amount = offer || mpesa ? inv.outstanding : 0;
    // Card payments still open after a minute: the client may have paid and closed the tab, and the
    // webhook may have been lost. Ask Paystack again in the background (at most two).
    const { rows: open } = await sql.query<{ id: string }>(
      `select id from payment_attempts where invoice_id = $1::uuid and provider = 'paystack' and status in ('pending', 'unsure')
          and created_at < $2::timestamptz - interval '60 seconds' and created_at > $2::timestamptz - interval '1 day' order by created_at desc limit 2`,
      [inv.id, deps.now().toISOString()],
    );
    return { open: open.map((r) => r.id), body: {
      amount,
      currency: 'KES',
      paystack: !!offer,
      mpesa,
      // M-Pesa takes whole shillings: a balance with cents is rounded up, and the cents kept as credit.
      mpesaAmount: Math.ceil(amount / 100) * 100,
      needsEmail: !inv.clientEmail,
      ...(offer?.key.mode === 'test' ? { ownerTest: true } : {}),
      ...(offer && paused(deps) ? { paused: true } : {}),
    } };
  });
  for (const id of options.open) deps.later(async () => void (await confirmPaystack(deps, t.companyId, id, 'client')));
  return options.body;
}

// ------------------------------------------------------------------ Paystack

// Paystack not answering: after five checkouts in a row that couldn't be started, a minute's rest, so that no
// client waits for it. Kept in this process; the next one that starts clears it.
const PAUSE_AFTER = 5;
const PAUSE_MS = 60_000;
const failing = new WeakMap<object, { n: number; at: number }>();
const paused = (deps: Deps) => {
  const f = failing.get(deps.providers);
  return !!f && f.n >= PAUSE_AFTER && deps.now().getTime() - f.at < PAUSE_MS;
};
const NOT_NOW = 'Card payments aren’t working just now. Nothing was charged. Pay by the details on this invoice, or try again later.';

/** What Axyon writes on every checkout it starts: which server and company it belongs to, readable by nobody else. */
const originMark = (deps: Deps, companyId: string) => deps.box.mac('paystack_origin', `${deps.publicUrl}:${companyId}`).toString('hex').slice(0, 32);

export async function startPaystack(deps: Deps, token: string, input: { email?: unknown }, viewer: Viewer | null = null) {
  const t = await target(deps, token);
  // Paid already, in a payment opened in the last hour? Asked before another is started: this is where most double payments come from.
  const open = await inCompany(deps, t.companyId, async (sql) => (await sql.query<{ id: string }>(
    `select id from payment_attempts where invoice_id = $1::uuid and provider = 'paystack' and status in ('pending', 'unsure') and created_at > $2::timestamptz - interval '1 hour' order by created_at desc limit 3`,
    [t.invoiceId, deps.now().toISOString()])).rows);
  for (const o of open) {
    const status = await confirmPaystack(deps, t.companyId, o.id, 'client');
    if (status === 'succeeded' || status === 'needs_review' || status === 'tested') throw conflict('PAID_ALREADY', 'We already have your payment for this invoice. Open the page again to see it.');
  }
  if (paused(deps)) throw new ApiError(502, 'PROVIDER_UNAVAILABLE', NOT_NOW);
  const prep = await inCompany(deps, t.companyId, async (sql) => {
    await lockCompany(sql, t.companyId);
    const inv = await invoiceState(sql, t.invoiceId, true);
    if (!payable(inv)) throw conflict('NOTHING_TO_PAY', 'This invoice has nothing left to pay');
    const offer = await paystackOffer(sql, deps, t.companyId, inv, viewer);
    if (!offer) throw notFound('Payment option');
    // The checkout that is open already, for the same sum: Paystack takes one payment for one reference, so going back to it can't pay twice.
    const { rows: same } = await sql.query<{ reference: string; checkout: string | null }>(
      `select reference, detail->>'checkout' as checkout from payment_attempts where invoice_id = $1::uuid and provider = 'paystack' and status = 'pending' and key_id = $2::uuid and amount_minor = $3::bigint
          and created_at > $4::timestamptz order by created_at desc limit 1`,
      [inv.id, offer.key.id, inv.outstanding, new Date(deps.now().getTime() - SAME_CHECKOUT_MS).toISOString()]);
    if (same[0]?.checkout) return { again: { authorizationUrl: same[0].checkout, reference: same[0].reference } };
    const typed = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    const email = typed || inv.clientEmail || '';
    if (!EMAIL.test(email) || email.length > 200) throw badRequest('EMAIL_REQUIRED', 'Enter an email address for the payment receipt');
    const { rows: recent } = await sql.query<{ n: number }>(
      `select count(*)::int as n from payment_attempts where invoice_id = $1::uuid and provider = 'paystack' and created_at > $2::timestamptz - interval '1 hour'`,
      [inv.id, deps.now().toISOString()],
    );
    if (recent[0]!.n >= 10) throw tooMany();
    const reference = newReference('AXP');
    const { rows } = await sql.query<{ id: string }>(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, detail, created_at, updated_at)
       values ($1::uuid, $2::uuid, 'paystack', $3, $4::bigint, $5::jsonb, $6::timestamptz, $6::timestamptz) returning id`,
      [t.companyId, inv.id, reference, inv.outstanding, JSON.stringify({ invoice: inv.number }), deps.now().toISOString()],
    );
    return { attemptId: rows[0]!.id, reference, amount: inv.outstanding, email, number: inv.number, key: offer.key };
  }).catch((err: unknown) => {
    // The database's own answer: three open on this invoice already, or the switch moved a moment ago.
    if (pgCode(err) === 'P0081') throw (err as { constraint?: string }).constraint === 'too_many_open' ? tooMany() : notFound('Payment option');
    throw err;
  });
  if ('again' in prep) return prep.again!;
  // The return address carries only our reference: the client's link never goes to Paystack.
  let started;
  try {
    started = await askWith(deps, t.companyId, prep.key, (secret) => deps.providers.paystack.initialize(secret, {
      email: prep.email,
      amount: prep.amount,
      reference: prep.reference,
      callbackUrl: `${deps.publicUrl}/pay/return`,
      metadata: { invoice: prep.number, axyon: originMark(deps, t.companyId) },
    }));
    failing.delete(deps.providers);
  } catch (err) {
    // Paystack said no: there is no checkout. No answer: there may be one, so it is asked about like any that is open.
    const no = err instanceof PaystackSaidNo || err instanceof PaystackKeyRefused;
    if (!no) failing.set(deps.providers, { n: (failing.get(deps.providers)?.n ?? 0) + 1, at: deps.now().getTime() });
    await markAttempt(deps, t.companyId, prep.attemptId, no ? 'failed' : 'unsure', { error: err instanceof Error ? err.message.slice(0, 200) : 'initialize failed' });
    throw new ApiError(502, 'PROVIDER_UNAVAILABLE', NOT_NOW);
  }
  const url = (() => {
    try {
      return new URL(started.authorizationUrl);
    } catch {
      return null;
    }
  })();
  const demo = deps.providers.demo && url && url.origin === deps.providers.demo.checkoutOrigin;
  if (!url || (!demo && (url.protocol !== 'https:' || !(url.hostname === 'paystack.com' || url.hostname.endsWith('.paystack.com'))))) {
    await markAttempt(deps, t.companyId, prep.attemptId, 'unsure', { error: 'unexpected checkout address' });
    throw new ApiError(502, 'PROVIDER_UNAVAILABLE', NOT_NOW);
  }
  await markAttempt(deps, t.companyId, prep.attemptId, 'pending', { checkout: url.toString() });
  return { authorizationUrl: url.toString(), reference: prep.reference };
}
const tooMany = () => new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many tries on this invoice. Wait a while and try again.');

async function markAttempt(deps: Deps, companyId: string, attemptId: string, status: string, detail: Record<string, unknown>, extra: { checkoutId?: string } = {}) {
  await inCompany(deps, companyId, (sql) => sql.query(
    `update payment_attempts set status = $2, detail = detail || $3::jsonb, checkout_id = coalesce($4, checkout_id), updated_at = now()
      where id = $1::uuid and (status in ('created', 'pending', 'unsure') or ($2 = 'tested' and status in ('failed', 'expired')))`,
    [attemptId, status, JSON.stringify(detail), extra.checkoutId ?? null],
  ));
}

interface AttemptRow {
  id: string; invoice_id: string; provider: 'paystack' | 'mpesa'; reference: string; amount_minor: string; status: string;
  checkout_id: string | null; provider_reference: string | null; queries: number; last_query_at: string | null; created_at: string; detail: Record<string, unknown>;
  mode: 'before' | 'test' | 'live'; key_id: string | null;
}
const ATTEMPT = `id, invoice_id, provider, reference, amount_minor::text as amount_minor, status, checkout_id, provider_reference, queries,
  last_query_at::text as last_query_at, created_at::text as created_at, detail, mode, key_id`;

/** Back from Paystack's checkout: check this link's payment with Paystack. */
export async function verifyPaystackReturn(deps: Deps, token: string, reference: unknown) {
  if (typeof reference !== 'string' || !REF.test(reference)) throw notFound('Payment');
  const t = await target(deps, token);
  const a = await inCompany(deps, t.companyId, async (sql) => (await sql.query<AttemptRow>(
    `select ${ATTEMPT} from payment_attempts where reference = $1 and provider = 'paystack' and invoice_id = $2::uuid`, [reference, t.invoiceId],
  )).rows[0]);
  if (!a) throw notFound('Payment');
  // They came back: this one is asked about before the rest, from now on.
  if (!SETTLED.has(a.status)) await inCompany(deps, t.companyId, (sql) => sql.query(`update payment_attempts set signs_at = $2::timestamptz where id = $1::uuid and signs_at is null`, [a.id, deps.now().toISOString()]));
  const status = await confirmPaystack(deps, t.companyId, a.id, 'client');
  if (status !== 'succeeded') return { status: status === 'unsure' || status === 'created' ? 'pending' : status };
  const { rows } = await inCompany(deps, t.companyId, (sql) => sql.query<{ kept: string | null }>(`select detail->>'excess' as kept from payment_attempts where id = $1::uuid`, [a.id]));
  // What the invoice no longer needed is the client's credit, and they are told so.
  const kept = Number(rows[0]?.kept ?? 0);
  return { status, amount: Number(a.amount_minor), ...(kept > 0 ? { keptAsCredit: kept } : {}) };
}

/**
 * One question to Paystack about this payment, whoever asks (the client's page, a message, the sweep): not within
 * a few seconds of the last, and for clients, not past what one company may ask in a minute. Answers whether to ask.
 */
async function mayAsk(deps: Deps, companyId: string, attemptId: string, who: Asker): Promise<boolean> {
  const now = deps.now().toISOString();
  return inCompany(deps, companyId, async (sql) => {
    const { rows } = await sql.query(
      `update payment_attempts set asked_at = $2::timestamptz where id = $1::uuid and (asked_at is null or asked_at <= $2::timestamptz - make_interval(secs => $3::int)) returning id`, [attemptId, now, ASK_GAP_S]);
    if (!rows[0]) return false;
    const { rows: n } = await sql.query<{ n: number }>(
      `insert into paystack_asks as x (company_id, minute, n) values ($1::uuid, date_trunc('minute', $2::timestamptz), 1)
       on conflict (company_id) do update set n = case when x.minute = excluded.minute then x.n + 1 else 1 end, minute = excluded.minute returning n`, [companyId, now]);
    return who !== 'client' || n[0]!.n <= ASKS_A_MINUTE;
  });
}
type Asker = 'client' | 'message' | 'worker';

/** The day Paystack says it was paid, in Nairobi: today when it doesn't say, and never after today. */
export function paidDay(paidAt: string | null, now: Date): string {
  const at = paidAt ? Date.parse(paidAt) : Number.NaN;
  const today = kenyaDate(now);
  if (Number.isNaN(at)) return today;
  const day = kenyaDate(new Date(at));
  return day > today ? today : day;
}

/** Ask Paystack about one attempt, with the key it was started with, and settle it if it was paid exactly as asked. */
export async function confirmPaystack(deps: Deps, companyId: string, attemptId: string, who: Asker = 'worker'): Promise<string> {
  const ctx = await inCompany(deps, companyId, async (sql) => {
    const a = (await sql.query<AttemptRow>(`select ${ATTEMPT} from payment_attempts where id = $1::uuid`, [attemptId])).rows[0];
    if (!a || a.provider !== 'paystack' || a.mode === 'before' || SETTLED.has(a.status)) return { a, keys: [] };
    const own = await openKeys(sql, deps, companyId, { id: a.key_id! });
    // A key renewed at Paystack stops working: the present one of the same mode then answers for the same account.
    const present = (await openKeys(sql, deps, companyId, { mode: a.mode, present: true })).filter((k) => k.id !== a.key_id);
    return { a, keys: [...own, ...present] };
  });
  const a = ctx.a;
  if (!a || a.provider !== 'paystack') return 'unknown';
  if (SETTLED.has(a.status) || !ctx.keys.length) return a.status;
  if (!(await mayAsk(deps, companyId, a.id, who))) return a.status;
  let tx: PaystackTransaction | null | undefined;
  let asked: PaymentKey | undefined;
  for (const key of ctx.keys) {
    try {
      tx = await askWith(deps, companyId, key, (secret) => deps.providers.paystack.verify(secret, a.reference));
      asked = key;
      break;
    } catch (err) {
      if (!(err instanceof PaystackKeyRefused)) return a.status;
    }
  }
  if (tx === undefined) return a.status;
  const age = deps.now().getTime() - Date.parse(a.created_at);
  if (!tx || tx.status !== 'success') {
    if (tx && (tx.status === 'failed' || tx.status === 'reversed')) await markAttempt(deps, companyId, a.id, 'failed', { paystack: tx.status });
    // "There is no such payment" counts only from the key it was started with: another account's key says that of every payment.
    else if (age > PAYSTACK_TTL_MS && (tx || asked!.id === a.key_id)) await markAttempt(deps, companyId, a.id, 'expired', { paystack: tx?.status ?? 'not found' });
    return tx?.status === 'failed' || tx?.status === 'reversed' ? 'failed' : 'pending';
  }
  const amount = Number(a.amount_minor);
  if (a.mode === 'test' && tx.domain === 'test' && tx.reference === a.reference) {
    // No money moved, so nothing is recorded, whatever the figures say.
    await markAttempt(deps, companyId, a.id, 'tested', { paystackId: String(tx.id), amountSaid: tx.amount });
    await inCompany(deps, companyId, (sql) => auditSystem(sql, null, 'payment.tested', 'payment_attempt', a.id, { reference: a.reference }));
    return 'tested';
  }
  if (tx.reference !== a.reference || tx.currency !== 'KES' || tx.amount !== amount || tx.domain !== a.mode) {
    await review(deps, companyId, a.id, { paystackId: String(tx.id), paystack: { reference: tx.reference, currency: tx.currency, amount: tx.amount, domain: tx.domain, expected: amount, expectedDomain: a.mode } });
    return 'needs_review';
  }
  return settle(deps, companyId, a.id, {
    channel: 'paystack',
    amount,
    reference: a.reference,
    date: paidDay(tx.paidAt, deps.now()),
    detail: { paystackId: String(tx.id), paystackChannel: tx.channel, fees: tx.fees },
  });
}

/**
 * A payment a person has to decide: the attempt is held, and what the provider said arrived waits in
 * To confirm (services/inbox.ts, 0053). If its place there can't be made now, the attempt is held all
 * the same, so the money is never unseen, and the worker makes the place later (payments.held).
 */
async function review(deps: Deps, companyId: string, attemptId: string, detail: Record<string, unknown>) {
  const hold = (arrive: boolean) => inCompany(deps, companyId, async (sql) => {
    await lockCompany(sql, companyId);
    await sql.query(
      `update payment_attempts set status = 'needs_review', detail = detail || $2::jsonb, updated_at = now() where id = $1::uuid and status not in ('succeeded', 'resolved', 'dismissed')`,
      [attemptId, JSON.stringify(detail)],
    );
    const arrival = arrive ? await arriveHeldPayment(sql, deps, attemptId) : null;
    await auditSystem(sql, null, 'payment.needs_review', 'payment_attempt', attemptId, { ...detail, ...(arrival ? { arrival } : {}) });
  });
  try {
    await hold(true);
  } catch {
    await hold(false);
  }
}

/** Safaricom's answer about one prompt, now: its result code, or null when it can't be asked or doesn't say. */
async function askSafaricom(deps: Deps, companyId: string, checkoutId: string): Promise<string | null> {
  const keys = await inCompany(deps, companyId, async (sql) => mpesaKeys(deps, companyId, await settingsRow(sql)));
  if (!keys) return null;
  const env = keys.live ? 'production' : 'sandbox';
  const bearer = await deps.providers.mpesa.token(env, keys.key, keys.secret);
  return (await deps.providers.mpesa.stkQuery(env, bearer, { shortcode: keys.shortcode, passkey: keys.passkey, checkoutId, timestamp: kenyaStamp(deps.now()) })).resultCode;
}

/** What a message is about: a charge, a dispute, a refund, or nothing Axyon follows. */
const kindOf = (name: string) => (name === 'charge.success' ? 'charge' : DISPUTE_EVENTS.has(name) ? 'dispute' : /^refund\.[a-z-]{1,40}$/.test(name) ? 'refund' : null);

/**
 * Paystack's webhook. Only a correctly signed message is kept, before it is answered; what it says is then asked of
 * Paystack itself. If that doesn't happen now (Axyon stops, Paystack is down), the worker does it (payments.events).
 */
export async function paystackWebhook(deps: Deps, hookId: string, raw: Buffer, headers: Record<string, string | string[] | undefined>): Promise<number> {
  const companyId = await publicRun(deps, async (sql) => (await sql.query<{ c: string | null }>(`select payment_hook_company($1) as c`, [hookId])).rows[0]?.c ?? null);
  if (!companyId) return 404;
  const keys = await inCompany(deps, companyId, (sql) => openKeys(sql, deps, companyId, { present: true }));
  let key: PaymentKey | undefined;
  let timed = false;
  for (const k of keys) {
    const how = paystackSignature(raw, headers, k, deps.now());
    if (!how) continue;
    key = k;
    timed = how === 'timed';
    break;
  }
  if (!key) return 401;

  let event: { event?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw.toString('utf8')) as typeof event;
  } catch {
    return 400;
  }
  const name = String(event?.event ?? '').slice(0, 60);
  const data = event?.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
  // A dispute, and a refund, name the payment they are about beside or inside `transaction`.
  const inside = data.transaction && typeof data.transaction === 'object' ? (data.transaction as Record<string, unknown>).reference : undefined;
  const reference = [data.reference, data.transaction_reference, inside].find((v): v is string => typeof v === 'string')?.slice(0, 100) ?? '';
  const plain = (v: unknown) => (typeof v === 'string' ? v.slice(0, 100) : typeof v === 'number' || typeof v === 'boolean' ? v : null);
  const about = String(plain(data.id) ?? '');
  const kind = kindOf(name);
  // One that names nothing is told apart by its own words, so that two are never taken for one.
  const eventKey = `${name}:${about || createHash('sha256').update(raw).digest('hex')}`;
  // Kept as evidence: these fields and no others, so never the payer's card, email or phone, or anything somebody typed.
  const kept = {
    event: name,
    data: { id: plain(data.id), reference, status: plain(data.status), amount: plain(data.amount), currency: plain(data.currency), paid_at: plain(data.paid_at), channel: plain(data.channel), domain: plain(data.domain) },
  };
  const otherMode = typeof data.domain === 'string' && data.domain !== key.mode;
  const now = deps.now();
  const work = await inCompany(deps, companyId, async (sql) => {
    if (timed) await sql.query(`update payment_keys set message_at = $2::timestamptz where id = $1::uuid and (message_at is null or message_at < $2::timestamptz - interval '1 minute')`, [key.id, now.toISOString()]);
    const { rows: known } = await sql.query<{ id: string; finished: boolean; outcome: string | null; again: boolean }>(
      `select id::text as id, finished_at is not null as finished, outcome, (processed_at is null or processed_at < now() - interval '5 minutes') as again from payment_events where provider = 'paystack' and event_key = $1`, [eventKey]);
    if (known[0]) {
      // Sent again. A dispute has one name for each step, so it is asked about again; anything else only while it has no answer.
      if (kind === 'dispute' && known[0].again && known[0].outcome !== 'dispute resolved') {
        await sql.query(`update payment_events set finished_at = null, processed_at = now(), next_try_at = $2::timestamptz where id = $1::bigint`, [known[0].id, now.toISOString()]);
        return known[0].id;
      }
      return known[0].finished || kind === 'dispute' ? null : known[0].id;
    }
    const { rows: hour } = await sql.query<{ n: number }>(`select count(*)::int as n from payment_events where company_id = $1::uuid and received_at > now() - interval '1 hour'`, [companyId]);
    if (hour[0]!.n >= EVENTS_AN_HOUR) return 'full' as const;
    const nothing = otherMode ? 'other mode' : kind === null ? 'nothing to ask' : kind === 'refund' ? 'refunds are not followed yet' : !about && !reference ? 'names nothing' : null;
    const { rows } = await sql.query<{ id: string }>(
      `insert into payment_events (company_id, provider, event_key, body, kind, about, key_id, next_try_at, finished_at, outcome, processed_at) values ($1::uuid, 'paystack', $2, $3::jsonb, $4, $5, $6::uuid, $7::timestamptz, $8::timestamptz, $9, case when $4 = 'dispute' then now() end)
       on conflict (company_id, provider, event_key) do nothing returning id::text as id`,
      [companyId, eventKey, JSON.stringify(kept), kind, about || null, key.id, now.toISOString(), nothing ? now.toISOString() : null, nothing]);
    if (kind === 'charge' && !nothing && reference) await sql.query(`update payment_attempts set signs_at = $2::timestamptz where reference = $1 and provider = 'paystack' and signs_at is null and status in ('created', 'pending', 'unsure')`, [reference, now.toISOString()]);
    return nothing ? null : (rows[0]?.id ?? null);
  });
  if (work === 'full') return 429;
  // Answer at once; asking Paystack happens after.
  if (work) deps.later(async () => void (await workOnEvent(deps, companyId, work, true)));
  return 200;
}

/**
 * Do what one message asks: go and look at Paystack. Taken by one worker at a time (the count of tries moves), and
 * tried again at growing gaps, for about three days, until there is an answer. `now`: it has just come in again, so it isn't left until its turn.
 */
export async function workOnEvent(deps: Deps, companyId: string, eventId: string, now = false): Promise<string> {
  const at = deps.now();
  const taken = await inCompany(deps, companyId, async (sql) => {
    const { rows } = await sql.query<{ kind: string; about: string | null; reference: string; key_id: string; tries: number }>(
      `select kind, about, body->'data'->>'reference' as reference, key_id, tries from payment_events where id = $1::bigint and finished_at is null and ($3::boolean or next_try_at <= $2::timestamptz) for update skip locked`, [eventId, at.toISOString(), now]);
    if (!rows[0]) return null;
    const gap = EVENT_GAPS_MIN[rows[0].tries] ?? 60;
    await sql.query(`update payment_events set tries = tries + 1, next_try_at = $2::timestamptz where id = $1::bigint`, [eventId, new Date(at.getTime() + gap * 60_000).toISOString()]);
    const key = (await openKeys(sql, deps, companyId, { id: rows[0].key_id }))[0] ?? null;
    const mine = rows[0].kind === 'charge' ? (await sql.query<{ id: string }>(`select id from payment_attempts where reference = $1 and provider = 'paystack'`, [rows[0].reference])).rows[0]?.id : undefined;
    return { ...rows[0], key, mine };
  });
  if (!taken) return 'not now';
  let outcome: string;
  let final: boolean;
  if (taken.kind === 'dispute') {
    outcome = await disputeFromPaystack(deps, companyId, taken.about, taken.key);
    final = outcome !== 'dispute not confirmed yet';
  } else if (taken.mine) {
    outcome = await confirmPaystack(deps, companyId, taken.mine, 'message');
    final = FINAL_OUTCOMES.has(outcome);
  } else {
    ({ outcome, final } = await chargeNotOurs(deps, companyId, taken.key, taken.about ?? '', taken.reference, eventId));
  }
  if (!final && taken.tries + 1 >= EVENT_TRIES) {
    outcome = 'no answer';
    final = true;
  }
  await inCompany(deps, companyId, (sql) => sql.query(
    `update payment_events set processed_at = now(), outcome = $2, finished_at = case when $3::boolean then $4::timestamptz end where id = $1::bigint`, [eventId, outcome.slice(0, 200), final, deps.now().toISOString()]));
  return outcome;
}

/**
 * A payment at Paystack that Axyon didn't start (a payment page, a shop, or one whose start was lost). Paystack is
 * asked about it by its own number; if it is real money it waits in To confirm, for a person to say what it is.
 */
export async function chargeNotOurs(deps: Deps, companyId: string, key: PaymentKey | null, providerId: string, reference: string, eventId: string | null): Promise<{ outcome: string; final: boolean }> {
  if (!key) return { outcome: 'no key', final: true };
  if (key.mode === 'test') return { outcome: 'a test Axyon did not start', final: true };
  if (!/^[1-9]\d{0,19}$/.test(providerId)) return { outcome: 'names no payment', final: true };
  let tx: PaystackTransaction | null;
  try {
    tx = await askWith(deps, companyId, key, (secret) => deps.providers.paystack.transaction(secret, providerId));
  } catch {
    return { outcome: 'not confirmed yet', final: false };
  }
  if (!tx) return { outcome: 'Paystack knows no such payment', final: true };
  if (tx.status !== 'success') return { outcome: 'not paid', final: false };
  if (String(tx.id) !== providerId || tx.reference !== reference || tx.domain !== 'live') return { outcome: 'not what Paystack says', final: true };
  if (tx.amount <= 0) return { outcome: 'no money in it', final: true };
  await inCompany(deps, companyId, async (sql) => {
    await lockCompany(sql, companyId);
    const { rows } = await sql.query<{ id: string }>(
      `insert into paystack_charges (company_id, key_id, provider_id, reference, amount_minor, currency, fee_minor, channel, paid_on, event_id)
       values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::bigint, $8, $9::date, $10::bigint) on conflict (company_id, provider_id) do nothing returning id`,
      [companyId, key.id, providerId, tx.reference, tx.amount, tx.currency, tx.fees, tx.channel, paidDay(tx.paidAt, deps.now()), eventId]);
    const id = rows[0]?.id ?? (await sql.query<{ id: string }>(`select id from paystack_charges where provider_id = $1`, [providerId])).rows[0]!.id;
    const { rows: made } = await sql.query<{ arrival: string | null }>(`select arrive_unknown_charge($1::uuid) as arrival`, [id]);
    if (rows[0]) await auditSystem(sql, null, 'payment.not_started_here', 'paystack_charge', id, { amount: tx.amount, currency: tx.currency, ...(made[0]?.arrival ? { arrival: made[0].arrival } : {}), ...(tx.origin && tx.origin !== originMark(deps, companyId) ? { startedByAnotherAxyon: true } : {}) });
  });
  return { outcome: tx.currency === 'KES' ? 'waits for a person' : 'not in shillings', final: true };
}

/** Messages with no answer yet: which are due is asked as axyon_worker, and each is then worked on inside its company. */
export const paymentEventsJob: JobSpec = {
  name: 'payments.events',
  everySeconds: 60,
  leaseSeconds: 240,
  off: (deps) => !deps.onlinePayments,
  due: async (sql, deps) => (await sql.query<{ company_id: string; event_id: string }>(`select company_id, event_id::text as event_id from due_payment_events($1::timestamptz, 200, 20)`, [deps.now().toISOString()])).rows.map((r) => ({ companyId: r.company_id, item: r.event_id })),
  handle: async (deps, companyId, items, _inCompany, budget) => {
    let changed = 0;
    let errors = 0;
    for (const id of items) {
      if (budget?.expired()) break;
      try {
        if ((await workOnEvent(deps, companyId, id)) !== 'not now') changed += 1;
      } catch {
        errors += 1;
      }
    }
    return { changed, errors };
  },
};

/**
 * Whether this key's own secrets signed these exact bytes, and how: `timed` with the signing secret and a time
 * within five minutes, which nobody can use again later; `old` with the secret key and no time, taken only for a
 * test key with no signing secret. The one place that knows what the header looks like, and that form is still to be
 * proved with a real message (docs/DECISIONS.md, P11). Fixtures: test/online-messages.test.ts.
 */
export function paystackSignature(raw: Buffer, headers: Record<string, string | string[] | undefined>, key: Pick<PaymentKey, 'mode' | 'secret' | 'signing'>, now: Date): 'timed' | 'old' | null {
  const header = (n: string) => {
    const v = headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const current = header('paystack-signature');
  if (key.signing) {
    if (!current) return null;
    let t = '';
    const sigs: string[] = [];
    for (const part of current.split(',')) {
      const [k, ...rest] = part.trim().split('=');
      const v = rest.join('=');
      if (k === 't') t = v;
      if (k === 'v1') sigs.push(v.includes(':') ? v.slice(v.indexOf(':') + 1) : v);
    }
    if (!/^[0-9]{9,11}$/.test(t) || Math.abs(now.getTime() / 1000 - Number(t)) > 300) return null;
    const expected = createHmac('sha512', key.signing).update(Buffer.concat([Buffer.from(`${t}.`), raw])).digest('hex');
    return sigs.some((s) => /^[0-9a-f]{128}$/i.test(s) && eq(s.toLowerCase(), expected)) ? 'timed' : null;
  }
  const legacy = header('x-paystack-signature');
  if (key.mode === 'live' || !legacy || !/^[0-9a-f]{128}$/i.test(legacy)) return null;
  return eq(legacy.toLowerCase(), createHmac('sha512', key.secret).update(raw).digest('hex')) ? 'old' : null;
}

// -------------------------------------------------------------------- M-Pesa

/** 07XX XXX XXX, 01XX…, +2547… and 2547… all become 2547XXXXXXXX (or 2541…). */
export function normalisePhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let d = input.replace(/[\s()-]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (/^0[17][0-9]{8}$/.test(d)) d = `254${d.slice(1)}`;
  if (/^[17][0-9]{8}$/.test(d)) d = `254${d}`;
  return /^254[17][0-9]{8}$/.test(d) ? d : null;
}

const kenyaStamp = (d: Date) => new Date(d.getTime() + 3 * 3_600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
const accountRef = (number: string) => number.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);

interface MpesaKeys { live: boolean; type: 'paybill' | 'till'; shortcode: string; partyB: string; key: string; secret: string; passkey: string }

function mpesaKeys(deps: Deps, companyId: string, s: SettingsRow | null): MpesaKeys | null {
  if (!s?.mpesa_enabled || !s.mpesa_shortcode || !s.mpesa_key_sealed || !s.mpesa_secret_sealed || !s.mpesa_passkey_sealed) return null;
  return {
    live: s.mpesa_live,
    type: s.mpesa_type,
    shortcode: s.mpesa_shortcode,
    partyB: s.mpesa_type === 'till' ? s.mpesa_till ?? s.mpesa_shortcode : s.mpesa_shortcode,
    key: unseal(deps, companyId, 'mpesa_key', s.mpesa_key_sealed),
    secret: unseal(deps, companyId, 'mpesa_secret', s.mpesa_secret_sealed),
    passkey: unseal(deps, companyId, 'mpesa_passkey', s.mpesa_passkey_sealed),
  };
}

/**
 * Send an M-Pesa prompt to the client's phone. Limits stop a link being used to spam a phone:
 * one prompt waiting per invoice, and per phone at most 3 an hour and 5 a day (here and, across
 * companies, in the app's limiter). The reply is the same whatever number is entered.
 */
export async function startMpesa(deps: Deps, token: string, input: { phone?: unknown }, allowPhone: (key: string) => boolean) {
  const phone = normalisePhone(input?.phone);
  if (!phone) throw badRequest('INVALID_PHONE', 'Enter an M-Pesa number, like 0712 345 678');
  const phoneKey = deps.box.mac('phone', phone);
  // Only a working link counts against a phone, so a made-up link can't use up someone's prompts.
  const t = await target(deps, token);
  if (!allowPhone(phoneKey.toString('hex'))) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many prompts to this number. Try again later.');
  const callbackToken = newToken();
  const prep = await inCompany(deps, t.companyId, async (sql) => {
    await lockCompany(sql, t.companyId);
    const s = await settingsRow(sql);
    const keys = mpesaKeys(deps, t.companyId, s);
    if (!keys) throw notFound('Payment option');
    const inv = await invoiceState(sql, t.invoiceId, true);
    if (!payable(inv)) throw conflict('NOTHING_TO_PAY', 'This invoice has nothing left to pay');
    if (!online(inv)) throw notFound('Payment option');
    const { rows: open } = await sql.query<{ id: string; created_at: string }>(
      `select id, created_at::text as created_at from payment_attempts where invoice_id = $1::uuid and provider = 'mpesa' and status in ('created', 'pending')`,
      [inv.id],
    );
    if (open[0]) {
      if (deps.now().getTime() - Date.parse(open[0].created_at) < 90_000) {
        throw conflict('MPESA_WAITING', 'A prompt was sent a moment ago. Check the phone, or wait a minute and try again.');
      }
      // Superseded; a late confirmation still settles it (the one way back from expired).
      await sql.query(`update payment_attempts set status = 'expired', detail = detail || '{"superseded":true}'::jsonb, updated_at = now() where id = $1::uuid`, [open[0].id]);
    }
    // Counted across every company on this server, not just this one.
    const { rows: n } = await sql.query<{ hour: number; day: number }>(`select hour, day from payment_phone_recent($1::bytea, $2::timestamptz)`, [phoneKey, deps.now().toISOString()]);
    if (n[0]!.hour >= 3 || n[0]!.day >= 5) throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many prompts to this number. Try again later.');
    const amount = Math.ceil(inv.outstanding / 100) * 100;
    const reference = newReference('AXM');
    const { rows } = await sql.query<{ id: string }>(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, callback_hash, phone_masked, phone_key, detail, created_at, updated_at)
       values ($1::uuid, $2::uuid, 'mpesa', $3, $4::bigint, $5::bytea, $6, $7::bytea, $8::jsonb, $9::timestamptz, $9::timestamptz) returning id`,
      [t.companyId, inv.id, reference, amount, tokenHash(callbackToken), `${phone.slice(0, 4)}•••••${phone.slice(-3)}`, phoneKey, JSON.stringify({ invoice: inv.number }), deps.now().toISOString()],
    );
    return { attemptId: rows[0]!.id, reference, amount, number: inv.number, keys };
  });
  const env = prep.keys.live ? 'production' : 'sandbox';
  try {
    const bearer = await deps.providers.mpesa.token(env, prep.keys.key, prep.keys.secret);
    const res = await deps.providers.mpesa.stkPush(env, bearer, {
      shortcode: prep.keys.shortcode,
      partyB: prep.keys.partyB,
      type: prep.keys.type,
      passkey: prep.keys.passkey,
      amount: prep.amount / 100,
      phone,
      callbackUrl: `${deps.publicUrl}/v1/webhooks/mpesa/${callbackToken}`,
      accountReference: accountRef(prep.number),
      description: 'Invoice',
      timestamp: kenyaStamp(deps.now()),
    });
    if (!res.accepted) {
      await markAttempt(deps, t.companyId, prep.attemptId, 'failed', { error: res.message.slice(0, 200) });
      return { reference: prep.reference, status: 'failed', message: 'M-Pesa didn’t send the prompt. Check the number and try again.' };
    }
    await markAttempt(deps, t.companyId, prep.attemptId, 'pending', {}, { checkoutId: res.checkoutId });
  } catch (err) {
    await markAttempt(deps, t.companyId, prep.attemptId, 'failed', { error: err instanceof Error ? err.message.slice(0, 200) : 'stk push failed' });
    throw new ApiError(502, 'PROVIDER_UNAVAILABLE', 'M-Pesa is not answering. Try again in a moment.');
  }
  return { reference: prep.reference, status: 'pending', message: 'Check the phone and enter the M-Pesa PIN.' };
}

/** Where an M-Pesa prompt stands. While waiting, asks Safaricom now and then (never more than four times). */
export async function mpesaStatus(deps: Deps, token: string, reference: unknown) {
  if (typeof reference !== 'string' || !REF.test(reference)) throw notFound('Payment');
  const t = await target(deps, token);
  const a = await inCompany(deps, t.companyId, async (sql) => (await sql.query<AttemptRow>(
    `select ${ATTEMPT} from payment_attempts where reference = $1 and provider = 'mpesa' and invoice_id = $2::uuid`, [reference, t.invoiceId],
  )).rows[0]);
  if (!a) throw notFound('Payment');
  if (a.status === 'pending' || a.status === 'expired') {
    const age = (deps.now().getTime() - Date.parse(a.created_at)) / 1000;
    const since = a.last_query_at ? (deps.now().getTime() - Date.parse(a.last_query_at)) / 1000 : age;
    if (a.queries < QUERY_BACKOFF_S.length && since >= QUERY_BACKOFF_S[a.queries]!) {
      const status = await queryMpesa(deps, t.companyId, a.id, a.queries);
      if (status === 'confirming') return { status: 'pending', message: MPESA_MESSAGE.confirming };
      if (status !== null) return { status, message: MPESA_MESSAGE[status] ?? MPESA_MESSAGE.pending };
    } else if (a.status === 'pending' && age * 1000 > MPESA_TTL_MS && a.queries >= QUERY_BACKOFF_S.length) {
      // M-Pesa said it was paid but it couldn't be confirmed in time: a person checks, it never just lapses.
      if (paidSignal(a)) {
        await review(deps, t.companyId, a.id, { reason: 'paid but not confirmed in time' });
        return { status: 'needs_review', message: MPESA_MESSAGE.needs_review };
      }
      await markAttempt(deps, t.companyId, a.id, 'expired', { reason: 'no answer' });
      return { status: 'expired', message: MPESA_MESSAGE.expired };
    }
  }
  if (a.status === 'pending' && paidSignal(a)) return { status: 'pending', message: MPESA_MESSAGE.confirming };
  return { status: a.status, message: MPESA_MESSAGE[a.status] ?? MPESA_MESSAGE.pending };
}

/** M-Pesa has said, by callback or status query, that this prompt was paid. */
const paidSignal = (a: AttemptRow) => a.detail.callbackResult === '0' || a.detail.queryResult === '0';

const MPESA_MESSAGE: Record<string, string> = {
  pending: 'Check your phone and enter your M-Pesa PIN.',
  confirming: 'M-Pesa has the payment. Confirming it now.',
  succeeded: 'Paid. Thank you.',
  tested: 'Test payment received. Nothing was recorded.',
  failed: 'The payment didn’t go through. You can try again.',
  expired: 'The prompt timed out. You can send another.',
  needs_review: 'We received a payment and are checking it. You’ll get a receipt.',
};

/**
 * Confirm an M-Pesa attempt with Safaricom's status query, and settle it on ResultCode 0.
 * `slot` is the client's page asking: it claims query number `slot` so two tabs can't both spend
 * it (null back means another request got there first). The callback asks without a slot.
 */
async function queryMpesa(deps: Deps, companyId: string, attemptId: string, slot?: number): Promise<string | null> {
  const ctx = await inCompany(deps, companyId, async (sql) => {
    const { rows } = slot === undefined
      ? await sql.query<AttemptRow>(`update payment_attempts set last_query_at = $2::timestamptz where id = $1::uuid returning ${ATTEMPT}`, [attemptId, deps.now().toISOString()])
      : await sql.query<AttemptRow>(
        `update payment_attempts set queries = queries + 1, last_query_at = $3::timestamptz where id = $1::uuid and queries = $2::int returning ${ATTEMPT}`,
        [attemptId, slot, deps.now().toISOString()],
      );
    return { a: rows[0], keys: rows[0] ? mpesaKeys(deps, companyId, await settingsRow(sql)) : null };
  });
  const a = ctx.a;
  if (!a) return null;
  if (!ctx.keys || !a.checkout_id) return a.status;
  if (SETTLED.has(a.status)) return a.status;
  // A failed prompt is asked about again only when M-Pesa's own callback said it was paid after all.
  const callbackPaid = a.detail.callbackResult === '0';
  if (a.status === 'failed' && !callbackPaid) return a.status;
  const env = ctx.keys.live ? 'production' : 'sandbox';
  let result;
  try {
    const bearer = await deps.providers.mpesa.token(env, ctx.keys.key, ctx.keys.secret);
    result = await deps.providers.mpesa.stkQuery(env, bearer, { shortcode: ctx.keys.shortcode, passkey: ctx.keys.passkey, checkoutId: a.checkout_id, timestamp: kenyaStamp(deps.now()) });
  } catch {
    return a.status;
  }
  if (result.resultCode === null) return a.status;
  if (result.resultCode !== '0') {
    const detail = { resultCode: result.resultCode, resultDesc: result.resultDesc.slice(0, 200) };
    if (callbackPaid) {
      // The callback said paid and the query says not: a person compares with the M-Pesa statement.
      await review(deps, companyId, a.id, { reason: 'callback and status query disagree', ...detail });
      return 'needs_review';
    }
    if (MPESA_FINAL_CODES.has(result.resultCode)) {
      await markAttempt(deps, companyId, a.id, 'failed', detail);
      return 'failed';
    }
    // Not an answer yet (for example 4999, still processing): keep waiting.
    await noteAttempt(deps, companyId, a.id, { lastResultCode: result.resultCode });
    return a.status;
  }
  // Paid. The amount is the one we asked for; the M-Pesa code comes from the callback.
  const callbackAmount = typeof a.detail.callbackAmount === 'number' ? a.detail.callbackAmount : null;
  if (callbackAmount !== null && callbackAmount * 100 !== Number(a.amount_minor)) {
    await review(deps, companyId, a.id, { reason: 'amount differs', callbackAmount, expected: Number(a.amount_minor) / 100 });
    return 'needs_review';
  }
  if (a.mode === 'test') {
    await markAttempt(deps, companyId, a.id, 'tested', { queryResult: '0' });
    return 'tested';
  }
  if (!a.provider_reference && deps.now().getTime() - Date.parse(a.created_at) < RECEIPT_WAIT_MS) {
    await noteAttempt(deps, companyId, a.id, { queryResult: '0' });
    return 'confirming';
  }
  return settle(deps, companyId, a.id, {
    channel: 'mpesa',
    amount: Number(a.amount_minor),
    // Without a callback after two minutes, the checkout id stands in; the code replaces it if the callback comes later.
    reference: a.provider_reference ?? a.checkout_id,
    date: kenyaDate(deps.now()),
    detail: { checkoutId: a.checkout_id },
  });
}

async function noteAttempt(deps: Deps, companyId: string, attemptId: string, detail: Record<string, unknown>) {
  await inCompany(deps, companyId, (sql) => sql.query(
    `update payment_attempts set detail = detail || $2::jsonb, updated_at = now() where id = $1::uuid`, [attemptId, JSON.stringify(detail)],
  ));
}

/** Safaricom's callback for one prompt. Always answered "accepted", so Safaricom doesn't keep retrying. */
export async function mpesaCallback(deps: Deps, callbackToken: string, body: unknown) {
  if (!TOKEN.test(callbackToken)) return;
  const hit = await publicRun(deps, async (sql) => (await sql.query<{ company_id: string; attempt_id: string }>(
    `select company_id, attempt_id from payment_callback_attempt($1::bytea)`, [tokenHash(callbackToken)],
  )).rows[0]);
  if (!hit) return;
  const cb = (body as { Body?: { stkCallback?: Record<string, unknown> } })?.Body?.stkCallback;
  if (!cb || typeof cb.CheckoutRequestID !== 'string' || cb.CheckoutRequestID.length > 100) return;
  const checkoutId = cb.CheckoutRequestID;
  const items = ((cb.CallbackMetadata as { Item?: { Name: string; Value?: unknown }[] } | undefined)?.Item ?? []);
  const item = (n: string) => (Array.isArray(items) ? items.find((i) => i?.Name === n)?.Value : undefined);
  const receipt = typeof item('MpesaReceiptNumber') === 'string' ? String(item('MpesaReceiptNumber')).toUpperCase().slice(0, 30) : null;
  const amount = typeof item('Amount') === 'number' ? Number(item('Amount')) : null;
  const resultCode = String(cb.ResultCode ?? '').slice(0, 10);
  const resultDesc = String(cb.ResultDesc ?? '').slice(0, 200);
  // Kept as evidence, without the payer's phone number.
  const kept = { CheckoutRequestID: checkoutId, MerchantRequestID: String(cb.MerchantRequestID ?? '').slice(0, 100), ResultCode: resultCode, ResultDesc: resultDesc,
    Amount: amount, MpesaReceiptNumber: receipt, TransactionDate: item('TransactionDate') ?? null };

  const proceed = await inCompany(deps, hit.company_id, async (sql) => {
    const a = (await sql.query<AttemptRow>(`select ${ATTEMPT} from payment_attempts where id = $1::uuid for update`, [hit.attempt_id])).rows[0];
    const { rows: fresh } = await sql.query<{ id: string }>(
      `insert into payment_events (company_id, provider, event_key, body) values ($1::uuid, 'mpesa', $2, $3::jsonb)
       on conflict (company_id, provider, event_key) do nothing returning id`,
      [hit.company_id, `stk:${checkoutId}:${resultCode}`.slice(0, 200), JSON.stringify(kept)],
    );
    if (!fresh[0] || !a) return false;
    // The token in the address already ties this callback to the attempt. If the push reply was
    // lost (so no checkout id was kept), the callback's id is taken; otherwise they must match.
    if (a.checkout_id && a.checkout_id !== checkoutId) return false;
    if (resultCode === '0' && receipt && /^[A-Z0-9]{8,30}$/.test(receipt)) {
      await sql.query(
        `update payment_attempts set provider_reference = $2, checkout_id = coalesce(checkout_id, $3), detail = detail || $4::jsonb, updated_at = now() where id = $1::uuid`,
        [a.id, receipt, checkoutId, JSON.stringify({ callbackAmount: amount, callbackResult: '0' })],
      );
      // Already settled under the checkout id: the receipt stays as posted, and the attempt now
      // carries the M-Pesa code, so typing that code in by hand is caught as a duplicate.
      if (a.status === 'succeeded') {
        // The arrival gains the code too, so the same code from any source is caught as this payment.
        const { rows: ev } = await sql.query<{ arrival_id: string }>(`select arrival_id from arrival_evidence where attempt_id = $1::uuid limit 1`, [a.id]);
        // Typed already under another way of paying (as a bank reference, say), it stays with that payment
        // (0053 lets no code stand twice): the same money may be in the books twice, so a person is told.
        const typed = ev[0] ? await arrivalElsewhere(sql, hit.company_id, 'mpesa', cleanRef(receipt), ev[0].arrival_id) : null;
        if (ev[0] && typed) {
          await auditSystem(sql, null, 'payment.possible_duplicate', 'arrival', ev[0].arrival_id, { otherArrival: typed.arrivalId, attempt: a.id });
        } else if (ev[0] && cleanRef(receipt)) {
          const { rows: added } = await sql.query<{ id: string }>(
            `insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1::uuid, $2::uuid, 'mpesa', $3, 'mpesa_code')
             on conflict (company_id, scope, reference) where released_at is null do nothing returning id`,
            [hit.company_id, ev[0].arrival_id, cleanRef(receipt)],
          );
          if (added[0]) await addArrivalEvent(sql, ev[0].arrival_id, 'evidence_added', null, { kind: 'mpesa_code' });
          else {
            // Someone typed this code in by hand while the payment was recorded under its checkout id:
            // the same money may be in the books twice. Said plainly in the audit log for a person to check.
            const other = await arrivalByRef(sql, 'mpesa', cleanRef(receipt));
            if (other && other.arrivalId !== ev[0].arrival_id) {
              await auditSystem(sql, null, 'payment.possible_duplicate', 'arrival', ev[0].arrival_id, { otherArrival: other.arrivalId, attempt: a.id });
            }
          }
        }
        await auditSystem(sql, null, 'payment.mpesa_code_received', 'payment_attempt', a.id, { checkoutId, code: receipt });
        return false;
      }
      // A person is deciding this payment, or has: the code goes on it, and Safaricom is asked again
      // (inbox.ts, lateWord). After this transaction, which holds the attempt's row.
      if (a.status === 'needs_review' || a.status === 'resolved' || a.status === 'dismissed') {
        deps.later(() => lateWord(deps, hit.company_id, a.id, receipt, () => askSafaricom(deps, hit.company_id, a.checkout_id ?? checkoutId)));
        return false;
      }
      return true;
    }
    if (resultCode !== '0') {
      await sql.query(
        `update payment_attempts set status = 'failed', checkout_id = coalesce(checkout_id, $3), detail = detail || $2::jsonb, updated_at = now()
          where id = $1::uuid and status in ('created', 'pending')`,
        [a.id, JSON.stringify({ resultCode, resultDesc }), checkoutId],
      );
    }
    return false;
  });
  // A callback is only a hint: confirm with Safaricom before anything is posted.
  if (proceed) deps.later(async () => void (await queryMpesa(deps, hit.company_id, hit.attempt_id)));
}

// --------------------------------------------------------------------- settle

/**
 * Post a confirmed online payment, once. What the invoice still owed is settled; anything beyond
 * (paid twice, or paid after a credit note or a bank transfer) is held as the client's credit.
 */
async function settle(
  deps: Deps,
  companyId: string,
  attemptId: string,
  p: { channel: 'paystack' | 'mpesa'; amount: number; reference: string; date: string; detail: Record<string, unknown>; retried?: boolean },
): Promise<string> {
  try {
    return await inCompany(deps, companyId, async (sql) => {
      await lockCompany(sql, companyId);
      const a = (await sql.query<AttemptRow>(`select ${ATTEMPT} from payment_attempts where id = $1::uuid for update`, [attemptId])).rows[0];
      if (!a) return 'unknown';
      if (SETTLED.has(a.status)) return a.status;
      // The same M-Pesa code or Paystack reference already in the books (typed in by hand): it's one payment, not two.
      const { rows: seen } = await sql.query<{ n: number }>(
        `select ((select count(*) from receipts where reference = $1 and reversed_at is null) + (select count(*) from client_credits c where c.reference = $1 and credit_is_live(c.id)))::int as n`,
        [p.reference.toUpperCase()],
      );
      if (seen[0]!.n > 0) throw Object.assign(new Error('already recorded'), { code: '23505' });
      // The arrival's own check, across everything that reported it: an M-Pesa code is one payment
      // whether a person typed it, a prompt brought it or (later) a statement shows it.
      const account = await moneyAccountFor(sql, p.channel);
      const scope = refScope(account);
      const refs: { scope: string; reference: string; kind: RefKind }[] = p.channel === 'paystack'
        ? [{ scope, reference: cleanRef(p.reference), kind: 'axyon' }, { scope, reference: cleanRef(typeof p.detail.paystackId === 'string' ? p.detail.paystackId : ''), kind: 'provider_id' }]
        : [{ scope, reference: cleanRef(p.reference), kind: p.reference === a.provider_reference ? 'mpesa_code' : 'checkout_id' }];
      for (const r of refs) {
        if (await arrivalByRef(sql, r.scope, r.reference)) throw Object.assign(new Error('already recorded'), { code: '23505' });
      }
      const inv = await invoiceState(sql, a.invoice_id, true);
      const owed = payable(inv) ? inv.outstanding : 0;
      const applied = Math.min(p.amount, owed);
      const excess = p.amount - applied;
      const invoice: Invoice = { id: inv.id, number: inv.number, date: ruleDate(inv.issueDate), client: inv.clientCode, lines: inv.lines, preparedBy: inv.createdBy };
      const match: ReceiptMatch = applied > 0 ? matchReceipt(applied, invoice, { outstanding: inv.outstanding }) : { kind: 'overpayment', withheldIncomeTax: 0, withheldVat: 0 };
      const actor: Actor = { userId: inv.ownerId, companyId, can: () => true, granted: [], isOwner: false, canBrand: false, holdsGoods: false, vatRegistered: false };
      const ledger = await ledgerFor(sql, companyId);
      const receiptId = deps.newId();
      // One arrival for the whole payment, on the day it was really paid (the entry may be dated
      // today when that day's books are locked). No person: the provider confirmed it to Axyon.
      const arrivalId = await createArrival(sql, deps, {
        companyId, moneyAccountId: account.id, amount: p.amount, arrivedOn: typeof p.detail.paidOn === 'string' ? p.detail.paidOn : p.date, origin: p.channel,
        clientId: inv.clientId, person: null, refs, evidence: { kind: 'provider', attemptId },
      });
      const entryId = await postEntry(sql, deps, ledger, actor, receiptEntry(
        { id: receiptId, date: p.date, channel: p.channel, amount: p.amount, excess, preparedBy: inv.ownerId, ...(account.standard ? {} : { cashAccount: account.ledgerAccount }) }, invoice, match));
      if (applied > 0) {
        await sql.query(
          `insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number, arrival_id)
           values ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, $6, $7::bigint, 0, 0, $8, $9::uuid, $10::uuid, $11, $12::uuid)`,
          [receiptId, companyId, inv.id, p.date, p.channel, p.reference.toUpperCase(), applied, match.kind, entryId, inv.ownerId, await nextNumber(sql, 'receipts', 'RCT', p.date), arrivalId],
        );
        await allocate(sql, companyId, arrivalId, { kind: 'invoice', receiptId, amount: applied, entryId });
        const remaining = inv.outstanding - applied;
        await sql.query(`update invoices set status = $2 where id = $1::uuid`, [inv.id, remaining <= 0 ? 'paid' : 'part_paid']);
        await addEvent(sql, null, 'invoice', inv.id, remaining <= 0 ? 'paid' : 'part_paid', { detail: { amount: applied, channel: p.channel, reference: p.reference.toUpperCase(), via: 'online' } });
      }
      if (excess > 0) {
        const { rows: credit } = await sql.query<{ id: string }>(
          `insert into client_credits (company_id, client_id, invoice_id, channel, reference, amount_minor, journal_entry_id, arrival_id)
           values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::bigint, $7::uuid, $8::uuid) returning id`,
          [companyId, inv.clientId, inv.id, p.channel, `${p.reference.toUpperCase()}`, excess, entryId, arrivalId],
        );
        await allocate(sql, companyId, arrivalId, { kind: 'client_credit', creditId: credit[0]!.id, amount: excess, entryId });
      }
      await addArrivalEvent(sql, arrivalId, 'confirmed', null, { invoice: inv.number, channel: p.channel, amount: p.amount, applied, excess, via: 'online' });
      await sql.query(
        `update payment_attempts set status = 'succeeded', receipt_id = $2::uuid, provider_reference = coalesce(provider_reference, $3), detail = detail || $4::jsonb, updated_at = now()
          where id = $1::uuid`,
        [attemptId, applied > 0 ? receiptId : null, p.reference, JSON.stringify({ ...p.detail, applied, excess })],
      );
      // What Paystack said, its fee above all, kept once where nobody can change it (0046).
      if (p.channel === 'paystack') await keepPaystackFigures(sql, companyId, attemptId, p.amount, p.detail);
      await auditSystem(sql, null, 'payment.online_received', 'invoice', inv.id, { invoice: inv.number, channel: p.channel, amount: p.amount, applied, excess, reference: p.reference, arrival: arrivalId });
      return 'succeeded';
    });
  } catch (err) {
    // The same M-Pesa code or Paystack reference already recorded by hand: don't count it twice.
    if (pgCode(err) === '23505') {
      await review(deps, companyId, attemptId, { reason: 'already recorded', reference: p.reference });
      return 'needs_review';
    }
    // Paid on a day the books are now locked for: received today instead, in the open period.
    if (pgCode(err) === 'PERIOD_LOCKED' && !p.retried) {
      return settle(deps, companyId, attemptId, { ...p, date: kenyaDate(deps.now()), detail: { ...p.detail, paidOn: p.date }, retried: true });
    }
    // Anything else: the money has arrived, so it must not sit unseen. A person picks it up.
    await review(deps, companyId, attemptId, { reason: 'could not be posted', error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' });
    return 'needs_review';
  }
}

async function keepPaystackFigures(sql: Sql, companyId: string, attemptId: string, amount: number, detail: Record<string, unknown>) {
  const fee = detail.fees;
  const id = detail.paystackId;
  await sql.query(
    `insert into paystack_figures (attempt_id, company_id, provider_id, amount_minor, fee_minor) values ($1::uuid, $2::uuid, $3, $4::bigint, $5::bigint)`,
    [attemptId, companyId, typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null, amount,
      typeof fee === 'number' && Number.isSafeInteger(fee) && fee >= 0 && fee <= amount ? fee : null]);
}

/** Online payments that need a person: amounts that didn't match, or a payment recorded twice. */
export async function paymentsToReview(sql: Sql, actor: Actor) {
  if (!actor.can('payments', 'view')) throw forbidden('You can’t see payments');
  const { rows } = await sql.query<{ id: string; provider: string; reference: string; code: string | null; amount: string; detail: Record<string, unknown>; updated_at: string; number: string; client: string; invoice_id: string }>(
    `select a.id, a.provider, a.reference, a.provider_reference as code, a.amount_minor::text as amount, a.detail, a.updated_at::text as updated_at, i.number, i.client, i.id as invoice_id
       from payment_attempts a join invoices i on i.id = a.invoice_id where a.status = 'needs_review' order by a.updated_at desc`,
  );
  // `code`: the M-Pesa code when Safaricom sent one; recording the payment by hand with it closes this.
  return rows.map((r) => ({ id: r.id, provider: r.provider, reference: r.reference, code: r.code, amount: Number(r.amount), detail: r.detail, at: r.updated_at, invoice: { id: r.invoice_id, number: r.number }, client: r.client }));
}

/**
 * Close an online payment held for review without recording it: the person checked the provider's
 * account and found nothing to record (security review of 10 Dec 2026, M1). To record it instead,
 * record the payment by hand with its code: that closes it too (invoicing.ts, recordReceipt).
 */
export async function dismissReview(sql: Sql, actor: Actor, attemptId: string, input: { reason?: unknown }) {
  assertCan(actor, 'payments', 'create');
  if (!isUuid(attemptId)) throw notFound('Payment to check');
  const reason = optionalText(input?.reason, 500, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('REASON_REQUIRED', 'Say why there is nothing to record, for example “not in our M-Pesa statement”.');
  const { rows } = await sql.query<{ id: string; status: string }>(`select id, status from payment_attempts where id = $1::uuid for update`, [attemptId]);
  if (!rows[0]) throw notFound('Payment to check');
  if (rows[0].status !== 'needs_review') throw conflict('NOT_WAITING', 'This payment has already been dealt with.');
  await sql.query(
    `update payment_attempts set status = 'dismissed', detail = detail || $2::jsonb, updated_at = now() where id = $1::uuid`,
    [attemptId, JSON.stringify({ dismissed: reason, dismissedBy: actor.userId })],
  );
  await audit(sql, actor, 'payment.review_dismissed', 'payment_attempt', attemptId, { reason });
  return { ok: true };
}

// ---------------------------------------------------------------------- sweep

/** Most attempts one sweep looks at, in all and for any one company, so no company starves the rest. */
export const SWEEP_LIMIT = 100;
export const SWEEP_PER_COMPANY = 20;

/**
 * Ask the provider about one open attempt, as the client's own page would have: the worker's unit of
 * work. A Paystack payment whose webhook was lost is confirmed with Paystack and settled, or expires
 * once it is a day old and Paystack says it was never paid. An M-Pesa prompt whose callback was lost
 * is confirmed with Safaricom's status query and settled; past its window with no answer it expires,
 * unless M-Pesa had said it was paid, in which case a person checks. Answers the status before and after.
 */
export async function sweepAttempt(deps: Deps, companyId: string, attemptId: string): Promise<{ before: string; after: string }> {
  const read = () => inCompany(deps, companyId, async (sql) => (await sql.query<AttemptRow>(`select ${ATTEMPT} from payment_attempts where id = $1::uuid`, [attemptId])).rows[0]);
  const a = await read();
  if (!a) return { before: 'unknown', after: 'unknown' };
  if (a.provider === 'paystack') {
    await confirmPaystack(deps, companyId, a.id);
  } else {
    await queryMpesa(deps, companyId, a.id);
    const now = await read();
    if (now && (now.status === 'pending' || now.status === 'created') && deps.now().getTime() - Date.parse(now.created_at) > MPESA_TTL_MS) {
      // M-Pesa said it was paid but it couldn't be confirmed: a person checks, it never just lapses.
      if (paidSignal(now)) await review(deps, companyId, a.id, { reason: 'paid but not confirmed in time' });
      else await markAttempt(deps, companyId, a.id, 'expired', { reason: 'no answer' });
    }
  }
  const after = (await read())?.status ?? 'unknown';
  await inCompany(deps, companyId, async (sql) => {
    if (after !== a.status) {
      // What the sweep changed, in the company's own audit log. Ids and statuses only.
      await auditSystem(sql, null, 'payment.swept', 'payment_attempt', a.id, { provider: a.provider, from: a.status, to: after });
    } else {
      // Touched, so the attempts least recently looked at come first next time.
      await sql.query(`update payment_attempts set detail = detail || $2::jsonb, updated_at = now() where id = $1::uuid and status <> 'succeeded'`, [a.id, JSON.stringify({ sweptAt: deps.now().toISOString() })]);
    }
  });
  return { before: a.status, after };
}

/** Which open attempts are due a check: asked as axyon_worker, answered with ids alone (migration 0027). */
async function duePaymentChecks(sql: Sql, deps: Deps, limits: { limit?: number; perCompany?: number } = {}): Promise<DueItem[]> {
  const { rows } = await sql.query<{ company_id: string; attempt_id: string }>(
    `select company_id, attempt_id from due_payment_checks($1::timestamptz, $2::int, $3::int)`,
    [deps.now().toISOString(), limits.limit ?? SWEEP_LIMIT, limits.perCompany ?? SWEEP_PER_COMPANY],
  );
  return rows.map((r) => ({ companyId: r.company_id, item: r.attempt_id }));
}

/**
 * One company's due attempts, one after another. One attempt failing (a broken key, say) never stops
 * the next. Once the run's time budget is spent (worker.ts) the rest are left for the next run.
 */
async function sweepCompany(deps: Deps, companyId: string, attemptIds: string[], budget?: RunBudget): Promise<{ changed: number; errors: number }> {
  let changed = 0;
  let errors = 0;
  for (const id of attemptIds) {
    if (budget?.expired()) break;
    try {
      const r = await sweepAttempt(deps, companyId, id);
      if (r.after !== r.before) changed += 1;
    } catch {
      errors += 1;
    }
  }
  return { changed, errors };
}

/**
 * The sweep of open payments (design 7.2, P1), every 5 minutes: every open attempt that is due a
 * check, across companies. Which are due is the one question asked across companies, as axyon_worker,
 * and its answer is ids alone; each company's attempts are then handled inside that company. A run
 * may hold the job for 4 minutes (it asks each provider about at most 100 payments).
 * While online payments are switched off on this deployment, nothing is asked of any provider
 * (online-payments.ts): the run is recorded as skipped.
 */
export const paymentSweepJob: JobSpec & { leaseSeconds: number } = {
  name: 'payments.sweep',
  everySeconds: 300,
  leaseSeconds: 240,
  off: (deps) => !deps.onlinePayments,
  due: (sql, deps) => duePaymentChecks(sql, deps),
  handle: (deps, companyId, items, _inCompany, budget) => sweepCompany(deps, companyId, items, budget),
};

/** One pass of the sweep, without the worker's claim, with its limits open to the caller (tests set them). */
export const sweepOpenPayments = (deps: Deps, limits: { limit?: number; perCompany?: number } = {}): Promise<JobResult> =>
  runJobBody(deps, { ...paymentSweepJob, due: (sql, d) => duePaymentChecks(sql, d, limits) });
