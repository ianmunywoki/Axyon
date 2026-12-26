import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { PaystackKeyRefused } from '../payments/providers.js';
import { newToken } from '../security/crypto.js';
import { giveStepUp, type RequestMeta, type Session, type StepUpPurpose } from './auth.js';
import { audit, lockCompany } from './books.js';
import { moneyAccountFor } from './money-accounts.js';
import { notify } from './notices.js';
import type { Actor } from './permissions.js';
import { isUuid } from './validate.js';

// The company's Paystack keys, and the switch (part G2-03; migration 0081).
//
//   * Keys are rows of their own, sealed and bound to their row. A payment is asked about with the key it was
//     started with, so replacing a key never loses one. A replaced key is kept until its work is done.
//   * Four states: off; test (one invoice, seen by the owner alone, nothing recorded); live on trial (real money,
//     on invoices the owner names); open to every client. New keys, another payout account, live and open each
//     take the owner's authenticator code, given with the change and good for that change only. Off takes none.
//   * Changing the live keys ends live. A key put in on one server is never used on another: a copy of the
//     database calls nobody.
// The database holds all of it again (guard_payment_key, guard_payment_switch, guard_live_step).

const PK = /^pk_(test|live)_[A-Za-z0-9]{10,100}$/;
const SK = /^sk_(test|live)_[A-Za-z0-9]{10,100}$/;
const WHSEC = /^whsec_[A-Za-z0-9_-]{10,200}$/;
const TEST_MESSAGE_DAYS = 7;
export const TRIAL_INVOICES = 20;

export type PaymentMode = 'test' | 'live';
export interface PaymentKey {
  id: string;
  mode: PaymentMode;
  secret: string;
  signing: string | null;
  retired: boolean;
  refusedAt: string | null;
  addedAt: string;
  listedThrough: string | null;
}
interface KeyRow { id: string; mode: PaymentMode; secret_sealed: string; signing_sealed: string | null; retired: boolean; refused_at: string | null; added_at: string; listed_through: string | null }

export const keyContext = (companyId: string, keyId: string, what: 'secret' | 'signing') => `payments:${companyId}:key:${keyId}:${what}`;
export const keyMark = (deps: Deps, value: string): Buffer => deps.box.mac('payment_key', value);
const digestOf = (words: string): Buffer => createHash('sha256').update(words).digest();
const inside = <T>(deps: Deps, companyId: string, fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);

/**
 * This company's keys that can still be asked with, opened: the present ones first. A key put in on a server
 * with another address is left out, whoever asks (a restored copy must never act on real money).
 */
export async function openKeys(sql: Sql, deps: Deps, companyId: string, where: { id?: string; mode?: PaymentMode; present?: boolean } = {}): Promise<PaymentKey[]> {
  const { rows } = await sql.query<KeyRow>(
    `select id, mode, secret_sealed, signing_sealed, retired_at is not null as retired, to_json(refused_at)#>>'{}' as refused_at, to_json(added_at)#>>'{}' as added_at, to_json(listed_through)#>>'{}' as listed_through
       from payment_keys where company_id = $1::uuid and secret_sealed is not null and address = $2
        and ($3::uuid is null or id = $3::uuid) and ($4::text is null or mode = $4) and ($5::boolean is null or (retired_at is null) = $5)
      order by retired_at is not null, retired_at desc, added_at desc, id`,
    [companyId, deps.publicUrl, where.id ?? null, where.mode ?? null, where.present ?? null]);
  return rows.map((r) => ({
    id: r.id, mode: r.mode, retired: r.retired, refusedAt: r.refused_at, addedAt: r.added_at, listedThrough: r.listed_through,
    secret: deps.box.open(r.secret_sealed, keyContext(companyId, r.id, 'secret')),
    signing: r.signing_sealed ? deps.box.open(r.signing_sealed, keyContext(companyId, r.id, 'signing')) : null,
  }));
}

