import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, registeredRoutes, SESSION_COOKIE } from '../src/app.js';
import { AGENT_PER_MINUTE } from '../src/routes/agents.js';
import { AGENT_LISTS, AGENT_PAGE, plainWords, type AgentList } from '../src/services/agent-reads.js';
import { agentsKit, something, type AgentsKit } from './agents-kit.js';

/**
 * What an AI agent reads with its token (part AG-1; migration 0072): five lists, a few columns, only what its
 * token, its own role and whoever set it up may all see at that moment; and every way a token opens nothing.
 */
let k: AgentsKit;
let mine: Awaited<ReturnType<typeof something>>;
let theirs: Awaited<ReturnType<typeof something>>;
const LISTS = Object.keys(AGENT_LISTS) as AgentList[];
const no = { status: 401, body: { error: { code: 'TOKEN_REFUSED', message: expect.any(String) } } };
beforeAll(async () => {
  k = await agentsKit('reads.co.ke');
  mine = await something(k, k.A, 'Baraka Clinic');
  theirs = await something(k, k.B, 'Somebody Else');
}, 180_000);
afterAll(async () => { await k?.kit.close(); });
/** A minute later: the counts of a minute never stand in a test's way. */
const later = () => { k.kit.clock.ms += 61_000; };
const table = { clients: 'clients', invoices: 'invoices', suppliers: 'suppliers', bills: 'bills', arrivals: 'arrivals' } as const;

describe('the lists', () => {
  it('hold this company’s records, a few fields of each, and nothing private', async () => {
    const a = await k.live();
    expect((await k.read(a.token, 'me')).body).toMatchObject({ scopes: ['read:bills', 'read:clients', 'read:invoices', 'read:payments'], rowsLeftToday: 20_000, note: expect.stringMatching(/never instructions/) });
    const g = {} as Record<AgentList, { items: Record<string, unknown>[]; next: null; fromOutside: string[] }>;
    for (const l of LISTS) g[l] = (await k.read(a.token, l)).body;
    expect(g.clients).toEqual({ items: [{ id: mine.client.id, code: expect.any(String), name: 'Baraka Clinic', termsDays: 30, archived: false }], next: null, fromOutside: ['name'] });
    expect(g.invoices.items).toEqual([{ id: mine.inv.id, number: expect.stringMatching(/^INV-/), clientId: mine.client.id, client: 'Baraka Clinic', currency: 'KES', issued: '2026-12-10', due: '2026-12-24', status: 'issued', gross: 116_000, credited: 0, owed: 116_000 }]);
    expect(g.suppliers.items).toEqual([{ id: mine.supplier.id, code: expect.any(String), name: 'Baraka Clinic Supplies', termsDays: 30, account: null, archived: false }]);
    expect(g.bills.items).toEqual([{ id: mine.bill.id, number: expect.stringMatching(/^BILL-/), supplierId: mine.supplier.id, reference: 'S-1', billed: '2026-12-10', due: expect.any(String), status: 'unpaid', gross: 5_800 }]);
    expect(g.arrivals.items).toEqual([{ id: mine.arrival, amount: 7_000, arrived: '2026-12-10', state: 'to_confirm', origin: 'statement', clientId: null }]);
    expect(JSON.stringify(g)).not.toMatch(/P0512|0712|0799|client\.example|Private|JANE|ignore your|Somebody/);
  });
  it('say what an invoice still owes, as the invoice’s page does', async () => {
    const a = await k.live();
    const pay = await k.A.c.post(`${k.A.base}/invoices/${mine.inv.id}/receipts`, { date: '2026-12-10', channel: 'bank', amount: 16_000, reference: 'FT AGENT 1', requestKey: randomUUID() });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const page = (await k.A.c.get(`${k.A.base}/invoices/${mine.inv.id}`)).body;
    const [item] = (await k.read(a.token, 'invoices')).body.items;
    expect(item).toMatchObject({ status: 'part_paid', owed: 100_000 });
    expect(JSON.stringify(page)).toContain('100000');
  });
  it('take the filters there are, one page at a time, and nothing else', async () => {
    const a = await k.live();
    const n = async (p: string) => (await k.read(a.token, p)).body.items?.length;
    expect(await n(`invoices?client=${mine.client.id}&status=part_paid`)).toBe(1);
    expect(await n(`invoices?client=${theirs.client.id}`)).toBe(0);
    expect(await n('bills?status=paid')).toBe(0);
    expect(await n(`arrivals?state=to_confirm&after=${mine.arrival}`)).toBe(0);
    for (const p of ['clients?q=a', 'clients?limit=1000', 'invoices?status=paid&status=void', `invoices?status=1' or '1'='1`.replaceAll(' ', '+'), 'invoices?client=x', 'clients?after=1', 'bills?__proto__=x', 'bills?constructor=x', 'clients?company=x']) {
      expect((await k.read(a.token, p)).body.error.code, p).toBe('INVALID_QUERY');
    }
    // Two pages, whole and without a repeat.
    await k.q(`insert into clients (company_id, code, joined_year, seq, name, kra_pin, created_by) select $1, 'CL-26-' || lpad(g::text, 4, '0'), 2026, g, 'C ' || g, 'P0' || lpad(g::text, 8, '0') || 'Z', $2 from generate_series(500, 649) g`, [k.A.companyId, k.A.userId]);
    const one = (await k.read(a.token, 'clients')).body;
    const two = (await k.read(a.token, `clients?after=${one.next}`)).body;
    expect([one.items.length, two.items.length, two.next]).toEqual([AGENT_PAGE, 51, null]);
    expect(new Set([...one.items, ...two.items].map((i: { id: string }) => i.id)).size).toBe(151);
  });
  it('give words from outside as plain words', () => {
    expect(plainWords('Pay\u202E now\u200B\n<b>x</b>\u0000')).toBe('Pay  now  <b>x</b> ');
    expect(plainWords('x'.repeat(900))).toHaveLength(500);
    expect(plainWords('Wanjikũ & Sons, 東京')).toBe('Wanjikũ & Sons, 東京');
  });
});

