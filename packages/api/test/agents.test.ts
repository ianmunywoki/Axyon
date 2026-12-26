import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentsFromEnv } from '../src/agents-switch.js';
import { AGENT_AREAS, agentsForgetJob, MAX_AGENTS, MAX_TOKENS, ROWS_PER_DAY, TOKEN_DAYS } from '../src/services/agents.js';
import { MODULES } from '../src/services/permissions.js';
import { agentsKit, type AgentsKit } from './agents-kit.js';

/**
 * Settings › AI agents, for people (part AG-1; migration 0072): who may make an agent, let it do more, stop it
 * and give it a token, by the API and by SQL as the app's own role; and what the audit log says of it.
 * What an agent then reads: agents-token.test.ts.
 */
let k: AgentsKit;
let A: AgentsKit['A'];
beforeAll(async () => { k = await agentsKit('people.co.ke'); A = k.A; }, 180_000);
afterAll(async () => { await k?.kit.close(); });

const owner = () => ({ person: A.userId });
const partner = () => ({ person: k.partner.id });
const log = (target: string) => k.q<{ action: string; actor_id: string | null; via_kind: string | null; detail: Record<string, unknown> }>(`select action, actor_id, via_kind, detail from audit_log where target_id = $1 order by id`, [target]);
const HASH = `decode(repeat('ab', 32), 'hex')`;
const addToken = (agent: string, over: { scopes?: string; ends?: string; hash?: string; company?: string } = {}) =>
  `insert into api_tokens (company_id, agent_id, name, token_hash, prefix, scopes, expires_at) values ('${over.company ?? A.companyId}', '${agent}', 'By hand', ${over.hash ?? HASH}, 'axy_abcd', ${over.scopes ?? `array['read:clients']`}, ${over.ends ?? `now() + interval '1 day'`})`;

