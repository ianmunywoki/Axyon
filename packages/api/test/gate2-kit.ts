import { createHmac, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { PaystackKeyRefused, PaystackSaidNo, type PaymentProviders, type PaystackDispute, type PaystackSettled, type PaystackSettlement, type PaystackTransaction } from '../src/payments/providers.js';
import { connectPretendPaystack } from '../src/sample/online.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { registerForVat } from './vat-kit.js';

/**
 * What the Gate 2 foundation tests share (arrivals.test.ts, worker.test.ts): an app on the embedded
 * database with every migration, online payments on, a clock the test moves, and fake Paystack and
 * Safaricom that answer what the test tells them to. No network.
 */
const FAST = { N: 2 ** 10, r: 8, p: 1 };
export const SK = 'sk_live_abcdefghijklmnop1234'; // gitleaks:allow (made-up key)
export const WH = 'whsec_madeupsigningsecret01'; // gitleaks:allow (made-up secret)

export interface Kit {
  pg: PGlite;
  app: FastifyInstance;
  deps: Deps;
  clock: { ms: number };
  fake: {
    paystack: Map<string, PaystackTransaction>;
    /** What Paystack lists as paid, and what checkouts were asked for; the keys it refuses; and starts it refuses or leaves without an answer. */
    listed: (PaystackTransaction | null)[];
    started: { secret: string; reference: string; amount: number; metadata: Record<string, string> }[];
    refused: Set<string>;
    startsFail: 'no' | 'silent' | null;
    /** Throw from Paystack's verify (the provider is down), for references that start with this. */
    paystackDown: string | null;
    stk: { phone: string; amount: number; callbackUrl: string; checkoutId: string }[];
    query: string | null;
    asked: string[];
    /** Paystack's payouts, newest first as it lists them, the payments inside each, and its disputes. */
    payouts: PaystackSettlement[];
    inside: Map<string, PaystackSettled[]>;
    disputes: PaystackDispute[];
    /** Page size of every list (the real one is 100). */
    perPage: number;
    /** Paystack answers nothing about payouts or disputes. */
    payoutsDown: boolean;
  };
  flush: () => Promise<void>;
  close: () => Promise<void>;
}

let ipCounter = 0;
export class Client {
  cookie?: string;
  ip = `10.27.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  constructor(private app: FastifyInstance) {}
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await this.app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: (isJson && res.body ? res.json() : undefined) as any };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

/**
 * `ordinaryOwner`: run the migrations as production does, as axyon_owner, a role that is no
 * superuser. The SECURITY DEFINER functions then run under row-level security like anyone else, so a
 * policy they lack shows up here and not first in production.
 */
export async function makeKit(startMs: number, overrides: Partial<Deps> = {}, opts: { ordinaryOwner?: boolean } = {}): Promise<Kit> {
  const pg = new PGlite();
  if (opts.ordinaryOwner) {
    await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                   create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner; set role axyon_owner;`);
  }
  for (const m of migrations()) await pg.exec(m.sql);
  await pg.exec('reset role');
  const clock = { ms: startMs };
  const jobs: (() => Promise<void>)[] = [];
  const fake: Kit['fake'] = { paystack: new Map(), listed: [], started: [], refused: new Set(), startsFail: null, paystackDown: null, stk: [], query: '0', asked: [], payouts: [], inside: new Map(), disputes: [], perPage: 100, payoutsDown: false };
  const paged = <T>(what: string, all: T[], page: number) => {
    fake.asked.push(`${what}#${page}`);
    if (fake.payoutsDown) throw new Error('Paystack is not answering');
    return { items: all.slice((page - 1) * fake.perPage, page * fake.perPage), pages: Math.max(1, Math.ceil(all.length / fake.perPage)) };
  };
  let checkoutN = 0;
  const providers: PaymentProviders = {
    paystack: {
      async initialize(secret, init) {
        fake.started.push({ secret, reference: init.reference, amount: init.amount, metadata: init.metadata });
        if (fake.refused.has(secret)) throw new PaystackKeyRefused();
        if (fake.startsFail === 'no') throw new PaystackSaidNo('Paystack: no');
        if (fake.startsFail === 'silent') throw new Error('The operation was aborted due to timeout');
        return { authorizationUrl: `https://checkout.paystack.com/${init.reference}`, accessCode: 'x', reference: init.reference };
      },
      async verify(secret, reference) {
        fake.asked.push(`paystack:${reference}`);
        if (fake.paystackDown !== null && reference.startsWith(fake.paystackDown)) throw new Error('Paystack is not answering');
        if (fake.refused.has(secret)) throw new PaystackKeyRefused();
        return fake.paystack.get(reference) ?? null;
      },
      async transaction(secret, id) {
        fake.asked.push(`number:${id}`);
        if (fake.paystackDown !== null) throw new Error('Paystack is not answering');
        if (fake.refused.has(secret)) throw new PaystackKeyRefused();
        return [...fake.paystack.values()].find((t) => String(t.id) === id) ?? null;
      },
      async transactions(_secret, from, page) { return paged(`payments:${from}`, fake.listed, page); },
      async settlements(_secret, from, page) { return paged(`payouts:${from}`, fake.payouts, page); },
      async settlementCharges(_secret, id, page) { return paged(`inside:${id}`, fake.inside.get(id) ?? [], page); },
      async disputes(_secret, from, page) { return paged(`disputes:${from}`, fake.disputes, page); },
      async dispute(_secret, id) { return paged(`dispute:${id}`, fake.disputes.filter((d) => d.id === id), 1).items[0] ?? null; },
    },
    mpesa: {
      async token() { return 'bearer'; },
      async stkPush(_env, _token, push) {
        const checkoutId = `ws_CO_27${String(++checkoutN).padStart(6, '0')}`;
        fake.stk.push({ phone: push.phone, amount: push.amount, callbackUrl: push.callbackUrl, checkoutId });
        return { checkoutId, merchantRequestId: 'm', accepted: true, message: 'ok' };
      },
      async stkQuery(_env, _token, q) {
        fake.asked.push(`mpesa:${q.checkoutId}`);
        return { resultCode: fake.query, resultDesc: fake.query === '0' ? 'The service request is processed successfully.' : 'Request cancelled by user' };
      },
    },
  } as PaymentProviders;
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), {
    now: () => new Date(clock.ms), passwordParams: FAST, providers, publicUrl: 'https://axyon.example.test',
    onlinePayments: true, mpesaPrompt: true, later: (job) => { jobs.push(job); },
    // Tests move the clock by days; the people in them stay signed in.
    session: { maxAgeMs: 400 * 86_400_000, idleMs: 400 * 86_400_000, secureCookie: true },
    ...overrides,
  });
  const app = buildApp(deps);
  await app.ready();
  return {
    pg, app, deps, clock, fake,
    flush: async () => { while (jobs.length) await jobs.shift()!(); },
    close: async () => { await app.close(); await pg.close(); },
  };
}