/** Ask Paystack something with one key, and keep whether Paystack takes it: a refused key stops new checkouts for this company. */
export async function askWith<T>(deps: Deps, companyId: string, key: PaymentKey, ask: (secret: string) => Promise<T>): Promise<T> {
  const note = (refused: boolean) => inside(deps, companyId, (sql) => sql.query(`update payment_keys set refused_at = $2::timestamptz where id = $1::uuid`, [key.id, refused ? deps.now().toISOString() : null]));
  try {
    const answer = await ask(key.secret);
    if (key.refusedAt) await note(false);
    return answer;
  } catch (err) {
    if (err instanceof PaystackKeyRefused && !key.refusedAt) await note(true);
    throw err;
  }
}

// ------------------------------------------------------------------ the owner's page

interface SwitchRow {
  hook_id: string; paystack_on: boolean; live_since: string | null; open_since: string | null; live_key: string | null; test_invoice_id: string | null;
  trial_invoice_ids: string[]; payout: string | null;
}
export async function switchRow(sql: Sql): Promise<SwitchRow | null> {
  const { rows } = await sql.query<SwitchRow>(
    `select hook_id, paystack_on, to_json(paystack_live_since)#>>'{}' as live_since, to_json(paystack_open_since)#>>'{}' as open_since, paystack_live_key as live_key, test_invoice_id,
            trial_invoice_ids::text[] as trial_invoice_ids, paystack_payout_account as payout
       from payment_settings where company_id = app_company_id()`);
  return rows[0] ?? null;
}
export type SwitchState = 'off' | 'test' | 'trial' | 'open';
export const stateOf = (s: SwitchRow | null): SwitchState => (!s?.paystack_on ? 'off' : !s.live_since ? 'test' : s.open_since ? 'open' : 'trial');

export interface CheckLine { key: string; ok: boolean; words: string }

/** The list before going live, each line looked at now. Every one must hold. */
async function goLiveList(sql: Sql, deps: Deps, s: SwitchRow | null): Promise<CheckLine[]> {
  const now = deps.now().toISOString();
  const { rows } = await sql.query<{ live: boolean; signing: boolean; refused: boolean; here: boolean; message: boolean; tested: boolean; asked: boolean; account: boolean }>(
    `select coalesce(bool_or(k.mode = 'live'), false) as live, coalesce(bool_or(k.mode = 'live' and k.signing_sealed is not null), false) as signing,
            coalesce(bool_or(k.mode = 'live' and k.refused_at is not null), false) as refused, coalesce(bool_and(k.address = $1), false) as here,
            coalesce(bool_or(k.mode = 'test' and k.message_at > $2::timestamptz - make_interval(days => $3::int)), false) as message,
            exists (select 1 from payment_attempts a where a.company_id = app_company_id() and a.status = 'tested' and a.updated_at > now() - make_interval(days => $3::int)) as tested,
            exists (select 1 from settlement_syncs y where y.company_id = app_company_id() and y.answered_at > $2::timestamptz - interval '3 hours') as asked,
            exists (select 1 from money_accounts m where m.id = $4::uuid and m.company_id = app_company_id() and m.archived_at is null) as account
       from payment_keys k where k.company_id = app_company_id() and k.retired_at is null`, [deps.publicUrl, now, TEST_MESSAGE_DAYS, s?.payout ?? null]);
  const r = rows[0]!;
  return [
    { key: 'server', ok: deps.onlinePayments, words: 'This Axyon allows online payments' },
    { key: 'address', ok: deps.publicUrl.startsWith('https://') && r.here, words: 'Paystack can reach Axyon at a secure address' },
    { key: 'test_payment', ok: r.tested, words: 'A test payment worked, and nothing was recorded' },
    { key: 'test_message', ok: r.message, words: 'Paystack’s test message reached Axyon, signed' },
    { key: 'live_keys', ok: r.live && !r.refused, words: 'Your live key is in, and Paystack accepts it' },
    { key: 'signing', ok: r.signing, words: 'The live webhook signing secret is in' },
    { key: 'payout_account', ok: r.account, words: 'You chose the account Paystack pays into' },
    { key: 'answers', ok: r.asked, words: 'Paystack answered Axyon with your live key in the last 3 hours' },
  ];
}

