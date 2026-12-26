import type { Queryable } from './migrator.js';

/**
 * What the database must say about the client portal before the API serves anyone (migration portal_identity; the
 * plan's 3.7 and Fable's musts M1, M3 and M4). Read from the catalogue, so it holds for the real
 * database and not only for the migrations as written. The test portal-reads-register.test.ts runs
 * the same checks, and goes further: it has every table, and why.
 *
 * Two roles. `axyon_portal` is what a signed-in client acts as: it calls functions and holds no right
 * on any table. `axyon_portal_reader` owns those functions, so they run with its rights: named columns
 * of named tables, under row-level security.
 */
export const PORTAL_ROLE = 'axyon_portal';
export const READER_ROLE = 'axyon_portal_reader';
/** The portal's own login: its connections can switch to PORTAL_ROLE and to nothing else. */
export const PORTAL_LOGIN = 'axyon_portal_api';
/** Who else may become the reader: the schema's owner, to create its functions, and the login that restores backups. */
const MAY_BECOME_READER = ['axyon_owner', 'axyon_restore'];

export interface PortalFunctions {
  /** Every function a client's session may call, as `name(types)`. Owned by the reader, with its rights. */
  calls: readonly string[];
  /** Every function that runs with the schema owner's rights and that the reader may call. Each one needs a review of its own. */
  helpers: readonly string[];
  /** Every trigger that runs with the schema owner's rights on a table the reader may write, as `table: name()`: a client's request could set it off. */
  triggers: readonly string[];
}
/** As this build has them. Nothing calls the portal yet: its functions come with signing in. */
export const PORTAL_FUNCTIONS: PortalFunctions = {
  calls: [],
  helpers: [],
  // Each acts on the row's own person and company, and only where staff switch something off.
  triggers: ['portal_access: end_shut_access()', 'portal_users: end_disabled_person()'],
};

/** These decide what a client sees of a document, for a link and in the portal: with the caller's rights, always. */
export const CALLERS_RIGHTS = ['document_for_client', 'etims_public', 'public_lines'] as const;

/** A table may have, beside its two, one more policy for the reader: said here by name, and then it must be there. */
export const EXTRA_POLICIES: Readonly<Record<string, string>> = {
  // A new session is only ever for whoever has just proved who they are (Fable's F1 of step 1).
  portal_sessions: 'portal_made restrictive INSERT',
  // A wrong code is counted by an UPDATE that can read nothing (M2).
  portal_sign_in_tokens: 'portal_try permissive UPDATE',
};

/** Read before anyone is known, for the front page, and it holds nothing of a client: a company's own switches. */
const WITHOUT_SESSION = 'portal_settings';

/**
 * Words that build SQL from text, or change what is there. The reader owns its functions, so inside one it
 * could grant or alter them. Read in the source as it stands, comments and strings too: a comment taken out
 * first can hide what follows it. A comment that needs one of these words says it another way.
 */
const CHANGES_SQL = new RegExp([
  String.raw`\b(execute|grant|revoke|alter|create|drop|truncate|reassign|call|copy|listen|notify|load|prepare|deallocate|import|security|refresh)\b`,
  String.raw`\bcomment\s+on\b`, String.raw`\bdo\b(?!\s+(nothing|update)\b)`, String.raw`\bformat\s*\(`, String.raw`\bset\s+(local\s+|session\s+)*(role|session)\b`,
  // Functions that run a text they are given.
  String.raw`\w*_to_xml\w*`, String.raw`\bts_(stat|rewrite)\b`, String.raw`\bdblink\w*`,
  // A setting is one of our own, by its name.
  String.raw`\bset_config\b(?!\s*\(\s*'app\.)`,
].join('|'), 'i');

const RELATIONS = `c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')`;

