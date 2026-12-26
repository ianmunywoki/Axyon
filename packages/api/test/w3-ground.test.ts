import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIONS, loadActor, MODULES } from '../src/services/permissions.js';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/**
 * The ground for wave 3 (migration 0065; docs/DECISIONS.md, 25 Dec 2026, "W3-00"): app_can() can only
 * lose an answer, the rules role is told no whatever it asks, a membership can end, an AI agent is told no
 * and refused as a person (0072), and can't be brought in by hand, and every audit line says what acted.
 */
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
let accountant: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
const START = Date.parse('2026-12-10T08:00:00Z');
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;

/** SQL in one role, as one person of one company. Undone afterwards. */
async function as<T = Record<string, unknown>>(role: string, person: string | null, sql: string, params: unknown[] = [], run = ''): Promise<T[]> {
  await kit.pg.exec('begin');
  try {
    await kit.pg.exec(`set local role ${role}`);
    await kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.run_id', $3, true)`, [A.companyId, person ?? '', run]);
    return (await kit.pg.query<T>(sql, params)).rows;
  } finally {
    await kit.pg.exec('rollback');
  }
}
/** Someone with one role of their own, made past the guards as a migration would. */
async function someone(grants: [string, string, string?][], opts: { agent?: boolean; status?: string; expires?: string | null } = {}) {
  const [user, role] = [randomUUID(), randomUUID()];
  await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'Someone', $3)`, [user, `${user}@${opts.agent ? 'agents.invalid' : 'seed.test'}`, opts.agent ?? false]);
  await q(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [role, A.companyId, `R ${role}`]);
  for (const [m, a, s] of grants) await q(`insert into role_permissions (company_id, role_id, module, action, scope) values ($1, $2, $3, $4, $5)`, [A.companyId, role, m, a, s ?? 'all']);
  await q(`insert into memberships (company_id, user_id, role_id, status, expires_at) values ($1, $2, $3, $4, $5::timestamptz)`, [A.companyId, user, role, opts.status ?? 'active', opts.expires ?? null]);
  return user;
}

beforeAll(async () => {
  kit = await makeKit(START, {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@ground.co.ke', 'Ground Ltd');
  accountant = await member(kit, A.companyId, 'accountant@ground.co.ke', 'Accountant');
  viewer = await member(kit, A.companyId, 'viewer@ground.co.ke', 'Viewer');
  // The two questions as they were before (0021, 0012), to compare with.
  await kit.pg.exec(`
    create function app_can_0021(p_module text, p_action text) returns boolean language sql stable as $$
      select exists (select 1 from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
        where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
          and rp.module = p_module and rp.action in (p_action, 'admin') and rp.scope = 'all') $$;
    create function app_user_can_0012(p_module text, p_action text) returns boolean language sql stable set search_path = public, pg_temp as $$
      select exists (select 1 from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
        where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
          and rp.module = p_module and rp.action in (p_action, 'admin')) $$;
    -- The same questions from inside a function with its owner's rights.
    create function asked_inside(p_module text, p_action text) returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select app_can(p_module, p_action) $$;
    create function owner_inside() returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select app_is_company_owner() or app_is_brand_keeper(app_company_id()) $$;
    alter function asked_inside(text, text) owner to axyon_owner; alter function owner_inside() owner to axyon_owner;`);
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('nobody gains a right', () => {
  it('every membership there can be, against the answers of before', async () => {
    await kit.pg.exec(`
      create table combo as select gen_random_uuid() as u, gen_random_uuid() as r, a.x as action, s.x as scope, t.x as status, g.x as agent, e.x as expires
        from unnest(array['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin']) a(x), unnest(array['own', 'team', 'division', 'all']) s(x),
             unnest(array['invited', 'active', 'removed']) t(x), unnest(array[true, false]) g(x), unnest(array[null, now() - interval '1 day', now() + interval '1 day']) e(x);
      insert into users (id, email, display_name, is_agent) select u, u || case when agent then '@agents.invalid' else '@combo.test' end, 'x', agent from combo;
      insert into roles (id, company_id, name) select r, '${A.companyId}', 'C ' || r from combo;
      insert into role_permissions (company_id, role_id, module, action, scope) select '${A.companyId}', r, 'bills', action, scope from combo;
      insert into memberships (company_id, user_id, role_id, status, expires_at) select '${A.companyId}', u, r, status, expires from combo;
      create function compared() returns table (action text, scope text, status text, agent boolean, expired boolean, asked text, was boolean, now_ boolean, uwas boolean, unow boolean) language plpgsql as $$
      declare c combo; x text;
      begin
        for c in select * from combo loop
          perform set_config('app.user_id', c.u::text, true);
          foreach x in array array['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin'] loop
            return query select c.action, c.scope, c.status, c.agent, coalesce(c.expires < now(), false), x, app_can_0021('bills', x), app_can('bills', x), app_user_can_0012('bills', x), app_user_can('bills', x);
          end loop;
        end loop;
      end $$;
      grant select on combo to axyon_app;`);
    const rows = await as<{ scope: string; agent: boolean; expired: boolean; asked: string; was: boolean; now_: boolean; uwas: boolean; unow: boolean }>('axyon_app', null, 'select * from compared()');
    expect(rows).toHaveLength(7 * 4 * 3 * 2 * 3 * 7);
    expect(rows.filter((r) => r.was).length).toBeGreaterThan(50);
    expect(rows.filter((r) => r.now_ && !r.was)).toEqual([]);
    // (0065 left an agent `view`. Since 0072 it has nothing outside its own role: agents-never.test.ts.)
    expect(rows.filter((r) => r.was && !r.now_ && !r.expired && !r.agent)).toEqual([]);
    // And each new condition does take something away.
    expect(rows.filter((r) => r.was && r.expired && r.now_)).toEqual([]);
    expect(rows.filter((r) => r.was && r.agent && r.now_)).toEqual([]);
    expect(rows.filter((r) => r.unow && !r.uwas)).toEqual([]);
    expect(rows.filter((r) => r.uwas && !r.unow && r.scope === 'all' && !r.expired && !r.agent)).toEqual([]);
    expect(rows.filter((r) => r.unow !== r.now_)).toEqual([]);
    await kit.pg.exec('drop function compared()');
  }, 60_000);

  it('the API counts the same grants as the database', async () => {
    const combos = await q<{ u: string; status: string; agent: boolean; expired: boolean }>(`select u, status, agent, coalesce(expires < now(), false) as expired from combo where scope in ('all', 'own')`);
    const wrong: string[] = [];
    for (const c of combos) {
      await asApp(kit, A.companyId, c.u, async (sql) => {
        const actor = await loadActor({ query: sql } as never, A.companyId, c.u).catch(() => null);
        const here = c.status === 'active' && !c.expired && !c.agent;
        if (Boolean(actor) !== here) wrong.push(`${c.u}: ${actor ? 'let in' : 'refused'}`);
        for (const a of ACTIONS) {
          const db = (await sql(`select app_can('bills', $1) as y`, [a])).rows[0]!.y as boolean;
          if ((actor?.can('bills', a) ?? false) !== db) wrong.push(`${c.u} ${a}`);
        }
      });
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it('“no” is the stricter answer wherever a guard asks: each “not allowed” or “not the owner” leads to a refusal', async () => {
    const fns = await q<{ name: string; src: string }>(`select proname as name, prosrc as src from pg_proc where pronamespace = 'public'::regnamespace and proname !~ '_00(12|21)$'`);
    const other: string[] = [];
    let seen = 0;
    for (const f of fns) {
      const src = f.src.replace(/--.*$/gm, '');
      for (const m of src.matchAll(/not (coalesce\()?(app_is_company_owner|app_can|app_user_can|app_is_brand_keeper|app_is_member)\b/g)) {
        seen += 1;
        const after = src.slice(m.index);
        const [raise, ret] = [after.search(/raise exception/), after.search(/\breturn\b/)];
        if (raise === -1 || (ret !== -1 && ret < raise)) other.push(f.name);
      }
    }
    expect(seen).toBeGreaterThan(150);
    // Read, one by one. app_role_within_reach: a role is out of reach while any grant of it is not held.
    // guard_ticket: without desk:edit a request's first reply may still be timed, which someone with it may do too.
    expect([...new Set(other)].sort()).toEqual(['app_role_within_reach', 'guard_ticket']);
  });
});

describe('the rules role', () => {
  it('is told no, whatever is asked and whoever wrote the rule, directly and inside a function with its owner’s rights', async () => {
    const all = MODULES.flatMap((m) => ACTIONS.map((a) => [m, a] as const));
    const ask = `select bool_or(app_can(x.m, x.a)) as can, bool_or(asked_inside(x.m, x.a)) as inside, app_is_company_owner() as owner, app_is_brand_keeper(app_company_id()) as brand, owner_inside() as owner_inside
                   from unnest($1::text[], $2::text[]) as x(m, a)`;
    await kit.pg.exec(`grant select on memberships, role_permissions, users, companies to axyon_rules`);
    const params = [all.map((x) => x[0]), all.map((x) => x[1])];
    const no = { can: false, inside: false, owner: false, brand: false, owner_inside: false };
    try {
      expect(await as('axyon_app', A.userId, ask, params)).toEqual([{ can: true, inside: true, owner: true, brand: true, owner_inside: true }]);
      for (const person of [A.userId, accountant.id, viewer.id]) expect(await as('axyon_rules', person, ask, params)).toEqual([no]);
      // Must 1: the day each role has a login of its own, the setting `role` says "none".
      await kit.pg.exec(`create role rules_login login inherit; grant axyon_rules to rules_login; grant axyon_app to axyon_rules`);
      for (const login of ['rules_login', 'axyon_rules']) {
        await kit.pg.exec(`set session authorization ${login}`);
        try {
          await kit.pg.query(`select set_config('app.company_id', $1, false), set_config('app.user_id', $2, false)`, [A.companyId, A.userId]);
          expect((await q<{ r: string }>(`select current_setting('role') as r`))[0]!.r).toBe('none');
          expect(await q(ask, params), login).toEqual([no]);
        } finally {
          await kit.pg.exec('set session authorization postgres; reset app.company_id; reset app.user_id');
        }
      }
      // The API's own login, which may switch to it but doesn't hold it, is not taken for it.
      await kit.pg.exec(`create role api_login login noinherit; grant axyon_app, axyon_rules to api_login with inherit false, set true; set session authorization api_login`);
      try {
        expect(await as('axyon_app', A.userId, ask, params)).toEqual([{ can: true, inside: true, owner: true, brand: true, owner_inside: true }]);
        expect(await as('axyon_rules', A.userId, ask, params)).toEqual([no]);
      } finally {
        await kit.pg.exec('set session authorization postgres');
      }
    } finally {
      await kit.pg.exec(`revoke axyon_app from axyon_rules; revoke select on memberships, role_permissions, users, companies from axyon_rules`);
    }
  });

  it('hears “no” and not an error when it asks about the owner, though it can read nothing to find out (review, W-L2)', async () => {
    expect(await as('axyon_rules', A.userId, `select app_is_company_owner() as owner, app_is_brand_keeper($1) as brand`, [A.companyId])).toEqual([{ owner: false, brand: false }]);
  });

  it('is known by the name a session signed in with, whatever powers someone gave that name (review, W-L3)', async () => {
    await kit.pg.exec('alter role axyon_rules superuser; set session authorization axyon_rules');
    try {
      expect(await q(`select app_in_rules_role() as rules, current_setting('role') as role`)).toEqual([{ rules: true, role: 'none' }]);
    } finally {
      await kit.pg.exec('set session authorization postgres; alter role axyon_rules nosuperuser');
    }
  });

  it('has no right to anything yet, not even an audit line, with a run named or not', async () => {
    expect(await q(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
                      and exists (select 1 from aclexplode(c.relacl) a where a.grantee in (0, 'axyon_rules'::regrole))`)).toEqual([]);
    expect(await q(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and p.proname not like '%inside'
                      and has_function_privilege('axyon_rules', p.oid, 'execute')`)).toEqual([]);
    await kit.pg.exec(`grant insert on audit_log to axyon_rules; grant select on users, memberships to axyon_rules`);
    try {
      const add = `insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'rule.ran', 'automation_rule', 'x')`;
      for (const run of ['', randomUUID()]) expect((await refusal(() => as('axyon_rules', A.userId, add, [A.companyId, A.userId], run)))).toMatchObject({ code: '42501', message: expect.stringMatching(/no rule is running/) });
    } finally {
      await kit.pg.exec(`revoke all on audit_log, users, memberships from axyon_rules`);
    }
  });
});

describe('a membership that ends', () => {
  it('is over in the API, in the database and in the list of companies, a moment after its end', async () => {
    const temp = await member(kit, A.companyId, 'temp@ground.co.ke', 'Accountant');
    expect((await temp.c.get(`${A.base}/clients`)).status).toBe(200);
    expect((await temp.c.get('/v1/auth/me')).body.companies ?? (await temp.c.get('/v1/companies')).body).toBeTruthy();
    await q(`update memberships set expires_at = now() + interval '1 hour' where user_id = $1`, [temp.id]);
    expect((await temp.c.get(`${A.base}/clients`)).status).toBe(200);
    await q(`update memberships set expires_at = now() - interval '1 second' where user_id = $1`, [temp.id]);
    expect((await temp.c.get(`${A.base}/clients`)).status).toBe(404);
    expect(await as('axyon_app', temp.id, `select app_can('clients', 'view') as can, app_is_member() as member, member_can($1, $2, 'clients', 'view') as asked`, [A.companyId, temp.id])).toEqual([{ can: false, member: false, asked: false }]);
    const me = await temp.c.get('/v1/auth/me');
    expect(JSON.stringify(me.body)).not.toContain(A.companyId);
    expect((await refusal(() => as('axyon_app', temp.id, `insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'x', 'x', 'x')`, [A.companyId, temp.id])))?.code).toBe('42501');
  });

  it('that is over leaves its owner without the owner’s say as well, and so does one that was taken away (review, W-L1)', async () => {
    const ask = `select app_is_company_owner() as owner, owner_inside() as inside`;
    expect(await as('axyon_app', A.userId, ask)).toEqual([{ owner: true, inside: true }]);
    try {
      for (const set of [`expires_at = now() - interval '1 hour'`, `status = 'removed', expires_at = null`]) {
        await q(`update memberships set ${set} where user_id = $1`, [A.userId]);
        expect(await as('axyon_app', A.userId, ask), set).toEqual([{ owner: false, inside: false }]);
      }
    } finally {
      await q(`update memberships set status = 'active', expires_at = null where user_id = $1`, [A.userId]);
    }
    expect(await as('axyon_app', A.userId, ask)).toEqual([{ owner: true, inside: true }]);
  });

  it('is given an end by nobody, not even through a function with its owner’s rights', async () => {
    const set = `update memberships set expires_at = now() + interval '1 day' where user_id = '${viewer.id}'`;
    expect((await refusal(() => as('axyon_app', A.userId, set)))?.code).toBe('42501');
    expect((await refusal(() => as('axyon_provisioner', null, set)))?.code).toBe('42501');
    await kit.pg.exec(`create function end_it(p uuid) returns void language sql security definer set search_path = public, pg_temp as $$ update memberships set expires_at = now() + interval '1 day' where user_id = p $$; alter function end_it(uuid) owner to axyon_owner`);
    expect(await refusal(() => as('axyon_app', A.userId, `select end_it($1)`, [viewer.id]))).toMatchObject({ code: '42501', message: expect.stringMatching(/no membership is given an end date yet/) });
    // The joining role may write the whole row as it joins someone, and so is asked too.
    const role = (await q<{ id: string }>(`select id from roles where company_id = $1 and name = 'Viewer'`, [A.companyId]))[0]!.id;
    expect(await refusal(() => as('axyon_provisioner', null, `insert into memberships (company_id, user_id, role_id, expires_at) values ($1, $2, $3, now() + interval '1 day')`, [A.companyId, randomUUID(), role]))).toMatchObject({ message: expect.stringMatching(/no membership is given an end date yet/) });
    // The schema's owner at work, as a migration is.
    await kit.pg.exec(`set role axyon_owner`);
    try {
      await kit.pg.query(`select set_config('app.company_id', $1, false)`, [A.companyId]);
      await kit.pg.exec(set);
      await kit.pg.exec(set.replace(`now() + interval '1 day'`, 'null'));
    } finally {
      await kit.pg.exec('reset role; reset app.company_id');
    }
  });

  /**
   * Who reads `memberships` and doesn't look at the end yet. Nobody can set one, so none is wrong today.
   * TB-3, which will, settles each first. A new reader fails here until it is put in one list or the other.
   */
  it('is looked at by every reader in these lists, and by none in those: part TB-3 settles the rest first', async () => {
    const fns = await q<{ name: string; src: string }>(`select proname as name, prosrc as src from pg_proc where pronamespace = 'public'::regnamespace and proname !~ '_00(12|21)$|inside$|^end_it$|^bring_agent$|^a_person$'`);
    const readers = fns.filter((f) => /\bmemberships\b/.test(f.src.replace(/--.*$/gm, '')));
    expect(readers.filter((f) => /expires_at/.test(f.src) && !/invitations|sessions/.test(f.src)).map((f) => f.name).sort()).toEqual(['agent_token_stands', 'app_can', 'app_is_brand_keeper', 'app_is_company_owner', 'app_is_member', 'member_can']);
    expect(readers.filter((f) => !/expires_at/.test(f.src) || /invitations|sessions/.test(f.src)).map((f) => f.name).sort()).toEqual([
      'agent_make', 'app_other_limit_cosigners', 'app_other_order_approvers', 'app_other_payout_approvers', 'app_person_is_agent', 'assert_roles_owner', 'desk_rating_mail', 'desk_ratings_due', 'desk_tell', 'file_to_erase', 'fx_other_journal_approvers',
      'guard_agent', 'guard_audit_line', 'guard_invitation', 'guard_membership', 'guard_notice', 'guard_request_time', 'guard_ticket', 'tell_owner']);
    const dir = new URL('../src/services/', import.meta.url);
    const files = Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(new URL(f, dir), 'utf8')]).filter(([, s]) => /(from|join|update|into) memberships\b/.test(s!)));
    const looks = (s: string) => (s.match(/m\.expires_at is null or m\.expires_at > now\(\)/g) ?? []).length;
    expect(Object.fromEntries(Object.entries(files).map(([f, s]) => [f, [(s.match(/(from|join) memberships\b/g) ?? []).length, looks(s)]]))).toEqual({
      'auth.ts': [2, 2], 'permissions.ts': [1, 1],
      'bills.ts': [1, 0], 'brand.ts': [2, 0], 'connections.ts': [1, 0], 'crm.ts': [2, 0], 'desk.ts': [2, 0], 'home.ts': [1, 0], 'limits.ts': [1, 0], 'onboarding.ts': [0, 0],
      'payroll.ts': [1, 0], 'people.ts': [2, 0], 'pettycash.ts': [2, 0], 'projects.ts': [2, 0], 'roles.ts': [3, 0], 'settlements.ts': [1, 0], 'team.ts': [3, 0],
    });
  });
});

describe('an AI agent', () => {
  it('is nobody in the API and may do nothing in the app’s role, whatever its own role holds', async () => {
    // (Petty cash has no `admin` since 0056.)
    const agent = await someone(MODULES.flatMap((m) => ACTIONS.filter((a) => !(m === 'pettycash' && a === 'admin')).map((a): [string, string] => [m, a])), { agent: true });
    await asApp(kit, A.companyId, agent, async (sql) => {
      await expect(loadActor({ query: sql } as never, A.companyId, agent)).rejects.toMatchObject({ status: 404 });
      // Named to do something, or to be told something, an agent is nobody either (review of W3-00, W-L3).
      for (const m of MODULES) for (const a of ACTIONS) expect((await sql(`select app_can($1, $2) as y, member_can(app_company_id(), $3, $1, $2) as named`, [m, a, agent])).rows[0], `${m}:${a}`).toEqual({ y: false, named: false });
    });
    // Against the guards themselves: a supplier (guard_plain_record), and a payment, whose guard had a copy of the question of its own.
    expect((await refusal(() => as('axyon_app', agent, `insert into suppliers (company_id, name, created_by) values ($1, 'X', $2)`, [A.companyId, agent])))?.code).toBe('42501');
    const client = (await A.c.post(`${A.base}/clients`, { name: 'Jaribio Clinic' })).body.id as string;
    const inv = (await A.c.post(`${A.base}/invoices`, { clientId: client, issueDate: '2026-12-10', termsDays: 14, lines: [line('Support', 100_000)] })).body.id as string;
    const receipt = `insert into receipts (company_id, invoice_id, receipt_date, channel, amount_minor, match_kind, journal_entry_id, created_by) values ($1, $2, '2026-12-10', 'bank', 100, 'part', $3, $4)`;
    const only = await someone([['payments', 'create', 'own']]);
    for (const [who, says] of [[agent, /writes nothing in a person's place/], [only, /does not allow recording payments/]] as const) {
      expect(await refusal(() => as('axyon_app', who, receipt, [A.companyId, inv, randomUUID(), who]))).toMatchObject({ code: '42501', message: expect.stringMatching(says) });
    }
  });

  it('leaves every role that could ask who the owner is able to ask', async () => {
    // The question reads memberships now, beside companies and users: no role may read those two and not that one.
    expect(await q(`select r from unnest(array['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker']) r
                     where has_column_privilege(r, 'companies', 'owner_user_id', 'select') and has_column_privilege(r, 'users', 'is_agent', 'select')
                       and not has_column_privilege(r, 'memberships', 'expires_at', 'select')`)).toEqual([]);
  });

  it('registered as the owner or the brand’s keeper, is neither', async () => {
    const agent = await someone([['settings', 'edit']], { agent: true });
    const [was] = await q<{ owner_user_id: string }>(`select owner_user_id from companies where id = $1`, [A.companyId]);
    await kit.pg.exec('begin');
    try {
      await kit.pg.query(`update companies set owner_user_id = $2, brand_manager_id = $2 where id = $1`, [A.companyId, agent]);
      await kit.pg.exec('set local role axyon_app');
      await kit.pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [A.companyId, agent]);
      expect(await q(`select app_is_company_owner() as owner, app_is_brand_keeper(app_company_id()) as brand, owner_inside() as inside`)).toEqual([{ owner: false, brand: false, inside: false }]);
    } finally {
      await kit.pg.exec('rollback');
    }
    expect((await q(`select owner_user_id from companies where id = $1`, [A.companyId]))[0]).toEqual(was);
  });

  it('is brought into a company by no role of the app, and by no function on its behalf', async () => {
    const agent = randomUUID();
    await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'Agent', true)`, [agent, `${agent}@agents.invalid`]);
    const role = (await q<{ id: string }>(`select id from roles where company_id = $1 and name = 'Viewer'`, [A.companyId]))[0]!.id;
    const add = `insert into memberships (company_id, user_id, role_id) values ('${A.companyId}', '${agent}', '${role}')`;
    expect((await refusal(() => as('axyon_app', A.userId, add)))?.code).toBe('42501');
    expect(await refusal(() => as('axyon_provisioner', null, add))).toMatchObject({ code: '42501', message: expect.stringMatching(/no AI agent joins/) });
    await kit.pg.exec(`create function bring_agent() returns void language sql security definer set search_path = public, pg_temp as $$ ${add} $$; alter function bring_agent() owner to axyon_owner`);
    for (const r of ['axyon_app', 'axyon_provisioner', 'axyon_worker']) expect(await refusal(() => as(r, A.userId, 'select bring_agent()')), r).toMatchObject({ code: '42501', message: expect.stringMatching(/no AI agent joins/) });
    // What someone is, person or agent, is nobody's to write: not in `users`, and not in its copy on the membership.
    expect((await refusal(() => as('axyon_app', A.userId, `update users set is_agent = false where id = $1`, [viewer.id])))?.code).toBe('42501');
    for (const r of ['axyon_app', 'axyon_provisioner']) expect((await refusal(() => as(r, A.userId, `update memberships set is_agent = false where user_id = $1`, [viewer.id])))?.code, r).toBe('42501');
    await kit.pg.exec(`create function a_person(p uuid) returns void language sql security definer set search_path = public, pg_temp as $$ update memberships set is_agent = not is_agent where user_id = p $$; alter function a_person(uuid) owner to axyon_owner`);
    expect(await refusal(() => as('axyon_app', A.userId, 'select a_person($1)', [viewer.id]))).toMatchObject({ code: '42501', message: expect.stringMatching(/is not changed here/) });
  });

  it('is known by a copy on the membership that follows `users`, whoever writes it', async () => {
    const [agent, person] = [await someone([['bills', 'edit']], { agent: true }), await someone([['bills', 'edit']])];
    const copy = async () => (await q(`select user_id = $1 as agent, is_agent from memberships where user_id in ($1, $2) order by 1`, [agent, person]));
    expect(await copy()).toEqual([{ agent: false, is_agent: false }, { agent: true, is_agent: true }]);
    await q(`update users set is_agent = not is_agent, email = id || case when is_agent then '@seed.test' else '@agents.invalid' end where id in ($1, $2)`, [agent, person]);
    expect(await copy()).toEqual([{ agent: false, is_agent: true }, { agent: true, is_agent: false }]);
    expect(await q(`select 1 from memberships m join users u on u.id = m.user_id where m.is_agent <> u.is_agent`)).toEqual([]);
    // One written as a person by hand is put right as it goes in.
    const id = randomUUID();
    await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'Agent', true)`, [id, `${id}@agents.invalid`]);
    await q(`insert into memberships (company_id, user_id, role_id, is_agent) select $1, $2, id, false from roles where company_id = $1 and name = 'Viewer'`, [A.companyId, id]);
    expect(await q(`select is_agent from memberships where user_id = $1`, [id])).toEqual([{ is_agent: true }]);
  });
});

describe('the copy of who is an agent (review, W-M1)', () => {
  /** As the schema's owner, who is under row security like anyone: what a migration is. */
  const asOwner = async (sql: string) => {
    await kit.pg.exec('set session authorization axyon_owner');
    try { await kit.pg.exec(sql); } finally { await kit.pg.exec('rollback; set session authorization postgres'); }
  };
  it('follows when the schema’s owner changes it in a migration, though they see no membership', async () => {
    const person = await someone([['bills', 'create'], ['bills', 'view']]);
    const ask = `select app_can('bills', 'create') as can, app_can('bills', 'view') as see, member_can($1, $2, 'bills', 'create') as asked`;
    expect(await as('axyon_app', person, ask, [A.companyId, person])).toEqual([{ can: true, see: true, asked: true }]);
    await asOwner(`begin; alter table users no force row level security; update users set is_agent = true, email = id || '@agents.invalid' where id = '${person}'; alter table users force row level security; commit`);
    expect(await q(`select u.is_agent as is, m.is_agent as copy from users u join memberships m on m.user_id = u.id where u.id = $1`, [person])).toEqual([{ is: true, copy: true }]);
    // (0065 left it `view`. Since 0072 an agent has nothing outside its own role.)
    expect(await as('axyon_app', person, ask, [A.companyId, person])).toEqual([{ can: false, see: false, asked: false }]);
  });
  it('can’t differ from `users`, whoever writes it, the schema’s owner and an administrator too', async () => {
    const agent = await someone([['bills', 'create']], { agent: true });
    const lie = `update memberships set is_agent = false where user_id = '${agent}'`;
    await expect(q(lie)).rejects.toMatchObject({ code: '23503' });
    await expect(asOwner(`begin; alter table memberships no force row level security; ${lie}; commit`)).rejects.toMatchObject({ code: '23503' });
    expect(await q(`select 1 from memberships m join users u on u.id = m.user_id where m.is_agent <> u.is_agent`)).toEqual([]);
  });
});

describe('what acted, on every audit line', () => {
  const add = (extra = '') => `insert into audit_log (company_id, actor_id, action, target_type, target_id${extra ? ', via_kind, via_id' : ''}) values ($1, $2, 'x', 'x', 'x'${extra}) returning via_kind, via_id`;
  it('is nothing for a person, whatever the writer says, and the agent itself for an agent', async () => {
    expect(await as('axyon_app', accountant.id, add(), [A.companyId, accountant.id])).toEqual([{ via_kind: null, via_id: null }]);
    expect(await as('axyon_app', accountant.id, add(`, 'automation', '${randomUUID()}'`), [A.companyId, accountant.id], randomUUID())).toEqual([{ via_kind: null, via_id: null }]);
    const agent = await someone([['clients', 'view']], { agent: true });
    // By a function of the database's own, which is how a line about an agent is written: the role itself may write none (0072).
    await kit.pg.exec(`create function agent_line() returns jsonb language sql security definer set search_path = public, pg_temp as $$
      insert into audit_log (company_id, actor_id, action, target_type, target_id, via_kind, via_id) values (app_company_id(), app_user_id(), 'x', 'x', 'x', 'automation', gen_random_uuid()) returning jsonb_build_object('kind', via_kind, 'id', via_id) $$;
      alter function agent_line() owner to axyon_owner`);
    expect(await as('axyon_agent', agent, `select agent_line() as via`)).toEqual([{ via: { kind: 'agent', id: agent } }]);
    expect(await refusal(() => as('axyon_app', agent, add(), [A.companyId, agent]))).toMatchObject({ code: '42501', message: expect.stringMatching(/writes nothing in a person's place/) });
    expect(await as('axyon_app', null, `insert into audit_log (company_id, action, target_type, target_id) values ($1, 'x', 'x', 'x') returning via_kind`, [A.companyId])).toEqual([{ via_kind: null }]);
  });
});

describe('the limit kept for agents', () => {
  it('is shown to nobody and changed by nobody', async () => {
    const page = await A.c.get(`${A.base}/approval-limits`);
    expect(page.status).toBe(200);
    expect(JSON.stringify(page.body)).not.toContain('agent_proposal');
    expect((await accountant.c.post(`${A.base}/approval-limits/agent_proposal/changes`, { amount: 100_000, reason: 'Testing it' })).status).toBe(404);
    expect(await refusal(() => as('axyon_app', accountant.id, `insert into approval_limit_changes (id, company_id, key, from_minor, to_minor, reason, proposed_by) values ($1, $2, 'agent_proposal', 0, 1, 'By hand', $3)`, [randomUUID(), A.companyId, accountant.id]))).toMatchObject({ code: '42501', message: expect.stringMatching(/not in use yet/) });
  });
});
