import { randomBytes } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase, type Database } from '../src/db.js';
import { assertSettingsMatchDatabase } from '../src/deployment.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { NOT_A_TERMINAL, runProvision, terminalIo, type ProvisionIo } from '../src/provision-run.js';
import { SecretBox } from '../src/security/crypto.js';
import { totp } from '../src/security/totp.js';
import { PROVISION_LOCK, provisionCompany } from '../src/services/onboarding.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { canonicalEmail, ConfigError, describeTenancy, emailAllowed, emailDomain, OPEN_PLATFORM, tenancyFromEnv, type Tenancy } from '../src/tenancy.js';

// Who may hold an account on a deployment, and the private deployment that runs one company
// (RADD's own, free of charge, on its own address). Every rule is tested with its refusals, and the
// open platform is tested to behave as it did before these settings existed.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const DAY = 86_400;
let nowMs = Date.parse('2026-12-02T08:00:00Z');
const tick = (seconds: number) => (nowMs += seconds * 1000);

const PASSWORD = 'Nairobi rains in November';
const RADD_ONLY: Tenancy = { allowedEmailDomains: ['radd.co.ke'], ownerEmail: null };
const RADD_PRIVATE: Tenancy = { allowedEmailDomains: ['radd.co.ke'], ownerEmail: 'ian@radd.co.ke' };

/** One database can be served by several deployments' settings, as when a setting is changed and the API restarted. */
const box = new SecretBox(randomBytes(32));
const open: PGlite[] = [];
const apps: FastifyInstance[] = [];

async function freshDb(): Promise<PGlite> {
  const pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  open.push(pg);
  return pg;
}

async function serve(pg: PGlite, tenancy?: Tenancy): Promise<{ app: FastifyInstance; deps: Deps }> {
  const deps = defaultDeps(pgliteDatabase(pg), box, {
    now: () => new Date(nowMs),
    passwordParams: FAST,
    session: { maxAgeMs: 12 * 3_600_000, idleMs: 3_600_000, secureCookie: true },
    ...(tenancy ? { tenancy } : {}),
  });
  const app = buildApp(deps);
  await app.ready();
  apps.push(app);
  return { app, deps };
}

