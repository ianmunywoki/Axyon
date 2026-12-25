import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { holding, trade, work, type ReportKit } from './reports-kit.js';

/**
 * What stands between a built report and what its viewer may not see, once its SQL is written: the views of
 * 0070 and the role that reads them. Run three times: on the embedded database as its superuser (whom no
 * row policy binds, so the view's own conditions are all there is), as an ordinary owner like production's,
 * and on PostgreSQL 17 as an ordinary owner (reports-never.race.test.ts).
 */

/** Each view: the grant it asks beside reports:view, and the grants its tables' own policies may ask. */
export const VIEWS: Record<string, { area: string; tables: string[] }> = {
  report_ledger: { area: 'reports:view', tables: ['accounts', 'clients', 'journal_entries', 'journal_lines'] },
  report_invoices: { area: 'invoices:view', tables: ['clients', 'credit_notes', 'invoices', 'receipts'] },
  report_money_in: { area: 'payments:view', tables: ['arrival_allocations', 'arrivals', 'client_credits', 'clients', 'invoices', 'journal_entries', 'money_accounts', 'receipts'] },
  report_bills: { area: 'bills:view', tables: ['bills', 'suppliers'] },
  report_time: { area: 'projects:view', tables: ['clients', 'projects', 'time_entries', 'users'] },
  report_requests: { area: 'desk:view', tables: ['clients', 'tickets', 'time_entries', 'users'] },
  report_deals: { area: 'crm:view', tables: ['crm_deals', 'crm_stages', 'users'] },
  report_stock: { area: 'inventory:view', tables: ['catalogue_items', 'stock_locations', 'stock_movements', 'stock_settings'] },
  report_payroll: { area: 'payroll:view', tables: ['pay_run_lines', 'pay_runs'] },
};
/** A column that needs more than its view. */
const MORE: Record<string, { column: string; needs: string }[]> = {
  report_ledger: [{ column: 'claimed_by', needs: 'claims:view' }],
  report_requests: [{ column: 'hours', needs: 'projects:view' }],
};

/** Policies of the tables' owner, which a view reads its tables as, each opened by a setting. Read against the view before it is added here. */
const KEYED = ['arrivals worker_scan app.worker_scan', 'projects desk_time app.desk_time', 'tickets desk_watch app.desk_watch', 'time_entries desk_time app.desk_time'];
/** Grants the tables' policies ask that are neither reports:view nor the view's own, and why no row is lost for want of one. */
const ASKED_ELSE: Record<string, string> = {
  'report_money_in payments:create': 'one of several, any of which lets a row through: payments:view is another',
  'report_money_in payments:edit': 'the same', 'report_money_in payments:approve': 'the same',
  'report_money_in banking:view': 'the same', 'report_money_in banking:edit': 'the same',
  'report_requests projects:view': 'time on a request: the column is empty without it, and the request is there',
};

/** Every column the views hold in place. A migration that changes the type of one drops its view first, and makes it again. */
const PINNED = [
  'accounts: code company_id name statement_line type',
  'arrival_allocations: company_id credit_id reversed_at',
  'arrivals: company_id id money_account_id',
  'bills: bill_date company_id gross_minor id net_minor number status supplier_details supplier_id vat_minor wht_minor',
  'catalogue_items: company_id id name sku',
  'client_credits: amount_minor arrival_id channel client_id company_id id journal_entry_id',
  'clients: code company_id id name',
  'credit_notes: company_id id invoice_id issue_date net_minor number',
  'crm_deals: company_id created_at division id owner_id stage_id title value_minor',
  'crm_stages: company_id id name outcome probability',
  'invoices: client client_id company_id credited_minor currency gross_minor id import_batch_id issue_date net_minor number status vat_minor',
  'journal_entries: company_id entry_date id memo seq source_id source_type',
  'journal_lines: account_code client company_id credit_minor debit_minor division entry_id line_no memo person project service',
  'money_accounts: company_id id name',
  'pay_run_lines: company_id employee gross_minor levy_employee_minor levy_employer_minor net_minor nita_minor nssf_employee_minor nssf_employer_minor other_deductions_minor paye_minor run_id shif_minor',
  'pay_runs: company_id id period status',
  'projects: client_id code company_id id name',
  'receipts: amount_minor arrival_id channel company_id id invoice_id number receipt_date reversed_at withheld_income_tax_minor withheld_vat_minor',
  'stock_locations: company_id id name',
  'stock_movements: company_id id item_id kind location_id moved_on quantity value_minor',
  'stock_settings: company_id enabled',
  'suppliers: company_id id name',
  'tickets: assignee_id breached_resolution breached_response client_id company_id id merged_into number opened_at priority status',
  'time_entries: billable company_id entry_date hours id project_id ticket_id time_bill_id user_id',
  'users: display_name id',
];