export async function onboard(kit: Kit, email: string, companyName: string) {
  const c = new Client(kit.app);
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(kit.pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, kit.clock.ms) });
  const companyId = signup.body.companyId as string;
  return { c, companyId, userId: signup.body.userId as string, base: `/v1/companies/${companyId}`, totpSecret: setup.body.secret as string };
}

/**
 * Paystack taking money for this company, as the database's administrator: for tests about what happens to money
 * once it comes. The way there (keys, codes, the list) is online-live.test.ts's. `mpesa`: Safaricom's prompt too.
 */
export async function takesMoney(kit: Kit, o: { companyId: string; userId: string }, opts: { secret?: string; mpesa?: boolean } = {}) {
  return connectPretendPaystack(kit.pg as unknown as Parameters<typeof connectPretendPaystack>[0], kit.deps, o.companyId, o.userId, { secret: opts.secret ?? `${SK}${o.companyId.slice(0, 8)}`, signing: WH, mpesa: opts.mpesa ?? true });
}

/** The owner's authenticator code, a fresh one each time: the clock moves on by one of the app's half minutes. */
export function code(kit: Kit, o: { totpSecret: string }): string {
  kit.clock.ms += 30_000;
  return totp(o.totpSecret, kit.clock.ms);
}

/** The headers Paystack signs a message with, now. The form is still to be proved (P11). */
export function signed(kit: Kit, raw: string, secret = WH, at = kit.clock.ms): Record<string, string> {
  const t = String(Math.floor(at / 1000));
  return { 'content-type': 'application/json', 'paystack-signature': `t=${t},v1=${createHmac('sha512', secret).update(`${t}.${raw}`).digest('hex')}` };
}
/** A message from Paystack to this company's address. */
export async function hook(kit: Kit, companyId: string, body: unknown, headers?: Record<string, string>) {
  const { rows } = await kit.pg.query<{ h: string }>(`select hook_id as h from payment_settings where company_id = $1`, [companyId]);
  const raw = JSON.stringify(body);
  const res = await kit.app.inject({ method: 'POST', url: `/v1/webhooks/paystack/${rows[0]!.h}`, payload: raw, headers: headers ?? signed(kit, raw), remoteAddress: '10.99.0.1' });
  return res.statusCode;
}

export async function member(kit: Kit, companyId: string, email: string, role: string) {
  const { rows } = await kit.pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await kit.pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await kit.pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client(kit.app);
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, kit.clock.ms) });
  return { c, id };
}

/** Run SQL as the app's own database role inside one company, as one person or (userId null) as system work. */
export async function asApp<T>(kit: Kit, companyId: string, userId: string | null, fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
  return kit.pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId ?? '']);
    return fn((sql, params) => tx.query(sql, params) as never);
  });
}

/** The database's refusal, as { code, message }, or null if it let the statement through. */
export async function refusal(run: () => Promise<unknown>): Promise<{ code: string | undefined; message: string } | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as Error).message };
  }
}

export const line = (description: string, rate: number) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010' });
export const stkCallback = (checkoutId: string, code: number, amount: number, receipt?: string) => ({
  Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: checkoutId, ResultCode: code, ResultDesc: 'x',
    ...(receipt ? { CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: receipt }] } } : {}) } },
});