describe('making an agent', () => {
  it('is the registered owner’s alone, and gives it an account, a role of its own, and nothing else', async () => {
    for (const who of [k.accountant, k.partner, k.viewer]) expect((await who.c.post(`${A.base}/agents`, { name: 'Mine', sees: ['clients'] })).status).toBe(403);
    const r = await A.c.post(`${A.base}/agents`, { name: 'Bank agent', sees: ['payments', 'invoices'], status: 'on', setUpBy: k.viewer.id, companyId: k.B.companyId });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: 'Bank agent', status: 'off', sees: ['invoices', 'payments'], rowsPerDay: 20_000, setUpBy: 'Ian Owner', tokens: [], canRun: true, canOwn: true });
    const [row] = await k.q(`select u.is_agent, u.email, u.display_name, m.is_agent as member_agent, m.status, r.for_agents, a.set_up_by, a.company_id,
        (select array_agg(p.module || ':' || p.action || ':' || p.scope order by 1) from role_permissions p where p.role_id = a.role_id) as grants
      from agents a join users u on u.id = a.user_id join memberships m on m.user_id = u.id and m.role_id = a.role_id join roles r on r.id = a.role_id where a.id = $1`, [r.body.id]);
    expect(row).toEqual({ is_agent: true, email: `agent-${r.body.id}@agents.invalid`, display_name: 'Bank agent (AI agent)', member_agent: true, status: 'active', for_agents: true, set_up_by: A.userId, company_id: A.companyId, grants: ['invoices:view:all', 'payments:view:all'] });
    expect(await log(r.body.id)).toEqual([{ action: 'agent.made', actor_id: A.userId, via_kind: null, detail: { name: 'Bank agent', sees: ['invoices', 'payments'], rowsPerDay: 20_000 } }]);
    // Its role is on no page about people's roles, and can't be given to one.
    const role = (await k.q<{ r: string }>(`select role_id as r from agents where id = $1`, [r.body.id]))[0]!.r;
    expect(JSON.stringify([(await A.c.get(`${A.base}/roles`)).body, (await A.c.get(`${A.base}/team`)).body])).not.toMatch(new RegExp(`${role}|Bank agent|AI agent [0-9a-f]`));
    expect((await A.c.post(`${A.base}/team/invitations`, { email: 'x@people.co.ke', roleId: role })).status).toBe(400);
    expect((await A.c.put(`${A.base}/team/members/${k.viewer.id}`, { roleId: role })).status).toBe(400);
    expect((await A.c.put(`${A.base}/roles/${role}`, { grants: ['bills:view', 'bills:create'] })).status).toBe(404);
  });
  it('takes only what is on the list, a plain name that is nobody’s, and so many', async () => {
    const make = (over: object) => A.c.post(`${A.base}/agents`, { name: 'Another', sees: ['clients'], ...over });
    for (const sees of [undefined, [], 'clients', ['payroll'], ['clients', 'users'], [1], ['hr'], ['agents'], ['settings']]) expect((await make({ sees })).body.error.code, String(sees)).toBe('INVALID_AREAS');
    k.kit.clock.ms += 61_000;
    for (const name of ['', '  ', 'x'.repeat(61), 'Bank\u200Bagent', 'Bаnk agent' /* a Cyrillic а */, '<b>x</b>', 7]) expect((await make({ name })).body.error.code, String(name)).toBe('INVALID_NAME');
    for (const name of ['bank AGENT', 'Ian owner', 'viewer']) expect((await make({ name })).body.error.code, name).toBe('NAME_TAKEN');
    k.kit.clock.ms += 61_000;
    for (const rowsPerDay of [99, 20_001, 1.5, '200']) expect((await make({ rowsPerDay })).body.error.code).toBe('INVALID_ROWS');
    const have = (await k.q<{ n: number }>(`select count(*)::int as n from agents where company_id = $1`, [A.companyId]))[0]!.n;
    const ids: string[] = [];
    for (let i = have; i < MAX_AGENTS; i++) ids.push((await k.agent()).id);
    expect((await make({ name: 'One more' })).body.error.code).toBe('TOO_MANY');
    // A stopped one leaves room.
    k.kit.clock.ms += 61_000;
    for (const id of ids) await A.c.post(`${A.base}/agents/${id}/stop`);
    expect((await make({ name: 'One more' })).status).toBe(201);
  });
  it('is on the same lists here and in the database, and never has pay, people, settings or rules on them', async () => {
    const [d] = await k.q<Record<string, unknown>>(`select agent_areas() as areas, agent_limit('agents') as agents, agent_limit('tokens') as tokens, agent_limit('token_days') as days, agent_limit('rows_day') as rows`);
    expect(d).toEqual({ areas: [...AGENT_AREAS], agents: MAX_AGENTS, tokens: MAX_TOKENS, days: TOKEN_DAYS.most, rows: ROWS_PER_DAY.most });
    for (const area of AGENT_AREAS) expect(MODULES).toContain(area);
    // No part may ever add one of these.
    for (const never of ['payroll', 'hr', 'users', 'settings', 'controls', 'claims', 'pettycash', 'documents', 'agents', 'automation']) expect(AGENT_AREAS).not.toContain(never);
  });
  it('happens in no other way by SQL: not by a partner, not by hand, not by another function', async () => {
    const make = `select agent_make('Sly', array['clients'], 500)`;
    for (const who of [partner(), { person: k.accountant.id }, { person: null }]) expect(await k.refused('axyon_app', who, make)).toMatchObject({ code: '42501' });
    expect(await k.refused('axyon_app', { person: k.B.userId }, make)).toMatchObject({ code: '42501' });
    expect(await k.refused('axyon_app', owner(), `select agent_make('Sly', array['payroll'], 500)`)).toMatchObject({ code: 'P0072', detail: 'AREAS' });
    expect(await k.refused('axyon_app', owner(), `select agent_make('Sly', array['clients', null], 500)`)).toMatchObject({ code: 'P0072' });
    for (const role of ['axyon_auth', 'axyon_provisioner', 'axyon_worker', 'axyon_rules', 'axyon_agent', 'axyon_public']) expect((await k.refused(role, owner(), make))?.code, role).toBe('42501');
    const a = await k.agent();
    for (const sql of [
      `insert into agents (company_id, user_id, role_id, name, set_up_by) select company_id, user_id, role_id, 'X', set_up_by from agents limit 1`,
      `delete from agents`, `update agents set set_up_by = '${k.partner.id}'`, `update agents set user_id = '${k.viewer.id}'`, `update agents set made_in = pg_current_xact_id()`, `truncate agents`,
      `insert into agent_settings (company_id) values ('${A.companyId}')`, `delete from agent_settings`, `insert into agent_usage (company_id, agent_id, token_id, day) values ('${A.companyId}', '${a.id}', '${a.id}', now())`,
      `delete from agent_requests`, `update agent_requests set rows_given = 0`, `delete from api_tokens`,
    ]) expect((await k.refused('axyon_app', owner(), sql))?.code, sql).toBe('42501');
    // A second membership for it, or its first one changed: by the joining role, or by a function with its owner's rights.
    await k.kit.pg.exec(`create function bring_it(c uuid, u uuid, r uuid) returns void language sql security definer set search_path = public, pg_temp as $$ insert into memberships (company_id, user_id, role_id) values (c, u, r) $$;
      create function move_it(u uuid, r uuid) returns void language sql security definer set search_path = public, pg_temp as $$ update memberships set role_id = r where user_id = u $$;
      alter function bring_it(uuid, uuid, uuid) owner to axyon_owner; alter function move_it(uuid, uuid) owner to axyon_owner`);
    const [ids] = await k.q<{ mine: string; viewer: string }>(`select (select role_id from agents where id = $1) as mine, (select id from roles where company_id = $2 and name = 'Viewer') as viewer`, [a.id, A.companyId]);
    const other = (await k.q<{ id: string }>(`select id from roles where company_id = $1 and name = 'Viewer'`, [k.B.companyId]))[0]!.id;
    expect(await k.refused('axyon_app', { company: k.B.companyId, person: k.B.userId }, `select bring_it('${k.B.companyId}', '${a.userId}', '${other}')`)).toMatchObject({ code: '42501', message: expect.stringMatching(/no AI agent joins/) });
    expect(await k.refused('axyon_app', owner(), `select move_it('${a.userId}', '${ids!.viewer}')`)).toMatchObject({ code: '42501', message: expect.stringMatching(/no AI agent joins/) });
    // Not even its own membership again, were it lost: only the transaction that made it brings it in. (A caller may
    // set `app.agents` beforehand; the guard then sees the agent, and still says no.)
    await k.kit.pg.exec('begin');
    try {
      await k.kit.pg.exec(`set local session_replication_role = replica; delete from memberships where user_id = '${a.userId}'; set local session_replication_role = origin; set local role axyon_app`);
      await k.kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.agents', 'on', true)`, [A.companyId, A.userId]);
      await expect(k.q(`select bring_it('${A.companyId}', '${a.userId}', '${ids!.mine}')`)).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/no AI agent joins/) });
    } finally {
      await k.kit.pg.exec('rollback');
    }
    // Nor does that setting show anyone more: rows about agents stay with whoever may see agents.
    expect(await k.as('axyon_app', { person: k.viewer.id }, async (q) => { await q(`select set_config('app.agents', 'on', true)`); return [...await q('select id from agents'), ...await q('select id from api_tokens'), ...await q(`select id from users where is_agent and id not in (select user_id from memberships)`)]; })).toEqual([]);
    // And a person never has an agent's role.
    expect(await k.refused('axyon_app', owner(), `update memberships set role_id = '${ids!.mine}' where user_id = '${k.viewer.id}'`)).toMatchObject({ code: '42501', message: expect.stringMatching(/belongs to an AI agent/) });
    expect(await k.refused('axyon_app', owner(), `insert into invitations (company_id, email, role_id, token_hash, invited_by, expires_at) values ('${A.companyId}', 'y@people.co.ke', '${ids!.mine}', ${HASH}, '${A.userId}', now() + interval '1 day')`)).toMatchObject({ code: '42501', message: expect.stringMatching(/belongs to an AI agent/) });
    // Its role is out of reach of the owner's own SQL as well.
    for (const sql of [
      `insert into role_permissions (company_id, role_id, module, action) values ('${A.companyId}', '${ids!.mine}', 'bills', 'create')`, `insert into role_permissions (company_id, role_id, module, action) values ('${A.companyId}', '${ids!.mine}', 'payroll', 'view')`,
      `delete from role_permissions where role_id = '${ids!.mine}'`, `update role_permissions set action = 'admin' where role_id = '${ids!.mine}'`,
      `update roles set name = 'Friend' where id = '${ids!.mine}'`, `update roles set for_agents = false where id = '${ids!.mine}'`, `update roles set for_agents = true where id = '${ids!.viewer}'`,
      `insert into roles (company_id, name, for_agents) values ('${A.companyId}', 'X', true)`,
    ]) expect((await k.refused('axyon_app', owner(), sql))?.code, sql).toBe('42501');
    // Not even whoever owns the tables gives it more than seeing.
    for (const [m, act, scope] of [['bills', 'create', 'all'], ['payroll', 'view', 'all'], ['bills', 'admin', 'all']]) await expect(k.q(`insert into role_permissions (company_id, role_id, module, action, scope) values ($1, $2, $3, $4, $5)`, [A.companyId, ids!.mine, m, act, scope])).rejects.toMatchObject({ code: '42501' });
  });
});