export async function paystackSettings(sql: Sql, deps: Deps) {
  const s = await switchRow(sql);
  const { rows: keys } = await sql.query<{ mode: PaymentMode; last4: string; signing: boolean; added_at: string; message_at: string | null; refused: boolean; elsewhere: boolean }>(
    `select mode, last4, signing_sealed is not null as signing, to_json(added_at)#>>'{}' as added_at, to_json(message_at)#>>'{}' as message_at, refused_at is not null as refused, address <> $1 as elsewhere
       from payment_keys where company_id = app_company_id() and retired_at is null`, [deps.publicUrl]);
  const key = (mode: PaymentMode) => {
    const k = keys.find((x) => x.mode === mode);
    return k ? { last4: k.last4, hasSigningSecret: k.signing, addedAt: k.added_at, messageAt: k.message_at, refused: k.refused, elsewhere: k.elsewhere } : null;
  };
  const { rows: accounts } = await sql.query<{ id: string; name: string }>(`select id, name from money_accounts where kind in ('bank', 'mpesa') and currency = 'KES' and archived_at is null order by ledger_account`);
  const { rows: named } = await sql.query<{ id: string; number: string; client: string }>(`select id, number, client from invoices where id = any ($1::uuid[]) order by number`, [[...(s?.trial_invoice_ids ?? []), ...(s?.test_invoice_id ? [s.test_invoice_id] : [])]]);
  const state = deps.onlinePayments ? stateOf(s) : 'off';
  return {
    enabled: state !== 'off', live: state === 'trial' || state === 'open', state,
    liveSince: s?.live_since ?? null, openSince: s?.open_since ?? null,
    keys: { test: key('test'), live: key('live') },
    webhookUrl: s ? `${deps.publicUrl}/v1/webhooks/paystack/${s.hook_id}` : null,
    payoutAccountId: accounts.some((a) => a.id === s?.payout) ? s!.payout : null, payoutAccounts: accounts,
    testInvoice: named.find((i) => i.id === s?.test_invoice_id) ?? null,
    trialInvoices: named.filter((i) => s?.trial_invoice_ids.includes(i.id)),
    list: await goLiveList(sql, deps, s),
  };
}

// ------------------------------------------------------------------ changing it

/** Whoever signed in, and how to run as them: a change that takes a code needs both (routes in app.ts). */
export interface OwnerRequest { session: Session; meta: RequestMeta; run: <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T> }

export function assertOwner(deps: Deps, actor: Actor) {
  if (!actor.isOwner) throw forbidden('Only the company owner can change how clients pay online');
  // Checked second, so someone who isn't the owner learns nothing about this deployment's settings.
  if (!deps.onlinePayments) throw conflict('ONLINE_PAYMENTS_OFF', 'Online payments are switched off for this Axyon. Nothing was saved.');
}
const needsCode = (code: unknown) => {
  if (typeof code !== 'string' || !/^[\d\s]{6,9}$/.test(code)) throw badRequest('CODE_REQUIRED', 'Enter the 6-digit code from your authenticator app. Nothing was saved.');
};
const step = (deps: Deps, req: OwnerRequest, companyId: string, purpose: StepUpPurpose, words: string, code: unknown) => giveStepUp(deps, req.session, { companyId, purpose, digest: digestOf(words) }, code, req.meta);

export async function ensureSettings(sql: Sql, actor: Actor) {
  await sql.query(`insert into payment_settings (company_id, hook_id, updated_by) values ($1::uuid, $2, $3::uuid) on conflict (company_id) do nothing`, [actor.companyId, newToken().slice(0, 32), actor.userId]);
}
const note = (sql: Sql, actor: Actor, what: { step: string; about?: string; stepUp?: string; list?: CheckLine[]; address?: string }) => sql.query(
  `insert into payment_live_steps (company_id, step, about, step_up_id, by_user, list, address) values ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6::jsonb, $7)`,
  [actor.companyId, what.step, what.about ?? null, what.stepUp ?? null, actor.userId, what.list ? JSON.stringify(what.list) : null, what.address ?? null]);

/** Everyone who can change settings hears of it: the person whose session was used is not the only one told. */
async function tellSettingsPeople(sql: Sql, kind: 'payment_keys_changed' | 'payments_live') {
  const { rows } = await sql.query<{ user_id: string }>(
    `select m.user_id from memberships m join users u on u.id = m.user_id where m.company_id = app_company_id() and m.status = 'active' and not u.is_agent
        and (m.user_id = (select owner_user_id from companies where id = m.company_id) or member_can(m.company_id, m.user_id, 'settings', 'edit')) order by m.user_id`);
  for (const r of rows) await notify(sql, { userId: r.user_id, kind });
}