/** A client that keeps its session cookie, like a browser, from one network address. */
class Client {
  cookie?: string;
  constructor(private app: FastifyInstance, readonly ip = '127.0.0.1') {}
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await this.app.inject({
      method,
      url,
      remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

const signUpBody = (email: string, extra: Record<string, unknown> = {}) => ({ companyName: 'Test Company Ltd', plan: 'growth', ownerName: 'Test Owner', email, password: PASSWORD, ...extra });

/** Password, then authenticator set-up (first time) or a code (later). Leaves the client fully signed in. */
async function signIn(app: FastifyInstance, email: string, password: string, secret?: string): Promise<{ c: Client; secret: string }> {
  const c = new Client(app);
  const login = await c.post('/v1/auth/login', { email, password });
  expect(login.status).toBe(200);
  let seed = secret;
  if (!seed) {
    expect(login.body).toEqual({ next: 'mfa_setup' });
    seed = (await c.post('/v1/auth/mfa/setup')).body.secret as string;
  }
  tick(31); // a code is good once: move to the next one
  expect((await c.post('/v1/auth/mfa/verify', { code: totp(seed, nowMs) })).status).toBe(200);
  return { c, secret: seed };
}

const count = async (pg: PGlite, table: string, where = 'true', params: unknown[] = []) =>
  (await pg.query<{ n: number }>(`select count(*)::int as n from ${table} where ${where}`, params)).rows[0]!.n;

// A database a test opened for itself is closed as the test ends: kept to the end of the file, all of them
// together took 4 GB, and the machine killed the run.
let kept = [0, 0];
beforeEach(() => { kept = [apps.length, open.length]; });
afterEach(async () => {
  for (const app of apps.splice(kept[0]!)) await app.close();
  for (const pg of open.splice(kept[1]!)) await pg.close();
});
afterAll(async () => {
  for (const app of apps) await app.close();
  for (const pg of open) await pg.close();
});

// --------------------------------------------------------------- settings

describe('tenancy settings', () => {
  const PRIVATE_ENV = { AXYON_DEPLOYMENT: 'private', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke', AXYON_OWNER_EMAIL: 'ian@radd.co.ke' };

  it('leaves the platform open when none of the settings is present', () => {
    expect(tenancyFromEnv({})).toEqual(OPEN_PLATFORM);
    expect(tenancyFromEnv({ AXYON_DEPLOYMENT: 'open' })).toEqual(OPEN_PLATFORM);
    expect(tenancyFromEnv({ PORT: '8080', AXYON_PUBLIC_URL: 'https://axyon.example' })).toEqual(OPEN_PLATFORM);
    expect(emailAllowed(OPEN_PLATFORM, 'anyone@anywhere.example')).toBe(true);
    expect(describeTenancy(OPEN_PLATFORM)).toMatch(/^Open platform/);
  });

  it('reads a private deployment only when all three settings say so', () => {
    expect(tenancyFromEnv(PRIVATE_ENV)).toEqual(RADD_PRIVATE);
    expect(tenancyFromEnv(PRIVATE_ENV, { requireKind: true })).toEqual(RADD_PRIVATE);
    expect(tenancyFromEnv({ ...PRIVATE_ENV, AXYON_DEPLOYMENT: '  Private ' })).toEqual(RADD_PRIVATE);
  });

  it('stops on a setting that is present but blank, instead of reading it as not set', () => {
    // Before, "" and " " read as unset: a private deployment with a blank owner started as the open platform.
    for (const name of ['AXYON_DEPLOYMENT', 'AXYON_ALLOWED_EMAIL_DOMAINS', 'AXYON_OWNER_EMAIL'] as const) {
      for (const blank of ['', ' ', '\t', ' \n ', '\u00A0']) {
        // On its own, beside a complete private deployment, and beside an open one.
        for (const rest of [{}, PRIVATE_ENV, { AXYON_DEPLOYMENT: 'open' }]) {
          const env = { ...rest, [name]: blank };
          expect(() => tenancyFromEnv(env), JSON.stringify(env)).toThrow(ConfigError);
          expect(() => tenancyFromEnv(env), JSON.stringify(env)).toThrow(`${name} is set but empty`);
          expect(() => tenancyFromEnv(env, { requireKind: true }), JSON.stringify(env)).toThrow(ConfigError);
        }
      }
    }
  });

  it('stops on a partial private deployment: one of its settings without the others', () => {
    const partial: [Record<string, string>, RegExp][] = [
      // Fable M-1 (a): the owner set and the domains missing would have accepted any email domain.
      [{ AXYON_DEPLOYMENT: 'private', AXYON_OWNER_EMAIL: 'ian@radd.co.ke' }, /AXYON_ALLOWED_EMAIL_DOMAINS is not set/],
      // Fable M-1 (b): the domains set and the owner missing would have started as the open platform.
      [{ AXYON_DEPLOYMENT: 'private', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' }, /AXYON_OWNER_EMAIL is not set/],
      [{ AXYON_DEPLOYMENT: 'private' }, /AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS are not set/],
      // The kind missing: the two settings of the earlier version no longer make a deployment private, or open, on their own.
      [{ AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke', AXYON_OWNER_EMAIL: 'ian@radd.co.ke' }, /AXYON_DEPLOYMENT is not/],
      [{ AXYON_OWNER_EMAIL: 'ian@radd.co.ke' }, /AXYON_OWNER_EMAIL is set, but AXYON_DEPLOYMENT is not/],
      [{ AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' }, /AXYON_ALLOWED_EMAIL_DOMAINS is set, but AXYON_DEPLOYMENT is not/],
      // An owner on a deployment marked open: one of the two is a slip, and it is not for the API to pick.
      [{ AXYON_DEPLOYMENT: 'open', AXYON_OWNER_EMAIL: 'ian@radd.co.ke' }, /AXYON_DEPLOYMENT is open/],
      [{ AXYON_DEPLOYMENT: 'open', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke', AXYON_OWNER_EMAIL: 'ian@radd.co.ke' }, /AXYON_DEPLOYMENT is open/],
    ];
    for (const [env, message] of partial) {
      expect(() => tenancyFromEnv(env), JSON.stringify(env)).toThrow(ConfigError);
      expect(() => tenancyFromEnv(env), JSON.stringify(env)).toThrow(message);
      expect(() => tenancyFromEnv(env, { requireKind: true }), JSON.stringify(env)).toThrow(ConfigError);
    }
  });

  it('stops on a mistyped setting name, because the real one is then missing', () => {
    const { AXYON_DEPLOYMENT, AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAIL } = PRIVATE_ENV;
    for (const env of [
      { AXYON_DEPLOYMENT, AXYON_OWNER_EMAIL, AXYON_ALLOWED_EMAIL_DOMAIN: AXYON_ALLOWED_EMAIL_DOMAINS },
      { AXYON_DEPLOYMENT, AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAL: AXYON_OWNER_EMAIL },
      { AXYON_DEPLOYMENT_MODE: AXYON_DEPLOYMENT, AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAIL },
      { AXYON_DEPLOYMENT_MODE: AXYON_DEPLOYMENT, AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAL: AXYON_OWNER_EMAIL },
      { AXYON_DEPLOYMENT_MODE: AXYON_DEPLOYMENT, AXYON_ALLOWED_EMAIL_DOMAIN: AXYON_ALLOWED_EMAIL_DOMAINS, AXYON_OWNER_EMAIL },
    ]) {
      expect(() => tenancyFromEnv(env), JSON.stringify(env)).toThrow(ConfigError);
    }
  });

  it('stops the server when the kind of deployment is not stated at all', () => {
    // All three names mistyped, or the settings file not loaded: nothing is present. Development and
    // the tests may run that way; the server may not, because that is how a private deployment
    // would open by omission.
    for (const env of [{}, { AXYON_DEPLOYMENT_MODE: 'private', AXYON_ALLOWED_EMAIL_DOMAIN: 'radd.co.ke', AXYON_OWNER_EMAL: 'ian@radd.co.ke' }]) {
      expect(() => tenancyFromEnv(env, { requireKind: true }), JSON.stringify(env)).toThrow(ConfigError);
      expect(() => tenancyFromEnv(env, { requireKind: true }), JSON.stringify(env)).toThrow('AXYON_DEPLOYMENT is not set');
    }
    expect(tenancyFromEnv({ AXYON_DEPLOYMENT: 'open' }, { requireKind: true })).toEqual(OPEN_PLATFORM);
  });

  it('stops on a kind it does not know, without repeating what was written', () => {
    const messages = new Set<string>();
    for (const bad of ['privte', 'closed', 'true', '1', 'private,open', 'private deployment', 'radd.co.ke', 'S3cret-pasted-on-the-wrong-line']) {
      const read = () => tenancyFromEnv({ ...PRIVATE_ENV, AXYON_DEPLOYMENT: bad });
      expect(read, bad).toThrow(ConfigError);
      expect(read, bad).toThrow('AXYON_DEPLOYMENT is neither private nor open');
      try {
        read();
      } catch (err) {
        messages.add((err as Error).message);
      }
    }
    // One fixed sentence whatever was written, so a value pasted on the wrong line never reaches a log.
    expect(messages.size).toBe(1);
    expect([...messages][0]).not.toContain('S3cret');
  });

  it('reads domains whatever their case, spacing or trailing dots, once each', () => {
    const t = tenancyFromEnv({ AXYON_DEPLOYMENT: 'open', AXYON_ALLOWED_EMAIL_DOMAINS: ' RADD.co.ke. , example.COM,radd.co.ke, ' });
    expect(t.allowedEmailDomains).toEqual(['radd.co.ke', 'example.com']);
    expect(t.ownerEmail).toBeNull();
    expect(tenancyFromEnv({ AXYON_DEPLOYMENT: 'open', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' })).toEqual(RADD_ONLY);
  });

  it('refuses to start on a domain it cannot read, rather than guess', () => {
    for (const bad of ['@radd.co.ke', '*.radd.co.ke', 'radd', 'radd..co.ke', 'https://radd.co.ke', 'radd.co.ke/x', 'ian@radd.co.ke', 'radd co.ke', '-radd.co.ke', ',', 'radd.co.ke;example.com']) {
      for (const env of [{ AXYON_DEPLOYMENT: 'open', AXYON_ALLOWED_EMAIL_DOMAINS: bad }, { ...PRIVATE_ENV, AXYON_ALLOWED_EMAIL_DOMAINS: bad }]) {
        expect(() => tenancyFromEnv(env), bad).toThrow(ConfigError);
        expect(() => tenancyFromEnv(env), bad).toThrow(/^AXYON_ALLOWED_EMAIL_DOMAINS/);
      }
    }
  });

  it('reads the owner address, and refuses one that could never sign in', () => {
    const t = tenancyFromEnv({ ...PRIVATE_ENV, AXYON_OWNER_EMAIL: ' Ian@RADD.co.ke. ' });
    expect(t).toEqual(RADD_PRIVATE);
    expect(describeTenancy(t)).toBe('Private deployment for ian@radd.co.ke: public sign-up closed, accounts limited to radd.co.ke.');
    // An owner outside the allowed domains would be locked out from the first day.
    expect(() => tenancyFromEnv({ ...PRIVATE_ENV, AXYON_OWNER_EMAIL: 'ian@gmail.example' })).toThrow(/could not sign in/);
    expect(() => tenancyFromEnv({ ...PRIVATE_ENV, AXYON_OWNER_EMAIL: 'ian@mail.radd.co.ke' })).toThrow(/could not sign in/);
    for (const bad of ['ian', 'ian@', '@radd.co.ke', 'ian@radd', 'ian@radd.co.ke, janice@radd.co.ke', 'a@b@radd.co.ke']) {
      expect(() => tenancyFromEnv({ ...PRIVATE_ENV, AXYON_OWNER_EMAIL: bad }), bad).toThrow(ConfigError);
      expect(() => tenancyFromEnv({ ...PRIVATE_ENV, AXYON_OWNER_EMAIL: bad }), bad).toThrow('AXYON_OWNER_EMAIL is not an email address');
    }
  });

  it('matches the whole domain exactly', () => {
    for (const ok of ['ian@radd.co.ke', ' Ian@RADD.CO.KE ', 'ian@radd.co.ke.', 'ian@Radd.Co.Ke...', 'first.last+tag@radd.co.ke']) {
      expect(emailAllowed(RADD_ONLY, ok), ok).toBe(true);
    }
    for (const no of [
      'ian@radd.co.ke.example.com', // the allowed domain as a prefix
      'ian@xradd.co.ke', // as a suffix of another name
      'ian@mail.radd.co.ke', // a sub-domain, not listed
      'ian@radd.co', 'ian@co.ke', 'ian@radd.co.ke.ke', 'ian@raddcoke', 'ian@radd-co.ke',
      'ian@radd.co.ke@evil.example', 'evil@evil.example@radd.co.ke', 'ian@evil.example?radd.co.ke', 'ian@evil.example/radd.co.ke', 'ian@evil.example#@radd.co.ke',
      'ian @radd.co.ke', 'ian@radd.co.ke evil.example', 'ian@radd.co.ke\n@evil.example',
      '@radd.co.ke', 'radd.co.ke', 'ian', '', null, undefined, 42, {},
    ]) {
      expect(emailAllowed(RADD_ONLY, no), String(no)).toBe(false);
    }
    // Look-alike characters: a full-width dot, a hidden zero-width space, a Cyrillic letter. None is the domain.
    for (const no of ['ian@radd\uFF0Eco\uFF0Eke', 'ian@radd.co.ke\u200B', 'ian@r\u0430dd.co.ke', 'ian@radd.co.ke\u00A0x']) {
      expect(emailAllowed(RADD_ONLY, no), JSON.stringify(no)).toBe(false);
    }
    // Two spellings that are the real address once tidied, and are stored as the real address:
    // the Kelvin sign lower-cases to a plain k, and a no-break space at the end is a surrounding space.
    for (const same of ['ian@radd.co.\u212Ae', 'ian@radd.co.ke\u00A0']) {
      expect(emailAllowed(RADD_ONLY, same), JSON.stringify(same)).toBe(true);
      expect(canonicalEmail(RADD_ONLY, same)).toBe('ian@radd.co.ke');
    }
    expect(emailAllowed({ allowedEmailDomains: ['radd.co.ke', 'mail.radd.co.ke'], ownerEmail: null }, 'ian@mail.radd.co.ke')).toBe(true);
    expect(emailDomain('Ian@RADD.co.ke.')).toBe('radd.co.ke');
  });

  it('keeps one stored form of an address where domains are limited, and the old form elsewhere', () => {
    expect(canonicalEmail(RADD_ONLY, ' Ian@RADD.co.ke. ')).toBe('ian@radd.co.ke');
    expect(canonicalEmail(OPEN_PLATFORM, ' Ian@RADD.co.ke. ')).toBe('ian@radd.co.ke.');
  });
});

// ------------------------------------------------- nothing set: unchanged

describe('with nothing set, the open platform behaves as before', () => {
  let pg: PGlite;
  let app: FastifyInstance;
  let deps: Deps;
  const saved = { kind: process.env.AXYON_DEPLOYMENT, domains: process.env.AXYON_ALLOWED_EMAIL_DOMAINS, owner: process.env.AXYON_OWNER_EMAIL };

  beforeAll(async () => {
    // Built from the environment, as development does, with none of the settings present.
    delete process.env.AXYON_DEPLOYMENT;
    delete process.env.AXYON_ALLOWED_EMAIL_DOMAINS;
    delete process.env.AXYON_OWNER_EMAIL;
    pg = await freshDb();
    ({ app, deps } = await serve(pg));
  });
  afterAll(() => {
    if (saved.kind !== undefined) process.env.AXYON_DEPLOYMENT = saved.kind;
    if (saved.domains !== undefined) process.env.AXYON_ALLOWED_EMAIL_DOMAINS = saved.domains;
    if (saved.owner !== undefined) process.env.AXYON_OWNER_EMAIL = saved.owner;
  });

  it('offers sign-up', async () => {
    expect(deps.tenancy).toEqual(OPEN_PLATFORM);
    expect((await new Client(app).get('/v1/auth/options')).body).toEqual({ signUp: 'open' });
  });

  it('signs up any email domain on a one-month trial, and cannot be talked into a free subscription', async () => {
    const res = await new Client(app).post('/v1/signup', signUpBody('founder@startup.example', { noCharge: true, no_charge: true, status: 'active', subscription: { kind: 'no_charge' } }));
    expect(res.status).toBe(201);
    expect(res.body.trialEndsAt).toBe('2027-01-01');
    const { rows } = await pg.query(
      `select s.plan, s.status, s.trial_ends_at::text as trial_ends_at, s.no_charge from subscriptions s join companies c on c.subscription_id = s.id where c.id = $1`,
      [res.body.companyId],
    );
    expect(rows[0]).toEqual({ plan: 'growth', status: 'trialing', trial_ends_at: '2027-01-01', no_charge: false });
    // More companies are welcome: this is the platform, not one company's own deployment.
    expect((await new Client(app).post('/v1/signup', signUpBody('other@another.example'))).status).toBe(201);
    expect(await count(pg, 'companies')).toBe(2);
  });

  it('stores an address as it always did: lower case, trimmed, nothing else touched', async () => {
    expect((await new Client(app).post('/v1/signup', signUpBody('  Dotted@Trailing.Example.  '))).status).toBe(201);
    expect(await count(pg, 'users', `email = 'dotted@trailing.example.'`)).toBe(1);
  });

  it('signs in and invites people at any domain', async () => {
    const { c } = await signIn(app, 'Founder@Startup.example', PASSWORD);
    const me = (await c.get('/v1/me')).body;
    const base = `/v1/companies/${me.companies[0].id}`;
    const viewer = (await c.get(`${base}/team`)).body.roles.find((r: { name: string }) => r.name === 'Viewer').id;
    const inv = await c.post(`${base}/team/invitations`, { email: 'friend@elsewhere.example', roleId: viewer });
    expect(inv.status).toBe(201);
    expect((await new Client(app).get(`/v1/public/invitations/${inv.body.token}`)).status).toBe(200);
    expect((await new Client(app).post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'A Friend', password: 'Long rains in Kisumu town' })).status).toBe(201);
  });

  it('has no set-up command to run', async () => {
    await expect(provisionCompany(deps, { companyName: 'X Ltd', ownerName: 'X', password: PASSWORD })).rejects.toMatchObject({ code: 'NOT_PRIVATE' });
  });

  it('holds no record of a private deployment, and starts', async () => {
    expect(await count(pg, 'private_deployment')).toBe(0);
    expect(await assertSettingsMatchDatabase(deps.db, deps.tenancy)).toEqual({ privateCompany: false });
  });
});

// ------------------------------------------------- allowed email domains

describe('accounts limited to listed email domains', () => {
  let pg: PGlite;
  let before: FastifyInstance; // the same database before the limit was set
  let app: FastifyInstance;
  let owner: Client;
  let ownerSecret: string;
  let base: string;
  let role: (name: string) => string;
  let oldInvitation: string;
  let outsiderCookie: string;

  beforeAll(async () => {
    pg = await freshDb();
    before = (await serve(pg, OPEN_PLATFORM)).app;
    app = (await serve(pg, RADD_ONLY)).app;

    // History from before the limit: an outside account with a live session, and an invitation to an outside address.
    expect((await new Client(before).post('/v1/signup', signUpBody('outsider@elsewhere.example'))).status).toBe(201);
    outsiderCookie = (await signIn(before, 'outsider@elsewhere.example', PASSWORD)).c.cookie!;
    expect((await new Client(before).post('/v1/signup', signUpBody('ian@radd.co.ke'))).status).toBe(201);
    const o = await signIn(before, 'ian@radd.co.ke', PASSWORD);
    const companyId = (await o.c.get('/v1/me')).body.companies[0].id as string;
    const roles = (await o.c.get(`/v1/companies/${companyId}/team`)).body.roles as { id: string; name: string }[];
    role = (name) => roles.find((r) => r.name === name)!.id;
    oldInvitation = (await o.c.post(`/v1/companies/${companyId}/team/invitations`, { email: 'contractor@elsewhere.example', roleId: role('Viewer') })).body.token;
    base = `/v1/companies/${companyId}`;
    ownerSecret = o.secret;
    owner = (await signIn(app, 'ian@radd.co.ke', PASSWORD, ownerSecret)).c;
  });

  it('lets a listed domain sign up, however the address is typed, as one account', async () => {
    const res = await new Client(app).post('/v1/signup', signUpBody('  Janice@RADD.co.ke. '));
    expect(res.status).toBe(201);
    expect(await count(pg, 'users', `email = 'janice@radd.co.ke'`)).toBe(1);
    // The same mailbox typed another way is the same account, not a second one.
    expect((await new Client(app).post('/v1/signup', signUpBody('janice@radd.co.ke'))).body.error.code).toBe('EMAIL_TAKEN');
    expect((await new Client(app).post('/v1/auth/login', { email: 'JANICE@radd.co.ke.', password: PASSWORD })).status).toBe(200);
  });

  it('refuses look-alike domains and sub-domains at sign-up, always with the same answer', async () => {
    const answers = [];
    for (const email of ['a@radd.co.ke.example.com', 'a@xradd.co.ke', 'a@mail.radd.co.ke', 'a@radd.co', 'a@gmail.example', 'outsider@elsewhere.example']) {
      const res = await new Client(app).post('/v1/signup', signUpBody(email));
      expect(res.status, email).toBe(403);
      expect(res.body.error.code, email).toBe('EMAIL_NOT_ALLOWED');
      answers.push(JSON.stringify(res.body));
    }
    // outsider@elsewhere.example has an account; the others do not. The answers do not differ.
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).not.toContain('radd.co.ke');
    // Nor does it depend on the rest of the form: a weak password or missing name changes nothing.
    const bare = await new Client(app).post('/v1/signup', { email: 'outsider@elsewhere.example', password: 'x' });
    expect(JSON.stringify(bare.body)).toBe(answers[0]);
    expect(await count(pg, 'users', `email like '%example.com' or email like '%xradd%' or email like '%mail.radd%'`)).toBe(0);
  });

  it('answers an outside address at sign-in exactly as an unknown one, account or not, locked or not', async () => {
    const unknown = await new Client(app).post('/v1/auth/login', { email: 'nobody@radd.co.ke', password: PASSWORD });
    expect(unknown.status).toBe(401);
    const sessionsBefore = await count(pg, 'sessions');

    const c = new Client(app);
    const real = await c.post('/v1/auth/login', { email: 'outsider@elsewhere.example', password: PASSWORD }); // right password
    const wrong = await new Client(app).post('/v1/auth/login', { email: 'outsider@elsewhere.example', password: 'not the password at all' });
    const none = await new Client(app).post('/v1/auth/login', { email: 'ghost@elsewhere.example', password: PASSWORD });
    for (const res of [real, wrong, none]) expect(res).toEqual(unknown);
    expect(c.cookie).toBeUndefined();
    expect(await count(pg, 'sessions')).toBe(sessionsBefore);
    // Nothing is counted against the outside account or written to its log, so the attempts leave no trace on it.
    const cred = async () => (await pg.query<{ second_step_failures: number; lock_count: number; locked: boolean }>(
      `select c.second_step_failures, c.lock_count, c.locked_until is not null as locked from user_credentials c join users u on u.id = c.user_id where u.email = 'outsider@elsewhere.example'`)).rows[0];
    expect(await cred()).toEqual({ second_step_failures: 0, lock_count: 0, locked: false });

    // Even a locked outside account gets the plain answer, not "too many attempts".
    await pg.query(`update user_credentials set locked_until = $1::timestamptz where user_id = (select id from users where email = 'outsider@elsewhere.example')`, [new Date(nowMs + 600_000).toISOString()]);
    expect(await new Client(app).post('/v1/auth/login', { email: 'outsider@elsewhere.example', password: PASSWORD })).toEqual(unknown);
    await pg.query(`update user_credentials set locked_until = null`);

    // Look-alike spellings of a real, allowed account do not reach it.
    for (const email of ['ian@radd.co.ke.example.com', 'ian@xradd.co.ke', 'ian@mail.radd.co.ke', 'ian@radd.co.ke@elsewhere.example']) {
      expect(await new Client(app).post('/v1/auth/login', { email, password: PASSWORD }), email).toEqual(unknown);
    }
  });

  it('holds back guesses at an outside address exactly as it does for an unknown one', async () => {
    // Documentation addresses (TEST-NET), so each is a distinct client with its own count.
    const answers = async (ip: string, email: string, password: string) => {
      const c = new Client(app, ip);
      const seen = [];
      for (let i = 0; i < 7; i++) seen.push(await c.post('/v1/auth/login', { email, password }));
      return seen;
    };
    const unknown = await answers('203.0.113.21', 'ghost@elsewhere.example', PASSWORD);
    const outsideRightPassword = await answers('203.0.113.22', 'outsider@elsewhere.example', PASSWORD);
    const outsideWrongPassword = await answers('203.0.113.23', 'outsider@elsewhere.example', 'not the password at all');
    expect(unknown.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 429, 429]);
    expect(outsideRightPassword).toEqual(unknown);
    expect(outsideWrongPassword).toEqual(unknown);
    // A real, allowed account with the right password is never held back by its own sign-ins.
    const real = new Client(app, '203.0.113.24');
    for (let i = 0; i < 7; i++) expect((await real.post('/v1/auth/login', { email: 'ian@radd.co.ke', password: PASSWORD })).status).toBe(200);
  });

  it('gives an outside account no other way in: second step, recovery codes, moving to a new phone', async () => {
    // Password accepted on the deployment as it was: a half-finished sign-in for the outside account.
    const half = new Client(before);
    expect((await half.post('/v1/auth/login', { email: 'outsider@elsewhere.example', password: PASSWORD })).status).toBe(200);
    const c = new Client(app);
    c.cookie = half.cookie;
    for (const [method, url, body] of [
      ['POST', '/v1/auth/mfa/verify', { code: '000000' }],
      ['POST', '/v1/auth/mfa/recovery-code', { code: 'AAAAA-AAAAA' }],
      ['POST', '/v1/auth/mfa/setup', {}],
      ['GET', '/v1/me/recovery-codes', undefined],
      ['POST', '/v1/me/recovery-codes', { code: '000000' }],
      ['POST', '/v1/me/authenticator/replace', { password: PASSWORD }],
      ['POST', '/v1/me/authenticator/replace/confirm', { code: '000000' }],
    ] as const) {
      const res = await c.req(method, url, body);
      expect(res.status, url).toBe(401);
      expect(res.body.error.code, url).toBe('UNAUTHENTICATED');
    }
    // No wrong code was counted against the account: the requests never reached it.
    const { rows } = await pg.query(`select c.second_step_failures, c.lock_count from user_credentials c join users u on u.id = c.user_id where u.email = 'outsider@elsewhere.example'`);
    expect(rows).toEqual([{ second_step_failures: 0, lock_count: 0 }]);
  });

  it('ends at once a session whose address is no longer allowed', async () => {
    const stale = new Client(app);
    stale.cookie = outsiderCookie;
    // Still good on the deployment as it was …
    const old = new Client(before);
    old.cookie = outsiderCookie;
    expect((await old.get('/v1/me')).status).toBe(200);
    // … and worth nothing once the domains are limited.
    const me = await stale.get('/v1/me');
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('UNAUTHENTICATED');
    expect((await stale.post('/v1/me/sessions/sign-out-others')).status).toBe(401);
    expect((await owner.get('/v1/me')).status).toBe(200);
  });

  it('refuses to invite an outside address, and says which addresses can be invited', async () => {
    const invitationsBefore = await count(pg, 'invitations');
    for (const email of ['friend@elsewhere.example', 'friend@radd.co.ke.example.com', 'friend@xradd.co.ke', 'friend@mail.radd.co.ke']) {
      const res = await owner.post(`${base}/team/invitations`, { email, roleId: role('Viewer') });
      expect(res.status, email).toBe(403);
      expect(res.body.error).toEqual({ code: 'EMAIL_NOT_ALLOWED', message: 'Only radd.co.ke addresses can be invited here. Use the person’s work address.' });
    }
    expect(await count(pg, 'invitations')).toBe(invitationsBefore);
  });

  it('treats an old invitation to an outside address as not found, and creates nothing from it', async () => {
    // It was real before the limit …
    expect((await new Client(before).get(`/v1/public/invitations/${oldInvitation}`)).status).toBe(200);
    // … and now reads exactly like a link that never existed.
    const never = await new Client(app).get(`/v1/public/invitations/${'N'.repeat(43)}`);
    expect(never.status).toBe(404);
    expect(await new Client(app).get(`/v1/public/invitations/${oldInvitation}`)).toEqual(never);
    const neverAccept = await new Client(app).post(`/v1/public/invitations/${'N'.repeat(43)}/accept`, { name: 'Contractor', password: 'Long rains in Kisumu town' });
    expect(await new Client(app).post(`/v1/public/invitations/${oldInvitation}/accept`, { name: 'Contractor', password: 'Long rains in Kisumu town' })).toEqual(neverAccept);
    // A signed-in colleague cannot take it up either.
    expect((await owner.post(`/v1/public/invitations/${oldInvitation}/accept`)).status).toBe(404);
    expect(await count(pg, 'users', `email = 'contractor@elsewhere.example'`)).toBe(0);
    expect(await count(pg, 'invitations', `email = 'contractor@elsewhere.example' and accepted_at is null`)).toBe(1);
  });

  it('lets a colleague at a listed domain join by invitation and sign in', async () => {
    const inv = await owner.post(`${base}/team/invitations`, { email: ' Wanjiku@RADD.co.ke. ', roleId: role('Accountant') });
    expect(inv.status).toBe(201);
    expect(inv.body.email).toBe('wanjiku@radd.co.ke');
    expect((await new Client(app).get(`/v1/public/invitations/${inv.body.token}`)).body).toMatchObject({ email: 'wanjiku@radd.co.ke', role: 'Accountant', hasAccount: false });
    expect((await new Client(app).post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'Wanjiku Kamau', password: 'Long rains in Kisumu town' })).status).toBe(201);
    const { c } = await signIn(app, 'wanjiku@radd.co.ke', 'Long rains in Kisumu town');
    expect((await c.get('/v1/me')).body.companies).toHaveLength(1);
  });

  it('accepts a sub-domain only on a deployment that lists it', async () => {
    const wider = (await serve(pg, { allowedEmailDomains: ['radd.co.ke', 'mail.radd.co.ke'], ownerEmail: null })).app;
    expect((await new Client(wider).post('/v1/signup', signUpBody('sub@mail.radd.co.ke'))).status).toBe(201);
    expect((await new Client(wider).post('/v1/auth/login', { email: 'sub@mail.radd.co.ke', password: PASSWORD })).status).toBe(200);
    expect((await new Client(app).post('/v1/auth/login', { email: 'sub@mail.radd.co.ke', password: PASSWORD })).status).toBe(401);
    expect((await new Client(wider).post('/v1/signup', signUpBody('sub@other.radd.co.ke'))).status).toBe(403);
  });
});

// --------------------------------------------------- a private deployment

describe('a private deployment: one company, set up from the server, never charged', () => {
  let pg: PGlite;
  let app: FastifyInstance;
  let deps: Deps;
  let companyId: string;
  let ownerId: string;
  let owner: Client;
  let ownerSecret: string;
  let colleague: Client;
  const OWNER_PASSWORD = 'Jacaranda blooms by October';
  const closed = { status: 403, body: { error: { code: 'SIGNUP_CLOSED', message: 'Sign-up is closed here. This Axyon is private to one company. If you work there, ask its owner for an invitation, then sign in.' } } };
  const everyone = ['ian@radd.co.ke', 'IAN@radd.co.ke.', 'janice@radd.co.ke', 'stranger@elsewhere.example', 'ian@radd.co.ke.example.com', 'not an address'];

  beforeAll(async () => {
    pg = await freshDb();
    ({ app, deps } = await serve(pg, RADD_PRIVATE));
  });

  it('tells the sign-in and sign-up pages that sign-up is closed, and nothing more', async () => {
    expect((await new Client(app).get('/v1/auth/options')).body).toEqual({ signUp: 'closed' });
  });

  it('refuses sign-up to everyone before the company exists, the owner’s address included', async () => {
    for (const email of everyone) expect(await new Client(app).post('/v1/signup', signUpBody(email)), email).toEqual(closed);
    expect(await new Client(app).post('/v1/signup', {})).toEqual(closed);
    for (const table of ['companies', 'users', 'workspaces', 'subscriptions']) expect(await count(pg, table), table).toBe(0);
  });

  it('checks what the set-up is given', async () => {
    await expect(provisionCompany(deps, { companyName: ' ', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD })).rejects.toMatchObject({ code: 'INVALID_COMPANY' });
    await expect(provisionCompany(deps, { companyName: 'RADD Limited', ownerName: '', password: OWNER_PASSWORD })).rejects.toMatchObject({ code: 'INVALID_NAME' });
    await expect(provisionCompany(deps, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', kraPin: '123', password: OWNER_PASSWORD })).rejects.toMatchObject({ code: 'INVALID_KRA_PIN' });
    await expect(provisionCompany(deps, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: 'short' })).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
    await expect(provisionCompany(deps, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: undefined as unknown as string })).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
    expect(await count(pg, 'companies')).toBe(0);
  });

  it('creates the company once, owned by the configured address, with a subscription that is never charged', async () => {
    const made = await provisionCompany(deps, { companyName: 'RADD Limited', kraPin: 'p051234567a', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD });
    expect(made.ownerEmail).toBe('ian@radd.co.ke');
    companyId = made.companyId;
    ownerId = made.userId;
    const { rows } = await pg.query(
      `select c.legal_name, c.kra_pin, u.email as owner, r.name as role, s.plan, s.status, s.trial_ends_at, s.no_charge, s.billing_email,
              (select count(*)::int from roles where company_id = c.id) as roles,
              (select count(*)::int from accounts where company_id = c.id) > 80 as chart
         from companies c
         join users u on u.id = c.owner_user_id
         join memberships m on m.company_id = c.id and m.user_id = u.id
         join roles r on r.id = m.role_id
         join subscriptions s on s.id = c.subscription_id`,
    );
    expect(rows).toEqual([{
      legal_name: 'RADD Limited', kra_pin: 'P051234567A', owner: 'ian@radd.co.ke', role: 'Owner',
      plan: 'enterprise', status: 'active', trial_ends_at: null, no_charge: true, billing_email: 'ian@radd.co.ke', roles: SYSTEM_ROLES.length, chart: true,
    }]);
    const { rows: log } = await pg.query<{ detail: Record<string, unknown>; actor_id: string }>(`select detail, actor_id from audit_log where action = 'company.created'`);
    expect(log).toEqual([{ actor_id: ownerId, detail: { plan: 'enterprise', noCharge: true, provisioned: true } }]);
    // The password is kept only as a hash, and no session exists until the owner signs in.
    const { rows: cred } = await pg.query<{ password_hash: string; totp_enabled: boolean }>(`select password_hash, totp_enabled from user_credentials`);
    expect(cred).toHaveLength(1);
    expect(cred[0]!.password_hash.startsWith('scrypt$')).toBe(true);
    expect(cred[0]!.password_hash).not.toContain(OWNER_PASSWORD);
    expect(cred[0]!.totp_enabled).toBe(false);
    expect(await count(pg, 'sessions')).toBe(0);
  });

  it('records in the database, with the company, that this deployment is private', async () => {
    const { rows } = await pg.query(`select only_row, company_id from private_deployment`);
    expect(rows).toEqual([{ only_row: true, company_id: companyId }]);
    // The set-up that was refused earlier (bad name, bad PIN, weak password) recorded nothing: this is the only row.
    expect(await assertSettingsMatchDatabase(deps.db, deps.tenancy)).toEqual({ privateCompany: true });
  });

  it('keeps sign-up closed on this database even when the API is started with the settings missing', async () => {
    // Fable M-2: the API started against RADD's database without its settings (a slip, or a restore
    // to a new host). The settings say open; the database says private, and the database wins.
    for (const settings of [OPEN_PLATFORM, RADD_ONLY, { allowedEmailDomains: null, ownerEmail: null }]) {
      const { app: mis } = await serve(pg, settings);
      for (const email of everyone) expect(await new Client(mis).post('/v1/signup', signUpBody(email, { companyName: 'Rival Ltd' })), email).toEqual(closed);
      // The same answer whatever was sent, as on a deployment whose settings are right.
      expect(await new Client(mis).post('/v1/signup', {})).toEqual(closed);
      expect(await new Client(mis).post('/v1/signup', { email: 'x', password: 'x' })).toEqual(closed);
    }
    for (const table of ['companies', 'users', 'workspaces', 'subscriptions']) expect(await count(pg, table), table).toBe(1);
  });

  it('refuses a second company, whoever asks and however', async () => {
    await expect(provisionCompany(deps, { companyName: 'Rival Ltd', ownerName: 'Someone Else', password: OWNER_PASSWORD })).rejects.toMatchObject({ code: 'ALREADY_SET_UP', status: 409 });
    for (const email of everyone) expect(await new Client(app).post('/v1/signup', signUpBody(email, { companyName: 'Rival Ltd' })), email).toEqual(closed);
    expect(await count(pg, 'companies')).toBe(1);
    expect(await count(pg, 'users')).toBe(1);
    expect(await count(pg, 'subscriptions')).toBe(1);
  });

  it('keeps two-step sign-in mandatory for the owner', async () => {
    const c = new Client(app);
    expect((await c.post('/v1/auth/login', { email: 'ian@radd.co.ke', password: 'Not the right password' })).status).toBe(401);
    expect((await c.post('/v1/auth/login', { email: 'Ian@RADD.co.ke', password: OWNER_PASSWORD })).body).toEqual({ next: 'mfa_setup' });
    expect((await c.get('/v1/me')).body.error.code).toBe('MFA_REQUIRED');
    expect((await c.get(`/v1/companies/${companyId}/home`)).body.error.code).toBe('MFA_REQUIRED');
    ownerSecret = (await c.post('/v1/auth/mfa/setup')).body.secret;
    expect((await c.post('/v1/auth/mfa/verify', { code: '000000' })).status).toBe(401);
    // Finishing set-up also hands over the first recovery codes, as for everyone.
    expect((await c.post('/v1/auth/mfa/verify', { code: totp(ownerSecret, nowMs) })).body).toEqual({ next: 'done', recoveryCodes: expect.any(Array) });
    const me = (await c.get('/v1/me')).body;
    expect(me).toMatchObject({ id: ownerId, email: 'ian@radd.co.ke', companies: [{ id: companyId, legalName: 'RADD Limited' }] });
    owner = c;
  });

  it('lets the owner bring in colleagues at the domain, and nobody from outside it', async () => {
    const base = `/v1/companies/${companyId}`;
    const team = (await owner.get(`${base}/team`)).body;
    expect(team.members).toEqual([expect.objectContaining({ email: 'ian@radd.co.ke', role: 'Owner', isOwner: true })]);
    const accountant = team.roles.find((r: { name: string }) => r.name === 'Accountant').id;
    expect((await owner.post(`${base}/team/invitations`, { email: 'someone@elsewhere.example', roleId: accountant })).body.error.code).toBe('EMAIL_NOT_ALLOWED');
    expect((await owner.post(`${base}/team/invitations`, { email: 'someone@radd.co.ke.example.com', roleId: accountant })).body.error.code).toBe('EMAIL_NOT_ALLOWED');

    const inv = await owner.post(`${base}/team/invitations`, { email: 'janice@radd.co.ke', roleId: accountant });
    expect(inv.status).toBe(201);
    expect((await new Client(app).post(`/v1/public/invitations/${inv.body.token}/accept`, { name: 'Janice', password: 'Long rains in Kisumu town' })).status).toBe(201);
    colleague = (await signIn(app, 'janice@radd.co.ke', 'Long rains in Kisumu town')).c;
    expect((await colleague.get('/v1/me')).body.companies).toEqual([{ id: companyId, legalName: 'RADD Limited' }]);
    // Joining made a member of the one company: no second company, no second subscription.
    expect(await count(pg, 'companies')).toBe(1);
    expect(await count(pg, 'subscriptions')).toBe(1);
    // A colleague cannot start a rival company either.
    expect(await colleague.post('/v1/signup', signUpBody('janice@radd.co.ke', { companyName: 'Rival Ltd' }))).toEqual(closed);
  });

  it('keeps the owner-only actions with the owner: brand, payment details, locking and reopening books', async () => {
    const base = `/v1/companies/${companyId}`;
    // The colleague is an Accountant: allowed a great deal, none of these.
    expect((await colleague.put(`${base}/settings/brand`, { brandManagerId: null })).status).toBe(403);
    expect((await colleague.put(`${base}/settings/look`, { primaryColor: '#112233' })).status).toBe(403);
    expect((await colleague.put(`${base}/settings/payments/paystack`, { enabled: false })).status).toBe(403);
    expect((await colleague.put(`${base}/settings/payments/mpesa`, { enabled: false })).status).toBe(403);
    expect((await colleague.get(`${base}/settings/payments`)).body.canEdit).toBe(false);
    expect((await colleague.put(`${base}/settings/company`, { paymentInstructions: 'Pay the accountant instead' })).status).toBe(403);
    expect((await colleague.post(`${base}/books/lock`, { through: '2026-11-30' })).status).toBe(403);
    expect((await colleague.post(`${base}/books/unlock`, { reason: 'I would like to' })).status).toBe(403);

    expect((await owner.get(`${base}/settings/brand`)).body).toMatchObject({ isOwner: true, canBrand: true });
    expect((await owner.put(`${base}/settings/look`, { primaryColor: '#112233' })).status).toBe(200);
    expect((await owner.get(`${base}/settings/payments`)).body.canEdit).toBe(true);
    expect((await owner.put(`${base}/settings/company`, { paymentInstructions: 'Paybill 000000, account: invoice number' })).status).toBe(200);
    expect((await owner.post(`${base}/books/lock`, { through: '2026-11-30' })).body).toEqual({ lockedThrough: '2026-11-30' });
    expect((await owner.post(`${base}/books/unlock`, { through: '2026-10-31', reason: 'Late supplier bill for November' })).body).toEqual({ lockedThrough: '2026-10-31' });
  });

  it('still works a year on: no trial to run out, nothing to pay, nothing that can lapse', async () => {
    tick(400 * DAY);
    const { c } = await signIn(app, 'ian@radd.co.ke', OWNER_PASSWORD, ownerSecret);
    expect((await c.get(`/v1/companies/${companyId}/home`)).status).toBe(200);
    expect((await c.get(`/v1/companies/${companyId}/invoices`)).status).toBe(200);
    const sub = async () => (await pg.query(`select status, trial_ends_at, no_charge from subscriptions`)).rows;
    expect(await sub()).toEqual([{ status: 'active', trial_ends_at: null, no_charge: true }]);
    // The database itself refuses to move it into any state that could block the company.
    for (const change of [`status = 'past_due'`, `status = 'cancelled'`, `status = 'trialing'`, `trial_ends_at = '2027-12-31'`]) {
      await expect(pg.query(`update subscriptions set ${change}`), change).rejects.toThrow(/subscriptions_no_charge_stays_active/);
    }
    expect(await sub()).toEqual([{ status: 'active', trial_ends_at: null, no_charge: true }]);
    // And no answer the web app shows ever mentions a trial or a plan.
    const seen = JSON.stringify([(await c.get('/v1/me')).body, (await c.get(`/v1/companies/${companyId}/home`)).body, (await c.get('/v1/auth/options')).body]);
    expect(seen).not.toMatch(/trial|plan|subscription|past_due/i);
  });

  it('lets only one of two set-ups started together create the company', async () => {
    const other = await freshDb();
    const { deps: d } = await serve(other, RADD_PRIVATE);
    const results = await Promise.allSettled([
      provisionCompany(d, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD }),
      provisionCompany(d, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'ALREADY_SET_UP' });
    expect(await count(other, 'companies')).toBe(1);
    expect(await count(other, 'users')).toBe(1);
  });

  it('is refused by the database itself, in the same transaction, when the record appears after the API has looked', async () => {
    const racy = await freshDb();
    const { deps: setUp } = await serve(racy, RADD_PRIVATE);
    const { deps: mis } = await serve(racy, OPEN_PLATFORM);
    // An API with the settings missing looks for the record and finds none. Before its sign-up
    // transaction begins, the set-up command creates the private company and records it.
    let looked = false;
    const db: Database = {
      run: async (role, ctx, fn) => {
        const result = await mis.db.run(role, ctx, fn);
        if (!looked) {
          looked = true;
          await provisionCompany(setUp, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD });
        }
        return result;
      },
    };
    const late = buildApp({ ...mis, db });
    await late.ready();
    apps.push(late);
    expect(await new Client(late).post('/v1/signup', signUpBody('stranger@elsewhere.example', { companyName: 'Rival Ltd' }))).toEqual(closed);
    expect(looked).toBe(true);
    // Nothing of the refused sign-up was kept: no workspace, subscription, person or password beside RADD's.
    for (const table of ['companies', 'users', 'workspaces', 'subscriptions', 'user_credentials', 'private_deployment']) expect(await count(racy, table), table).toBe(1);
    expect(await count(racy, 'users', `email = 'stranger@elsewhere.example'`)).toBe(0);
  });

  it('uses for the set-up the lock number the database uses for every company', () => {
    // The two must be one number, or a set-up and a sign-up at the same moment would not wait for each other.
    const migration = migrations().find((m) => m.name === '0010_private_deployment.sql')!.sql;
    expect(migration).toContain(`pg_advisory_xact_lock_shared(${PROVISION_LOCK})`);
    expect(migration).toContain(`pg_advisory_xact_lock(${PROVISION_LOCK})`);
  });

  it('will not add its company to a database that already holds one', async () => {
    const used = await freshDb();
    const openApp = (await serve(used, OPEN_PLATFORM)).app;
    expect((await new Client(openApp).post('/v1/signup', signUpBody('first@radd.co.ke'))).status).toBe(201);
    const { deps: d } = await serve(used, RADD_PRIVATE);
    await expect(provisionCompany(d, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD })).rejects.toMatchObject({ code: 'ALREADY_SET_UP' });
    expect(await count(used, 'companies')).toBe(1);
    // Nor is that database recorded as private: it stays the open platform it was.
    expect(await count(used, 'private_deployment')).toBe(0);
    expect((await new Client(openApp).post('/v1/signup', signUpBody('second@radd.co.ke'))).status).toBe(201);
  });
});

// ------------------------------------- the settings against the database

describe('before it serves anyone, the API checks its settings against the database', () => {
  const OWNER_PASSWORD = 'Jacaranda blooms by October';
  let fresh: PGlite; // migrations applied, nothing else
  let privateDb: PGlite; // set up with npm run provision
  let openDb: PGlite; // one company from sign-up

  beforeAll(async () => {
    fresh = await freshDb();
    privateDb = await freshDb();
    await provisionCompany((await serve(privateDb, RADD_PRIVATE)).deps, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: OWNER_PASSWORD });
    openDb = await freshDb();
    expect((await new Client((await serve(openDb, OPEN_PLATFORM)).app).post('/v1/signup', signUpBody('first@radd.co.ke'))).status).toBe(201);
  }, 60_000); // Three databases, each with every migration: more than ten seconds on a busy machine.

  const check = (pg: PGlite, tenancy: Tenancy) => assertSettingsMatchDatabase(pgliteDatabase(pg), tenancy);

  it('starts when they agree', async () => {
    expect(await check(privateDb, RADD_PRIVATE)).toEqual({ privateCompany: true });
    // A private deployment not yet set up: it starts, closed to sign-up, and says the set-up is still to do.
    expect(await check(fresh, RADD_PRIVATE)).toEqual({ privateCompany: false });
    expect(await check(fresh, OPEN_PLATFORM)).toEqual({ privateCompany: false });
    expect(await check(openDb, OPEN_PLATFORM)).toEqual({ privateCompany: false });
    expect(await check(openDb, RADD_ONLY)).toEqual({ privateCompany: false });
  });

  it('stops when the database is private and the settings are not', async () => {
    for (const settings of [OPEN_PLATFORM, RADD_ONLY]) {
      await expect(check(privateDb, settings)).rejects.toThrow(ConfigError);
      await expect(check(privateDb, settings)).rejects.toThrow('This database belongs to a private deployment');
    }
  });

  it('stops when the settings name an owner other than the one in the database, without printing either', async () => {
    const other: Tenancy = { allowedEmailDomains: ['radd.co.ke'], ownerEmail: 'janice@radd.co.ke' };
    await expect(check(privateDb, other)).rejects.toThrow(ConfigError);
    await expect(check(privateDb, other)).rejects.toThrow('AXYON_OWNER_EMAIL does not name the owner');
    const message = await check(privateDb, other).then(() => '', (err: Error) => err.message);
    expect(message).not.toMatch(/ian@|janice@/);
  });

  it('stops when the settings say private and the database holds a company that the set-up did not create', async () => {
    await expect(check(openDb, RADD_PRIVATE)).rejects.toThrow(ConfigError);
    await expect(check(openDb, RADD_PRIVATE)).rejects.toThrow('A private deployment needs a database of its own');
  });

  it('stops when the database has not had the migration that holds the record', async () => {
    const old = new PGlite();
    open.push(old);
    for (const m of migrations().filter((m) => m.name < '0010')) await old.exec(m.sql);
    for (const settings of [OPEN_PLATFORM, RADD_PRIVATE]) {
      await expect(check(old, settings)).rejects.toThrow(ConfigError);
      await expect(check(old, settings)).rejects.toThrow('missing the latest migrations');
    }
  });

  it('passes on any other failure untouched, so the server stops without guessing', async () => {
    const down: Database = { run: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })) };
    const failure = await assertSettingsMatchDatabase(down, RADD_PRIVATE).then(() => null, (err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ConfigError);
  });

  it('changes nothing in the database by looking', async () => {
    for (const pg of [fresh, privateDb, openDb]) {
      const before = [await count(pg, 'companies'), await count(pg, 'private_deployment'), await count(pg, 'audit_log')];
      await check(pg, OPEN_PLATFORM).catch(() => undefined);
      await check(pg, RADD_PRIVATE).catch(() => undefined);
      expect([await count(pg, 'companies'), await count(pg, 'private_deployment'), await count(pg, 'audit_log')]).toEqual(before);
    }
  });
});

// ------------------------------------------------------ the set-up command

describe('the set-up command (npm run provision)', () => {
  const PASS = 'Flamingos on Lake Nakuru';

  function script(answers: string[]) {
    const asked: { question: string; hidden: boolean }[] = [];
    const said: string[] = [];
    const io: ProvisionIo = {
      interactive: true,
      ask: async (question, options) => {
        asked.push({ question, hidden: Boolean(options?.hidden) });
        return answers.shift() ?? '';
      },
      say: (line) => void said.push(line),
    };
    return { io, asked, said };
  }

  it('asks for the details, hides the password, creates the company and says what to do next', async () => {
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const { io, asked, said } = script(['  RADD Limited ', '', 'Ian Munywoki', PASS, PASS]);
    expect(await runProvision(io, deps)).toBe(0);
    expect(asked.map((a) => a.hidden)).toEqual([false, false, false, true, true]);
    expect(await count(pg, 'companies', `legal_name = 'RADD Limited' and kra_pin is null`)).toBe(1);
    const out = said.join('\n');
    expect(out).toContain('Done. RADD Limited is set up and will never be charged.');
    expect(out).toContain('sign in as ian@radd.co.ke');
    expect(out).not.toContain(PASS);

    // Run again: it says so plainly, before asking for anything, and changes nothing.
    const again = script(['Rival Ltd', '', 'Someone Else', PASS, PASS]);
    expect(await runProvision(again.io, deps)).toBe(1);
    expect(again.asked).toHaveLength(0);
    expect(again.said.join('\n')).toContain('This Axyon already has its company. Nothing was changed.');
    expect(await count(pg, 'companies')).toBe(1);
  });

  it('changes nothing when the passwords differ, the password is weak, or the deployment is not private', async () => {
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const mismatch = script(['RADD Limited', '', 'Ian Munywoki', PASS, `${PASS}!`]);
    expect(await runProvision(mismatch.io, deps)).toBe(1);
    expect(mismatch.said.join('\n')).toContain('The two passwords did not match. Nothing was changed.');

    const weak = script(['RADD Limited', '', 'Ian Munywoki', 'short', 'short']);
    expect(await runProvision(weak.io, deps)).toBe(1);
    expect(weak.said.at(-1)).toBe('Use at least 12 characters. Nothing was changed. Run the command again.');

    const { deps: openDeps } = await serve(pg, OPEN_PLATFORM);
    const notPrivate = script([]);
    expect(await runProvision(notPrivate.io, openDeps)).toBe(1);
    expect(notPrivate.asked).toHaveLength(0);
    expect(notPrivate.said.join('\n')).toContain('Set AXYON_DEPLOYMENT to private, with AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS');
    expect(await count(pg, 'companies')).toBe(0);
  });

  it('refuses to run where nobody is typing, before it asks, reads or looks up anything', async () => {
    // Fable L-3: `echo … | npm run provision` would leave the owner's password in a shell history.
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const piped = script(['RADD Limited', '', 'Ian Munywoki', PASS, PASS]);
    let lookedUp = 0;
    const watched = { ...deps, db: { run: ((...args) => (lookedUp++, deps.db.run(...args))) as Database['run'] } };
    expect(await runProvision({ ...piped.io, interactive: false }, watched)).toBe(1);
    expect(piped.asked).toHaveLength(0);
    expect(piped.said).toEqual([NOT_A_TERMINAL]);
    expect(lookedUp).toBe(0);
    for (const table of ['companies', 'users', 'user_credentials', 'private_deployment']) expect(await count(pg, table), table).toBe(0);
    // The same answers typed at a terminal are accepted, so it was the pipe that was refused.
    expect(await runProvision(script(['RADD Limited', '', 'Ian Munywoki', PASS, PASS]).io, deps)).toBe(0);
  });

  it('never reads a piped password: what was piped in stays unread', async () => {
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const answers = `RADD Limited\n\nIan Munywoki\n${PASS}\n${PASS}\n`;
    const pipe = new PassThrough(); // not a terminal, like `echo … |` or `< file`
    pipe.write(answers);
    const shown: string[] = [];
    const io = terminalIo(pipe, new Writable({ write: (chunk, _encoding, done) => (shown.push(String(chunk)), done()) }));
    expect(io.interactive).toBe(false);
    expect(await runProvision(io, deps)).toBe(1);
    expect(shown.join('')).toBe(`${NOT_A_TERMINAL}\n`);
    // Asked directly, it still reads nothing, for a hidden question or a plain one.
    await expect(io.ask('Password: ', { hidden: true })).rejects.toThrow(NOT_A_TERMINAL);
    await expect(io.ask('Company name: ')).rejects.toThrow(NOT_A_TERMINAL);
    io.close();
    expect(pipe.readableLength).toBe(Buffer.byteLength(answers));
    expect(shown.join('')).not.toContain(PASS);
    expect(await count(pg, 'companies')).toBe(0);
  });

  it('at a terminal, shows what is typed for the plain questions and never the password', async () => {
    // A stand-in for a terminal: it answers each question as it appears, as a person would.
    const typed = ['RADD Limited', '', 'Ian Munywoki', PASS, PASS];
    const keyboard = Object.assign(new PassThrough(), { isTTY: true });
    const shown: string[] = [];
    const screen = new Writable({
      write(chunk, _encoding, done) {
        const text = String(chunk);
        shown.push(text);
        if (text.endsWith(': ') && typed.length > 0) setImmediate(() => keyboard.write(`${typed.shift()}\r`));
        done();
      },
    });
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const io = terminalIo(keyboard, screen);
    expect(io.interactive).toBe(true);
    expect(await runProvision(io, deps)).toBe(0);
    io.close();
    const all = shown.join('');
    // The owner's name is printed nowhere by the command itself, so seeing it proves that typing at
    // a plain question is echoed. The password was typed the same way, twice, and is not there.
    expect(all).toContain('Ian Munywoki');
    expect(all).toContain('Done. RADD Limited is set up and will never be charged.');
    expect(all).not.toContain(PASS);
    expect(all).not.toContain('Flamingos');
    expect(typed).toHaveLength(0);
    expect(await count(pg, 'companies', `legal_name = 'RADD Limited'`)).toBe(1);
  });

  it('never shows the password when every answer is pasted at once, at the first question', async () => {
    // Fable review of pull request 10, L2: a paste at "Company name" used to echo the password twice.
    const keyboard = Object.assign(new PassThrough(), { isTTY: true });
    const shown: string[] = [];
    let pasted = false;
    const screen = new Writable({
      write(chunk, _encoding, done) {
        const text = String(chunk);
        shown.push(text);
        if (text === 'Company name: ' && !pasted) {
          pasted = true;
          setImmediate(() => keyboard.write(`RADD Limited\r\rIan Munywoki\r${PASS}\r${PASS}\r`));
        }
        done();
      },
    });
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const io = terminalIo(keyboard, screen);
    expect(await runProvision(io, deps)).toBe(0);
    io.close();
    const all = shown.join('');
    expect(all).not.toContain(PASS);
    for (const word of PASS.split(' ').filter((w) => w.length > 3)) expect(all).not.toContain(word);
    // The answer to the question that was waiting is shown; the rest, typed ahead, are not.
    expect(all).toContain('RADD Limited');
    expect(all).not.toContain('Ian Munywoki');
    expect(all).toContain('Done. RADD Limited is set up and will never be charged.');
    expect(await count(pg, 'companies', `legal_name = 'RADD Limited'`)).toBe(1);
  });

  it('never shows a password typed ahead of its question', async () => {
    // The plain answers are typed at their questions; both passwords before they are asked.
    const keyboard = Object.assign(new PassThrough(), { isTTY: true });
    const shown: string[] = [];
    const screen = new Writable({
      write(chunk, _encoding, done) {
        const text = String(chunk);
        shown.push(text);
        if (text === 'Company name: ') setImmediate(() => keyboard.write('RADD Limited\r'));
        if (text.startsWith('KRA PIN')) setImmediate(() => keyboard.write('\r'));
        if (text.startsWith('Owner’s full name')) setImmediate(() => keyboard.write(`Ian Munywoki\r${PASS}\r${PASS}\r`));
        done();
      },
    });
    const pg = await freshDb();
    const { deps } = await serve(pg, RADD_PRIVATE);
    const io = terminalIo(keyboard, screen);
    expect(await runProvision(io, deps)).toBe(0);
    io.close();
    const all = shown.join('');
    expect(all).toContain('Ian Munywoki');
    expect(all).not.toContain(PASS);
    expect(await count(pg, 'companies', `legal_name = 'RADD Limited'`)).toBe(1);
  });
});
