import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { seedSample } from '../src/sample/company.js';
import { SecretBox } from '../src/security/crypto.js';
import { line, trustedFunctions, whatTheDatabaseSays, type Command } from './table-guards-kit.js';
import { TRUSTED, MEMBERS, NO_PERSON, PROBE, REGISTER, ROWS } from './table-guards.register.js';

/**
 * Every table a role of the app can write, who the database lets write it, and proof (migration 0058;
 * docs/DECISIONS.md, 24 Dec 2026, "Table guards").
 *
 * 1. The register (table-guards.register.ts) says exactly what the database says: a new table, a new
 *    grant, or a guard dropped, disabled or changed fails here and prints the line to put in.
 * 2. Nothing is without cover unless the register says why, and who accepted that.
 * 3. As someone with no grants, by SQL as the app's own role, against a real row in every table:
 *    adding, changing each column, removing and ON CONFLICT are refused by the guard itself.
 *
 * It is about writing. Who may READ is the other half (standing rules, "data exposure"), and is not here.
 */
let pg: PGlite;
let says: Map<string, Command[]>;
let company: string;
let owner: string;
let nobody: string;

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  says = await whatTheDatabaseSays(pg);
  await q(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner')`);
  await seedSample(pg, defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true }), { goods: true, email: 'owner@seed.test' });
  const [c] = await q<{ id: string; owner_user_id: string }>(`select id, owner_user_id from companies`);
  company = c!.id;
  owner = c!.owner_user_id;
  // Someone who works here and may do nothing: a role with no grants at all.
  nobody = randomUUID();
  await q(`insert into users (id, email, display_name) values ($1, 'nobody@seed.test', 'No Grants')`, [nobody]);
  const role = randomUUID();
  await q(`insert into roles (id, company_id, name) values ($1, $2, 'Nothing')`, [role, company]);
  await q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, nobody, role]);
}, 180_000);
afterAll(async () => { await pg?.close(); });