const OFF_LIVE = `paystack_live_since = null, paystack_live_by = null, paystack_live_key = null, paystack_open_since = null, paystack_open_by = null`;

export interface KeysInput { secretKey?: unknown; publicKey?: unknown; signingSecret?: unknown; mode?: unknown; code?: unknown }

/**
 * Put keys in: a secret key with its signing secret, or a new signing secret for the key that is there. With the
 * owner's code. The keys of that mode that were there are retired; live keys changed, the company is not live.
 */
export async function putPaystackKeys(deps: Deps, req: OwnerRequest, input: KeysInput) {
  const trimmed = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const secret = trimmed(input.secretKey);
  const signing = trimmed(input.signingSecret);
  const publicKey = trimmed(input.publicKey);
  const ready = await req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    if (secret && !SK.test(secret)) throw badRequest('INVALID_KEY', 'The secret key starts sk_test_ or sk_live_');
    if (publicKey && !PK.test(publicKey)) throw badRequest('INVALID_KEY', 'The public key starts pk_test_ or pk_live_');
    if (signing && !WHSEC.test(signing)) throw badRequest('INVALID_KEY', 'The webhook signing secret starts whsec_');
    if (!secret && !signing) throw badRequest('KEYS_REQUIRED', 'Enter the secret key, the signing secret, or both');
    const mode: PaymentMode = secret ? (secret.startsWith('sk_live_') ? 'live' : 'test') : input.mode === 'live' ? 'live' : 'test';
    if (publicKey && publicKey.startsWith('pk_live_') !== (mode === 'live')) throw badRequest('KEY_MODE_MISMATCH', 'Both keys must be test keys, or both live keys');
    const now = (await openKeys(sql, deps, actor.companyId, { mode, present: true }))[0];
    const use = secret ?? now?.secret;
    if (!use) throw badRequest('KEYS_REQUIRED', `Add your ${mode} secret key first`);
    // A new secret key may be another Paystack account's, so the old signing secret isn't carried over to it.
    const sign = signing ?? (now && now.secret === use ? now.signing : null);
    if (now && now.secret === use && (now.signing ?? null) === (sign ?? null)) throw conflict('SAME_KEYS', 'Those are the keys that are in already. Nothing was changed.');
    needsCode(input.code);
    return { companyId: actor.companyId, mode, secret: use, signing: sign };
  });
  const mark = keyMark(deps, ready.secret);
  const signingMark = ready.signing ? keyMark(deps, ready.signing) : null;
  const stepUp = await step(deps, req, ready.companyId, 'payment_keys', `keys:${mark.toString('hex')}:${signingMark ? signingMark.toString('hex') : 'none'}`, input.code);
  return req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    await lockCompany(sql, actor.companyId);
    await ensureSettings(sql, actor);
    const wasLive = ready.mode === 'live' && !!(await switchRow(sql))?.live_since;
    if (wasLive) await sql.query(`update payment_settings set ${OFF_LIVE}, updated_by = $1::uuid, updated_at = now()`, [actor.userId]);
    await sql.query(`update payment_keys set retired_at = now(), signing_sealed = null where company_id = $1::uuid and mode = $2 and retired_at is null`, [actor.companyId, ready.mode]);
    const id = deps.newId();
    try {
      await sql.query(
        `insert into payment_keys (id, company_id, mode, secret_sealed, signing_sealed, public_key, last4, key_mark, signing_mark, address, added_by)
         values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::bytea, $9::bytea, $10, $11::uuid)`,
        [id, actor.companyId, ready.mode, deps.box.seal(ready.secret, keyContext(actor.companyId, id, 'secret')), ready.signing ? deps.box.seal(ready.signing, keyContext(actor.companyId, id, 'signing')) : null,
          publicKey, ready.secret.slice(-4), mark, signingMark, deps.publicUrl, actor.userId]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('KEY_IN_USE', 'This key is already used in Axyon. Each company needs its own Paystack account. Nothing was saved.');
      throw err;
    }
    await note(sql, actor, { step: 'keys', about: id, stepUp });
    // Never the keys themselves.
    await audit(sql, actor, 'payments.paystack_keys_changed', 'payment_key', id, { mode: ready.mode, last4: ready.secret.slice(-4), signing: !!ready.signing, ...(wasLive ? { endedLive: true } : {}) });
    await tellSettingsPeople(sql, 'payment_keys_changed');
    return paystackSettings(sql, deps);
  });
}

