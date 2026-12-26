import { expect } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { PORTAL_FUNCTIONS, portalProblems, type PortalFunctions } from '../src/portal-checks.js';
import { A, asReader, B, BROWSER, CALL_NAMES, CODE, hash, id, kinds, LINK, READS, SEED, SESSION, SKELETON } from './portal-skeleton.js';

/**
 * The proof of step 1 of the client portal (Fable's must M5): what the plan's 3.2 claims, and M1 to M3,
 * asked of a real database with the roles as deploy/postgres/bootstrap.sql makes them. The same questions
 * on the embedded PostgreSQL 17 (portal-roles.test.ts) and on a server (portal-roles.race.test.ts).
 *
 * Each question is asked as the login it would come from. `set session authorization` makes the session
 * that login's for good, as signing in does: `set role` from an administrator's session would not.
 */
export interface Proof {
  sql: MigrationClient;
  /** Run as a login, with nothing left behind. */
  as<T>(login: string, fn: () => Promise<T>): Promise<T>;
}
export const proof = (sql: MigrationClient): Proof => ({
  sql,
  as: async (login, fn) => {
    const { rows: [admin] } = await sql.query<{ u: string }>('select session_user::text as u');
    await sql.exec(`set session authorization ${login}`);
    try { return await fn(); } finally {
      await sql.exec('rollback');
      // By name: the embedded database's RESET goes nowhere.
      await sql.exec(`set session authorization ${admin!.u}`);
    }
  },
});

/** What bootstrap.sql does, in plain SQL. The real file is run by portal-restore.race.test.ts. */
export const ROLES = `
  do $$ declare r text; begin
    foreach r in array array['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_portal', 'axyon_portal_reader'] loop
      if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
    end loop;
    if not exists (select 1 from pg_roles where rolname = 'axyon_owner') then create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication; end if;
    if not exists (select 1 from pg_roles where rolname = 'axyon_api') then create role axyon_api login noinherit; end if;
    if not exists (select 1 from pg_roles where rolname = 'axyon_portal_api') then create role axyon_portal_api login noinherit; end if;
  end $$;
  grant axyon_app, axyon_auth, axyon_provisioner, axyon_public, axyon_worker to axyon_api with inherit false, set true;
  grant axyon_portal to axyon_portal_api with inherit false, set true;
  grant axyon_portal_reader to axyon_owner with inherit false, set true;
  alter schema public owner to axyon_owner;
  revoke create on schema public from public;
  do $$ begin
    if current_database() = 'template1' then
      -- The embedded database, which can't GRANT on itself: the same rights, written where they are kept.
      update pg_database set datacl = '{axyon_owner=c/postgres,axyon_api=c/postgres,axyon_portal_api=c/postgres}'::aclitem[] where datname = 'template1';
    else
      execute format('revoke all on database %I from public', current_database());
      execute format('grant connect on database %I to axyon_owner, axyon_api, axyon_portal_api', current_database());
    end if;
  end $$;`;

export const expected: PortalFunctions = { ...PORTAL_FUNCTIONS, calls: CALL_NAMES };

/** Every migration by the runner, as the schema's own login; then the skeleton and its rows. */
export async function prepare(p: Proof): Promise<void> {
  await p.sql.exec(ROLES);
  await p.as('axyon_owner', async () => {
    await applyMigrations(p.sql, { files: loadMigrations(), log: () => undefined });
  });
  expect(await portalProblems(p.sql)).toEqual([]);
  await p.as('axyon_owner', () => p.sql.exec(SKELETON));
  await p.sql.exec(SEED);
}

/** One statement of a client's session: its rows, or the database's refusal. */
export async function asClient<T = Record<string, unknown>>(p: Proof, text: string, params: unknown[] = [], before = ''): Promise<{ rows: T[]; code?: string; message?: string }> {
  return p.as('axyon_portal_api', async () => {
    await p.sql.exec('begin; set local role axyon_portal');
    try {
      if (before) await p.sql.exec(before);
      const { rows } = await p.sql.query<T>(text, params);
      await p.sql.exec('commit');
      return { rows };
    } catch (err) {
      return { rows: [], code: (err as { code?: string }).code, message: (err as Error).message };
    }
  });
}
const bytes = (hex: string) => Buffer.from(hex, 'hex');
const list = async (p: Proof, table: string, session: string, before = '') => {
  const r = await asClient<{ v: string }>(p, `select portal_all_${table}($1::bytea) as v`, [bytes(session)], before);
  return r.code ? r.code : r.rows.map((x) => x.v);
};