describe('changing, switching and stopping one', () => {
  it('more is the owner’s; less, off and stop are whoever runs the agents’', async () => {
    const { id } = await k.agent();
    const [mine, theirs] = [(p: string, b = {}) => A.c.post(`${A.base}/agents/${id}/${p}`, b), (p: string, b = {}) => k.partner.c.post(`${A.base}/agents/${id}/${p}`, b)];
    expect((await k.accountant.c.get(`${A.base}/agents/${id}`)).body).toMatchObject({ canRun: false, canOwn: false });
    expect((await k.viewer.c.get(`${A.base}/agents`)).status).toBe(403);
    for (const p of ['off', 'stop']) expect((await k.accountant.c.post(`${A.base}/agents/${id}/${p}`)).status).toBe(403);
    expect((await theirs('on')).status).toBe(403);
    expect((await mine('on')).body.status).toBe('on');
    expect((await theirs('off')).body.status).toBe('off');
    const put = (c: typeof A.c, b: object) => c.put(`${A.base}/agents/${id}`, b);
    expect((await put(k.partner.c, { rowsPerDay: 500, name: 'Quiet agent' })).body).toMatchObject({ rowsPerDay: 500, name: 'Quiet agent' });
    expect((await put(k.partner.c, { rowsPerDay: 501 })).status).toBe(403);
    expect((await put(k.partner.c, { sees: ['clients'] })).status).toBe(403);
    expect((await put(A.c, { rowsPerDay: 5_000, sees: ['clients'] })).body).toMatchObject({ rowsPerDay: 5_000, sees: ['clients'] });
    expect((await k.q(`select display_name as n from users where email = $1`, [`agent-${id}@agents.invalid`]))[0]).toEqual({ n: 'Quiet agent (AI agent)' });
    k.kit.clock.ms += 61_000;
    expect((await theirs('stop')).body).toMatchObject({ status: 'stopped', stopped: { by: 'partner', reason: 'by_person' } });
    expect((await mine('on')).body.error.code).toBe('AGENT_STOPPED');
    expect((await theirs('ready')).status).toBe(403);
    expect((await mine('ready')).body).toMatchObject({ status: 'off', stopped: null });
    expect((await mine('ready')).body.error.code).toBe('NOT_STOPPED');
    expect((await log(id)).map((l) => [l.action, l.actor_id === A.userId ? 'owner' : 'partner'])).toEqual([['agent.made', 'owner'], ['agent.on', 'owner'], ['agent.off', 'partner'], ['agent.changed', 'partner'], ['agent.changed', 'owner'], ['agent.changed', 'owner'], ['agent.stopped', 'partner'], ['agent.ready', 'owner']]);
  });
  it('the same by SQL, and with nobody signed in nothing', async () => {
    const { id } = await k.agent({ rowsPerDay: 1_000 });
    const set = (what: string) => `update agents set ${what} where id = '${id}'`;
    for (const what of [`status = 'on'`, `rows_per_day = 1001`]) expect((await k.refused('axyon_app', partner(), set(what)))?.code, what).toBe('42501');
    for (const what of [`status = 'stopped'`, `rows_per_day = 999`, `name = 'Fewer'`]) {
      expect(await k.refused('axyon_app', partner(), set(what)), what).toBeNull();
      for (const who of [{ person: k.accountant.id }, { person: null }]) expect((await k.refused('axyon_app', who, set(what)))?.code ?? 'no rows', what).toMatch(/42501|no rows/);
    }
    // The accountant sees agents, so the guard itself is asked.
    expect(await k.refused('axyon_app', { person: k.accountant.id }, set(`status = 'stopped'`))).toMatchObject({ code: '42501', message: expect.stringMatching(/run the agents/) });
    expect(await k.refused('axyon_app', partner(), set(`name = 'Viewer'`))).toMatchObject({ code: 'P0072', detail: 'NAME' });
    expect((await k.refused('axyon_app', partner(), `select agent_sees('${id}', array['clients'])`))?.code).toBe('42501');
    await A.c.post(`${A.base}/agents/${id}/stop`);
    expect(await k.refused('axyon_app', owner(), set(`status = 'on'`))).toMatchObject({ code: 'P0072' });
    expect((await k.refused('axyon_app', partner(), set(`status = 'off'`)))?.code).toBe('42501');
  });
  it('another company’s is not there', async () => {
    const { id } = await k.agent();
    expect((await k.B.c.get(`${k.B.base}/agents/${id}`)).status).toBe(404);
    for (const p of ['on', 'off', 'stop', 'ready']) expect((await k.B.c.post(`${k.B.base}/agents/${id}/${p}`)).status).toBe(404);
    expect((await k.B.c.post(`${k.B.base}/agents/${id}/tokens`, { name: 'X', code: k.code(k.B) })).status).toBe(404);
    expect((await k.B.c.get(`${A.base}/agents/${id}`)).status).toBe(404);
    expect(await k.as('axyon_app', { company: k.B.companyId, person: k.B.userId }, (q) => q(`select 1 from agents where id = '${id}'`))).toEqual([]);
    expect((await k.refused('axyon_app', { company: k.B.companyId, person: k.B.userId }, `select agent_sees('${id}', array['clients'])`))?.code).toBe('42501');
  });
});