/** On in test mode, back to test, or off: one press, no code. What was started still finishes. */
export async function setPaystack(sql: Sql, deps: Deps, actor: Actor, to: unknown) {
  assertOwner(deps, actor);
  if (to !== 'off' && to !== 'test') throw badRequest('INVALID_STATE', 'Choose off or test');
  await lockCompany(sql, actor.companyId);
  await ensureSettings(sql, actor);
  const was = await switchRow(sql);
  const { rows } = await sql.query<{ n: number }>(`select count(*)::int as n from payment_keys where company_id = app_company_id() and retired_at is null`);
  if (to === 'test' && !rows[0]!.n) throw badRequest('KEYS_REQUIRED', 'Add your keys before turning Paystack on');
  await sql.query(`update payment_settings set paystack_on = $1, ${OFF_LIVE}, updated_by = $2::uuid, updated_at = now()`, [to === 'test', actor.userId]);
  await note(sql, actor, { step: to === 'off' ? 'off' : was?.live_since ? 'test' : 'on' });
  await audit(sql, actor, 'payments.paystack_switched', 'payment_settings', actor.companyId, { from: stateOf(was), to });
  return paystackSettings(sql, deps);
}

/** Take real payments, on the invoices the owner names: every line of the list, and the owner's code. */
export async function goLive(deps: Deps, req: OwnerRequest, input: { code?: unknown }) {
  const ready = await req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    const s = await switchRow(sql);
    if (s?.live_since) throw conflict('LIVE_ALREADY', 'You already take live payments');
    const missing = (await goLiveList(sql, deps, s)).filter((l) => !l.ok);
    if (missing.length) throw conflict('NOT_READY', `Not yet. Still to do: ${missing.map((l) => l.words.charAt(0).toLowerCase() + l.words.slice(1)).join('; ')}.`);
    const key = (await openKeys(sql, deps, actor.companyId, { mode: 'live', present: true }))[0];
    if (!key) throw conflict('NOT_READY', 'Add your live keys first');
    needsCode(input.code);
    return { companyId: actor.companyId, keyId: key.id };
  });
  const stepUp = await step(deps, req, ready.companyId, 'go_live', `live:${ready.keyId}`, input.code);
  return req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    await lockCompany(sql, actor.companyId);
    const list = await goLiveList(sql, deps, await switchRow(sql));
    if (list.some((l) => !l.ok)) throw conflict('NOT_READY', 'Something on the list changed. Look at it again. Nothing was switched on.');
    await note(sql, actor, { step: 'live', about: ready.keyId, stepUp, list, address: deps.publicUrl });
    await sql.query(`update payment_settings set paystack_on = true, paystack_live_since = now(), paystack_live_by = $1::uuid, paystack_live_key = $2::uuid, updated_by = $1::uuid, updated_at = now()`, [actor.userId, ready.keyId]);
    await audit(sql, actor, 'payments.live', 'payment_key', ready.keyId, { list: list.map((l) => l.key) });
    await tellSettingsPeople(sql, 'payments_live');
    return paystackSettings(sql, deps);
  });
}

