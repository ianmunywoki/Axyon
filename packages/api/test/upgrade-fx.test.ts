import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0059 the way production is upgraded: by the migration runner, as an ordinary owner role (no
 * superuser, no BYPASSRLS, no TEMP), over a company that already has shillings on 1015 and 1035. It posts
 * nothing, changes no figure, no grant, no money account and no function that was there, but for 0052's two
 * rules of money accounts, which it gives currencies.
 */
const NAME = '0059_fx_foundation.sql';
const made = new Map<number, string>();
const id = (n: number) => made.get(n) ?? made.set(n, randomUUID()).get(n)!;
const pg = new PGlite();
afterAll(() => pg.close());

const NEW = ['company_currencies', 'fx_rates'];
const state = async () => ({
  grants: (await pg.query(`select role_id, module, action, scope from role_permissions order by 1, 2, 3, 4`)).rows,
  accounts: (await pg.query(`select * from money_accounts order by id`)).rows,
  entries: (await pg.query(`select to_jsonb(e) - 'fx_value_reason' as e from journal_entries e order by id`)).rows,
  lines: (await pg.query(`select entry_id, line_no, account_code, debit_minor, credit_minor, memo from journal_lines order by 1, 2`)).rows,
  trial: (await pg.query(`select account_code, sum(debit_minor - credit_minor)::text as v from journal_lines group by 1 order by 1`)).rows,
  functions: (await pg.query(`select p.oid::regprocedure::text as f, md5(p.prosrc) as body from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.oid::regprocedure::text !~ '^(fx_|journal_fx_|guard_(journal_request_rate|company_currency|fx_rate_entry|foreign_money_account|journal_line_currency)|check_journal_entry_currency|refuse_foreign_account|hold_company_lock_alone|money_account_stays|guard_money_account_rules)' order by 1`)).rows,
  // What each role may do on every table that was there.
  rights: (await pg.query(`select grantee, table_name, privilege_type from information_schema.table_privileges where table_schema = 'public' and table_name <> all($1) order by 1, 2, 3`, [NEW])).rows,
  columns: (await pg.query(`select grantee, table_name, column_name, privilege_type from information_schema.column_privileges where table_schema = 'public' and table_name <> all($1) and column_name !~ '^(fx_(currency|amount_minor|value_reason)|rate_sole_signer)$' order by 1, 2, 3, 4`, [NEW])).rows,
});

/** One function's text, as a migration writes it. */
const text = (file: string, name: string) => {
  const sql = loadMigrations().find((f) => f.name === file)!.sql;
  const at = sql.indexOf(`create or replace function ${name}(`);
  expect(at, `${file} ${name}`).toBeGreaterThan(-1);
  return sql.slice(at, sql.indexOf('\nend $$;\n', at));
};
/** What 0059 changes in 0052's two rules, each once: [as 0052 has it, as 0059 has it]. Everything else is the same text. */
const CHANGED: Record<string, [string, string][]> = {
  money_account_stays: [
    [`  hit boolean;\n`, ``],
    [`l.account_code = a.ledger_account) <> 0 then\n`, `l.account_code = a.ledger_account) <> 0
     or (a.currency <> 'KES' and (select coalesce(sum(case when l.debit_minor > 0 then l.fx_amount_minor else -l.fx_amount_minor end), 0)
                                    from journal_lines l where l.company_id = a.company_id and l.account_code = a.ledger_account) <> 0) then\n`],
    [`  if not exists (select 1 from money_accounts m where m.company_id = a.company_id and m.kind = a.kind and m.archived_at is null and m.id <> a.id) then
    return 'last_of_kind';
  end if;\n`, `  -- Payments and bills go through the shilling ones by themselves, so each kind keeps one of those. Nothing
  -- needs a dollar account to be there, but the one that receives dollars stays until another does.
  if a.currency = 'KES' and not exists (select 1 from money_accounts m where m.company_id = a.company_id and m.kind = a.kind and m.currency = 'KES' and m.archived_at is null and m.id <> a.id) then
    return 'last_of_kind';
  end if;
  if exists (select 1 from company_currencies c where c.company_id = a.company_id and c.default_money_account_id = a.id) then
    return 'receives_foreign';
  end if;\n`],
    [`  -- The account Paystack pays out to is a column of 0046, which may come after this file or before:
  -- so it is looked for when the question is asked.
  if exists (select 1 from pg_attribute c where c.attrelid = 'public.payment_settings'::regclass and c.attname = 'paystack_payout_account' and not c.attisdropped) then
    execute 'select exists (select 1 from payment_settings p where p.company_id = $1 and p.paystack_payout_account = $2)' into hit using a.company_id, a.id;
    if hit then
      return 'payouts';
    end if;
  end if;\n`, `  if exists (select 1 from payment_settings p where p.company_id = a.company_id and p.paystack_payout_account = a.id) then
    return 'payouts';
  end if;\n`],
  ],
  guard_money_account_rules: [
    [`    -- The same codes as services/money-accounts.ts gives out. 1015 is the chart's USD bank account, 1030 petty cash.
    if not (case new.kind when 'bank' then new.ledger_account ~ '^101[0-46-9]$' when 'mpesa' then new.ledger_account ~ '^102[0-4]$'
                          when 'paystack' then new.ledger_account = '1025' when 'wise' then new.ledger_account = '1035' else false end) then\n`,
    `    -- The same codes as services/money-accounts.ts gives out. 1030 is petty cash. 1015 is the chart's USD bank
    -- account: for dollars alone, as 1036 to 1039 are, and 1035 is the shilling Wise account for good.
    if not (case when new.currency = 'KES'
                 then case new.kind when 'bank' then new.ledger_account ~ '^101[0-46-9]$' when 'mpesa' then new.ledger_account ~ '^102[0-4]$'
                                    when 'paystack' then new.ledger_account = '1025' when 'wise' then new.ledger_account = '1035' else false end
                 else case new.kind when 'bank' then new.ledger_account ~ '^101[1-9]$' when 'wise' then new.ledger_account ~ '^103[6-9]$' else false end end) then\n`],
  ],
};