/** What each table must answer for one client, by its key: written out here, not worked out from the policies. */
export function sees(w: '1' | '2' | '3'): Record<string, string[]> {
  const c = w === '3' ? B : A;
  const co = w === '3' ? 'b' : 'a';
  const k = (n: number) => [id(n, w)];
  return {
    portal_settings: [c], portal_users: k(kinds.person), portal_access: k(kinds.access), portal_sign_in_tokens: [], portal_codes: [], portal_asks: [],
    companies: [c], company_branding: [c], clients: k(kinds.client), client_contacts: k(kinds.contact),
    invoices: k(kinds.invoice), quotes: k(kinds.quote), credit_notes: k(kinds.note), receipts: k(kinds.receipt), client_credits: k(kinds.credit), client_credit_uses: k(kinds.use), etims_submissions: k(kinds.invoice),
    // The ids of the company's own sent quotes: known to the reader, and no function sends them.
    document_events: w === '3' ? k(kinds.quote) : [id(kinds.quote, '1'), id(kinds.quote, '2')],
    letterheads: [id(kinds.letterhead, co)], letterhead_images: [hash(co === 'a' ? 0xa1 : 0xb1)],
    projects: k(kinds.project), tasks: k(kinds.project), attachments: k(kinds.file), attachment_blobs: k(kinds.file), file_opens: k(kinds.file),
    kb_articles: [id(kinds.article, co)], kb_article_versions: [id(kinds.version, co)], kb_article_reads: [id(kinds.article, co)],
  };
}
/** One row each, whose key is made by the database. */
const COUNTED = ['portal_sessions', 'portal_browsers'];