describe('a token', () => {
  it('needs the owner and their authenticator, and is in that one answer and nowhere else', async () => {
    const { id } = await k.agent();
    const ask = (c: typeof A.c, body: object) => c.post(`${A.base}/agents/${id}/tokens`, { name: 'Laptop', ...body });
    for (const who of [k.partner, k.accountant, k.viewer]) expect((await ask(who.c, { code: '000000' })).status).toBe(403);
    for (const code of [undefined, '', '000000', 'abc']) expect((await ask(A.c, { code })).body.error.code, String(code)).toBe('INVALID_CODE');
    expect((await k.q(`select count(*)::int as n from api_tokens where agent_id = $1`, [id]))[0]).toEqual({ n: 0 });
    const code = k.code(A);
    const r = await ask(A.c, { code, sees: ['clients'], scopes: ['read:payroll'], expiresAt: '2099-01-01', createdBy: k.viewer.id });
    expect(r.status).toBe(201);
    expect(r.body.token).toMatch(/^axy_[A-Za-z0-9_-]{43}$/);
    const [t] = r.body.agent.tokens;
    expect(t).toMatchObject({ name: 'Laptop', prefix: r.body.token.slice(0, 8), sees: ['clients'], state: 'live', lastUsedAt: null });
    expect((Date.parse(t.endsAt) - Date.now()) / 86_400_000).toBeCloseTo(TOKEN_DAYS.usual, 1);
    // A code is good once.
    expect((await ask(A.c, { code })).body.error.code).toBe('INVALID_CODE');
    // Nowhere else: later answers, every table, the log.
    const tail = r.body.token.slice(9);
    expect(JSON.stringify([(await A.c.get(`${A.base}/agents`)).body, (await A.c.get(`${A.base}/agents/${id}`)).body])).not.toContain(tail);
    for (const { t: table } of await k.q<{ t: string }>(`select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'`)) expect(await k.q(`select 1 from ${table} x where x::text like '%' || $1 || '%'`, [tail]), table).toEqual([]);
    expect(await log(t.id)).toEqual([{ action: 'agent.token_made', actor_id: A.userId, via_kind: null, detail: { agent: id, name: 'Laptop', scopes: ['read:clients'], ends: expect.any(String) } }]);
    // No role may read the hash.
    for (const role of ['axyon_app', 'axyon_auth', 'axyon_worker', 'axyon_agent', 'axyon_rules', 'axyon_public', 'axyon_provisioner']) expect((await k.refused(role, owner(), 'select token_hash from api_tokens'))?.code, role).toBe('42501');
  });
  it('is asked for sensibly: no more than the agent sees, 90 days, three at once', async () => {
    const { id } = await k.agent({ sees: ['clients'] });
    const ask = (body: object) => A.c.post(`${A.base}/agents/${id}/tokens`, { name: 'T', code: '000000', ...body });
    for (const [body, code] of [[{ sees: ['bills'] }, 'INVALID_SCOPES'], [{ sees: ['payroll'] }, 'INVALID_AREAS'], [{ days: 91 }, 'INVALID_EXPIRY'], [{ days: 0 }, 'INVALID_EXPIRY'], [{ days: 1.5 }, 'INVALID_EXPIRY'], [{ name: '' }, 'INVALID_NAME']] as const) expect((await ask(body)).body.error.code, JSON.stringify(body)).toBe(code);
    for (let i = 0; i < MAX_TOKENS; i++) expect((await ask({ code: k.code(A), days: 90 })).status).toBe(201);
    expect((await ask({ code: k.code(A) })).body.error.code).toBe('TOO_MANY');
    const { tokens } = (await A.c.get(`${A.base}/agents/${id}`)).body;
    expect((await k.partner.c.post(`${A.base}/agents/${id}/tokens/${tokens[0].id}/revoke`)).body.tokens.filter((t: { state: string }) => t.state === 'live')).toHaveLength(2);
    expect((await k.accountant.c.post(`${A.base}/agents/${id}/tokens/${tokens[1].id}/revoke`)).status).toBe(403);
    expect((await A.c.post(`${A.base}/agents/${(await k.agent()).id}/tokens/${tokens[1].id}/revoke`)).status).toBe(404);
    expect((await log(tokens[0].id)).map((l) => [l.action, l.actor_id])).toEqual([['agent.token_made', A.userId], ['agent.token_revoked', k.partner.id]]);
    // Twice is once.
    await A.c.post(`${A.base}/agents/${id}/tokens/${tokens[0].id}/revoke`);
    expect(await log(tokens[0].id)).toHaveLength(2);
  });
  it('is held to the same by SQL', async () => {
    const [a, narrow] = [await k.agent(), await k.agent({ sees: ['clients'] })];
    expect(await k.refused('axyon_app', owner(), addToken(a.id))).toBeNull();
    for (const who of [partner(), { person: k.accountant.id }, { person: null }]) expect((await k.refused('axyon_app', who, addToken(a.id)))?.code).toBe('42501');
    for (const [over, detail] of [[{ ends: `now() + interval '91 days'` }, 'EXPIRY'], [{ ends: `now()` }, 'EXPIRY']] as const) expect(await k.refused('axyon_app', owner(), addToken(a.id, over))).toMatchObject({ code: 'P0072', detail });
    expect(await k.refused('axyon_app', owner(), addToken(narrow.id, { scopes: `array['read:bills']` }))).toMatchObject({ code: 'P0072', detail: 'SCOPE' });
    for (const scopes of [`array['read:payroll']`, `array['write:bills']`, `array['read:clients','read:clients']`, `array[null]::text[]`, `array[]::text[]`]) expect((await k.refused('axyon_app', owner(), addToken(a.id, { scopes })))?.code, scopes).toMatch(/23514|P0072/);
    expect((await k.refused('axyon_app', owner(), addToken(a.id, { hash: `'\\x00'` })))?.code).toBe('23514');
    // One for another company's agent, or in another company.
    const theirs = await k.agent({}, k.B);
    expect(await k.refused('axyon_app', owner(), addToken(theirs.id))).not.toBeNull();
    expect(await k.refused('axyon_app', owner(), addToken(theirs.id, { company: k.B.companyId }))).not.toBeNull();
    // An agent somebody else set up, though the owner asks.
    await k.kit.pg.exec('begin');
    try {
      await k.kit.pg.exec(`set local session_replication_role = replica; update agents set set_up_by = '${k.partner.id}' where id = '${a.id}'; set local session_replication_role = origin; set local role axyon_app`);
      await k.kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, A.userId]);
      await expect(k.q(addToken(a.id))).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/who set this agent up/) });
    } finally {
      await k.kit.pg.exec('rollback');
    }
    // Whatever the writer says of who and when.
    expect((await k.refused('axyon_app', owner(), addToken(a.id).replace('(company_id,', '(created_by, company_id,').replace('values (', `values ('${k.viewer.id}', `)))?.code).toBe('42501');
    const live = await k.live();
    for (const sql of [`update api_tokens set expires_at = now() + interval '9 years'`, `update api_tokens set scopes = array['read:bills']`, `update api_tokens set token_hash = ${HASH}`, `update api_tokens set agent_id = '${a.id}'`]) expect((await k.refused('axyon_app', owner(), sql))?.code, sql).toBe('42501');
    await k.as('axyon_app', { ...owner(), keep: true }, (q) => q(`update api_tokens set revoked_at = '2020-01-01' where id = '${live.tokenId}'`));
    expect(await k.q(`select revoked_at > now() - interval '1 minute' as now_, revoked_by from api_tokens where id = $1`, [live.tokenId])).toEqual([{ now_: true, revoked_by: A.userId }]);
    for (const at of ['null', 'now()']) expect((await k.refused('axyon_app', owner(), `update api_tokens set revoked_at = ${at} where id = '${live.tokenId}'`))?.code, at).toBe('42501');
  });
  it('is made by nobody while the server has agents off', async () => {
    const { id } = await k.agent();
    k.kit.deps.agents = false;
    try {
      expect((await A.c.get(`${A.base}/agents`)).body.running).toBe(false);
      expect((await A.c.post(`${A.base}/agents/${id}/tokens`, { name: 'T', code: k.code(A) })).body.error.code).toBe('AGENTS_OFF');
    } finally {
      k.kit.deps.agents = true;
    }
    for (const v of [undefined, '', 'off']) expect(agentsFromEnv({ AXYON_AGENTS: v })).toBe(false);
    expect(agentsFromEnv({ AXYON_AGENTS: 'on' })).toBe(true);
    for (const v of ['On', 'yes', '1', 'on ']) expect(() => agentsFromEnv({ AXYON_AGENTS: v })).toThrow(/AXYON_AGENTS must be/);
  });
});

