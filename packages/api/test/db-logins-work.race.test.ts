import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgDatabase, type Pools } from '../src/db.js';
import { connectionsOf, DB_LOGINS, DEFAULT_DB_CONNECTIONS, type LoginKey } from '../src/db-logins.js';
import { registerStandardJobs } from '../src/jobs.js';
import { loginProblems } from '../src/startup.js';
import { workerTick } from '../src/worker.js';
import { ownServer, serverPrograms, type OwnServer } from './db-logins-kit.js';
import { Client, line, makeKit, onboard, SK, stkCallback, type Kit } from './gate2-kit.js';

// The app itself on separate logins, on a real PostgreSQL of the test's own: every kind of work goes to a login that
// may do it, and one login that is full, or shut, leaves the others working.

const bin = await serverPrograms();

describe.skipIf(!bin)('the app on separate logins', () => {
  let s: OwnServer;
  let kit: Kit;
  const pools = {} as Record<LoginKey, pg.Pool>;
  let o: Awaited<ReturnType<typeof onboard>>;
  let clientId: string;
  const open = (most: (key: LoginKey) => number) => {
    for (const l of DB_LOGINS) {
      pools[l.key] = new pg.Pool({ connectionString: s.urlOf(l.key), max: most(l.key), connectionTimeoutMillis: 5_000, idleTimeoutMillis: 60_000 });
      pools[l.key].on('error', () => undefined);
    }
    return pools as Pools;
  };
  const close = () => Promise.all(Object.values(pools).map((p) => p.end()));
  const app = async (most: (key: LoginKey) => number) => {
    kit = await makeKit(Date.now(), { db: pgDatabase(open(most)) });
  };
  const anon = () => new Client(kit.app);
  const invoice = async () => {
    const r = await o.c.post(`${o.base}/invoices`, { clientId, issueDate: new Date(kit.clock.ms).toISOString().slice(0, 10), termsDays: 14, lines: [line('Support', 100_000)] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; gross: number };
  };
  const link = async (id: string) => (await o.c.post(`${o.base}/documents/invoice/${id}/link`)).body.token as string;

  beforeAll(async () => {
    s = await ownServer(bin!);
    expect(s.script('db-logins.sh', ['--make']).status).toBe(0);
    expect(s.script('rotate-db-password.sh', ['axyon_owner']).status).toBe(0);
    await s.migrate();
    registerStandardJobs();
  }, 180_000);
  afterAll(async () => {
    await kit?.close();
    await close();
    s?.stop();
  });

  it('does every kind of work with one connection for each login: nothing waits for a second inside the first', async () => {
    await app(() => 1);
    // Joining (a new company), then sign-in and people.
    o = await onboard(kit, 'ian@logins.example', 'Logins Ltd');
    expect((await o.c.get('/v1/me')).status).toBe(200);
    clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.example', phone: '0712345678' })).body.id;
    expect((await o.c.put(`${o.base}/settings/payments/paystack`, { publicKey: 'pk_test_abcdefghijklmnop', secretKey: SK, enabled: true })).status).toBe(200);
    expect((await o.c.put(`${o.base}/settings/payments/mpesa`, { enabled: true, type: 'paybill', shortcode: '174379', consumerKey: 'consumerKey123', consumerSecret: 'consumerSecret123', passkey: 'passkey-sandbox-123' })).status).toBe(200); // gitleaks:allow (made-up test key)
    // An invitation, taken up by someone new: people, public, sign-in and joining.
    const roleId = (await o.c.get(`${o.base}/team`)).body.roles.find((r: { name: string }) => r.name === 'Accountant').id;
    const token = (await o.c.post(`${o.base}/team/invitations`, { email: 'books@logins.example', roleId })).body.token;
    expect((await anon().get(`/v1/public/invitations/${token}`)).status).toBe(200);
    expect((await anon().post(`/v1/public/invitations/${token}/accept`, { name: 'Books', password: 'Long rains in Kisumu town' })).status).toBe(201);
    // A client pays online: their link (public), then the payment itself, which is nobody's work (system).
    const card = await invoice();
    const t = await link(card.id);
    expect((await anon().get(`/v1/public/documents/${t}`)).status).toBe(200);
    expect((await anon().get(`/v1/public/documents/${t}/pay`)).status).toBe(200);
    const started = await anon().post(`/v1/public/documents/${t}/pay/paystack`, {});
    expect(started.body, JSON.stringify(started.body)).toHaveProperty('reference');
    const ref = started.body.reference as string;
    kit.fake.paystack.set(ref, { status: 'success', reference: ref, amount: card.gross, currency: 'KES', id: 71, paidAt: new Date(kit.clock.ms).toISOString(), channel: 'card', fees: 100, domain: 'test' });
    expect((await anon().post(`/v1/public/documents/${t}/pay/paystack/verify`, { reference: ref })).body).toEqual({ status: 'succeeded' });
    const phone = await invoice();
    const t2 = await link(phone.id);
    expect((await anon().post(`/v1/public/documents/${t2}/pay/mpesa`, { phone: '0712 345 678' })).body).toMatchObject({ status: 'pending' });
    const push = kit.fake.stk.at(-1)!;
    expect((await anon().post(new URL(push.callbackUrl).pathname, stkCallback(push.checkoutId, 0, phone.gross / 100, 'SKLOGIN001'))).status).toBe(200);
    await kit.flush();
    for (const i of [card, phone]) expect((await o.c.get(`${o.base}/invoices/${i.id}`)).body).toMatchObject({ status: 'paid' });
    // Posted by nobody: a provider told us.
    expect((await s.admin(`select origin, prepared_by, confirmed_by, state from arrivals order by origin`)).rows).toEqual(['mpesa', 'paystack'].map((origin) => ({ origin, prepared_by: null, confirmed_by: null, state: 'confirmed' })));
    // A pass of every background job: the worker's login asks and records, the system's does the company's work.
    const day = new Date(kit.clock.ms).toISOString().slice(0, 10);
    const repeat = await o.c.post(`${o.base}/recurring-invoices`, { clientId, frequency: 'monthly', dayOfMonth: Number(day.slice(8)), startDate: day, lines: [line('Retainer', 50_000)] });
    expect(repeat.status, JSON.stringify(repeat.body)).toBe(201);
    const out = await workerTick(kit.deps, 'test');
    expect(Object.keys(out).length).toBeGreaterThan(7);
    expect(Object.entries(out).filter(([, v]) => !['ok', 'skipped'].includes(v))).toEqual([]);
    expect((await s.admin(`select count(*)::int as n from recurring_invoice_drafts`)).rows[0]!.n).toBe(1);
    expect((await anon().get('/ready')).body).toEqual({ ok: true });
  }, 120_000);

  it('leaves nothing on a connection after a request, or after one that failed', async () => {
    expect((await o.c.get(`${o.base}/clients`)).status).toBe(200);
    expect((await o.c.post(`${o.base}/invoices`, { clientId, lines: [] })).status).toBe(400);
    for (const l of DB_LOGINS) {
      const { rows } = await pools[l.key].query(`select current_user::text as u, current_setting('role') as r, coalesce(current_setting('app.company_id', true), '') as c, coalesce(current_setting('app.user_id', true), '') as p, coalesce(current_setting('app.run_id', true), '') as run`);
      expect(rows[0], l.login).toEqual({ u: l.login, r: 'none', c: '', p: '', run: '' });
    }
  });

  it('a login that is full leaves the others working', async () => {
    await kit.close();
    await close();
    const signedIn = o.c.cookie;
    await app((key) => connectionsOf(DEFAULT_DB_CONNECTIONS, key));
    o = { ...o, c: new Client(kit.app) };
    o.c.cookie = signedIn;
    const t = await link((await invoice()).id);
    // Every connection people have is taken by slow work: sign-in, links and payments go on.
    const slow = await Promise.all(Array.from({ length: connectionsOf(DEFAULT_DB_CONNECTIONS, 'people') }, () => pools.people.connect()));
    expect((await anon().post('/v1/auth/login', { email: 'books@logins.example', password: 'Long rains in Kisumu town' })).status).toBe(200);
    expect((await anon().get(`/v1/public/documents/${t}`)).status).toBe(200);
    expect((await anon().get(`/v1/public/documents/${t}/pay`)).status).toBe(200);
    expect((await anon().get('/ready')).status).toBe(503);
    for (const c of slow) c.release();
    // Two of sign-in's three are held: staff, who are looked up there at every request, go on.
    const held = await Promise.all([pools.auth.connect(), pools.auth.connect()]);
    const all = await Promise.all(Array.from({ length: 8 }, () => o.c.get(`${o.base}/clients`)));
    expect(all.map((r) => r.status)).toEqual(Array(8).fill(200));
    // And a flood of links takes only the links' own.
    const links = await Promise.all([pools.public.connect(), pools.public.connect()]);
    expect((await o.c.get(`${o.base}/clients`)).status).toBe(200);
    for (const c of [...held, ...links]) c.release();
  }, 60_000);

  it('goes on when a password is changed under it, and says so when it no longer has the right one', async () => {
    const each = DB_LOGINS.map((l) => ({ key: l.key, sql: pools[l.key] as never }));
    const env = Object.fromEntries(DB_LOGINS.map((l) => [l.url, s.urlOf(l.key)]));
    expect(await loginProblems(each, env)).toEqual({ problems: [], notes: [] });
    expect((await o.c.get(`${o.base}/clients`)).status).toBe(200);
    const was = s.urlOf('worker');
    expect(s.script('rotate-db-password.sh', ['axyon_worker_api']).status).toBe(0);
    expect(s.urlOf('worker')).not.toBe(was);
    // The connections it has are as good as before.
    expect((await anon().get('/ready')).status).toBe(200);
    // Once they are gone, this API's old password opens no new one. Only that login is out, and it is named.
    await s.admin(`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'axyon_worker_api'`);
    await new Promise((r) => setTimeout(r, 200));
    expect((await anon().get('/ready')).status).toBe(503);
    expect((await o.c.get(`${o.base}/clients`)).status).toBe(200);
    const { problems } = await loginProblems(each, env);
    expect(problems).toEqual([expect.stringMatching(/^Could not check database axyon on 127\.0\.0\.1:\d+ as axyon_worker_api \(AXYON_WORKER_DATABASE_URL\): password authentication failed for user "axyon_worker_api"/)]);
    expect(problems.join()).not.toMatch(/[0-9a-f]{64}/);
  }, 60_000);

  it('one login can be shut in an incident, and the rest of Axyon works on', async () => {
    const sql = `alter role axyon_public_api nologin; select pg_terminate_backend(pid) from pg_stat_activity where usename = 'axyon_public_api';`;
    expect(s.psql(sql).status).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    expect((await anon().get(`/v1/public/documents/${'A'.repeat(43)}`)).status).toBe(500);
    expect((await o.c.get(`${o.base}/clients`)).status).toBe(200);
    expect(s.psql('alter role axyon_public_api login;').status).toBe(0);
    expect((await anon().get(`/v1/public/documents/${'A'.repeat(43)}`)).status).toBe(404);
  });

});