type Question = [string, (p: Proof) => Promise<void>];
export const QUESTIONS: Question[] = [
  ['the checks of start-up find nothing wrong with the skeleton', async (p) => {
    expect(await portalProblems(p.sql, expected)).toEqual([]);
  }],
  ['each of three clients reads their own rows in every table, and only those', async (p) => {
    for (const [session, w] of [[SESSION.one, '1'], [SESSION.two, '2'], [SESSION.three, '3']] as const) {
      const want = sees(w);
      expect([...Object.keys(want), ...COUNTED].sort()).toEqual(Object.keys(READS).sort());
      for (const [t, ids] of Object.entries(want)) expect(await list(p, t, session), `${t} as client ${w}`).toEqual(ids);
      for (const t of COUNTED) expect(await list(p, t, session), `${t} as client ${w}`).toHaveLength(1);
    }
  }],
  ['a session that ended, was idle, is past its time or never was, reads nothing anywhere', async (p) => {
    for (const s of [SESSION.ended, SESSION.idle, SESSION.late, hash(0xff)]) for (const t of Object.keys(READS)) expect(await list(p, t, s), t).toBe('PTL01');
  }],
  ['before a client is chosen, a session reads the person and the company’s front, and none of a client’s records', async (p) => {
    const some = ['portal_settings', 'portal_users', 'portal_access', 'portal_sessions', 'portal_browsers', 'companies', 'company_branding', 'clients', 'client_contacts'];
    for (const t of Object.keys(READS)) expect((await list(p, t, SESSION.unchosen)).length > 0, t).toBe(some.includes(t));
  }],
  ['access switched off, a person disabled, a contact moved, a client put away, the portal off: nothing, at the next statement', async (p) => {
    for (const change of [`update portal_access set revoked_at = now(), revoked_why = 'switched_off' where id = '${id(kinds.access, '1')}'`, `update portal_users set status = 'disabled', disabled_at = now() where id = '${id(kinds.person, '1')}'`,
      `update client_contacts set email = 'other@c.example' where id = '${id(kinds.contact, '1')}'`, `update client_contacts set archived_at = now() where id = '${id(kinds.contact, '1')}'`,
      `update clients set archived_at = now() where id = '${id(kinds.client, '1')}'`, `update portal_settings set is_on = false where company_id = '${A}'`,
      `update portal_access set first_used_at = now() - interval '200 days', last_used_at = now() - interval '181 days' where id = '${id(kinds.access, '1')}'`,
      `update portal_access set granted_at = now() - interval '181 days' where id = '${id(kinds.access, '1')}'`]) {
      const table = /update (\w+)/.exec(change)![1]!;
      await p.sql.exec(`create table kept as select * from ${table}; begin; set local session_replication_role = replica; ${change}; commit`);
      try {
        expect(await list(p, 'invoices', SESSION.one), change).toBe('PTL01');
      } finally {
        await p.sql.exec(`begin; set local session_replication_role = replica; delete from ${table}; insert into ${table} select * from kept; drop table kept; commit`);
      }
    }
    expect(await list(p, 'invoices', SESSION.one)).toEqual([id(kinds.invoice, '1')]);
  }],
  ['a section switched off, or access without it, closes its tables', async (p) => {
    const by = { money: ['invoices', 'quotes', 'credit_notes', 'receipts', 'client_credits', 'client_credit_uses', 'etims_submissions', 'letterheads', 'letterhead_images', 'document_events'], projects: ['projects', 'tasks'], documents: ['attachments', 'attachment_blobs', 'file_opens'], help: ['kb_articles', 'kb_article_versions', 'kb_article_reads'] };
    for (const [section, tables] of Object.entries(by)) {
      for (const [off, on] of [[`update portal_settings set ${section} = false`, `update portal_settings set ${section} = true`], ...(section === 'help' ? [] : [[`update portal_access set sees_${section} = false`, `update portal_access set sees_${section} = true`]])]) {
        await p.sql.exec(off!);
        for (const t of tables) expect(await list(p, t, SESSION.one), `${t} with ${off}`).toEqual([]);
        await p.sql.exec(on!);
      }
    }
  }],
  ['a client’s role reads no table, becomes no other role, and calls none of the reader’s own functions', async (p) => {
    for (const t of [...Object.keys(READS), 'journal_lines', 'users']) expect((await asClient(p, `select 1 from ${t}`)).code, t).toBe('42501');
    for (const r of ['axyon_portal_reader', 'axyon_app', 'axyon_owner', 'axyon_auth', 'postgres']) expect((await asClient(p, `set local role ${r}`)).code, r).toMatch(/42501|22023/);
    for (const f of ['portal_session()', 'portal_now()', `portal_enter('\\x00')`]) expect((await asClient(p, `select ${f}`)).code, f).toBe('42501');
  }],
  ['a function written wrongly can’t read a column nobody granted, or a table', async (p) => {
    expect(await asClient(p, `select portal_wrong_column($1::bytea)`, [bytes(SESSION.one)])).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied for table invoices/) });
    expect(await asClient(p, `select portal_wrong_table($1::bytea)`, [bytes(SESSION.one)])).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied for table journal_lines/) });
  }],
  ['a function that forgets to ask whose session it is reads nothing of a client, whatever settings were made up before', async (p) => {
    const forged = `select set_config('app.company_id', '${A}', true), set_config('app.portal_client_id', '${id(kinds.client, '2')}', true), set_config('app.portal_session', '${hash(0xee)}', true), set_config('app.portal_token', '${hash(0xee)}', true),
      set_config('app.portal_browser', '${BROWSER}', true), set_config('app.portal_code', '${hash(0xee)}', true), set_config('app.portal_new', '${SESSION.two}', true), set_config('app.portal_work', 'on', true), set_config('app.user_id', '${id(99, '1')}', true)`;
    // The front page's own facts, for a company whose portal is on: no more than its front page shows.
    const front = ['companies', 'company_branding', 'portal_settings'];
    for (const t of Object.keys(READS)) {
      const r = await asClient<{ v: string }>(p, `select portal_unasked_${t}() as v`, [], forged);
      expect(r.code, t).toBeUndefined();
      expect(r.rows.map((x) => x.v), t).toEqual(front.includes(t) ? [A] : []);
    }
  }],
  ['every switch that opens a policy for the schema’s owner, turned on, opens nothing here', async (p) => {
    const { rows } = await p.sql.query<{ s: string }>(`select distinct m[1] as s from pg_policy y, regexp_matches(coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), ''), 'current_setting\\(''(app\\.[a-z_]+)''', 'g') as m`);
    const switches = rows.map((r) => r.s).filter((s) => !['app.portal_session', 'app.portal_token', 'app.portal_browser', 'app.portal_code', 'app.portal_new', 'app.company_id', 'app.user_id', 'app.token_hash'].includes(s));
    expect(switches).toContain('app.portal_work');
    expect(switches.length).toBeGreaterThan(5);
    const on = `select ${switches.map((s) => `set_config('${s}', 'on', true)`).join(', ')}, set_config('app.token_hash', '${hash(1)}', true)`;
    for (const [t, ids] of Object.entries(sees('1'))) expect(await list(p, t, SESSION.one, on), t).toEqual(ids);
  }],
  ['the front page answers for a company whose portal is on, and the same nothing for one that is off or isn’t there', async (p) => {
    const front = async (c: string) => (await asClient<{ n: string | null }>(p, `select portal_front($1::uuid) as n`, [c])).rows[0]!.n;
    expect(await front(A)).toBe('Company A');
    expect(await front(id(1, 'z'))).toBeNull();
    await p.sql.exec(`update portal_settings set is_on = false where company_id = '${B}'`);
    expect(await front(B)).toBeNull();
    await p.sql.exec(`update portal_settings set is_on = true where company_id = '${B}'`);
  }],
  ['a link opens once, in time, at its own company', async (p) => {
    const open = async (company: string, token: string, fresh: string) => (await asClient<{ r: string }>(p, `select portal_open($1::uuid, $2::bytea, null, null, $3::bytea) as r`, [company, bytes(token), bytes(fresh)])).rows[0]?.r;
    expect(await open(A, LINK.late, hash(0xd1))).toBe('no');
    expect(await open(B, LINK.one, hash(0xd2))).toBe('no');
    expect(await open(A, hash(0xfe), hash(0xd3))).toBe('no');
    expect(await open(A, LINK.one, hash(0xd4))).toBe('ok');
    expect(await open(A, LINK.one, hash(0xd5))).toBe('no');
    expect(await list(p, 'portal_users', hash(0xd4))).toEqual([id(kinds.person, '1')]);
    expect(await list(p, 'portal_users', hash(0xd5))).toBe('PTL01');
    // Signing out ends that session and no other, though its statement names none.
    const live = async () => (await p.sql.query<{ n: number }>(`select count(*)::int as n from portal_sessions where revoked_at is null`)).rows[0]!.n;
    const before = await live();
    expect((await asClient<{ n: number }>(p, `select portal_leave($1::bytea) as n`, [bytes(hash(0xd4))])).rows).toEqual([{ n: 1 }]);
    expect(await live()).toBe(before - 1);
    expect(await list(p, 'portal_users', hash(0xd4))).toBe('PTL01');
  }],
  ['the browser’s mark alone opens no row: a wrong code shows nobody, and is counted (M2)', async (p) => {
    const nobody = { links: 0, people: 0, access: 0, clients: 0, contacts: 0 };
    const wrong = async (browser: string, code: string) => (await asClient<{ r: object }>(p, `select portal_wrong_code($1::uuid, $2::bytea, $3::bytea) as r`, [A, bytes(browser), bytes(code)])).rows[0]!.r;
    expect(await wrong(BROWSER, hash(0x99))).toEqual(nobody);
    expect(await wrong(hash(0x88), CODE)).toEqual(nobody);
    // The right one does open the row: so the line above means something.
    expect(await wrong(BROWSER, CODE)).toEqual({ links: 1, people: 1, access: 1, clients: 1, contacts: 1 });
    const type = async (code: string, fresh: string, browser = BROWSER) => (await asClient<{ r: string }>(p, `select portal_open($1::uuid, null, $2::bytea, $3::bytea, $4::bytea) as r`, [A, bytes(browser), bytes(code), bytes(fresh)])).rows[0]?.r;
    const tries = async () => (await p.sql.query<{ n: number }>(`select tries as n from portal_sign_in_tokens where token_hash = '\\x${LINK.codeOne}'`)).rows[0]!.n;
    expect(await type(hash(0x98), hash(0xc1))).toBe('no');
    expect(await tries()).toBe(1);
    // From another browser it isn't counted: nothing there to guess.
    expect(await type(CODE, hash(0xc2), hash(0x88))).toBe('no');
    expect(await tries()).toBe(1);
    for (let i = 0; i < 6; i++) await type(hash(0x98), hash(0xc3));
    expect(await tries()).toBe(5);
    expect(await type(CODE, hash(0xc4)), 'the right code, after five wrong ones').toBe('no');
    // The link in the same email still works.
    expect((await asClient<{ r: string }>(p, `select portal_open($1::uuid, $2::bytea, null, null, $3::bytea) as r`, [A, bytes(LINK.codeOne), bytes(hash(0xc5))])).rows[0]!.r).toBe('ok');
  }],
  ['nothing of a request is left on its connection, kept or refused', async (p) => {
    const left = async () => p.as('axyon_portal_api', async () => {
      const out: string[] = [];
      for (const [s, end] of [[SESSION.one, 'commit'], [SESSION.ended, 'rollback']] as const) {
        await p.sql.exec('begin; set local role axyon_portal');
        await p.sql.query(`select portal_all_invoices($1::bytea)`, [bytes(s)]).catch(() => undefined);
        await p.sql.exec(end);
        const { rows: [r] } = await p.sql.query<{ v: string }>(`select concat_ws('|', current_user, current_setting('app.company_id', true), current_setting('app.portal_session', true)) as v`);
        out.push(r!.v);
      }
      return out;
    });
    expect(await left()).toEqual(['axyon_portal_api||', 'axyon_portal_api||']);
  }],
  ['the policies end, and no function that any of them names runs with its owner’s rights (M1)', async (p) => {
    // Ending is what every question above showed; this says why it stays so.
    const { rows } = await p.sql.query<{ f: string; d: boolean }>(
      `select distinct p.proname as f, p.prosecdef as d from pg_depend d join pg_policy y on y.oid = d.objid and d.classid = 'pg_policy'::regclass join pg_proc p on p.oid = d.refobjid and d.refclassid = 'pg_proc'::regclass
        where 'axyon_portal_reader'::regrole = any (y.polroles)`);
    expect(rows.length).toBeGreaterThan(4);
    expect(rows.filter((r) => r.d)).toEqual([]);
    const { rows: direct } = await p.sql.query<{ n: number }>(
      `select count(*)::int as n from pg_depend d join pg_policy y on y.oid = d.objid and d.classid = 'pg_policy'::regclass join pg_class c on c.oid = y.polrelid join pg_proc p on p.oid = d.refobjid and d.refclassid = 'pg_proc'::regclass
        where c.relname in ('portal_sessions', 'portal_sign_in_tokens') and p.proname like 'portal\\_%'`);
    expect(direct[0]!.n).toBe(0);
  }],
  ['an UPDATE that reads its row can’t spend a link or end a session: PostgreSQL refuses the new row', async (p) => {
    // Why the two above name no column. If PostgreSQL ever changes this, it is good to know.
    await p.sql.exec('begin');
    try {
      await p.sql.exec(`select set_config('app.portal_session', '${SESSION.two}', true); set local role axyon_portal_reader`);
      await expect(p.sql.query(`update portal_sessions set revoked_at = now(), revoked_why = 'signed_out' where revoked_at is null`)).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/new row violates row-level security policy/) });
    } finally { await p.sql.exec('rollback'); }
  }],
  ['a wrong function makes a session for nobody but whoever the spent link is for (Fable’s F1)', async (p) => {
    const [one, two, three] = [id(kinds.person, '1'), id(kinds.person, '2'), id(kinds.person, '3')];
    const mine = [id(kinds.access, '1'), id(kinds.client, '1')];
    const open = async (token: string | null, person: string, access: (string | null)[], company: string, how: string) => {
      const r = await asClient<{ r: string }>(p, `select portal_wrong_open($1::bytea, $2::bytea, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7) as r`, [token && bytes(token), bytes(hash(0xe1)), person, access[0], access[1], company, how]);
      return r.code ? `${r.code} ${/row-level security/.test(r.message!)}` : r.rows[0]!.r;
    };
    const no = '42501 true';
    expect(await open(LINK.wrong, two, [null, null], A, 'invite'), 'somebody else').toBe(no);
    expect(await open(LINK.wrong, two, [id(kinds.access, '2'), id(kinds.client, '2')], A, 'invite'), 'somebody else, and their client').toBe(no);
    expect(await open(LINK.wrong, three, [null, null], B, 'invite'), 'another company').toBe(no);
    expect(await open(LINK.wrong, one, [id(kinds.access, '2'), id(kinds.client, '2')], A, 'invite'), 'another client').toBe(no);
    expect(await open(LINK.wrong, one, mine, A, 'link'), 'proved another way than it was').toBe(no);
    expect(await open(LINK.wrong, one, mine, A, 'unspent'), 'a link not spent').toBe(no);
    expect(await open(null, one, mine, A, 'invite'), 'no link at all').toBe(no);
    expect(await open(LINK.late, one, mine, A, 'invite'), 'a link past its time').toBe(no);
    const seat = await asClient(p, `select portal_wrong_seat($1::bytea, $2::uuid, $3::uuid)`, [bytes(hash(0xe2)), two, A]);
    expect(seat, 'under the setting of the session one is in').toMatchObject({ code: '42501' });
    // The right one is let in: so the lines above mean something. And one link makes one session, however it is asked.
    expect(await open(LINK.wrong, one, mine, A, 'invite')).toBe('ok');
    expect(await list(p, 'invoices', hash(0xe1))).toEqual([id(kinds.invoice, '1')]);
    expect(await open(LINK.wrong, one, mine, A, 'invite')).toBe(no);
  }],
  ['choosing another client makes a session for the same person alone, no fresher and no longer (F1)', async (p) => {
    const [one, two] = [id(kinds.person, '1'), id(kinds.person, '2')];
    await p.sql.exec(`insert into portal_sessions (company_id, token_hash, portal_user_id, proven_by, proved_at, expires_at) values ('${A}', '\\x${hash(0xe3)}', '${one}', 'link', now() - interval '1 hour', now() + interval '1 hour')`);
    const change = async (fresh: string, person: string, whose: '1' | '2', o: { company?: string; how?: string; fresh?: boolean; longer?: string } = {}) => {
      const r = await asClient<{ r: string }>(p, `select portal_change($1::bytea, $2::bytea, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9::interval) as r`,
        [bytes(hash(0xe3)), bytes(fresh), person, id(kinds.access, whose), id(kinds.client, whose), o.company ?? A, o.how ?? null, o.fresh ?? false, o.longer ?? '0']);
      return r.code ?? r.rows[0]!.r;
    };
    const next = hash(0xe4);
    expect(await change(next, two, '2'), 'somebody else').toBe('42501');
    expect(await change(next, one, '2'), 'a client of somebody else').toBe('42501');
    expect(await change(next, one, '1', { company: B }), 'another company').toBe('42501');
    expect(await change(next, one, '1', { fresh: true }), 'proved afresh').toBe('42501');
    expect(await change(next, one, '1', { longer: '1 minute' }), 'lasting longer').toBe('42501');
    expect(await change(next, one, '1', { how: 'code' }), 'proved another way').toBe('42501');
    expect(await change(next, one, '1')).toBe('ok');
    expect(await list(p, 'invoices', next)).toEqual([id(kinds.invoice, '1')]);
    expect(await list(p, 'portal_users', hash(0xe3)), 'the one that was left').toBe('PTL01');
    // Left, it makes no other.
    expect(await change(hash(0xe5), one, '1')).toBe('PTL01');
  }],
  ['a wrong function adds a code or a browser for nobody but its own person (F1)', async (p) => {
    const add = async (what: string, whose: string, company = A) => (await asClient(p, `select ${what}($1::bytea, $2::uuid, $3::uuid)`, [bytes(SESSION.two), whose, company])).code ?? 'ok';
    expect(await add('portal_wrong_add_code', id(kinds.session, '1'))).toBe('42501');
    expect(await add('portal_wrong_add_code', id(kinds.session, '3'), B)).toBe('42501');
    expect(await add('portal_wrong_add_code', id(kinds.session, '2'))).toBe('ok');
    expect(await add('portal_wrong_browser', id(kinds.person, '1'))).toBe('42501');
    expect(await add('portal_wrong_browser', id(kinds.person, '3'), B)).toBe('42501');
    expect(await add('portal_wrong_browser', id(kinds.person, '2'))).toBe('ok');
  }],
  ['a client’s role makes no temporary table, and nothing else', async (p) => {
    expect(await asClient(p, 'create temporary table mine (a int)')).toMatchObject({ code: '42501', message: expect.stringMatching(/temporary/) });
    expect((await asClient(p, 'create table mine (a int)')).code).toBe('42501');
    expect((await asClient(p, 'create schema mine')).code).toBe('42501');
  }],
  ['a function’s right to be called can be closed only from inside the reader’s role (F3)', async (p) => {
    await p.as('axyon_owner', async () => {
      await p.sql.exec('begin');
      await p.sql.exec(asReader('create function portal_left_open() returns int language sql security definer set search_path = public, pg_temp as $$ select 1 $$;'));
      await p.sql.exec('revoke all on function portal_left_open() from public');
      await p.sql.exec('commit');
    });
    try {
      expect(await portalProblems(p.sql, expected)).toEqual([expect.stringMatching(/^portal_left_open\(\) may be called by everybody\./), expect.stringMatching(/^A client's session may call portal_left_open\(\)/)]);
    } finally {
      await p.sql.exec('drop function portal_left_open()');
    }
  }],
];

/** Each way of loosening it is noticed: by the checks the API makes as it starts, on this very database. */
export const LOOSENED: [string, string, RegExp][] = [
  ['a table given to the client’s role', `grant select on invoices to axyon_portal`, /axyon_portal holds a right on invoices/],
  ['a table given to everybody', `grant select on kenya_holidays to public`, /axyon_portal holds a right on kenya_holidays/],
  ['one column given to the client’s role', `grant select (number) on invoices to axyon_portal`, /axyon_portal holds a right on invoices/],
  ['a whole table given to the reader', `grant select on projects to axyon_portal_reader`, /holds SELECT on all of projects/],
  ['a table with no policy for the reader', `grant select (id) on employees to axyon_portal_reader`, /employees needs exactly one restrictive policy/],
  ['the scope taken away', `drop policy portal_scope on invoices`, /invoices needs exactly one restrictive policy/],
  ['the scope that lets everything through', `drop policy portal_scope on invoices; create policy portal_scope on invoices as restrictive to axyon_portal_reader using (true) with check (true)`, /portal_scope on invoices doesn't ask whose session/],
  ['the scope for reading alone', `drop policy portal_scope on invoices; create policy portal_scope on invoices as restrictive for select to axyon_portal_reader using (company_id = portal_company())`, /invoices needs exactly one restrictive policy/],
  ['another policy that lets rows through', `create policy more on invoices for select to axyon_portal_reader using (true)`, /invoices needs exactly one policy that lets/],
  ['row-level security not forced', `alter table projects no force row level security`, /projects is open .* isn't on and forced/],
  ['the function of a portal owned by the schema’s owner', `create function portal_mine() returns int language sql security definer set search_path = public, pg_temp as $$ select 1 $$`, /portal_mine\(\) belongs to postgres/],
  ['a function with its owner’s rights open to everybody', `create function anything(c uuid) returns int language sql security definer set search_path = public, pg_temp as $$ select 1 $$`, /anything\(uuid\) runs with postgres's rights and a client's session may call it/],
  ['a helper nobody reviewed', `create function for_portal_new() returns int language sql security definer set search_path = public, pg_temp as $$ select 1 $$; revoke all on function for_portal_new() from public; grant execute on function for_portal_new() to axyon_portal_reader`, /for_portal_new\(\) runs with postgres's rights and the portal's functions may call it/],
  ['what a client sees of a document, with the owner’s rights', `alter function etims_public(uuid, text, uuid) security definer`, /etims_public\(uuid, text, uuid\) must run with the caller's rights/],
  ['the same for the lines', `alter function public_lines(jsonb) security definer`, /public_lines\(jsonb\) must run with the caller's rights/],
  ['a policy that asks a function with its owner’s rights', `alter function portal_client() security definer`, /asks portal_client, which runs with its owner's rights/],
  ['SQL built from text', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin execute 'select 1'; return null; end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['the reader’s own power over its functions, used plainly (F2)', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin grant all on function portal_front(uuid) to public; return null; end $$`, /portal_front\(uuid\) builds SQL from text, changes what is there/],
  ['the same, to loosen one', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin alter function portal_front(uuid) reset search_path; return null; end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['SQL built from text behind what looks like a comment (F2)', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ declare x text; begin x := 'a--b'; execute 'select 1'; return null; end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['a block of its own', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin do 'begin end'; return null; end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['a text handed to a function that runs it', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin return query_to_xml('select 1', true, true, ''); end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['a setting that is not one of ours', `create or replace function portal_front(p_company uuid) returns text language plpgsql security definer set search_path = public, pg_temp as $$ begin return set_config('search' || '_path', 'x', true); end $$`, /portal_front\(uuid\) builds SQL from text/],
  ['a function that sets more than its path', `alter function portal_front(uuid) set work_mem = '1GB'`, /portal_front\(uuid\) must have its search_path set to public, pg_temp, and no other setting/],
  ['a trigger with its owner’s rights on what a client’s request writes (F3)', `create function quietly() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$ begin return null; end $$; revoke all on function quietly() from public; create trigger more after insert on portal_asks for each row execute function quietly()`, /The trigger portal_asks: quietly\(\) runs with its owner's rights/],
  ['the trigger that ends sessions taken away', `drop trigger portal_access_off on portal_access`, /The trigger portal_access: end_shut_access\(\) is not there/],
  ['a session for anybody (F1)', `drop policy portal_made on portal_sessions`, /portal_sessions needs its policy portal_made restrictive INSERT/],
  ['the same, asking nothing', `drop policy portal_made on portal_sessions; create policy portal_made on portal_sessions as restrictive for insert to axyon_portal_reader with check (true)`, /portal_sessions needs its policy portal_made restrictive INSERT/],
  ['another schema (L1)', `create schema aside; grant usage on schema aside to public`, /axyon_portal may use the schema aside/],
  ['a function with no path of its own', `alter function portal_front(uuid) reset search_path`, /portal_front\(uuid\) must have its search_path set/],
  ['a portal function for staff', `grant execute on function portal_front(uuid) to axyon_app`, /portal_front\(uuid\) may be called by axyon_app/],
  ['the reader able to make things', `grant create on schema public to axyon_portal_reader`, /may create objects in the public schema/],
  ['the reader owning a table', `alter table masked_fields owner to axyon_portal_reader`, /owns the table or view masked_fields/],
  ['the staff’s login able to act as a client', `grant axyon_portal to axyon_api`, /axyon_api can switch to axyon_portal/],
  ['the staff’s login able to become the reader', `grant axyon_portal_reader to axyon_api`, /axyon_api can switch to axyon_portal_reader/],
  ['the schema’s owner holding the reader’s rights, whose policies would then bind it', `grant axyon_portal_reader to axyon_owner with inherit true, set true`, /axyon_owner holds axyon_portal_reader's rights without switching to it/],
  ['the portal’s login able to act as staff', `grant axyon_app to axyon_portal_api`, /axyon_portal_api can switch to axyon_app/],
  ['the client’s role able to act as staff', `grant axyon_app to axyon_portal`, /axyon_portal can switch to axyon_app/],
  ['the reader allowed to log in', `alter role axyon_portal_reader login`, /axyon_portal_reader can log in/],
  ['the client’s role past row-level security', `alter role axyon_portal bypassrls`, /axyon_portal has BYPASSRLS/],
  ['a view over what the reader can’t read', `create view look as select * from invoices; grant select (number) on look to axyon_portal_reader`, /may read look, a view/],
];
export async function loosened(p: Proof, statement: string): Promise<string[]> {
  await p.sql.exec('begin');
  try {
    await p.sql.exec(statement);
    return await portalProblems(p.sql, expected);
  } finally {
    await p.sql.exec('rollback');
  }
}