describe('0059 writes two of 0052’s functions again', () => {
  it.each(Object.keys(CHANGED))('%s: 0052’s text with only the named changes, so a fix to one can’t be undone by the other', (name) => {
    let was = text('0052_money_accounts_rules.sql', name);
    for (const [from, to] of CHANGED[name]!) {
      expect(was.split(from), from).toHaveLength(2);
      was = was.replace(from, () => to);
    }
    expect(text('0059_fx_foundation.sql', name)).toBe(was);
  });
});

describe('0059: the currency foundation, added by an ordinary owner', () => {
  it('adds two tables, forced, and leaves the books, the accounts and the grants as they were', async () => {
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
      alter schema public owner to axyon_owner;`);
    const client: MigrationClient = { query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) };
    const files = loadMigrations().filter((f) => f.name <= NAME);
    expect(files.at(-1)!.name).toBe(NAME);
    expect(files.at(-1)!.sql).not.toMatch(/create\s+(global\s+|local\s+)?temp/i);
    const migrate = async (f: typeof files) => {
      await pg.exec('set role axyon_owner');
      try {
        return await applyMigrations(client, { files: f, log: () => undefined });
      } finally {
        await pg.exec('reset role');
      }
    };
    await migrate(files.slice(0, -1));
    await pg.exec(`
      insert into workspaces (id, name) values ('${id(1)}', 'W');
      insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2)}', '${id(1)}', 'business', 'active', 'o@example.org');
      insert into users (id, email, display_name) values ('${id(3)}', 'o@example.org', 'Owner');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4)}', '${id(1)}', '${id(2)}', 'Company Ltd', '${id(3)}');
      insert into roles (id, company_id, name, is_system) values ('${id(5)}', '${id(4)}', 'Owner', true);
      insert into role_permissions (company_id, role_id, module, action) values ('${id(4)}', '${id(5)}', 'journals', 'create');
      insert into memberships (company_id, user_id, role_id) values ('${id(4)}', '${id(3)}', '${id(5)}');
      insert into accounts (company_id, code, name, type, statement_line) select '${id(4)}', x.c, x.c, x.t, x.l from (values
        ('1010', 'asset', 'Cash and cash equivalents'), ('1015', 'asset', 'Cash and cash equivalents'), ('1035', 'asset', 'Cash and cash equivalents'), ('3400', 'equity', 'Equity')) as x(c, t, l);
      insert into money_accounts (id, company_id, kind, name, ledger_account) values ('${id(6)}', '${id(4)}', 'bank', 'Bank', '1010'), ('${id(7)}', '${id(4)}', 'wise', 'Wise', '1035');
      begin;
      insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ('${id(8)}', '${id(4)}', 1, '2026-11-02', 'Old', 'journal', 'x', '${id(3)}');
      insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values
        ('${id(4)}', '${id(8)}', 1, '1015', 500, 0), ('${id(4)}', '${id(8)}', 2, '1035', 700, 0), ('${id(4)}', '${id(8)}', 3, '3400', 0, 1200);
      commit;`);
    const before = await state();
    expect(before.lines).toHaveLength(3);
    expect((await migrate(files)).applied).toEqual([NAME]);
    expect(await state()).toEqual(before);
    expect((await pg.query(`select 1 from journal_lines where fx_currency is not null or fx_amount_minor is not null`)).rows).toEqual([]);
    expect((await pg.query(`select 1 from company_currencies union all select 1 from fx_rates`)).rows).toEqual([]);
    expect((await pg.query(`select relname from pg_class where relname = any($1) and relrowsecurity and relforcerowsecurity order by 1`, [NEW])).rows).toEqual(NEW.map((relname) => ({ relname })));
    // No role but the app's was given anything on them.
    const { rows } = await pg.query<{ grantee: string; table_name: string; privilege_type: string }>(
      `select distinct grantee, table_name, privilege_type from information_schema.column_privileges where table_name = any($1) and grantee not in ('axyon_owner', 'postgres') order by 2, 3`, [NEW]);
    expect(rows.map((r) => `${r.grantee} ${r.table_name} ${r.privilege_type}`)).toEqual([
      'axyon_app company_currencies INSERT', 'axyon_app company_currencies SELECT', 'axyon_app company_currencies UPDATE', 'axyon_app fx_rates INSERT', 'axyon_app fx_rates SELECT']);

    // 1015 has shillings on it, so it can't hold dollars; and 1035 is still the KES Wise account.
    await pg.exec(`begin; set local role axyon_app; select set_config('app.company_id', '${id(4)}', true), set_config('app.user_id', '${id(3)}', true);
                   insert into company_currencies (company_id, currency) values ('${id(4)}', 'USD');`);
    await expect(pg.query(`insert into money_accounts (company_id, kind, name, ledger_account, currency, created_by) values ($1, 'bank', 'USD', '1015', 'USD', $2)`, [id(4), id(3)])).rejects.toMatchObject({ code: 'P0059' });
    await pg.exec('rollback');
  }, 120_000);
});