describe('the register', () => {
  it('says what the database says, for every role, table, command and column', () => {
    const wrong: string[] = [];
    for (const [key, commands] of says) if (REGISTER[key] !== line(commands)) wrong.push(`'${key}':\n    '${line(commands)}',`);
    for (const key of Object.keys(REGISTER)) if (!says.has(key)) wrong.push(`gone, take it out: '${key}'`);
    expect(wrong, `Read each line first: does it ask what the route asks? Then put it in table-guards.register.ts:\n${wrong.join('\n')}\n`).toEqual([]);
  });

  it('leaves nothing without cover, unless it says why and who accepted it', () => {
    const open = [...says].flatMap(([key, commands]) => (commands.some((c) => !c.covers.length) ? [key] : []));
    expect(open.sort()).toEqual(Object.keys(NO_PERSON).sort());
    for (const [key, n] of Object.entries(NO_PERSON)) expect(n.why.length > 20 && n.accepted.length > 3, key).toBe(true);
  });

  it('lists every function that runs with its owner’s rights, and every one the guards ask, with its reason', async () => {
    const now = await trustedFunctions(pg);
    const wrong = [...now].filter(([fn, says]) => TRUSTED[fn]?.says !== says).map(([fn, says]) => `'${fn}': { says: '${says}', why: '…' },`);
    for (const fn of Object.keys(TRUSTED)) if (!now.has(fn)) wrong.push(`gone, take it out: '${fn}'`);
    expect(wrong, `Read what each does and for whom, then put it in table-guards.register.ts:\n${wrong.join('\n')}\n`).toEqual([]);
    for (const [fn, t] of Object.entries(TRUSTED)) expect(t.why.length, fn).toBeGreaterThan(10);
  });

  it('gives no role the rights of another', async () => {
    // Production’s logins may each take their own, and hold nothing themselves: bootstrap.sql, checked as the API starts.
    expect(await q(`select r.rolname as gets, g.rolname as of from pg_auth_members m join pg_roles r on r.oid = m.member join pg_roles g on g.oid = m.roleid
                     where r.rolname !~ '^pg_' and g.rolname !~ '^pg_' and not r.rolsuper`)).toEqual([]);
  });

  it('gives no role of the app TRUNCATE', () => {
    expect([...says].flatMap(([key, commands]) => (commands.some((c) => c.command === 'TRUNCATE') ? [key] : []))).toEqual([]);
  });

  it('fails when a guard, a policy, a grant, a role, a view or a trusted function changes, or a table comes with none', async () => {
    const differs = async (sql: string) => {
      await pg.exec('begin');
      try {
        await pg.exec(sql);
        const now = await whatTheDatabaseSays(pg);
        const fns = await trustedFunctions(pg);
        return [...[...now].filter(([k, c]) => REGISTER[k] !== line(c)).map(([k, c]) => `${k}: ${line(c).replace(/ #\w+$/, '')}`), ...[...fns].filter(([k, v]) => TRUSTED[k]?.says !== v).map(([k]) => k)];
      } finally {
        await pg.exec('rollback');
      }
    };
    const body = async (fn: string) => (await q<{ d: string }>(`select pg_get_functiondef(oid) as d from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`, [fn]))[0]!.d;
    expect(await differs('select 1')).toEqual([]);
    expect(await differs('drop trigger wht_certificates_guard on wht_certificates')).toEqual(['axyon_app wht_certificates: INSERT NOTHING · ROWS HELD']);
    expect(await differs('alter table petty_cash_topups disable trigger petty_cash_topups_guard')).toEqual(['axyon_app petty_cash_topups: INSERT NOTHING · ROWS HELD']);
    expect(await differs('grant delete on wht_certificates to axyon_app')).toHaveLength(1);
    expect(await differs('grant update (is_active) on accounts to axyon_app')).toHaveLength(1);
    expect(await differs('create table later (id int, company_id uuid); grant insert on later to axyon_app')).toEqual(['axyon_app later: INSERT NOTHING · ROWS OPEN']);
    // One policy that lets anyone through undoes the ones beside it.
    expect(await differs('create policy anyone on vehicle_fuel for insert to axyon_app with check (true)')).toEqual(['axyon_app vehicle_fuel: INSERT NOTHING · ROWS HELD']);

    // The review of pull request 81, M1: what it did not notice, as the reviewer tried it.
    expect(await differs('create view hidden as select * from masked_fields; grant insert, update on hidden to axyon_app')).toEqual(['axyon_app hidden: A VIEW: INSERT NOTHING · UPDATE NOTHING · ROWS OPEN']);
    expect(await differs('create view chart as select * from accounts; grant select, insert, update, delete on chart to axyon_app')).toHaveLength(1);
    expect(await differs('create role helper; grant insert on masked_fields to helper')).toEqual(['helper masked_fields: INSERT NOTHING · ROWS HELD']);
    expect((await differs('create role helper; grant insert on masked_fields to helper; grant helper to axyon_app')).sort()).toEqual(['axyon_app masked_fields: INSERT NOTHING · ROWS HELD', 'helper masked_fields: INSERT NOTHING · ROWS HELD']);
    expect(await differs(`create function by_merge() returns void language sql security definer as $$ merge into accounts a using accounts b on a.code = b.code and false when matched then delete $$`)).toEqual(['by_merge()']);
    expect(await differs(`create function by_text(t text) returns void language plpgsql security definer as $$ begin execute t; end $$`)).toEqual(['by_text(text)']);
    expect(await differs('grant execute on function mail_claim(timestamptz, uuid, uuid[]) to axyon_app')).toHaveLength(1);
    // The grants swapped, a check loosened, a helper every guard asks.
    const plain = await body('guard_plain_record');
    expect(plain).toContain('tg_argv[1] else tg_argv[2]');
    expect((await differs(plain.replaceAll('tg_argv[1] else tg_argv[2]', 'tg_argv[2] else tg_argv[1]'))).length).toBeGreaterThan(5);
    const link = await body('guard_document_link');
    expect(await differs(link.replace(`interval '180 days'`, `interval '9000 days'`))).toHaveLength(1);
    expect(await differs((await body('app_can')).replace(`and rp.scope = 'all'`, ''))).toEqual(['app_can(text,text)']);
    // A rule the currency guard calls by name (0059).
    expect((await differs((await body('journal_fx_rule_reversal')).replace('begin', 'begin\n  return;'))).length).toBeGreaterThan(0);
    // Rows let go, and a trigger that looks the same.
    expect(await differs('alter table desk_counters disable row level security')).toEqual([expect.stringMatching(/^axyon_app desk_counters: .*ROWS OPEN$/)]);
    expect(await differs('alter table file_space_policy no force row level security')).toEqual([expect.stringMatching(/ROWS NOT FORCED$/)]);
    expect(await differs('drop policy company_isolation on invoices; create policy company_isolation on invoices using (true) with check (true)')).toHaveLength(1);
    const again = (when: string) => `drop trigger suppliers_guard on suppliers; create trigger suppliers_guard before insert or update ${when} execute function guard_plain_record('bills', 'create', 'edit', 'created_by')`;
    expect(await differs(again('on suppliers for each row when (false)'))).toHaveLength(1);
    expect(await differs(again('of name on suppliers for each row'))).toEqual([expect.stringMatching(/UPDATE \([^)]*\) NOTHING/)]);
  }, 120_000);
});

// ------------------------------------------------------------------ probes