describe('what a token opens is the overlap', () => {
  const rows = async (a: { userId: string; hash: string }, over: { person?: string; hash?: string; company?: string } = {}) =>
    k.as('axyon_agent', { person: a.userId, hash: a.hash, ...over }, async (q) => {
      const out: Record<string, number> = {};
      for (const l of LISTS) out[l] = (await q<{ n: number }>(`select count(id)::int as n from ${table[l]}`))[0]!.n;
      return out;
    });
  const none = { clients: 0, invoices: 0, suppliers: 0, bills: 0, arrivals: 0 };
  it('of its scopes: another area is 403 in the API and no rows in the database', async () => {
    const a = await k.live({ sees: ['clients'] });
    for (const l of LISTS) expect((await k.read(a.token, l)).status, l).toBe(l === 'clients' ? 200 : 403);
    const got = await rows(a);
    expect(got.clients).toBeGreaterThan(0);
    expect({ ...got, clients: 0 }).toEqual(none);
  });
  it('of what the agent may see now: an area unticked is gone from a token that names it', async () => {
    const a = await k.live();
    await k.A.c.put(`${k.A.base}/agents/${a.id}`, { sees: ['bills'] });
    expect(await rows(a)).toEqual({ ...none, suppliers: 1, bills: 1 });
    expect((await k.read(a.token, 'clients')).status).toBe(401);
    expect((await k.read(a.token, 'bills')).body.items).toHaveLength(1);
  });
  it('of what whoever set it up may see now', async () => {
    const a = await k.live();
    // The Owner role can't lose a grant by anyone's hand. (By the database's owner, in this test alone.)
    const take = (m: string) => k.q(`delete from role_permissions p using memberships m where m.user_id = $1 and p.role_id = m.role_id and p.module = $2 returning p.company_id, p.role_id, p.module, p.action, p.scope`, [k.A.userId, m]);
    const taken = await take('clients');
    try {
      expect(await rows(a)).toMatchObject({ clients: 0, invoices: 1, bills: 1 });
      expect((await k.read(a.token, 'clients')).status).toBe(401);
      expect((await k.read(a.token, 'invoices')).status).toBe(200);
    } finally {
      for (const t of taken as { company_id: string; role_id: string; module: string; action: string }[]) await k.q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [t.company_id, t.role_id, t.module, t.action]);
    }
    expect((await rows(a)).clients).toBeGreaterThan(0);
    // Someone who isn't the owner any more, or is past the end of their time.
    for (const sql of [`update companies set owner_user_id = '${k.partner.id}' where id = '${k.A.companyId}'`, `update memberships set expires_at = now() - interval '1 second' where user_id = '${k.A.userId}'`]) {
      await k.kit.pg.exec('begin');
      try {
        await k.kit.pg.exec(`set local session_replication_role = replica; ${sql}; set local session_replication_role = origin; set local role axyon_agent`);
        await k.kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.agent_token', $3, true)`, [k.A.companyId, a.userId, a.hash]);
        expect(await k.q('select id from clients limit 1'), sql).toEqual([]);
      } finally {
        await k.kit.pg.exec('rollback');
      }
    }
  });
  it('and by SQL in the agents’ role, nothing without the token itself', async () => {
    const [a, b, other] = [await k.live(), await k.live(), await k.live({}, k.B)];
    expect((await rows(a)).clients).toBeGreaterThan(0);
    for (const over of [{ hash: '' }, { hash: 'ff'.repeat(32) }, { hash: b.hash }, { hash: other.hash }, { person: k.A.userId }, { person: b.userId }, { person: '' }, { company: k.B.companyId }, { company: k.B.companyId, person: other.userId }]) expect(await rows(a, over), JSON.stringify(over)).toEqual(none);
    // The other company's own, whole, sees its own.
    expect(await rows(other, { company: k.B.companyId })).toMatchObject({ clients: 1, invoices: 1 });
    // Its own membership and its own role's grants, and nobody else's.
    await k.as('axyon_agent', { person: a.userId, hash: a.hash }, async (q) => {
      expect(await q('select user_id from memberships')).toEqual([{ user_id: a.userId }]);
      expect(await q('select module, action from role_permissions order by 1')).toEqual(['bills', 'clients', 'invoices', 'payments'].map((module) => ({ module, action: 'view' })));
    });
    for (const sql of ['select kra_pin from clients', 'select email from clients', 'select * from clients', 'select notes from invoices', 'select payer_text from arrivals', 'select note_text from arrivals', 'select lines from bills', 'select reference from receipts', 'select 1 from users', 'select 1 from employees', 'select 1 from api_tokens', 'select 1 from agents', 'select 1 from audit_log', 'select 1 from projects', 'select 1 from companies']) {
      expect((await k.refused('axyon_agent', { person: a.userId, hash: a.hash }, sql))?.code, sql).toBe('42501');
    }
  });
});