describe('stopping every agent', () => {
  it('takes every token at once, by whoever runs them; only the owner starts them, and no token comes back', async () => {
    const [x, y, theirs] = [await k.live(), await k.live(), await k.live({}, k.B)];
    expect((await k.accountant.c.post(`${A.base}/agents/stop-all`)).status).toBe(403);
    expect((await k.partner.c.post(`${A.base}/agents/stop-all`)).body).toMatchObject({ allStopped: true });
    for (const t of [x, y]) expect((await k.read(t.token, 'me')).status).toBe(401);
    expect((await k.read(theirs.token, 'me')).status).toBe(200);
    expect(await k.refused('axyon_app', owner(), addToken(x.id))).toMatchObject({ code: 'P0072', detail: 'STOPPED' });
    expect((await A.c.post(`${A.base}/agents/${x.id}/tokens`, { name: 'T', code: k.code(A) })).body.error.code).toBe('AGENT_STOPPED');
    expect((await k.partner.c.post(`${A.base}/agents/start`)).status).toBe(403);
    expect((await k.refused('axyon_app', partner(), `update agent_settings set all_stopped = false`))?.code).toBe('42501');
    expect((await k.refused('axyon_app', { person: k.viewer.id }, `update agent_settings set all_stopped = true`))?.code).toBe('42501');
    expect((await A.c.post(`${A.base}/agents/start`)).body).toMatchObject({ allStopped: false });
    for (const t of [x, y]) expect((await k.read(t.token, 'me')).status).toBe(401);
    const lines = (await log(A.companyId)).filter((l) => l.action.startsWith('agents.'));
    expect(lines).toMatchObject([{ action: 'agents.all_stopped', actor_id: k.partner.id }, { action: 'agents.started', actor_id: A.userId, detail: { tokensRevoked: 0 } }]);
    expect(lines[0]!.detail.tokensRevoked).toBeGreaterThanOrEqual(2);
  });
  it('and there is no agent without the settings it is stopped by', async () => {
    expect(await k.q(`select 1 from agents a where not exists (select 1 from agent_settings s where s.company_id = a.company_id)`)).toEqual([]);
    const a = await k.live();
    // Were they gone, everything would be refused and not let through.
    await k.kit.pg.exec('begin');
    try {
      await k.kit.pg.exec(`set local session_replication_role = replica; delete from agent_settings; set local session_replication_role = origin; set local role axyon_app`);
      await k.kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, A.userId]);
      await expect(k.kit.pg.query(addToken(a.id))).rejects.toMatchObject({ code: 'P0072' });
    } finally {
      await k.kit.pg.exec('rollback');
    }
    // The settings gone; and everyone stopped with a token somehow left standing.
    // Or whoever set it up past the end of their time.
    for (const sql of ['delete from agent_settings', 'update agent_settings set all_stopped = true', `update memberships set expires_at = now() - interval '1 second' where user_id = '${A.userId}'`]) {
      await k.kit.pg.exec('begin');
      try {
        await k.kit.pg.exec(`set local session_replication_role = replica; ${sql}; set local role axyon_auth`);
        expect((await k.kit.pg.query(`select agent_sign_in($1, 'x') as a`, [a.hash])).rows, sql).toEqual([{ a: null }]);
      } finally {
        await k.kit.pg.exec('rollback');
      }
    }
  });
});

