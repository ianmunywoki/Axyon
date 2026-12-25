import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PORTAL_FUNCTIONS, portalProblems } from '../src/portal-checks.js';
import { EVERYBODYS, READS, type Line, type Open } from './portal-reads.register.js';

/**
 * What a client can read, and proof that somebody decided it (portal-reads.register.ts). A new table, a
 * new column on a table clients may read, a new grant, a new function, or a policy dropped or loosened
 * fails here, and says what to decide. That the rows are held to one client is portal-roles.test.ts.
 */
let pg: PGlite;
const q = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
}, 180_000);
afterAll(async () => { await pg?.close(); });

interface Has { columns: string[]; select: string[]; insert: string[]; update: string[]; more: string[]; policies: string[] }
/** Every table, and what the reader may do with it, from the catalogue. */
async function has(): Promise<Map<string, Has>> {
  const rows = await q<Has & { t: string }>(
    `select c.relname as t,
            array_agg(a.attname::text order by a.attnum) as columns,
            coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege('axyon_portal_reader', c.oid, a.attnum, 'SELECT')), '{}') as select,
            coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege('axyon_portal_reader', c.oid, a.attnum, 'INSERT')), '{}') as insert,
            coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege('axyon_portal_reader', c.oid, a.attnum, 'UPDATE')), '{}') as update,
            array(select w from unnest(array['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as w where has_table_privilege('axyon_portal_reader', c.oid, w)) as more,
            array(select y.polname || case when y.polpermissive then ' permissive ' else ' restrictive ' end || case y.polcmd when '*' then 'ALL' when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE' else 'DELETE' end
                    from pg_policy y where y.polrelid = c.oid and (0 = any (y.polroles) or (select oid from pg_roles where rolname = 'axyon_portal_reader') = any (y.polroles)) order by 1) as policies
       from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') group by c.oid, c.relname order by 1`);
  return new Map(rows.map(({ t, ...r }) => [t, r]));
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/** Where the register and the database differ, in words. */
async function wrongs(register: Record<string, Line> = READS): Promise<string[]> {
  const wrong: string[] = [];
  const now = await has();
  for (const [t, h] of now) {
    const line = register[t];
    const open = h.select.length + h.insert.length + h.update.length + h.more.length > 0;
    if (line === undefined) { wrong.push(`Decide whether a client may read ${t}, and why: it has no line.`); continue; }
    if (h.more.length) wrong.push(`${t}: the portal’s functions may ${h.more.join(', ')}. They never may.`);
    if (typeof line === 'string') {
      if (line.length < 15) wrong.push(`${t}: say why.`);
      if (open) wrong.push(`${t} is said to be closed, and the portal’s functions may use ${[...new Set([...h.select, ...h.insert, ...h.update])].join(', ')}.`);
      continue;
    }
    if (!open) wrong.push(`${t} is said to be open, and it is closed.`);
    for (const c of h.columns) if (!line.columns[c]) wrong.push(`Decide whether a client may read ${t}.${c}: sent, asked or never.`);
    for (const c of Object.keys(line.columns)) if (!h.columns.includes(c)) wrong.push(`${t}.${c} is gone: take it out.`);
    const said = Object.entries(line.columns).filter(([, m]) => m !== 'never').map(([c]) => c);
    if (!same(said, h.select)) wrong.push(`${t}: said to be read ${said.join(', ')}; granted ${h.select.join(', ')}.`);
    for (const w of ['insert', 'update'] as const) if (!same(line[w] ?? [], h[w])) wrong.push(`${t}: said to ${w} ${(line[w] ?? []).join(', ') || 'nothing'}; granted ${h[w].join(', ') || 'nothing'}.`);
    if (!same(line.policies, h.policies)) wrong.push(`${t}: policies said ${line.policies.join('; ')}; there ${h.policies.join('; ')}.`);
  }
  for (const t of Object.keys(register)) if (!now.has(t)) wrong.push(`${t} is gone: take its line out.`);
  return wrong;
}
const everybodys = async () => (await q<{ f: string }>(
  `select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as f from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prorettype <> 'trigger'::regtype and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) order by 1`)).map((r) => r.f);

const during = async <T>(sql: string, fn: () => Promise<T>) => {
  await pg.exec('begin');
  try { await pg.exec(sql); return await fn(); } finally { await pg.exec('rollback'); }
};

describe('what a client can read', () => {
  it('is what the register says, for every table and column there is', async () => {
    const wrong = await wrongs();
    expect(wrong, `\n${wrong.join('\n')}\n`).toEqual([]);
  });
  it('passes the checks the API makes each time it starts', async () => {
    expect(await portalProblems({ query: (t, p) => pg.query(t, p) as never }, PORTAL_FUNCTIONS)).toEqual([]);
  });
  it('comes through functions somebody has read: the ones everybody may call are listed, and none has its owner’s rights', async () => {
    const now = await everybodys();
    expect(now.filter((f) => !EVERYBODYS.includes(f)), 'read each: it runs with the caller’s rights, and says nothing it was not asked with? Then list it in EVERYBODYS').toEqual([]);
    expect(EVERYBODYS.filter((f) => !now.includes(f)), 'gone, or closed: take it out').toEqual([]);
    // The ones for a trigger too.
    expect(await q(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and has_function_privilege('axyon_portal', p.oid, 'EXECUTE')`)).toEqual([]);
  });
  it('is not changed by a privilege given to whatever is made next', async () => {
    expect(await q(`select defaclobjtype, defaclacl::text from pg_default_acl`)).toEqual([]);
  });
});

describe('it fails when nobody decided', () => {
  const says = (sql: string, register?: Record<string, Line>) => during(sql, () => wrongs(register));
  it('a new table, whatever it is granted to', async () => {
    expect(await says('create table later (id int)')).toEqual(['Decide whether a client may read later, and why: it has no line.']);
    expect(await says('create view later as select 1 as a')).toEqual(['Decide whether a client may read later, and why: it has no line.']);
  });
  it('a grant on a table said to be closed: a column, the whole table, a write', async () => {
    expect(await says('grant select (created_by) on invoices to axyon_portal_reader')).toEqual([expect.stringMatching(/^invoices is said to be closed, .* created_by\.$/)]);
    expect(await says('grant select on journal_lines to axyon_portal_reader')).toHaveLength(1);
    expect(await says('grant update (status) on quotes to axyon_portal_reader')).toHaveLength(1);
    expect(await says('grant delete on quotes to axyon_portal_reader')).toHaveLength(2);
  });
  it('a line with no reason, and a line for a table that is gone', async () => {
    expect(await wrongs({ ...READS, invoices: 'no' })).toEqual(['invoices: say why.']);
    expect(await wrongs({ ...READS, once: 'It was here some time ago.' })).toEqual(['once is gone: take its line out.']);
  });
  it('on an open table: a column nobody marked, one granted beyond what is said, a policy more or less', async () => {
    const columns = (await has()).get('letterheads')!.columns;
    const line: Open = { columns: Object.fromEntries(columns.map((c) => [c, ['id', 'company_id'].includes(c) ? 'asked' : c === 'margins' ? 'sent' : 'never'])), policies: ['company_isolation permissive ALL', 'portal_scope restrictive ALL'] };
    const register = { ...READS, letterheads: line };
    const open = `grant select (id, company_id, margins) on letterheads to axyon_portal_reader; create policy portal_scope on letterheads as restrictive to axyon_portal_reader using (false) with check (false);`;
    expect(await says(open, register)).toEqual([]);
    expect(await says(`${open} alter table letterheads add column cost bigint`, register)).toEqual(['Decide whether a client may read letterheads.cost: sent, asked or never.']);
    expect(await says(`${open} grant select (source_name) on letterheads to axyon_portal_reader`, register)).toEqual([expect.stringMatching(/^letterheads: said to be read/)]);
    expect(await says(`${open} grant insert (margins) on letterheads to axyon_portal_reader`, register)).toEqual([expect.stringMatching(/^letterheads: said to insert nothing/)]);
    expect(await says(`${open} drop policy portal_scope on letterheads`, register)).toEqual([expect.stringMatching(/^letterheads: policies said/)]);
    expect(await says(`${open} create policy more on letterheads using (true)`, register)).toEqual([expect.stringMatching(/^letterheads: policies said/)]);
    expect(await wrongs(register)).toContain('letterheads is said to be open, and it is closed.');
  });
  it('a function open to everybody', async () => {
    expect(await during('create function later() returns int language sql as $$ select 1 $$', everybodys)).toContain('later()');
  });
});
