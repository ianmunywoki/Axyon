import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { seedSample } from '../src/sample/company.js';
import { SecretBox } from '../src/security/crypto.js';
import { ACTIONS, MODULES } from '../src/services/permissions.js';

/**
 * What an AI agent may never do, held by the database (migration 0072): the agents' role's rights, read
 * from the catalogue; an agent whose role holds everything, set in a person's role, writes to no table at
 * all; and app_can() says no to it everywhere.
 *
 * A table that a later migration lets the app's or the joining role write needs the trigger
 * `no_agent_writes` too: the first test in the second group fails until it has it.
 */
let pg: PGlite;
let company: string;
let agent: string;
/** A person with a role just like the agent's, to compare with. */
let twin: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
const WORDS = /an AI agent writes nothing in a person's place/;

/** One statement in one role, as one person, undone. Its answer, or how it was refused. */
async function as(role: string, person: string, sql: string, params: unknown[] = []) {
  await pg.exec('begin');
  try {
    await pg.exec(`set local role ${role}`);
    await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, person]);
    const r = await pg.query(sql, params);
    return { rows: r.rows as Record<string, unknown>[], code: null as string | null, message: '' };
  } catch (err) {
    return { rows: [], code: (err as { code: string }).code, message: (err as Error).message };
  } finally {
    await pg.exec('rollback');
  }
}

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  await q(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner')`);
  await seedSample(pg, defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true }), { goods: true, email: 'owner@seed.test' });
  company = (await q<{ id: string }>(`select id from companies`))[0]!.id;
  [agent, twin] = [randomUUID(), randomUUID()];
  for (const [id, isAgent] of [[agent, true], [twin, false]] as const) {
    const role = randomUUID();
    await q(`insert into users (id, email, display_name, is_agent) values ($1, $2, 'X', $3)`, [id, `${id}@${isAgent ? 'agents.invalid' : 'seed.test'}`, isAgent]);
    await q(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [role, company, `Everything ${id}`]);
    for (const m of MODULES) for (const a of ACTIONS) if (!(m === 'pettycash' && a === 'admin')) await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [company, role, m, a]);
    await q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, id, role]);
  }
}, 180_000);
afterAll(async () => { await pg?.close(); });

/** All the role holds: by table, right and column. A part that gives it more adds its own line here, read by its reviewer. */
const HOLDS: string[] = [];
/** The functions with their owner's rights that it may call. */
const CALLS: string[] = [];

describe('the rights of the agents’ role, from the catalogue', () => {
  it('are exactly these', async () => {
    const rows = await q<{ t: string; p: string; c: string }>(
      `select c.relname as t, p.p, case when has_table_privilege('axyon_agent', c.oid, p.p) then '*' else
              (select string_agg(a.attname, ',' order by a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and has_column_privilege('axyon_agent', c.oid, a.attnum, p.p)) end as c
         from pg_class c cross join unnest(array['SELECT', 'INSERT', 'UPDATE']) as p(p)
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_any_column_privilege('axyon_agent', c.oid, p.p) order by 1, 2`);
    expect(rows.map((r) => `${r.t} ${r.p} ${r.c}`)).toEqual(HOLDS);
    expect(await q(`select c.relname from pg_class c cross join unnest(array['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) as p(p) where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_table_privilege('axyon_agent', c.oid, p.p)`)).toEqual([]);
    expect(await q(`select c.relname from pg_class c cross join unnest(array['USAGE', 'SELECT', 'UPDATE']) as p(p) where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and has_sequence_privilege('axyon_agent', c.oid, p.p)`)).toEqual([]);
    expect(await q(`select 1 where has_schema_privilege('axyon_agent', 'public', 'CREATE') or has_database_privilege('axyon_agent', current_database(), 'CREATE')`)).toEqual([]);
  });
  it('call no function that runs with its owner’s rights but these, granted or left open to everyone', async () => {
    expect((await q<{ f: string }>(`select p.oid::regprocedure::text as f from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('axyon_agent', p.oid, 'execute') order by 1`)).map((r) => r.f)).toEqual(CALLS);
  });
  it('are nobody else’s: no role is a member of it, and it is a member of none', async () => {
    expect(await q(`select 1 from pg_auth_members where 'axyon_agent'::regrole in (member, roleid)`)).toEqual([]);
    expect(await q(`select rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'axyon_agent'`)).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false }]);
  });
});

/** Every table that the app's role or the joining role may write. */
const WRITTEN = `select c.oid, c.relname as t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
  and exists (select 1 from unnest(array['axyon_app', 'axyon_provisioner']) r(r) where has_any_column_privilege(r.r, c.oid, 'INSERT') or has_any_column_privilege(r.r, c.oid, 'UPDATE') or has_table_privilege(r.r, c.oid, 'DELETE'))`;