/** Offer it to every client. After a live payment of the owner's own, and with a second code. */
export async function openToClients(deps: Deps, req: OwnerRequest, input: { code?: unknown }) {
  const ready = await req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    const s = await switchRow(sql);
    if (!s?.live_since || !s.live_key) throw conflict('NOT_LIVE', 'Take live payments on an invoice of your own first');
    if (s.open_since) throw conflict('OPEN_ALREADY', 'Every client can already pay online');
    const { rows } = await sql.query<{ paid: boolean; told: boolean }>(
      `select exists (select 1 from payment_attempts a where a.company_id = k.company_id and a.key_id = k.id and a.status = 'succeeded') as paid, k.message_at is not null as told from payment_keys k where k.id = $1::uuid`, [s.live_key]);
    if (!rows[0]?.paid || !rows[0].told) {
      throw conflict('TRY_FIRST', rows[0]?.paid ? 'No live message from Paystack has reached Axyon yet. Check the live webhook address in Paystack.' : 'Pay one invoice of your own first, with real money, and see it recorded.');
    }
    needsCode(input.code);
    return { companyId: actor.companyId, keyId: s.live_key };
  });
  const stepUp = await step(deps, req, ready.companyId, 'open_to_clients', `open:${ready.keyId}`, input.code);
  return req.run(async (sql, actor) => {
    assertOwner(deps, actor);
    await lockCompany(sql, actor.companyId);
    await note(sql, actor, { step: 'open', about: ready.keyId, stepUp });
    await sql.query(`update payment_settings set paystack_open_since = now(), paystack_open_by = $1::uuid, updated_by = $1::uuid, updated_at = now()`, [actor.userId]);
    await audit(sql, actor, 'payments.opened_to_clients', 'payment_key', ready.keyId, {});
    await tellSettingsPeople(sql, 'payments_live');
    return paystackSettings(sql, deps);
  });
}

/** Which invoices are for trying: one for test payments, and those offered while live is on trial. By number or id. */
export async function nameInvoices(sql: Sql, deps: Deps, actor: Actor, input: { test?: unknown; trial?: unknown }) {
  assertOwner(deps, actor);
  await lockCompany(sql, actor.companyId);
  const find = async (v: unknown): Promise<string> => {
    const { rows } = await sql.query<{ id: string; client: string | null; currency: string }>(
      `select i.id, i.client_id as client, coalesce(to_jsonb(i)->>'currency', 'KES') as currency from invoices i where ${isUuid(v) ? 'i.id = $1::uuid' : 'upper(i.number) = upper($1)'}`, [String(v ?? '').trim().slice(0, 60)]);
    if (!rows[0]) throw notFound(`Invoice ${String(v).slice(0, 60)}`);
    if (!rows[0].client || rows[0].currency !== 'KES') throw badRequest('NOT_ONLINE', 'That invoice can’t be paid online: it needs a client record, and to be in shillings.');
    return rows[0].id;
  };
  const cur = await switchRow(sql);
  if (!cur) throw conflict('CONNECT_FIRST', 'Add your keys first');
  const test = input.test === undefined ? cur.test_invoice_id : input.test === null || input.test === '' ? null : await find(input.test);
  let trial = cur.trial_invoice_ids;
  if (input.trial !== undefined) {
    if (!Array.isArray(input.trial) || input.trial.length > TRIAL_INVOICES) throw badRequest('INVALID_INVOICES', `Name up to ${TRIAL_INVOICES} invoices`);
    trial = [];
    for (const v of input.trial) trial.push(await find(v));
  }
  await sql.query(`update payment_settings set test_invoice_id = $1::uuid, trial_invoice_ids = $2::uuid[], updated_by = $3::uuid, updated_at = now()`, [test, [...new Set(trial)], actor.userId]);
  await note(sql, actor, { step: 'invoices' });
  await audit(sql, actor, 'payments.invoices_named', 'payment_settings', actor.companyId, { test, trial });
  return paystackSettings(sql, deps);
}