type Row = Record<string, unknown>;
export interface Subject { kit: ReportKit; ordinary: boolean; close: () => Promise<void> }

export function reportViewSuite(title: string, make: () => Promise<Subject>): void {
  describe(title, () => {
    let s: Subject;
    let A: Awaited<ReturnType<typeof trade>>;
    let B: Awaited<ReturnType<typeof trade>>;
    let W: Awaited<ReturnType<typeof work>>;
    const people = new Map<string, { id: string; grants: string[] }>();
    const q = async <T = Row>(sql: string, params: unknown[] = []) => (await s.kit.pg.query<T>(sql, params)).rows;
    /** Run as a report is run: its role, its transaction, one person in one company. */
    const as = <T = Row>(companyId: string, userId: string, sql: string, before: string[] = []) =>
      s.kit.deps.db.run('axyon_reports', { companyId, userId }, async (tx) => {
        for (const b of before) await tx.query(b);
        return (await tx.query<T>(sql)).rows;
      });
    const refused = async (sql: string, before: string[] = []) => {
      try { await as(A.companyId, A.userId, sql, before); return null; } catch (err) { return { code: (err as { code?: string }).code, message: (err as Error).message }; }
    };
    const everything = Object.keys(VIEWS);

    beforeAll(async () => {
      s = await make();
      A = await trade(s.kit, 'ian@alpha.co.ke', 'Alpha');
      B = await trade(s.kit, 'ann@beta.co.ke', 'Beta', 3);
      W = await work(s.kit, A);
      await work(s.kit, B);
      people.set('Owner', { id: A.userId, grants: SYSTEM_ROLES.find((r) => r.name === 'Owner')!.grants.map((g) => g.join(':')) });
      // A person in each standard role, and in roles of the company's own that hold one area and nothing else.
      const add = async (name: string, grants: string[]) => {
        const id = (await q<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [`${name.toLowerCase().replace(/\W+/g, '-')}@views.co.ke`, name]))[0]!.id;
        const own = SYSTEM_ROLES.find((r) => r.name === name);
        const role = own ? (await q<{ id: string }>(`select id from roles where company_id = $1 and name = $2`, [A.companyId, name]))[0]!.id
          : (await q<{ id: string }>(`insert into roles (company_id, name) values ($1, $2) returning id`, [A.companyId, name]))[0]!.id;
        if (!own) for (const g of grants) await q(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, role, ...g.split(':')]);
        await q(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [A.companyId, id, role]);
        people.set(name, { id, grants });
      };
      for (const r of SYSTEM_ROLES) if (r.name !== 'Owner') await add(r.name, r.grants.map((g) => g.join(':')));
      for (const v of everything) {
        await add(`Only ${v}`, [...new Set(['reports:view', VIEWS[v]!.area])]);
        await add(`Area without reports ${v}`, VIEWS[v]!.area === 'reports:view' ? ['journals:view'] : [VIEWS[v]!.area]);
        for (const m of MORE[v] ?? []) await add(`With ${m.column}`, [...new Set(['reports:view', VIEWS[v]!.area, m.needs])]);
      }
      await add('Admin of its area', ['reports:admin', 'invoices:admin']);
      await add('Reports alone', ['reports:view']);
      await add('Someone who left', [...new Set(['reports:view', ...everything.map((v) => VIEWS[v]!.area)])]);
      await q(`update memberships set status = 'removed' where user_id = $1`, [people.get('Someone who left')!.id]);
      people.get('Someone who left')!.grants = [];
      people.set('Nobody here', { id: B.userId, grants: [] });
    }, 240_000);
    afterAll(async () => { await s?.close(); });

    // ---------------------------------------------------------------- the role, from the catalogue

    it('holds the right to read these views, and what app_can reads, and nothing else', async () => {
      const rows = await q<{ t: string; p: string; c: string }>(
        `select c.relname as t, p.p, case when has_table_privilege('axyon_reports', c.oid, p.p) then '*' else
                (select string_agg(a.attname, ' ' order by a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and has_column_privilege('axyon_reports', c.oid, a.attnum, p.p)) end as c
           from pg_class c cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as p(p)
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_any_column_privilege('axyon_reports', c.oid, p.p) order by 1, 2`);
      // The end date and the AI agent's mark come with 0065.
      const late = (await q(`select 1 from pg_attribute where attrelid = 'memberships'::regclass and attname = 'is_agent'`)).length > 0;
      expect(rows.map((r) => `${r.t} ${r.p} ${r.c}`)).toEqual([
        `memberships SELECT company_id ${late ? 'expires_at is_agent ' : ''}role_id status user_id`,
        ...everything.map((v) => `${v} SELECT *`).sort(), 'role_permissions SELECT action company_id module role_id scope',
      ].sort());
      expect(await q(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
                        and (has_table_privilege('axyon_reports', c.oid, 'DELETE') or has_table_privilege('axyon_reports', c.oid, 'TRUNCATE') or has_table_privilege('axyon_reports', c.oid, 'TRIGGER'))`)).toEqual([]);
      expect(await q(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
                        and (has_sequence_privilege('axyon_reports', c.oid, 'USAGE') or has_sequence_privilege('axyon_reports', c.oid, 'SELECT') or has_sequence_privilege('axyon_reports', c.oid, 'UPDATE'))`)).toEqual([]);
      expect(await q(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('axyon_reports', p.oid, 'execute')`)).toEqual([]);
      expect(await q(`select 1 where has_schema_privilege('axyon_reports', 'public', 'CREATE')`)).toEqual([]);
      expect(await q(`select rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'axyon_reports'`))
        .toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false }]);
      expect(await q(`select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid where m.member = 'axyon_reports'::regrole`)).toEqual([]);
    });

    it('is the only one that reads them', async () => {
      const others = await q(`select r.rolname, c.relname from pg_roles r cross join pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'report\\_%' and c.relkind = 'v'
                                and not r.rolsuper and r.oid <> c.relowner and r.rolname !~ '^pg_' and r.rolname <> 'axyon_reports' and has_any_column_privilege(r.oid, c.oid, 'SELECT')`);
      expect(others).toEqual([]);
    });

    // (Read-only is asked before the right: that there is no right either is in the catalogue, above.)
    it('writes nothing, reads no table, and can’t make its transaction writable', async () => {
      const tables = (await q<{ t: string }>(`select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') order by 1`)).map((x) => x.t);
      expect(tables.length).toBeGreaterThan(100);
      const open: string[] = [];
      const own = ['memberships', 'role_permissions'];
      await s.kit.deps.db.run('axyon_reports', { companyId: A.companyId, userId: A.userId }, async (tx) => {
        for (const t of tables) {
          for (const sql of [`insert into ${t} default values`, `delete from ${t}`, `truncate ${t}`, ...(own.includes(t) ? [] : [`select 1 from ${t} limit 1`])]) {
            await tx.query('savepoint s');
            try { await tx.query(sql); open.push(sql); } catch (err) { if (!/^permission denied|^cannot execute \w+( TABLE)? in a read-only transaction$/.test((err as Error).message)) open.push(`${sql}: ${(err as Error).message}`); }
            await tx.query('rollback to savepoint s');
          }
        }
      });
      expect(open).toEqual([]);
      expect((await refused(`create temporary table t (x int)`))?.code).toBe('25006');
      expect((await refused(`select set_config('transaction_read_only', 'off', true)`))?.code).toBe('25001');
      expect((await refused(`set transaction read write`))?.code).toBe('25001');
      expect(await as(A.companyId, A.userId, `select current_setting('transaction_read_only') as ro, current_setting('transaction_isolation') as level, current_setting('statement_timeout') as one, current_user as role`))
        .toEqual([{ ro: 'on', level: 'repeatable read', one: '5s', role: 'axyon_reports' }]);
    }, 120_000);

    it('starts for a person in a company, or not at all', async () => {
      const none = (ctx: { companyId?: string; userId?: string }) => s.kit.deps.db.run('axyon_reports', ctx, async (tx) => (await tx.query(`select 1`)).rows);
      await expect(none({})).rejects.toThrow(/for a person, in a company/);
      await expect(none({ companyId: A.companyId })).rejects.toThrow(/for a person, in a company/);
      await expect(none({ userId: A.userId })).rejects.toThrow(/for a person, in a company/);
    });

    // ---------------------------------------------------------------- the views, from the catalogue

    it('is made as it should be: a barrier, read with its owner’s rights, who is no superuser in production', async () => {
      const rows = await q<{ v: string; options: string[] | null; super: boolean; def: string }>(
        `select c.relname as v, c.reloptions as options, r.rolsuper as super, pg_get_viewdef(c.oid) as def from pg_class c join pg_roles r on r.oid = c.relowner where c.relnamespace = 'public'::regnamespace and c.relkind = 'v' order by 1`);
      expect(rows.map((r) => r.v)).toEqual([...everything].sort());
      for (const r of rows) {
        expect(r.options, r.v).toEqual(['security_barrier=true']);
        expect(r.super, r.v).toBe(!s.ordinary);
        // Both grants, asked once for the query (a sub-select), in each half of the view.
        const halves = r.def.split(/UNION ALL/);
        const [m, a] = VIEWS[r.v]!.area.split(':');
        for (const h of halves) {
          expect(h, r.v).toMatch(/\( SELECT app_can\('reports'::text, 'view'::text\) AS app_can\)/);
          expect(h, r.v).toContain(`( SELECT app_can('${m}'::text, '${a}'::text) AS app_can)`);
          expect(h, r.v).toContain('( SELECT app_company_id() AS app_company_id)');
          // An inner join only where a row can't be without the other: a line and its entry, a payslip and its run.
          expect(h.match(/(?<!LEFT )JOIN /g)?.length ?? 0, r.v).toBe(['report_ledger', 'report_payroll'].includes(r.v) ? 1 : 0);
        }
      }
    });

    /** What each view reads, from the catalogue: its tables and their columns. */
    const reads = () => q<{ v: string; t: string; c: string }>(
      `select distinct v.relname as v, t.relname as t, a.attname as c
         from pg_class v join pg_rewrite w on w.ev_class = v.oid join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid and d.refclassid = 'pg_class'::regclass and d.refobjid <> v.oid
         join pg_class t on t.oid = d.refobjid join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
        where v.relnamespace = 'public'::regnamespace and v.relkind = 'v' order by 1, 2, 3`);

    it('reads these tables, and holds these columns in place', async () => {
      const rows = await reads();
      const by = (key: (r: { v: string; t: string; c: string }) => string, value: (r: { v: string; t: string; c: string }) => string) => {
        const m = new Map<string, Set<string>>();
        for (const r of rows) m.set(key(r), (m.get(key(r)) ?? new Set()).add(value(r)));
        return m;
      };
      expect(Object.fromEntries([...by((r) => r.v, (r) => r.t)].map(([v, t]) => [v, [...t].sort()]))).toEqual(Object.fromEntries(everything.map((v) => [v, VIEWS[v]!.tables])));
      expect([...by((r) => r.t, (r) => r.c)].map(([t, c]) => `${t}: ${[...c].sort().join(' ')}`).sort()).toEqual(PINNED);
    });

    const policies = () => q<{ t: string; name: string; to_all: boolean; expr: string }>(
      `select c.relname as t, y.polname as name, 0 = any (y.polroles) as to_all, coalesce(pg_get_expr(y.polqual, y.polrelid), '') as expr
         from pg_policy y join pg_class c on c.oid = y.polrelid
        where c.relnamespace = 'public'::regnamespace and y.polcmd in ('*', 'r') and (0 = any (y.polroles) or c.relowner = any (y.polroles)) order by 1, 2`);

    it('meets no policy of the tables’ owner but those read against it', async () => {
      const read = new Set((await reads()).map((r) => r.t));
      const keyed = (await policies()).filter((p) => !p.to_all && read.has(p.t)).map((p) => `${p.t} ${p.name} ${/current_setting\('([^']+)'/.exec(p.expr)?.[1] ?? 'NO SETTING'}`);
      expect(keyed).toEqual(KEYED);
    });

    it('meets no policy that asks for a grant its viewer may lack', async () => {
      const all = await policies();
      const asked: string[] = [];
      for (const v of everything) {
        for (const p of all.filter((x) => x.to_all && VIEWS[v]!.tables.includes(x.t))) {
          for (const m of p.expr.matchAll(/app_can\('([a-z]+)'(?:::text)?, '([a-z]+)'/g)) {
            const g = `${m[1]}:${m[2]}`;
            if (g !== 'reports:view' && g !== VIEWS[v]!.area) asked.push(`${v} ${g}`);
          }
        }
      }
      expect([...new Set(asked)].sort()).toEqual(Object.keys(ASKED_ELSE).sort());
    });

    // ---------------------------------------------------------------- the rows

    /** Every row there is, counted from the tables by an administrator, whatever anybody may see. */
    const TRUTH: Record<string, string> = {
      report_ledger: `select count(*)::int as n, sum(debit_minor)::text as sum from journal_lines where company_id = $1`,
      report_invoices: `select (select count(*) from invoices where company_id = $1 and status <> 'void')::int + (select count(*) from credit_notes where company_id = $1)::int as n,
                               (select sum(gross_minor) from invoices where company_id = $1 and status <> 'void')::text as sum`,
      report_money_in: `select (select count(*) from receipts where company_id = $1 and reversed_at is null and channel <> 'credit')::int + (select count(*) from client_credits where company_id = $1)::int as n,
                               ((select coalesce(sum(amount_minor), 0) from receipts where company_id = $1 and reversed_at is null and channel <> 'credit') + (select coalesce(sum(amount_minor), 0) from client_credits where company_id = $1))::text as sum`,
      report_bills: `select count(*)::int as n, sum(gross_minor)::text as sum from bills where company_id = $1`,
      report_time: `select count(*)::int as n, sum(hours)::text as sum from time_entries where company_id = $1`,
      report_requests: `select count(*)::int as n, sum(length(priority))::text as sum from tickets where company_id = $1 and merged_into is null`,
      report_deals: `select count(*)::int as n, sum(value_minor)::text as sum from crm_deals where company_id = $1`,
      report_stock: `select count(*)::int as n, sum(value_minor)::text as sum from stock_movements where company_id = $1`,
      report_payroll: `select count(distinct coalesce(l.employee ->> 'division', '-'))::int as n, sum(l.gross_minor)::text as sum from pay_run_lines l join pay_runs r on r.id = l.run_id where l.company_id = $1 and r.status = 'approved'`,
    };
    const SUM: Record<string, string> = { report_ledger: 'debit_minor', report_invoices: 'gross_minor', report_money_in: 'amount_minor', report_bills: 'gross_minor',
      report_time: 'hours', report_requests: 'length(priority)', report_deals: 'value_minor', report_stock: 'value_minor', report_payroll: 'gross_minor' };
    const seen = async (v: string, companyId: string, userId: string, before: string[] = []) =>
      (await as<{ n: number; sum: string | null }>(companyId, userId, `select count(*)::int as n, sum(${SUM[v]})::text as sum from ${v}`, before))[0]!;
    const truth = async (v: string, companyId: string) => (await q<{ n: number; sum: string }>(TRUTH[v]!, [companyId]))[0]!;

    it('shows each person all of a view or none of it, by the two grants alone, whatever their role', async () => {
      const wrong: string[] = [];
      let all = 0;
      for (const v of everything) {
        const t = await truth(v, A.companyId);
        expect(t.n, v).toBeGreaterThan(1);
        for (const [name, p] of people) {
          const has = (g: string) => p.grants.includes(g) || p.grants.includes(`${g.split(':')[0]}:admin`);
          const may = has('reports:view') && has(VIEWS[v]!.area);
          if (may) all++;
          const got = await seen(v, A.companyId, p.id);
          const want = may ? t : { n: 0, sum: null };
          if (got.n !== want.n || got.sum !== want.sum) wrong.push(`${name}, ${v}: ${JSON.stringify(got)} and not ${JSON.stringify(want)}`);
        }
      }
      expect(wrong).toEqual([]);
      expect(all).toBeGreaterThan(everything.length * 3);
    }, 120_000);

    it('shows one company, whichever is asked for, and never the other’s', async () => {
      for (const v of everything) {
        for (const [o, them] of [[A, B], [B, A]] as const) {
          expect(await seen(v, o.companyId, o.userId), v).toEqual(await truth(v, o.companyId));
          expect(await as(o.companyId, o.userId, `select count(*)::int as n from ${v} where company_id <> '${o.companyId}'`), v).toEqual([{ n: 0 }]);
          expect(await seen(v, them.companyId, o.userId), v).toEqual({ n: 0, sum: null });
        }
      }
    });

    it('shows no more when every setting that opens a policy of the owner’s is turned', async () => {
      const turned = new Map<string, string>();
      for (const p of await policies()) {
        if (p.to_all) continue;
        for (const m of p.expr.matchAll(/current_setting\('([^']+)'(?:::text)?, true\) = '([^']+)'/g)) turned.set(m[1]!, m[2]!);
      }
      expect(turned.size).toBeGreaterThan(5);
      expect(turned.has('app.desk_watch')).toBe(true);
      // One of them has several values, each for its own table: every one is tried by itself too.
      const each = (await policies()).filter((p) => !p.to_all).flatMap((p) => [...p.expr.matchAll(/current_setting\('([^']+)'(?:::text)?, true\) = '([^']+)'/g)].map((m) => [m[1]!, m[2]!] as const));
      const sets = [[...turned], ...each.map((e) => [e])];
      for (const keys of sets) {
        const before = keys.map(([k, v]) => `select set_config('${k}', '${v}', true)`);
        for (const v of everything) {
          expect(await seen(v, A.companyId, A.userId, before), `${v} ${keys.join()}`).toEqual(await truth(v, A.companyId));
          expect(await seen(v, B.companyId, B.userId, before), `${v} ${keys.join()}`).toEqual(await truth(v, B.companyId));
          expect(await seen(v, A.companyId, people.get('Employee')!.id, before), `${v} ${keys.join()}`).toEqual({ n: 0, sum: null });
          expect(await seen(v, A.companyId, B.userId, before), `${v} ${keys.join()}`).toEqual({ n: 0, sum: null });
        }
      }
    }, 180_000);

    it('leaves a column that needs more empty, and its rows all there', async () => {
      const claimed = async (name: string) => (await as<{ who: string }>(A.companyId, people.get(name)!.id, `select distinct claimed_by as who from report_ledger where claimed_by is not null`)).map((r) => r.who);
      expect(await claimed('With claimed_by')).toEqual(['amina']);
      expect(await claimed('Only report_ledger')).toEqual([]);
      expect(await seen('report_ledger', A.companyId, people.get('Only report_ledger')!.id)).toEqual(await truth('report_ledger', A.companyId));
      // Nothing but a paid claim names a person in the books: a new entry that does is read here first.
      expect(await q(`select distinct e.source_type from journal_lines l join journal_entries e on e.id = l.entry_id where l.person is not null`)).toEqual([{ source_type: 'expense_claim' }]);
    });

    it('leaves time on a request empty without the projects area, and every request there', async () => {
      const hours = async (name: string) => (await as<Row>(A.companyId, people.get(name)!.id, `select count(*)::int as n, count(hours)::int as said, sum(hours)::text as hours from report_requests`))[0];
      expect(await hours('With hours')).toEqual({ n: 3, said: 3, hours: '1.50' });
      expect(await hours('Only report_requests')).toEqual({ n: 3, said: 0, hours: null });
    });

    it('shows no goods where the company holds none', async () => {
      const set = (on: boolean) => s.kit.pg.query(`update stock_settings set enabled = ${on} where company_id = $1`, [A.companyId]);
      await set(false);
      try { expect((await seen('report_stock', A.companyId, A.userId)).n).toBe(0); expect((await seen('report_stock', B.companyId, B.userId)).n).toBeGreaterThan(0); } finally { await set(true); }
    });

    // ---------------------------------------------------------------- what they say

    it('says of time, requests, deals, goods and pay what their pages say', async () => {
      const [t] = await as<Row>(A.companyId, A.userId, `select sum(hours)::float8 as all, sum(hours) filter (where billable)::float8 as billable, sum(billed_hours)::float8 as billed, count(distinct person_name)::int as people, count(*) filter (where project_name is null or client_name is null)::int as nameless from report_time`);
      expect(t).toEqual({ all: 8.75, billable: 7.5, billed: 2.5, people: 2, nameless: 0 });
      const who = (await A.c.get(`${A.base}/time/by-person?from=2026-11-01&to=2026-12-31`)).body as { name: string; hours: number }[];
      expect(await as(A.companyId, A.userId, `select person_name as name, sum(hours)::float8 as hours from report_time group by 1 order by 2 desc, 1`)).toEqual(who.map(({ name, hours }) => ({ name, hours })));

      const asked = await as<Row>(A.companyId, A.userId, `select client_name as client, priority, assignee_name as who, hours::float8 as hours from report_requests order by number`);
      expect(asked).toEqual([{ client: 'Alpha Clinic', priority: 'urgent', who: 'amina', hours: 1.5 }, { client: 'Alpha School', priority: 'normal', who: null, hours: 0 }, { client: null, priority: 'normal', who: null, hours: 0 }]);

      const pipe = (await A.c.get(`${A.base}/crm/pipeline`)).body as { totals: { stageId: string; count: number; value: number; weighted: number }[] };
      const deals = await as<{ id: string; n: number; value: string; likely: string }>(A.companyId, A.userId, `select stage_id as id, count(*)::int as n, sum(value_minor)::text as value, sum(likely_minor)::text as likely from report_deals group by 1`);
      expect(deals.map((d) => [d.id, d.n, Number(d.value), Number(d.likely)]).sort()).toEqual(pipe.totals.filter((x) => x.count).map((x) => [x.stageId, x.count, x.value, x.weighted]).sort());

      const goods = await as<Row>(A.companyId, A.userId, `select item_name as item, location_name as place, sum(quantity)::float8 as quantity, sum(value_minor)::text as value from report_stock group by 1, 2 order by 1, 2`);
      expect(goods.map((g) => [g.item, g.quantity])).toEqual([['Cable', 12.5], ['Router', expect.any(Number)], ['Router', expect.any(Number)]]);
      const [books] = await as<{ v: string }>(A.companyId, A.userId, `select sum(debit_minor - credit_minor)::text as v from report_ledger where account_code = '1200'`);
      expect(goods.reduce((n, g) => n + Number(g.value), 0)).toBe(Number(books!.v));

      const run = (await A.c.get(`${A.base}/payroll/runs/${W.payRun}`)).body as { totals: { gross: number; netPay: number } };
      const pay = await as<Row>(A.companyId, A.userId, `select division, period, to_char(day, 'YYYY-MM-DD') as day, gross_minor::text as gross, deductions_minor::text as off, net_minor::text as net, employer_minor::text as employer from report_payroll order by division nulls last`);
      expect(pay.map((p) => [p.division, p.period, p.day])).toEqual([['Digital', '2026-11', '2026-11-01'], [null, '2026-11', '2026-11-01']]);
      const total = (k: string) => pay.reduce((n, p) => n + Number(p[k]), 0);
      expect([total('gross'), total('net'), total('gross') - total('off')]).toEqual([run.totals.gross, run.totals.netPay, run.totals.netPay]);
      expect(total('employer')).toBeGreaterThan(0);
    });

    it('says of invoices, sales and what is owed what the books and the pages say', async () => {
      const [i] = await as<Row>(A.companyId, A.userId, `select sum(net_minor)::text as net, sum(net_minor) filter (where not brought_in)::text as own, sum(credited_net_minor)::text as credited, sum(owed_minor)::text as owed, count(*) filter (where kind = 'invoice')::int as n from report_invoices`);
      const page = (await A.c.get(`${A.base}/invoices/summary`)).body as { owed: number; invoices: number };
      expect(i).toMatchObject({ own: '20000000', net: '22000000', credited: '1000000', n: 4 });
      expect([Number(i!.owed), i!.n]).toEqual([page.owed, page.invoices]);
      expect(Number(i!.owed)).toBe((await A.c.get(`${A.base}/reports/aged-receivables`)).body.total);
      // Month by month, sales after credit notes are the books' income from invoices and credit notes.
      const sales = await as(A.companyId, A.userId, `select to_char(day, 'YYYY-MM') as month, sum(case when brought_in and kind = 'invoice' then 0 else net_minor end - credited_net_minor)::text as v from report_invoices group by 1 having sum(case when brought_in and kind = 'invoice' then 0 else net_minor end - credited_net_minor) <> 0 order by 1`);
      const books = await as(A.companyId, A.userId, `select to_char(day, 'YYYY-MM') as month, sum(credit_minor - debit_minor)::text as v from report_ledger where source_type in ('invoice', 'credit_note') and account_type = 'revenue' group by 1 order by 1`);
      expect(sales).toEqual(books);
      expect(sales).toEqual([{ month: '2026-10', v: '10000000' }, { month: '2026-11', v: '8000000' }, { month: '2026-12', v: '1000000' }]);
    });

    it('says of money in and bills what their pages say', async () => {
      const [m] = await as<Row>(A.companyId, A.userId, `select count(*)::int as n, sum(amount_minor)::text as amount, sum(withheld_minor)::text as withheld, sum(amount_minor) filter (where day > date '2026-11-10')::text as last30, count(distinct money_account_name)::int as accounts, count(*) filter (where client_name is null)::int as nameless from report_money_in`);
      const page = (await A.c.get(`${A.base}/payments`)).body as { last30: number; items: { amount: number; reversed: unknown }[] };
      expect(m).toEqual({ n: 2, amount: '15100000', withheld: '500000', last30: String(page.last30), accounts: 1, nameless: 0 });
      const [b] = await as<Row>(A.companyId, A.userId, `select count(*)::int as n, sum(owed_minor)::text as owed, count(distinct supplier_name)::int as suppliers from report_bills`);
      expect(b).toEqual({ n: 2, owed: String((await A.c.get(`${A.base}/bills/summary`)).body.owed), suppliers: 2 });
    });

    it('says of the books what the trial balance says', async () => {
      const tb = (await A.c.get(`${A.base}/reports/trial-balance?from=2000-01-01&to=2026-12-31`)).body as { lines: { code: string; debit: number; credit: number }[] };
      const rows = await as<{ code: string; debit: string; credit: string }>(A.companyId, A.userId, `select account_code as code, sum(debit_minor)::text as debit, sum(credit_minor)::text as credit from report_ledger group by 1 order by 1`);
      expect(rows.map((r) => ({ code: r.code, debit: Number(r.debit), credit: Number(r.credit) }))).toEqual(tb.lines.map(({ code, debit, credit }) => ({ code, debit, credit })));
    });

    it('shows nothing of a person who has since lost the grant', async () => {
      const p = await holding(s.kit, A.companyId, 'late.co.ke', 'Soon to lose it', ['reports:view', 'bills:view']);
      expect((await seen('report_bills', A.companyId, p.id)).n).toBe(2);
      await q(`delete from role_permissions where company_id = $1 and module = 'bills' and role_id = (select role_id from memberships where user_id = $2)`, [A.companyId, p.id]);
      expect((await seen('report_bills', A.companyId, p.id)).n).toBe(0);
    });
  });
}