describe('an agent whose role holds everything, in a person’s role', () => {
  it('meets the same trigger on every table a person’s role may write, whole and switched on', async () => {
    const rows = await q<{ t: string; def: string | null; on: string | null }>(
      `select w.t, pg_get_triggerdef(g.oid) as def, g.tgenabled as on from (${WRITTEN}) w left join pg_trigger g on g.tgrelid = w.oid and g.tgname = 'no_agent_writes' order by 1`);
    expect(rows.length).toBeGreaterThan(90);
    const wrong = rows.filter((r) => r.on !== 'O' || r.def !== `CREATE TRIGGER no_agent_writes BEFORE INSERT OR DELETE OR UPDATE ON public.${r.t} FOR EACH STATEMENT EXECUTE FUNCTION app_no_agent_writes()`);
    expect(wrong, 'Add to the migration: create trigger no_agent_writes before insert or update or delete on <table> for each statement execute function app_no_agent_writes();').toEqual([]);
  });

  it('writes to none of them: not a row added, changed, taken away or put in “on conflict”, by the trigger’s own words', async () => {
    const wrong: string[] = [];
    let asked = 0;
    for (const { t } of await q<{ t: string }>(`${WRITTEN} order by 2`)) {
      for (const role of ['axyon_app', 'axyon_provisioner']) {
        const [can] = await q<{ ins: string[] | null; upd: string[] | null; del: boolean }>(
          `select (select array_agg(quote_ident(a.attname)::text order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity = '' and has_column_privilege($2, c.oid, a.attnum, 'INSERT')) as ins,
                  (select array_agg(quote_ident(a.attname)::text order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity = '' and has_column_privilege($2, c.oid, a.attnum, 'UPDATE')) as upd,
                  has_table_privilege($2, c.oid, 'DELETE') as del from pg_class c where c.oid = $1::regclass`, [t, role]);
        // No row need be there, and none need be right: a statement's trigger is asked before any row.
        const tries = [
          ...(can!.ins ? [`insert into ${t} (${can!.ins[0]}) select null where false`, `insert into ${t} (${can!.ins[0]}) values (null) on conflict do nothing`] : []),
          ...(can!.upd ? [`update ${t} set ${can!.upd[0]} = null where false`] : []),
          ...(can!.del ? [`delete from ${t} where false`] : []),
        ];
        for (const sql of tries) {
          asked += 1;
          const r = await as(role, agent, sql);
          // KRA's lists have a statement trigger of their own (0026), first by its name: no grant, no list.
          const first = /^etims_(codes|code_fetches|item_classes)$/.test(t) && /Only the owner, or someone who keeps the services list/.test(r.message);
          if (r.code !== '42501' || !(WORDS.test(r.message) || first)) wrong.push(`${role}: ${sql}: ${r.code} ${r.message}`);
          // The same by a person with the same rights is never refused in these words.
          if (WORDS.test((await as(role, twin, sql)).message)) wrong.push(`${role}, a person: ${sql}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(250);
  }, 120_000);

  it('can’t do what any member may: a to-do of its own, a line in the log', async () => {
    const todo = `insert into tasks (company_id, title, created_by, assignee_id) values ($1, 'X', $2, $2) returning 1 as ok`;
    const said = `insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'bill.approved', 'bill', 'x') returning 1 as ok`;
    for (const sql of [todo, said]) {
      expect((await as('axyon_app', twin, sql, [company, twin])).rows).toEqual([{ ok: 1 }]);
      expect(await as('axyon_app', agent, sql, [company, agent])).toMatchObject({ code: '42501', message: expect.stringMatching(WORDS) });
      expect(await as('axyon_agent', agent, sql, [company, agent])).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/) });
    }
  });

  it('nor through a function that runs with its owner’s rights', async () => {
    await pg.exec(`create function by_owner() returns void language sql security definer set search_path = public, pg_temp as $$ update clients set name = name $$`);
    try {
      expect((await as('axyon_app', twin, 'select by_owner()')).code).toBeNull();
      expect(await as('axyon_app', agent, 'select by_owner()')).toMatchObject({ code: '42501', message: expect.stringMatching(WORDS) });
    } finally {
      await pg.exec('drop function by_owner()');
    }
  });

  it('is told no by app_can(), whatever is asked, in every role; and so is a person in the agents’ role, and nobody at all', async () => {
    const all = MODULES.flatMap((m) => ACTIONS.map((a) => [m, a] as const));
    const ask = `select coalesce(bool_or(app_can(x.m, x.a)), false) as can from unnest($1::text[], $2::text[]) as x(m, a)`;
    const params = [all.map((x) => x[0]), all.map((x) => x[1])];
    expect((await as('axyon_app', twin, ask, params)).rows).toEqual([{ can: true }]);
    await pg.exec('grant select on memberships, role_permissions to axyon_agent');
    try {
      for (const [role, person] of [['axyon_app', agent], ['axyon_agent', agent], ['axyon_agent', twin], ['axyon_agent', ''], ['axyon_app', '']] as const) expect((await as(role, person, ask, params)).rows, `${role} ${person}`).toEqual([{ can: false }]);
      // Once each role has a login of its own, the setting `role` says "none".
      await pg.exec('create role agent_login login inherit; grant axyon_agent to agent_login; grant axyon_app to agent_login');
      for (const login of ['agent_login', 'axyon_agent']) {
        await pg.exec(`set session authorization ${login}`);
        try {
          await pg.query(`select set_config('app.company_id', $1, false), set_config('app.user_id', $2, false)`, [company, twin]);
          expect(await q(ask, params), login).toEqual([{ can: false }]);
        } finally {
          await pg.exec('set session authorization postgres; reset app.company_id; reset app.user_id');
        }
      }
    } finally {
      await pg.exec('revoke select on memberships, role_permissions from axyon_agent; drop owned by agent_login; drop role agent_login');
    }
  });

  it('would write, were the trigger not there', async () => {
    await pg.exec('begin');
    try {
      await pg.exec('alter table audit_log disable trigger no_agent_writes; set local role axyon_app');
      await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, agent]);
      expect(await q(`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'x', 'x', 'x') returning 1 as ok`, [company, agent])).toEqual([{ ok: 1 }]);
    } finally {
      await pg.exec('rollback');
    }
  });
});