describe('the log about agents', () => {
  it('is written by nobody by hand, in any role a person works in', async () => {
    const say = (action: string, who: string | null) => [`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, $3, 'agent', 'x')`, [A.companyId, who, action]] as const;
    for (const action of ['agent.token_revoked', 'agents.all_stopped', 'proposal.confirmed', 'agent.']) for (const who of [A.userId, k.viewer.id, null]) {
      expect(await k.refused('axyon_app', { person: who }, ...say(action, who) as [string, unknown[]]), action).toMatchObject({ code: '42501', message: expect.stringMatching(/written by Axyon itself/) });
    }
    expect(await k.refused('axyon_app', { person: A.userId }, ...say('agenda.changed', A.userId) as [string, unknown[]])).toBeNull();
    expect((await k.refused('axyon_app', owner(), `select agent_line('${A.companyId}', 'agent.made', 'agent', gen_random_uuid(), '{}')`))?.code).toBe('42501');
  });
});

describe('whoever set it up', () => {
  it('gone from the company, their agents stop in the same transaction', async () => {
    const a = await k.live();
    // The owner can't leave today (guard_membership). Were they to: by the database's owner, as a later part might.
    await k.kit.pg.exec('begin');
    try {
      await k.kit.pg.query(`update memberships set status = 'removed' where user_id = $1`, [A.userId]);
      expect(await k.q(`select status, stopped_reason, stopped_by from agents where id = $1`, [a.id])).toEqual([{ status: 'stopped', stopped_reason: 'person_left', stopped_by: null }]);
      expect(await k.q(`select revoked_at is not null as gone from api_tokens where agent_id = $1`, [a.id])).toEqual([{ gone: true }]);
    } finally {
      await k.kit.pg.exec('rollback');
    }
  });
});