export async function portalProblems(sql: Queryable, expected: PortalFunctions = PORTAL_FUNCTIONS): Promise<string[]> {
  const q = async <T>(text: string, params: unknown[] = []) => (await sql.query<T>(text, params)).rows;
  const problems: string[] = [];
  const again = 'Run deploy/postgres/bootstrap.sql again (docs/DEPLOY.md, "Database roles").';

  // ---------------------------------------------------------------- the roles
  const roles = await q<{ name: string; there: boolean; login: boolean | null; inherit: boolean | null; powers: string[] }>(
    `select v.name, r.oid is not null as there, r.rolcanlogin as login, r.rolinherit as inherit,
            array_remove(array[case when r.rolsuper then 'SUPERUSER' end, case when r.rolbypassrls then 'BYPASSRLS' end, case when r.rolcreaterole then 'CREATEROLE' end,
                               case when r.rolcreatedb then 'CREATEDB' end, case when r.rolreplication then 'REPLICATION' end], null) as powers
       from unnest($1::text[]) as v(name) left join pg_roles r on r.rolname = v.name`, [[PORTAL_ROLE, READER_ROLE, PORTAL_LOGIN]]);
  for (const r of roles) {
    if (!r.there) {
      // The login is needed only once the portal is switched on; the other two come with the schema.
      if (r.name !== PORTAL_LOGIN) problems.push(`Role ${r.name} does not exist. ${again}`);
      continue;
    }
    if (r.powers.length) problems.push(`Role ${r.name} has ${r.powers.join(', ')}. It must have none.`);
    if (r.login && r.name !== PORTAL_LOGIN) problems.push(`Role ${r.name} can log in. It must not: ALTER ROLE ${r.name} NOLOGIN PASSWORD NULL;`);
    if (r.inherit && r.name === PORTAL_LOGIN) problems.push(`${r.name} must be NOINHERIT: ALTER ROLE ${r.name} NOINHERIT;`);
  }
  if (roles.some((r) => !r.there && r.name !== PORTAL_LOGIN)) return problems;

  // From PostgreSQL 16 whoever made a role is a "member" who can't act as it: ask who can.
  const [version] = await q<{ v: number }>(`select current_setting('server_version_num')::int as v`);
  const become = version!.v >= 160_000 ? 'SET' : 'MEMBER';
  const reach = await q<{ who: string; becomes: string }>(
    `select s.rolname as who, t.rolname as becomes from pg_roles s join pg_roles t on t.oid <> s.oid
      where not s.rolsuper and s.rolname !~ '^pg_' and pg_has_role(s.oid, t.oid, '${become}')
        and (t.rolname = any ($1::text[]) or s.rolname = any ($2::text[])) order by 1, 2`,
    [[PORTAL_ROLE, READER_ROLE], [PORTAL_ROLE, READER_ROLE, PORTAL_LOGIN]]);
  for (const r of reach) {
    if (r.becomes === PORTAL_ROLE && r.who === PORTAL_LOGIN) continue;
    if (r.becomes === READER_ROLE && MAY_BECOME_READER.includes(r.who)) continue;
    problems.push(`${r.who} can switch to ${r.becomes}, which would undo what keeps the client portal apart: REVOKE ${r.becomes} FROM ${r.who};`);
  }

  // ---------------------------------------------------------------- rights on tables
  // A policy for a role binds every role that holds its rights. The schema's owner holding the reader's would
  // see no client and no company in any of its own functions; anybody else would read what the portal may.
  for (const r of await q<{ who: string; of: string }>(
    `select s.rolname as who, t.rolname as of from pg_roles s join pg_roles t on t.oid <> s.oid and t.rolname = any ($1::text[])
      where not s.rolsuper and s.rolname !~ '^pg_' and pg_has_role(s.oid, t.oid, 'USAGE') order by 1, 2`, [[PORTAL_ROLE, READER_ROLE]])) {
    if (r.who === 'axyon_restore' && r.of === READER_ROLE) continue;
    problems.push(`${r.who} holds ${r.of}'s rights without switching to it. ${again}`);
  }
  for (const t of await q<{ t: string }>(
    `select c.relname as t from pg_class c where (${RELATIONS} and (has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                                                  or has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')))
        or (c.relnamespace = 'public'::regnamespace and case when c.relkind = 'S' then has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE') else false end) order by 1`, [PORTAL_ROLE])) {
    problems.push(`${PORTAL_ROLE} holds a right on ${t.t}. A client's session may call functions and read no table: REVOKE ALL ON ${t.t} FROM ${PORTAL_ROLE}, PUBLIC;`);
  }
  for (const t of await q<{ t: string; what: string }>(
    `select c.relname as t, string_agg(p.what, ', ' order by p.what) as what
       from pg_class c cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(what)
      where ${RELATIONS} and has_table_privilege($1, c.oid, p.what) group by 1
      union all
     select c.relname, 'the sequence' from pg_class c where c.relnamespace = 'public'::regnamespace and case when c.relkind = 'S' then has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE') else false end order by 1`, [READER_ROLE])) {
    // A right on the whole table takes in every column added later.
    problems.push(`${READER_ROLE} holds ${t.what} on all of ${t.t}. It is given columns by name, so that a new one stays closed.`);
  }
  const [create] = await q<{ c: boolean }>(`select has_schema_privilege($1, 'public', 'CREATE') as c`, [READER_ROLE]);
  if (create!.c) problems.push(`${READER_ROLE} may create objects in the public schema: REVOKE CREATE ON SCHEMA public FROM ${READER_ROLE};`);
  for (const n of await q<{ role: string; n: string }>(
    `select r.role, n.nspname as n from pg_namespace n cross join unnest($1::text[]) as r(role)
      where n.nspname not in ('public', 'pg_catalog', 'information_schema') and has_schema_privilege(r.role, n.oid, 'USAGE, CREATE') order by 1, 2`, [[PORTAL_ROLE, READER_ROLE]])) {
    problems.push(`${n.role} may use the schema ${n.n}, whose tables nobody has decided about: REVOKE ALL ON SCHEMA ${n.n} FROM ${n.role}, PUBLIC;`);
  }
  for (const o of await q<{ what: string }>(
    `select distinct 'the table or view ' || c.relname as what from pg_class c where c.relowner = (select oid from pg_roles where rolname = $1)
      union all select 'the schema ' || nspname from pg_namespace where nspowner = (select oid from pg_roles where rolname = $1)
      union all select 'the type ' || typname from pg_type where typrelid = 0 and typelem = 0 and typowner = (select oid from pg_roles where rolname = $1) order by 1`, [READER_ROLE])) {
    problems.push(`${READER_ROLE} owns ${o.what}. It owns the portal's functions and nothing else.`);
  }

  // ---------------------------------------------------------------- functions
  const fns = await q<{ f: string; name: string; owner: string; schema_owner: string; definer: boolean; path: boolean; settings: number; everyone: boolean; portal: boolean; reader: boolean; others: string[]; src: string; atomic: boolean; lang: string }>(
    `select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as f, p.proname as name, o.rolname as owner,
            (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = 'public.companies'::regclass) as schema_owner,
            p.prosecdef as definer, coalesce(p.proconfig @> array['search_path=public, pg_temp'], false) as path, coalesce(cardinality(p.proconfig), 0) as settings,
            exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as everyone,
            has_function_privilege($1, p.oid, 'EXECUTE') as portal, has_function_privilege($2, p.oid, 'EXECUTE') as reader,
            array(select r.rolname::text from aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE' and r.oid <> p.proowner and r.rolname <> $1 order by 1) as others,
            p.prosrc as src, p.prosqlbody is not null as atomic, l.lanname as lang
       from pg_proc p join pg_roles o on o.oid = p.proowner join pg_language l on l.oid = p.prolang where p.pronamespace = 'public'::regnamespace order by 1`, [PORTAL_ROLE, READER_ROLE]);
  for (const f of fns) {
    const readers = f.owner === READER_ROLE;
    if (f.name.startsWith('portal_') !== readers) problems.push(readers ? `${READER_ROLE} owns ${f.f}, whose name does not begin with portal_.` : `${f.f} belongs to ${f.owner}. Every function named portal_… belongs to ${READER_ROLE}.`);
    if (readers) {
      if (!f.path || f.settings !== 1) problems.push(`${f.f} must have its search_path set to public, pg_temp, and no other setting.`);
      if (f.everyone || f.others.length) problems.push(`${f.f} may be called by ${[...(f.everyone ? ['everybody'] : []), ...f.others].join(', ')}. Only ${PORTAL_ROLE} may call the portal's functions. (Revoke it as ${READER_ROLE}: as the schema's owner PostgreSQL only warns.)`);
      if (f.definer !== f.portal) problems.push(f.definer ? `${f.f} runs with the reader's rights and ${PORTAL_ROLE} may not call it.` : `${f.f} runs with the caller's rights and ${PORTAL_ROLE} may call it.`);
      if (f.atomic || !['sql', 'plpgsql'].includes(f.lang) || CHANGES_SQL.test(f.src)) problems.push(`${f.f} builds SQL from text, changes what is there, changes role, or can't be read here. The reader owns its functions, so it could open them to everybody.`);
      if (f.portal && !expected.calls.includes(f.f)) problems.push(`A client's session may call ${f.f}, which this build does not know.`);
    } else if (f.definer) {
      if (f.portal) problems.push(`${f.f} runs with ${f.owner}'s rights and a client's session may call it: REVOKE EXECUTE ON FUNCTION ${f.f} FROM PUBLIC, ${PORTAL_ROLE};`);
      if (f.reader !== expected.helpers.includes(f.f)) problems.push(f.reader ? `${f.f} runs with ${f.owner}'s rights and the portal's functions may call it. This build does not know it as one of theirs.` : `The portal's functions may not call ${f.f}, which they need.`);
      if (f.reader && !f.path) problems.push(`${f.f} must have its search_path set to public, pg_temp.`);
    }
    if (f.definer && (CALLERS_RIGHTS as readonly string[]).includes(f.name)) problems.push(`${f.f} must run with the caller's rights: it is told which company, and would answer for any.`);
  }
  for (const f of expected.calls) if (!fns.some((x) => x.f === f && x.portal && x.owner === READER_ROLE)) problems.push(`A client's session can't call ${f}, which this build needs.`);
  for (const f of expected.helpers) if (!fns.some((x) => x.f === f && x.name.startsWith('for_portal_') && x.owner === x.schema_owner)) problems.push(`${f} must be there, belong to the schema's owner, and be named for_portal_….`);

  // A trigger with its owner's rights, on a table the reader may write, acts for whoever sent the request.
  const set = (await q<{ f: string }>(
    `select distinct c.relname || ': ' || p.proname || '()' as f from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and p.prosecdef and c.relnamespace = 'public'::regnamespace and has_any_column_privilege($1, c.oid, 'INSERT, UPDATE') order by 1`, [READER_ROLE])).map((r) => r.f);
  for (const f of set) if (!expected.triggers.includes(f)) problems.push(`The trigger ${f} runs with its owner's rights on a table the portal's functions may write. This build does not know it.`);
  for (const f of expected.triggers) if (!set.includes(f)) problems.push(`The trigger ${f} is not there, and this build needs it.`);

  // ---------------------------------------------------------------- rows
  const open = await q<{ t: string; view: boolean; held: boolean }>(
    `select c.relname as t, c.relkind not in ('r', 'p') as view, c.relrowsecurity and c.relforcerowsecurity as held
       from pg_class c where ${RELATIONS} and has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES') order by 1`, [READER_ROLE]);
  const policies = await q<{ t: string; name: string; command: string; permissive: boolean; mine: boolean; using: string | null; checks: string | null; definers: string[] }>(
    `select c.relname as t, y.polname as name, case y.polcmd when '*' then 'ALL' when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE' else 'DELETE' end as command,
            y.polpermissive as permissive, not (0 = any (y.polroles)) as mine, pg_get_expr(y.polqual, y.polrelid) as using, pg_get_expr(y.polwithcheck, y.polrelid) as checks,
            array(select distinct p.proname::text from pg_depend d join pg_proc p on p.oid = d.refobjid where d.classid = 'pg_policy'::regclass and d.objid = y.oid and d.refclassid = 'pg_proc'::regclass and p.prosecdef) as definers
       from pg_policy y join pg_class c on c.oid = y.polrelid
      where c.relnamespace = 'public'::regnamespace and (0 = any (y.polroles) or exists (select 1 from unnest(y.polroles) as o where o <> 0 and pg_has_role($1, o, 'MEMBER'))) order by 1, 2`, [READER_ROLE]);
  for (const t of open) {
    if (t.view) { problems.push(`${READER_ROLE} may read ${t.t}, a view: it would show what its owner may see.`); continue; }
    if (!t.held) problems.push(`${t.t} is open to the portal's functions, and row-level security isn't on and forced there.`);
    const on = policies.filter((p) => p.t === t.t);
    const said = (p: { name: string; permissive: boolean; command: string }) => `${p.name} ${p.permissive ? 'permissive' : 'restrictive'} ${p.command}`;
    const extra = on.find((p) => said(p) === EXTRA_POLICIES[t.t]);
    if (EXTRA_POLICIES[t.t] && (!extra?.mine || !/portal_/.test(extra.checks ?? ''))) problems.push(`${t.t} needs its policy ${EXTRA_POLICIES[t.t]}, asking whose it is.`);
    const scope = on.filter((p) => !p.permissive && p !== extra);
    const s = scope[0];
    if (scope.length !== 1 || s!.name !== 'portal_scope' || s!.command !== 'ALL' || !s!.mine || !s!.using || !s!.checks) problems.push(`${t.t} needs exactly one restrictive policy for the portal: portal_scope, for all commands, with a check.`);
    for (const e of [s?.using, s?.checks]) if (e && t.t !== WITHOUT_SESSION && !/portal_/.test(e)) problems.push(`portal_scope on ${t.t} doesn't ask whose session it is: ${e.slice(0, 80)}`);
    const lets = on.filter((p) => p.permissive && p !== extra);
    if (lets.length !== 1 || !['company_isolation', 'portal_read'].includes(lets[0]!.name)) problems.push(`${t.t} needs exactly one policy that lets the portal's functions in (company_isolation or portal_read). It has ${lets.map((p) => p.name).join(', ') || 'none'}.`);
    for (const p of on) if (p.definers.length) problems.push(`Policy ${p.name} on ${t.t} asks ${p.definers.join(', ')}, which runs with its owner's rights.`);
  }
  return problems;
}