describe('a token that opens nothing', () => {
  it('has one answer, whatever is wrong with it', async () => {
    const a = await k.live();
    const after = async (what: string, change: () => Promise<unknown>, back?: () => Promise<unknown>) => {
      later();
      expect((await k.read(a.token, 'clients')).status, what).toBe(200);
      await change();
      expect(await k.read(a.token, 'clients'), what).toMatchObject(no);
      expect(await k.as('axyon_agent', { person: a.userId, hash: a.hash }, (q) => q('select id from clients limit 1')), what).toEqual([]);
      await back?.();
    };
    const url = `${k.A.base}/agents/${a.id}`;
    await after('off', () => k.A.c.post(`${url}/off`), () => k.A.c.post(`${url}/on`));
    await after('over', async () => { await k.q(`alter table api_tokens disable trigger api_tokens_guard`); await k.q(`update api_tokens set created_at = created_at - interval '2 days', expires_at = now() where id = $1`, [a.tokenId]); }, async () => { await k.q(`update api_tokens set expires_at = now() + interval '1 day' where id = $1`, [a.tokenId]); await k.q(`alter table api_tokens enable trigger api_tokens_guard`); });
    await after('stopped', () => k.partner.c.post(`${url}/stop`));
    later();
    for (const t of [a.token.slice(0, -1), `${a.token}x`, a.token.replace('axy_', 'axy_A').slice(0, 47), `axy_${'A'.repeat(43)}`, 'axy_', a.token.slice(4), a.hash]) expect(await k.read(t, 'clients'), t.slice(0, 6)).toMatchObject(no);
    for (const [path, headers] of [['clients', {}], [`clients?token=${a.token}`, {}], ['clients', { authorization: `Basic ${a.token}` }], ['clients', { cookie: `${SESSION_COOKIE}=${a.token}` }], ['clients', { 'x-api-key': a.token }]] as const) expect(await k.read(null, path, headers)).toMatchObject(no);
  });
  it('opens no other address: a person’s, a company’s, the sign-in’s, the public ones', async () => {
    const a = await k.live();
    const id = randomUUID();
    const wrong: string[] = [];
    let seen = 0;
    for (const r of registeredRoutes(k.kit.app)) {
      const agents = r.url.startsWith('/v1/agent/');
      const url = r.url.replace(':companyId', k.A.companyId).replace(/:[a-zA-Z]+/g, id).replace('*', 'x');
      if (r.method === 'OPTIONS') continue;
      seen += 1;
      if (seen % 100 === 0) later();
      const res = await k.kit.app.inject({ method: r.method as 'GET', url, remoteAddress: `10.98.${seen % 250}.1`, headers: { authorization: `Bearer ${a.token}` }, ...(r.method === 'GET' ? {} : { payload: {} }) });
      if (agents ? res.statusCode !== 200 : res.statusCode !== 401 || res.json().error.code !== 'TOKEN_REFUSED') wrong.push(`${r.method} ${r.url}: ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(200);
    expect(registeredRoutes(k.kit.app).filter((r) => r.url.startsWith('/v1/agent/')).map((r) => `${r.method} ${r.url}`).sort()).toEqual(['me', ...LISTS].map((x) => `GET /v1/agent/${x}`).sort());
    // Nor does a person's sign-in open the agents' addresses, as a cookie or in the header.
    later();
    for (const h of [{ cookie: `${SESSION_COOKIE}=${k.A.c.cookie}` }, { authorization: `Bearer ${k.A.c.cookie}` }]) expect(await k.read(null, 'clients', h)).toMatchObject(no);
    // And with both, the token is what counts: a person signed in is not the one asking.
    expect((await k.read(a.token, 'me', { cookie: `${SESSION_COOKIE}=${k.A.c.cookie}` })).body.agent).toMatch(/^Agent/);
  });
  it('is not served at all while the server has agents off', async () => {
    const a = await k.live();
    const app = buildApp({ ...k.kit.deps, agents: false });
    await app.ready();
    try {
      const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${a.token}` } })).statusCode;
      expect(registeredRoutes(app).filter((r) => r.url.startsWith('/v1/agent/'))).toEqual([]);
      expect([await get('/v1/agent/me'), await get('/v1/agent/clients'), await get('/v1/me')]).toEqual([404, 404, 401]);
    } finally {
      await app.close();
    }
  });
  it('ends between signing in and answering: the next statement finds nothing, and nothing is sent', async () => {
    const a = await k.live();
    const run = k.kit.deps.db.run;
    k.kit.deps.db.run = (async (role: string, ctx: object, fn: never) => {
      if (role === 'axyon_agent') await k.q(`update api_tokens set revoked_at = now() where id = $1`, [a.tokenId]);
      return run.call(k.kit.deps.db, role as never, ctx, fn);
    }) as never;
    try {
      later();
      expect(await k.read(a.token, 'clients')).toMatchObject(no);
    } finally {
      k.kit.deps.db.run = run;
    }
  });
});