describe('what agents asked for', () => {
  it('is forgotten after a year, by the worker’s own function, and not a day before', async () => {
    const a = await k.live();
    await k.read(a.token, 'clients');
    await k.q(`insert into agent_requests (company_id, agent_id, token_id, list, area, rows_given, at) select $1, $2, $3, 'clients', 'clients', 0, x from unnest(array[now() - interval '12 months 1 day', now() - interval '11 months 28 days']) x`, [A.companyId, a.id, a.tokenId]);
    const count = async () => (await k.q<{ n: number }>(`select count(*)::int as n from agent_requests where agent_id = $1`, [a.id]))[0]!.n;
    expect(await count()).toBe(3);
    const due = await k.kit.deps.db.run('axyon_worker', {}, (sql) => agentsForgetJob.due(sql, new Date(), {} as never));
    expect(due).toEqual([{ companyId: A.companyId }]);
    expect(await agentsForgetJob.handle(k.kit.deps, A.companyId, [], (() => undefined) as never, {} as never)).toMatchObject({ changed: 1 });
    expect(await count()).toBe(2);
    for (const role of ['axyon_app', 'axyon_agent', 'axyon_auth']) expect((await k.refused(role, owner(), 'select agent_requests_forget()'))?.code).toBe('42501');
  });
});

it('answers “not found” for ids that are no ids', async () => {
  for (const id of ['x', randomUUID()]) expect((await A.c.get(`${A.base}/agents/${id}`)).status).toBe(404);
});