/**
 * The portal's own connection (AXYON_PORTAL_DATABASE_URL), asked about itself: the login made for it, able
 * to switch to the portal's role and to nothing else, with no right of its own.
 */
export async function portalLoginProblems(sql: Queryable): Promise<string[]> {
  const [me] = (await sql.query<{ who: string; session: string; super: boolean; bypass: boolean; can: boolean; holds: boolean; direct: number; create: boolean }>(
    `select current_user::text as who, session_user::text as session, r.rolsuper as super, r.rolbypassrls as bypass,
            pg_has_role(current_user, $1, 'MEMBER') as can, pg_has_role(current_user, $1, 'USAGE') as holds, has_schema_privilege(current_user, 'public', 'CREATE') as create,
            (select count(*)::int from (select 1 from pg_class c, aclexplode(c.relacl) a where c.relnamespace = 'public'::regnamespace and a.grantee = r.oid
                                        union all select 1 from pg_proc p, aclexplode(p.proacl) a where p.pronamespace = 'public'::regnamespace and a.grantee = r.oid) x) as direct
       from pg_roles r where r.rolname = current_user`, [PORTAL_ROLE])).rows;
  if (!me) return ['Could not read the role AXYON_PORTAL_DATABASE_URL connects as.'];
  if (me.who !== PORTAL_LOGIN || me.super) return [`AXYON_PORTAL_DATABASE_URL connects as ${me.who}. It must be ${PORTAL_LOGIN}, the login made for the client portal and nothing else.`];
  const problems: string[] = [];
  if (me.bypass) problems.push(`${me.who} has BYPASSRLS. It must not.`);
  if (!me.can) problems.push(`${me.who} is not a member of ${PORTAL_ROLE}: GRANT ${PORTAL_ROLE} TO ${me.who};`);
  if (me.holds) problems.push(`${me.who} holds ${PORTAL_ROLE}'s rights without switching role: ALTER ROLE ${me.who} NOINHERIT; then revoke and grant ${PORTAL_ROLE} again.`);
  if (me.direct > 0) problems.push(`${me.who} has ${me.direct} right(s) of its own on tables or functions. It must have none.`);
  if (me.create) problems.push(`${me.who} may create objects in the public schema. It must not.`);
  return problems;
}