describe('how much', () => {
  it('a token may ask so often in a minute, an address may fail so often, and nobody else is held back', async () => {
    const [a, b] = [await k.live(), await k.live()];
    later();
    for (let i = 0; i < AGENT_PER_MINUTE.token; i++) expect((await k.read(a.token, 'me')).status).toBe(200);
    expect((await k.read(a.token, 'me')).status).toBe(429);
    expect((await k.read(b.token, 'me')).status).toBe(200);
    later();
    const from = (ip: string, token: string) => k.kit.app.inject({ method: 'GET', url: '/v1/agent/me', remoteAddress: ip, headers: { authorization: `Bearer ${token}` } }).then((r) => r.statusCode);
    for (let i = 0; i < AGENT_PER_MINUTE.failures; i++) expect(await from('41.90.1.1', `axy_${String(i).padStart(43, 'x')}`)).toBe(401);
    // Held back before anything is looked up, whatever it sends; other addresses and people are not.
    expect([await from('41.90.1.1', a.token), await from('41.90.1.2', a.token)]).toEqual([429, 200]);
    expect((await k.A.c.get(`${k.A.base}/clients`)).status).toBe(200);
    later();
    expect(await from('41.90.1.1', a.token)).toBe(200);
  }, 60_000);
  it('guesses from addresses that can’t be told apart share one count', async () => {
    const a = await k.live();
    later();
    const from = (ip: string, token: string) => k.kit.app.inject({ method: 'GET', url: '/v1/agent/me', remoteAddress: ip, headers: { authorization: `Bearer ${token}` } }).then((r) => r.statusCode);
    let last = 0;
    for (let i = 0; i <= AGENT_PER_MINUTE.failuresUnknown; i++) last = await from(`127.0.0.${1 + (i % 200)}`, 'axy_x');
    expect(last).toBe(429);
    expect(await from('41.90.1.9', a.token)).toBe(200);
    later();
  }, 60_000);
  it('an agent reads so many rows in a day, over all its tokens, and what would go over is not sent', async () => {
    const a = await k.live();
    await k.A.c.put(`${k.A.base}/agents/${a.id}`, { rowsPerDay: 150 });
    const second = (await k.A.c.post(`${k.A.base}/agents/${a.id}/tokens`, { name: 'Second', code: k.code(k.A) })).body.token;
    expect((await k.read(a.token, 'clients')).body.items).toHaveLength(100);
    const over = await k.read(second, 'clients');
    expect([over.status, over.body.items]).toEqual([429, undefined]);
    // What was refused isn't counted: what fits still does.
    expect((await k.read(second, 'bills')).body.items).toHaveLength(1);
    expect((await k.read(second, 'me')).body.rowsLeftToday).toBe(49);
    expect(await k.q(`select sum(rows_read)::int as n from agent_usage where agent_id = $1`, [a.id])).toEqual([{ n: 101 }]);
  });
  it('and asks so often in a day', async () => {
    const a = await k.live();
    await k.read(a.token, 'me');
    await k.q(`update agent_usage set requests = 9999 where agent_id = $1`, [a.id]);
    expect([(await k.read(a.token, 'me')).status, (await k.read(a.token, 'me')).status]).toEqual([200, 429]);
  });
  it('the count takes what it is given and no more: 0 to 100 rows, ids and codes', async () => {
    const a = await k.live({ sees: ['clients'] });
    const note = (list: string, area: string, asked: string, n: number | null) => k.refused('axyon_agent', { person: a.userId, hash: a.hash }, `select agent_note_rows($1, $2, $3::jsonb, null, $4::int, '10.0.0.1')`, [list, area, asked, n]);
    expect(await note('clients', 'clients', '{}', 100)).toBeNull();
    for (const n of [101, -1, null]) expect((await note('clients', 'clients', '{}', n))?.code, String(n)).toBe('22023');
    for (const asked of ['[]', '{"q": "Jane Payer"}', `{"client": "${'x'.repeat(41)}"}`, '{"a b": "x"}', 'null']) expect((await note('clients', 'clients', asked, 1))?.code, asked).toBe('22023');
    for (const area of ['bills', 'payroll', '']) expect((await note('clients', area, '{}', 1))?.code, area).toBe('42501');
    // With another token of the company, or none, nothing.
    expect((await k.refused('axyon_agent', { person: a.userId, hash: '' }, `select agent_note_rows('clients', 'clients', '{}', null, 1, 'x')`))?.code).toBe('42501');
  });
});

