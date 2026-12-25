import { createHash } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';

/**
 * What the database says about who may write what (table-guards.test.ts). For every role there is, and
 * everything it may write, a table or a view: each command it holds, with the columns for UPDATE, and
 * what covers that command, a trigger or a row policy that asks who the person is, with the grants it asks
 * for; then whether row-level security holds, and a mark. All of it is read from the catalogue, so a line of
 * the register is a fact to compare and not a claim.
 *
 * The mark (#1a2b3c4d) is a digest of the guards, the functions they call and the policies, comments and
 * spacing aside. The grants in a line are all that a guard names, whichever command it names them for;
 * any change in what it does with them changes the mark, and has to be read.
 */
export const digest = (s: string) => createHash('sha256').update(s.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 8);

/** Asking who the person is. (activity_event_allowed and the rest are reached through the functions they call.) */
const PERSON = /\b(app_can|app_user_can|app_is_company_owner|app_user_id|app_is_brand_keeper|app_is_member)\s*\(/;
/** The role that writes a new company and joins people to it acts for nobody: for it, a guard names the role itself. */
const JOINING = /current_user = 'axyon_provisioner'/;
/**
 * The client portal's functions act for a client and never for a member: what they write is covered by the
 * restrictive policy that asks for the hash of a live token, in one of these settings (migration
 * portal_identity). A company's id alone is nobody: it covers nothing.
 */
const CLIENT = /current_setting\('app\.portal_(session|token|new|browser|code)'/g;

interface Fn { name: string; src: string }
interface Cover { name: string; asks: string[] }
export interface Command { command: string; columns: string | null; covers: Cover[]; rows: string; mark: string; view: boolean }

export async function whatTheDatabaseSays(pg: PGlite) {
  const q = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
  const fns = new Map((await q<Fn>(`select p.proname as name, p.prosrc as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`)).map((f) => [f.name, f.src]));
  // Comments may name a check they don't make.
  const bare = (s: string) => s.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const reached = (src: string, seen = new Set<string>()): string => {
    let out = bare(src);
    for (const [name, body] of fns) {
      if (seen.has(name) || /^app_/.test(name) || !new RegExp(`\\b${name}\\s*\\(`).test(out)) continue;
      seen.add(name);
      out += `\n${reached(body, seen)}`;
    }
    // The ledger guard calls its rules by name (journal_rule_<source type>), so they are named here.
    if (/journal_rule_%s/.test(out) && !seen.has('*')) {
      seen.add('*');
      for (const [name, body] of fns) if (/^journal_(reversal_)?rule_/.test(name)) out += `\n${reached(body, seen)}`;
    }
    // And the currency guard its own (journal_fx_rule_<source type>, 0059), the same way.
    if (/journal_fx_rule_%s/.test(out) && !seen.has('fx')) {
      seen.add('fx');
      for (const [name, body] of fns) if (/^journal_fx_rule_/.test(name)) out += `\n${reached(body, seen)}`;
    }
    return out;
  };
  const asks = (src: string, args: string[] = []): string[] => {
    const text = reached(src);
    const out = new Set<string>();
    for (const m of text.matchAll(/app_(?:user_)?can\(\s*'([a-z]+)'(?:::text)?\s*,\s*'([a-z]+)'/g)) out.add(`${m[1]}:${m[2]}`);
    for (const m of text.matchAll(/app_can\(\s*case\b[^)]*?\bend\s*,\s*'([a-z]+)'/g)) for (const a of m[0].matchAll(/(?:then|else)\s+'([a-z]+)'/g)) out.add(`${a[1]}:${m[1]}`);
    for (const m of text.matchAll(/app_can\(\s*'([a-z]+)'\s*,\s*case\b([^)]*?)\bend\s*\)/g)) for (const a of m[2]!.matchAll(/(?:then|else)\s+'([a-z]+)'/g)) out.add(`${m[1]}:${a[1]}`);
    if (/tg_argv\[1\]/.test(text) && /app_can\(tg_argv/.test(text)) { out.add(`${args[0]}:${args[1]}`); out.add(`${args[0]}:${args[2]}`); }
    if (/foreach g in array tg_argv/.test(text)) for (const a of args) out.add(a);
    if (/app_is_company_owner\s*\(|owner_user_id/.test(text)) out.add('owner');
    if (/app_is_brand_keeper\s*\(/.test(text)) out.add('brand keeper');
    if (/app_is_member\s*\(/.test(text)) out.add('member');
    if (/app_user_id\s*\(/.test(text)) out.add('oneself');
    if (!out.size && JOINING.test(text)) out.add('a new company');
    return [...out].sort();
  };

  // Every role but a superuser and whoever owns the tables: one added later is asked about too.
  const roles = (await q<{ r: string }>(
    `select rolname::text as r from pg_roles where not rolsuper and rolname !~ '^pg_' and oid not in (select relowner from pg_class where relnamespace = 'public'::regnamespace) order by 1`)).map((x) => x.r);
  const grants = await q<{ role: string; tbl: string; command: string; columns: string | null; view: boolean; rows: string }>(
    `select r.role, c.relname as tbl, p.command, c.relkind not in ('r', 'p') as view,
            case when c.relrowsecurity and c.relforcerowsecurity then 'ROWS HELD' when c.relrowsecurity then 'ROWS NOT FORCED' else 'ROWS OPEN' end as rows,
            case when p.command = 'UPDATE' and not has_table_privilege(r.role, c.oid, 'UPDATE')
                 then (select string_agg(a.attname, ' ' order by a.attnum) from pg_attribute a
                        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and has_column_privilege(r.role, c.oid, a.attnum, 'UPDATE')) end as columns
       from pg_class c cross join unnest($1::text[]) as r(role) cross join (values ('INSERT', 1), ('UPDATE', 2), ('DELETE', 3), ('TRUNCATE', 4)) as p(command, n)
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (has_table_privilege(r.role, c.oid, p.command) or (p.n < 3 and has_any_column_privilege(r.role, c.oid, p.command)))
      order by r.role, c.relname, p.n`, [roles]);
  const triggers = await q<{ tbl: string; name: string; type: number; fn: string; args: string; on: boolean; def: string; only: string | null }>(
    `select pg_get_triggerdef(t.oid) as def, (select string_agg(a.attname, ' ') from pg_attribute a where a.attrelid = t.tgrelid and a.attnum = any (t.tgattr)) as only,
            c.relname as tbl, t.tgname as name, t.tgtype as type, p.proname as fn, encode(t.tgargs, 'escape') as args, t.tgenabled in ('O', 'A') as on
       from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
      where c.relnamespace = 'public'::regnamespace and not t.tgisinternal order by t.tgname`);
  const policies = await q<{ tbl: string; name: string; cmd: string; roles: string[]; expr: string; permissive: boolean }>(
    `select c.relname as tbl, y.polname as name, y.polcmd as cmd, y.polpermissive as permissive,
            array(select case when o = 0 then 'public' else (select rolname::text from pg_roles where oid = o) end from unnest(y.polroles) as o) as roles,
            coalesce(pg_get_expr(y.polqual, y.polrelid), '') || ' ' || coalesce(pg_get_expr(y.polwithcheck, y.polrelid), '') as expr
       from pg_policy y join pg_class c on c.oid = y.polrelid where c.relnamespace = 'public'::regnamespace order by y.polname`);

  const EVENT = { INSERT: 4, DELETE: 8, UPDATE: 16, TRUNCATE: 32 } as const;
  const POLICY = { INSERT: 'a', DELETE: 'd', UPDATE: 'w', TRUNCATE: '' } as const;
  const out = new Map<string, Command[]>();
  for (const g of grants) {
    const command = g.command as keyof typeof EVENT;
    const covers: Cover[] = [];
    let marked = '';
    for (const t of triggers) {
      // Enabled, and for the command. (A statement trigger is asked once, whatever the rows: it covers them all.)
      if (t.tbl !== g.tbl || !t.on || !(t.type & EVENT[command])) continue;
      const src = reached(fns.get(t.fn) ?? '');
      // Held to some of the columns only, it covers the command when those are all the role may change.
      if (command === 'UPDATE' && t.only && !(g.columns ?? '*').split(' ').every((c) => t.only!.split(' ').includes(c))) continue;
      marked += `${t.def}\n${src}\n`;
      if (g.role === 'axyon_provisioner' ? JOINING.test(src) : g.role !== 'axyon_portal_reader' && PERSON.test(src)) covers.push({ name: t.name, asks: asks(fns.get(t.fn)!, t.args.split('\\000').filter(Boolean)) });
    }
    // Permissive policies let a row through when any one does: they cover only when every one of them asks.
    const mine = policies.filter((p) => p.tbl === g.tbl && p.permissive && (p.cmd === '*' || p.cmd === POLICY[command]) && p.roles.some((r) => r === 'public' || r === g.role));
    if (mine.length && mine.every((p) => PERSON.test(reached(p.expr)))) for (const p of mine) covers.push({ name: p.name, asks: asks(p.expr) });
    if (g.role === 'axyon_portal_reader') {
      for (const p of policies.filter((x) => x.tbl === g.tbl && !x.permissive && (x.cmd === '*' || x.cmd === POLICY[command]) && x.roles.includes(g.role))) {
        const by = [...new Set([...reached(p.expr).matchAll(CLIENT)].map((m) => `the ${m[1]}`))].sort();
        if (by.length) covers.push({ name: p.name, asks: by });
      }
    }
    marked += policies.filter((p) => p.tbl === g.tbl && (p.cmd === '*' || p.cmd === POLICY[command]) && p.roles.some((r) => r === 'public' || r === g.role))
      .map((p) => `${p.name} ${p.cmd} ${p.permissive} ${reached(p.expr)}`).join('\n');
    const key = `${g.role} ${g.tbl}`;
    out.set(key, [...(out.get(key) ?? []), { command, columns: g.columns, covers, rows: g.rows, mark: marked, view: g.view }]);
  }
  return out;
}

/** A line of the register: "INSERT accounts_guard [owner] · UPDATE (name) accounts_guard [owner] · ROWS HELD #1a2b3c4d". */
export const line = (commands: Command[]) =>
  `${commands[0]!.view ? 'A VIEW: ' : ''}${commands.map((c) => `${c.command}${c.columns ? ` (${c.columns})` : ''} ${c.covers.length ? c.covers.map((v) => `${v.name} [${v.asks.join(', ')}]`).join(' + ') : 'NOTHING'}`).join(' · ')} · ${commands[0]!.rows} #${digest(commands.map((c) => c.mark).join('\n'))}`;

/**
 * Every function that runs with its owner's rights, past every guard and policy, by name: who may call it,
 * and its mark. All of them, not those that look as if they write: MERGE, or text put together and run,
 * looks like nothing. And the app_ functions the guards ask, which the marks above leave out.
 */
export async function trustedFunctions(pg: PGlite) {
  const { rows } = await pg.query<{ fn: string; src: string; callers: string[]; definer: boolean; trigger: boolean }>(
    `select p.oid::regprocedure::text as fn, p.prosrc as src, p.prosecdef as definer, p.prorettype = 'trigger'::regtype as trigger,
            array(select r.rolname::text from pg_roles r where not r.rolsuper and r.rolname !~ '^pg_' and r.oid <> p.proowner and has_function_privilege(r.oid, p.oid, 'execute') order by 1) as callers
       from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.prosecdef or p.proname ~ '^app_') order by p.prosecdef, 1`);
  return new Map(rows.map((r) => [r.fn, `${r.definer ? `with its owner’s rights, for ${r.trigger ? 'a trigger' : r.callers.join(', ') || 'other functions'}` : 'asked by the guards'} #${digest(r.src)}`]));
}