interface Column { name: string; type: string; pk: boolean; identity: boolean; canInsert: boolean; canUpdate: boolean }
const columnsOf = (table: string) => q<Column>(
  `select a.attname as name, format_type(a.atttypid, null) as type, a.attidentity <> '' or a.attgenerated <> '' as identity,
          exists (select 1 from pg_index i where i.indrelid = a.attrelid and i.indisprimary and a.attnum = any (i.indkey)) as pk,
          has_column_privilege('axyon_app', a.attrelid, a.attnum, 'INSERT') as "canInsert", has_column_privilege('axyon_app', a.attrelid, a.attnum, 'UPDATE') as "canUpdate"
     from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`, [table]);

/** Something else of the same type. */
const other = (type: string): string => {
  if (/^(integer|bigint|smallint|numeric)/.test(type) && !type.endsWith('[]')) return `coalesce(#, 0) + 1`;
  if (type === 'boolean') return `not coalesce(#, false)`;
  if (/^timestamp/.test(type)) return `now() - interval '9 days'`;
  if (type === 'date') return `coalesce(#, current_date) - 9`;
  if (type === 'character') return `'ZZ'`;
  if (type === 'uuid') return `'${nobody}'::uuid`;
  if (type === 'jsonb') return `'[{"forged": true}]'::jsonb`;
  if (type === 'bytea') return `'\\x00'::bytea`;
  if (/\[\]$/.test(type)) return `'{}'`;
  return `coalesce(#::text, '') || 'x'`;
};

/** What one statement does as the app's role, for one person in this company: refused by whom, or how many rows changed. Always undone. */
async function tried(who: string | null, sql: string, params: unknown[] = [], role = 'axyon_app'): Promise<{ code?: string; message: string; rows: number }> {
  await pg.exec('begin');
  try {
    await pg.exec(`set local role ${role}`);
    await pg.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, who ?? '']);
    const r = await pg.query(sql, params);
    // What a deferred guard says, said now.
    await pg.exec('set constraints all immediate');
    return { message: 'let in', rows: r.affectedRows ?? r.rows.length };
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as Error).message, rows: 0 };
  } finally {
    await pg.exec('rollback');
  }
}
/** The guard's own refusal: never a missing grant (the register would be wrong) and never a constraint (the guard would be missing). */
const guarded = (r: { code?: string; message: string }) => r.code === '42501' && !/^permission denied/.test(r.message);