/** Choose the bank or M-Pesa account Paystack pays into. With the owner's code; it moves no money, so live stays as it is. */
export async function choosePayoutAccount(deps: Deps, req: OwnerRequest, input: { moneyAccountId?: unknown; code?: unknown }) {
  const pick = async (sql: Sql, actor: Actor) => {
    assertOwner(deps, actor);
    if (typeof input.moneyAccountId !== 'string' || !isUuid(input.moneyAccountId)) throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
    const { rows } = await sql.query<{ kind: string }>(`select kind from money_accounts where id = $1::uuid`, [input.moneyAccountId]);
    if (rows[0]?.kind !== 'bank' && rows[0]?.kind !== 'mpesa') throw badRequest('INVALID_MONEY_ACCOUNT', 'Choose one of your bank or M-Pesa accounts.');
    return moneyAccountFor(sql, rows[0].kind, input.moneyAccountId);
  };
  const ready = await req.run(async (sql, actor) => {
    const account = await pick(sql, actor);
    if (!(await switchRow(sql))) throw conflict('CONNECT_FIRST', 'Connect Paystack first, then choose where it pays out.');
    needsCode(input.code);
    return { companyId: actor.companyId, id: account.id };
  });
  const stepUp = await step(deps, req, ready.companyId, 'payout_account', `payout:${ready.id}`, input.code);
  return req.run(async (sql, actor) => {
    await lockCompany(sql, actor.companyId);
    const account = await pick(sql, actor);
    await note(sql, actor, { step: 'payout_account', about: account.id, stepUp });
    await sql.query(`update payment_settings set paystack_payout_account = $1::uuid, updated_by = $2::uuid, updated_at = now() where company_id = app_company_id()`, [account.id, actor.userId]);
    await audit(sql, actor, 'payments.payout_account_chosen', 'money_account', account.id, { ledgerAccount: account.ledgerAccount });
    await tellSettingsPeople(sql, 'payment_keys_changed');
    return { id: account.id, name: account.name };
  });
}

// ------------------------------------------------------------------ Home

/** Each a line with a count: money clients paid that nobody owed, and, for the owner, Paystack not reaching Axyon or refusing it. */
export async function onlineAttention(sql: Sql, deps: Deps, actor: Actor): Promise<Record<string, unknown>[]> {
  if (!deps.onlinePayments || !actor.can('payments', 'view')) return [];
  const out: Record<string, unknown>[] = [];
  const now = deps.now().toISOString();
  const { rows } = await sql.query<{ extra: number; extra_amount: string; one: string | null; foreign_paid: number }>(
    `select x.n as extra, x.v as extra_amount, x.one, (select count(*)::int from paystack_charges c where c.arrival_id is null) as foreign_paid
       from (select count(*)::int as n, coalesce(sum(credit_left(c.id)), 0)::text as v, case when count(*) = 1 then min(c.invoice_id::text) end as one
               from client_credits c where c.created_by is null and c.channel = 'paystack' and c.created_at > now() - interval '30 days' and credit_left(c.id) > 0) x`);
  const r = rows[0]!;
  if (r.extra > 0) out.push({ kind: 'paid_beyond', tone: 'warning', count: r.extra, amount: Number(r.extra_amount), invoiceId: r.one });
  if (r.foreign_paid > 0) out.push({ kind: 'paystack_foreign', tone: 'warning', count: r.foreign_paid });
  if (!actor.isOwner) return out;
  const { rows: own } = await sql.query<{ refused: boolean; waiting: number; unheard: number; unanswered: number }>(
    `select exists (select 1 from payment_keys k where k.company_id = app_company_id() and k.retired_at is null and k.refused_at is not null) as refused,
            (select count(*)::int from payment_attempts a where a.provider = 'paystack' and a.status in ('pending', 'unsure')) as waiting,
            (select count(*)::int from payment_attempts a join payment_settings s on s.company_id = a.company_id and s.paystack_live_since is not null
              where a.provider = 'paystack' and a.mode = 'live' and a.status = 'succeeded' and a.created_at > $1::timestamptz - interval '7 days' and a.updated_at < now() - interval '10 minutes'
                and not exists (select 1 from payment_events e where e.company_id = a.company_id and e.provider = 'paystack' and e.kind = 'charge' and e.body->'data'->>'reference' = a.reference)) as unheard,
            (select count(*)::int from payment_events e where e.provider = 'paystack' and ((e.finished_at is null and e.tries >= 3) or (e.outcome = 'no answer' and e.received_at > now() - interval '14 days'))) as unanswered`, [now]);
  const o = own[0]!;
  if (o.refused) out.push({ kind: 'paystack_refused', tone: 'critical', count: o.waiting });
  if (o.unheard > 0) out.push({ kind: 'paystack_unheard', tone: 'warning', count: o.unheard });
  if (o.unanswered > 0) out.push({ kind: 'paystack_unanswered', tone: 'warning', count: o.unanswered });
  return out;
}