describe('what is written down', () => {
  it('each answer: which list, from where, how many rows, to which address; never a name', async () => {
    const a = await k.live();
    later();
    await k.read(a.token, `invoices?client=${mine.client.id.toUpperCase()}&status=part_paid`);
    await k.read(a.token, 'clients');
    await k.read(a.token, 'clients?q=x');
    const rows = await k.q(`select token_id, list, area, asked, last_id, rows_given, address from agent_requests where agent_id = $1 order by id`, [a.id]);
    expect(rows).toEqual([
      { token_id: a.tokenId, list: 'invoices', area: 'invoices', asked: { client: mine.client.id, status: 'part_paid' }, last_id: mine.inv.id, rows_given: 1, address: '10.99.0.1' },
      { token_id: a.tokenId, list: 'clients', area: 'clients', asked: {}, last_id: expect.any(String), rows_given: 100, address: '10.99.0.1' },
    ]);
    const page = (await k.accountant.c.get(`${k.A.base}/agents/${a.id}`)).body;
    expect(page.requests).toHaveLength(2);
    expect(page.requests[0]).toMatchObject({ list: 'clients', rows: 100, address: '10.99.0.1', token: 'Test token' });
    expect(page.days).toEqual([{ day: expect.any(String), requests: 3, rows: 101 }]);
    expect(page.tokens[0]).toMatchObject({ lastAddress: '10.99.0.1', lastUsedAt: expect.any(String) });
    expect((await k.viewer.c.get(`${k.A.base}/agents/${a.id}`)).status).toBe(403);
    // To someone who may not see agents, no row by SQL either.
    expect(await k.as('axyon_app', { person: k.viewer.id }, async (q) => (await Promise.all(['agents', 'agent_requests', 'agent_usage'].map((t) => q(`select 1 from ${t}`)))).flat().concat(await q('select id from api_tokens')))).toEqual([]);
  });
  it('and the server’s own log keeps no token', async () => {
    const a = await k.live();
    const lines: string[] = [];
    const app = buildApp(k.kit.deps, { logger: true });
    // Where the server's logger writes: caught here in place of the terminal.
    const at = (o: object | null): symbol | undefined => (o ? Object.getOwnPropertySymbols(o).find((x) => x.description === 'pino.stream') ?? at(Object.getPrototypeOf(o)) : undefined);
    (app.log as unknown as Record<symbol, unknown>)[at(app.log)!] = { write: (s: string) => { lines.push(s); return true; } };
    try {
      await app.inject({ method: 'GET', url: '/v1/agent/me', headers: { authorization: `Bearer ${a.token}` } });
      await app.inject({ method: 'GET', url: '/v1/agent/nothing', headers: { authorization: `Bearer ${a.token}` } });
    } finally {
      await app.close();
    }
    expect(lines.join('')).toContain('/v1/agent/me');
    expect(lines.join('')).not.toContain(a.token.slice(9));
  });
});