describe('someone with no grants, by SQL as the app’s role', () => {
  it('adds, changes and removes nothing, in any table', async () => {
    // One real row in every table: the sample company's, or one made up where it has none.
    await pg.exec(`set session_replication_role = replica`);
    for (const [table, make] of Object.entries(ROWS)) {
      const hasId = (await columnsOf(table)).some((c) => c.name === 'id' && c.type === 'uuid');
      const row = { ...(hasId ? { id: randomUUID() } : {}), ...make({ company, owner }) };
      const cols = Object.keys(row);
      if ((await q(`select 1 from ${table} limit 1`)).length === 0) {
        await q(`insert into ${table} (${cols.join(', ')}) select ${cols.join(', ')} from jsonb_populate_record(null::${table}, $1::jsonb)`, [JSON.stringify(row)]);
      }
    }
    await pg.exec(`set session_replication_role = origin`);

    const wrong: string[] = [];
    let probes = 0;
    for (const [key, commands] of says) {
      const [role, table] = key.split(' ') as [string, string];
      if (role !== 'axyon_app' || NO_PERSON[key]) continue;
      const cols = await columnsOf(table);
      // Never one's own row: what a member may do with their own is in MEMBERS.
      const mine = MEMBERS[table]?.own;
      const [row] = await q<{ at: string }>(`select ctid::text as at from ${table} where ${PROBE[table]?.pick ?? 'true'} limit 1`);
      if (!row) { wrong.push(`${table}: no row to try against (add one to ROWS)`); continue; }
      for (const { command } of commands) {
        const note = (what: string, r: { code?: string; message: string; rows: number }, silent: boolean) => {
          probes += 1;
          if (guarded(r) || (r.code && !r.code.startsWith('23505') && PROBE[table]?.says?.test(r.message)) || (silent && !r.code && r.rows === 0)) return;
          wrong.push(`${table} ${what}: ${r.code ?? ''} ${r.message}${r.code ? '' : ` (${r.rows} rows)`}`);
        };
        if (command === 'INSERT') {
          const give = cols.filter((c) => c.canInsert && !c.identity);
          // Read as the superuser: the row itself is not the point, and a policy may hide it.
          const [real] = await q<{ v: unknown }>(`select to_jsonb(t) as v from ${table} t where ctid = '${row.at}'::tid`);
          for (const [as, person] of [['as oneself', nobody], ['in the owner’s name', owner]] as const) {
            if (MEMBERS[table]?.insert && as === 'as oneself') continue;
            const v = { ...(real!.v as Record<string, unknown>), ...PROBE[table]?.with };
            for (const [name, sql] of Object.entries(PROBE[table]?.ask ?? {})) v[name] = (await q<{ v: unknown }>(sql))[0]!.v;
            for (const c of cols) if (c.type === 'uuid' && (/_by$/.test(c.name) || c.name === mine) && v[c.name]) v[c.name] = person;
            if (cols.some((c) => c.name === 'id' && c.type === 'uuid')) v.id = randomUUID();
            const names = give.map((c) => c.name).join(', ');
            const values = `insert into ${table} (${names}) select ${names} from jsonb_populate_record(null::${table}, $1::jsonb)`;
            note(`INSERT ${as}`, await tried(nobody, values, [JSON.stringify(v)]), false);
            const pk = cols.filter((c) => c.pk).map((c) => c.name).join(', ');
            const set = cols.find((c) => c.canUpdate);
            if (pk && set) {
              const same = { ...v, ...Object.fromEntries(cols.filter((c) => c.pk).map((c) => [c.name, (real!.v as Record<string, unknown>)[c.name]])) };
              note(`ON CONFLICT ${as}`, await tried(nobody, `${values} on conflict (${pk}) do update set ${set.name} = excluded.${set.name}`, [JSON.stringify(same)]), false);
            }
          }
        } else if (command === 'UPDATE') {
          for (const c of cols.filter((x) => x.canUpdate && !MEMBERS[table]?.columns?.includes(x.name))) {
            const sql = `update ${table} set ${c.name} = ${other(c.type).replaceAll('#', c.name)} where ctid = '${row.at}'::tid`;
            let r = await tried(nobody, sql);
            // Some columns can be written and not read: then without looking at the row at all.
            if (/^permission denied/.test(r.message)) r = await tried(nobody, `update ${table} set ${c.name} = ${other(c.type).replaceAll('#', `null::${c.type}`)}`);
            note(`UPDATE ${c.name}`, r, true);
          }
        } else {
          note(command, await tried(nobody, `delete from ${table} where ctid = '${row.at}'::tid`), true);
        }
      }
    }
    expect(wrong, wrong.join('\n')).toEqual([]);
    expect(probes).toBeGreaterThan(500);
  }, 180_000);
});

describe('someone with half a grant', () => {
  it('adds with the grant for adding and changes with the one for changing, never the other way round', async () => {
    const plain = await q<{ tbl: string; args: string }>(
      `select c.relname as tbl, encode(t.tgargs, 'escape') as args from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgfoid = 'guard_plain_record'::regproc order by 1`);
    expect(plain.length).toBeGreaterThan(5);
    const holds = async (module: string, action: string) => {
      const [user, role] = [randomUUID(), randomUUID()];
      await q(`insert into users (id, email, display_name) values ($1, $2, 'Half')`, [user, `${user}@seed.test`]);
      await q(`insert into roles (id, company_id, name) values ($1, $2, $3)`, [role, company, `Half ${role.slice(0, 8)}`]);
      await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [company, role, module, action]);
      await q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [company, user, role]);
      return user;
    };
    const wrong: string[] = [];
    for (const { tbl, args } of plain) {
      const [module, add, change, by] = args.split('\\000') as [string, string, string, string];
      const cols = (await columnsOf(tbl)).filter((c) => c.canInsert && !c.identity);
      const [real] = await q<{ v: Record<string, unknown>; at: string }>(`select to_jsonb(t) as v, ctid::text as at from ${tbl} t limit 1`);
      const set = cols.find((c) => c.canUpdate && c.type === 'text')?.name ?? cols.find((c) => c.canUpdate)!.name;
      for (const [action, may] of [[add, 'INSERT'], [change, 'UPDATE']] as const) {
        const who = await holds(module, action);
        const names = cols.map((c) => c.name).join(', ');
        const did = {
          INSERT: await tried(who, `insert into ${tbl} (${names}) select ${names} from jsonb_populate_record(null::${tbl}, $1::jsonb)`, [JSON.stringify({ ...real!.v, id: randomUUID(), [by]: who })]),
          UPDATE: await tried(who, `update ${tbl} set ${set} = ${set} where ctid = '${real!.at}'::tid`),
        };
        // Past the guard is enough for the one they may: a copy may then meet a unique number.
        for (const [command, r] of Object.entries(did)) if (guarded(r) !== (command !== may)) wrong.push(`${tbl}: ${command} with ${module}:${action}: ${r.code ?? ''} ${r.message}`);
      }
    }
    expect(wrong, wrong.join('\n')).toEqual([]);
  });
});
