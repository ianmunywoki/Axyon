import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0027 on a database that already holds payments, the way production is upgraded: every
 * migration before it applied by the runner as an ordinary owner role (no superuser, no BYPASSRLS,
 * may not create roles), payments of every kind written as they were before arrivals existed, then
 * 0027 applied by that same owner. Every receipt and credit must end under exactly one arrival, with
 * its references, evidence and allocation; the books must not move by a cent; and the migration
 * must stop, changing nothing, if the worker's role was not made first.
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const C = (n: number) => id(4, n);
const U = (n: number) => id(3, n);
const E = (n: number) => id(5, n); // journal entries
const I = (n: number) => id(6, n); // invoices
const R = (n: number) => id(7, n); // receipts
const A = (n: number) => id(8, n); // payment attempts
const K = (n: number) => id(9, n); // client credits
const CL = id(10, 1);

const open: PGlite[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

async function as<T>(pg: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}

async function databaseBefore0027(withWorkerRole: boolean): Promise<PGlite> {
  const pg = new PGlite();
  open.push(pg);
  await pg.exec(`
    create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin;
    ${withWorkerRole ? 'create role axyon_worker nologin; create role axyon_reports nologin;' : ''}
    alter schema public owner to axyon_owner;
  `);
  const before = loadMigrations().filter((f) => f.name < '0027');
  await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: before, log: quiet }));
  return pg;
}
const through0027 = () => loadMigrations().filter((f) => f.name <= '0027_arrivals.sql');

/** A company as it stood before 0027, with its chart's cash and control accounts. */
function company(n: number): string {
  const accounts = [['1010', 'Bank, KES current', 'asset'], ['1020', 'M-Pesa paybill and till', 'asset'], ['1025', 'Paystack clearing', 'asset'], ['1035', 'Wise', 'asset'],
    ['1100', 'Trade receivables', 'asset'], ['2025', 'Client credits carried forward', 'liability'], ['4010', 'Revenue, projects and milestones', 'revenue']];
  return `
    insert into workspaces (id, name) values ('${id(1, n)}', 'Workspace ${n}');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2, n)}', '${id(1, n)}', 'business', 'active', 'owner${n}@example.org');
    insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${id(1, n)}', '${id(2, n)}', 'Company ${n} Ltd', '${U(n)}');
    insert into roles (company_id, name, is_system) values ('${C(n)}', 'Owner', true), ('${C(n)}', 'Accountant', true), ('${C(n)}', 'Viewer', true), ('${C(n)}', 'Our own', false);
    insert into memberships (company_id, user_id, role_id) select '${C(n)}', '${U(n)}', id from roles where company_id = '${C(n)}' and name = 'Owner';
    ${accounts.map(([code, name, type]) => `insert into accounts (company_id, code, name, type, statement_line) values ('${C(n)}', '${code}', '${name}', '${type}', 'x');`).join('\n')}
  `;
}

let seq = 0;
/** One balanced journal entry: debit one account, credit another. */
const entry = (n: number, date: string, source: string, dr: string, cr: string, amount: number, extra = '') => `
  insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by${extra ? ', reversal_of' : ''})
    values ('${E(n)}', '${C(1)}', ${++seq}, '${date}', 'Entry ${n}', '${source}', '${E(n)}', '${U(1)}'${extra ? `, '${extra}'` : ''});
  insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor)
    values ('${E(n)}', '${C(1)}', 1, '${dr}', ${amount}, 0), ('${E(n)}', '${C(1)}', 2, '${cr}', 0, ${amount});`;
const invoice = (n: number, gross: number, client: string | null) => `
  ${entry(100 + n, '2026-11-01', 'invoice', '1100', '4010', gross)}
  insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, lines, net_minor, vat_minor, gross_minor, status, journal_entry_id, created_by)
    values ('${I(n)}', '${C(1)}', 'INV-2026-${String(n).padStart(4, '0')}', '2026-11-01', '2026-11-15', 'Jaribio Clinic', ${client ? `'${client}'` : 'null'}, '[]', ${gross}, 0, ${gross}, 'part_paid', '${E(100 + n)}', '${U(1)}');`;
const receipt = (n: number, inv: number, date: string, channel: string, reference: string | null, amount: number, cash: string, opts: { key?: boolean } = {}) => `
  ${entry(200 + n, date, 'receipt', cash, '1100', amount)}
  insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, match_kind, journal_entry_id, created_by, number, request_key, created_at)
    values ('${R(n)}', '${C(1)}', '${I(inv)}', '${date}', '${channel}', ${reference === null ? 'null' : `'${reference}'`}, ${amount}, 'part', '${E(200 + n)}', '${U(1)}', 'RCT-2026-${String(n).padStart(4, '0')}',
            ${opts.key ? `'${id(11, n)}'` : 'null'}, '2026-11-20T08:00:00Z'::timestamptz + interval '${n} minutes');`;

describe('upgrading a database that already holds payments (0027)', () => {
  it('puts every receipt and credit under one arrival, moves nothing in the books, and leaves every table forced', async () => {
    const pg = await databaseBefore0027(true);
    await pg.exec(`begin; ${company(1)} ${company(2)}
      insert into clients (id, company_id, code, joined_year, seq, name, kra_pin, created_by) values ('${CL}', '${C(1)}', 'CL-26-0001', 2026, 1, 'Jaribio Clinic', 'P051400012B', '${U(1)}');
      ${invoice(1, 100_000, CL)} ${invoice(2, 100_000, CL)} ${invoice(3, 100_000, CL)} ${invoice(4, 100_000, CL)} ${invoice(5, 100_000, null)}

      -- One bank transfer that paid two invoices (Gate 1's "same transfer"): one arrival.
      ${receipt(1, 1, '2026-11-20', 'bank', 'FT 100', 1_000, '1010', { key: true })}
      ${receipt(2, 2, '2026-11-20', 'bank', 'FT 100', 2_000, '1010', { key: true })}
      -- A payment typed wrongly, reversed, then recorded again with the same M-Pesa code.
      ${receipt(3, 3, '2026-11-21', 'mpesa', 'SKX1 WRONG', 9_999, '1020')}
      ${entry(900, '2026-11-21', 'reversal', '1100', '1020', 9_999, E(203))}
      update receipts set reversed_at = '2026-11-21T10:00:00Z', reversed_by = '${U(1)}', reversal_reason = 'Typed wrongly', reversal_entry_id = '${E(900)}' where id = '${R(3)}';
      ${receipt(4, 3, '2026-11-21', 'mpesa', 'SKX1 WRONG', 3_000, '1020')}
      -- Paid through Paystack: 5,000 on the invoice and 700 beyond it, in one entry.
      insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) values ('${E(205)}', '${C(1)}', ${++seq}, '2026-11-22', 'Online', 'receipt', '${R(5)}', '${U(1)}');
      insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor)
        values ('${E(205)}', '${C(1)}', 1, '1025', 5700, 0), ('${E(205)}', '${C(1)}', 2, '1100', 0, 5000), ('${E(205)}', '${C(1)}', 3, '2025', 0, 700);
      insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, match_kind, journal_entry_id, created_by, number, created_at)
        values ('${R(5)}', '${C(1)}', '${I(4)}', '2026-11-22', 'paystack', 'AXPAAAABBBBCCCC', 5000, 'part', '${E(205)}', '${U(1)}', 'RCT-2026-0005', '2026-11-22T08:00:00Z');
      insert into client_credits (id, company_id, client_id, invoice_id, channel, reference, amount_minor, journal_entry_id, created_at)
        values ('${K(1)}', '${C(1)}', '${CL}', '${I(4)}', 'paystack', 'AXPAAAABBBBCCCC', 700, '${E(205)}', '2026-11-22T08:00:00Z');
      insert into payment_attempts (id, company_id, invoice_id, provider, reference, amount_minor, status, provider_reference, receipt_id, detail)
        values ('${A(1)}', '${C(1)}', '${I(4)}', 'paystack', 'AXPAAAABBBBCCCC', 5700, 'succeeded', 'AXPAAAABBBBCCCC', '${R(5)}', '{"paystackId": "777001"}');
      -- An M-Pesa prompt paid after the invoice was settled: all of it is the client's credit.
      ${entry(306, '2026-11-23', 'receipt', '1020', '2025', 400)}
      insert into client_credits (id, company_id, client_id, invoice_id, channel, reference, amount_minor, journal_entry_id, created_at)
        values ('${K(2)}', '${C(1)}', '${CL}', '${I(4)}', 'mpesa', 'SKCREDIT01', 400, '${E(306)}', '2026-11-23T08:00:00Z');
      insert into payment_attempts (id, company_id, invoice_id, provider, reference, amount_minor, status, provider_reference, checkout_id)
        values ('${A(2)}', '${C(1)}', '${I(4)}', 'mpesa', 'AXMAAAABBBBCCCC', 400, 'succeeded', 'SKCREDIT01', 'ws_CO_2');
      -- An M-Pesa prompt recorded under its checkout id; the code came later.
      ${receipt(6, 4, '2026-11-24', 'mpesa', 'WS_CO_6', 600, '1020')}
      insert into payment_attempts (id, company_id, invoice_id, provider, reference, amount_minor, status, provider_reference, checkout_id, receipt_id)
        values ('${A(3)}', '${C(1)}', '${I(4)}', 'mpesa', 'AXMDDDDEEEEFFFF', 600, 'succeeded', 'SKLATE0001', 'ws_CO_6', '${R(6)}');
      -- From before a reference was required; and a separate transfer whose reference cleans to the first one's.
      ${receipt(7, 5, '2026-11-25', 'bank', null, 800, '1010')}
      ${receipt(8, 5, '2026-11-26', 'bank', 'ft-100', 900, '1010')}
      commit;`);
    const trial = async () => (await pg.query<{ account_code: string; v: string }>(
      `select account_code, sum(debit_minor - credit_minor)::text as v from journal_lines group by 1 order by 1`)).rows;
    const entries = async () => (await pg.query<{ n: number }>(`select count(*)::int as n from journal_entries`)).rows[0]!.n;
    const [trialBefore, entriesBefore] = [await trial(), await entries()];

    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: through0027(), log: quiet }));
    expect(result.applied).toEqual(['0027_arrivals.sql']);

    // The books did not move.
    expect(await trial()).toEqual(trialBefore);
    expect(await entries()).toBe(entriesBefore);

    const q = async <T>(sql: string) => (await pg.query<T>(sql)).rows;
    // Every receipt and every credit has its arrival.
    expect(await q(`select (select count(*) from receipts where arrival_id is null)::int as r, (select count(*) from client_credits where arrival_id is null)::int as c`)).toEqual([{ r: 0, c: 0 }]);
    const arrivalOf = async (table: 'receipts' | 'client_credits', rid: string) => (await q<{ a: string }>(`select arrival_id as a from ${table} where id = '${rid}'`))[0]!.a;
    const arrival = async (aid: string) => (await q<Record<string, unknown>>(
      `select a.state, a.origin, a.amount_minor::int as amount, a.arrived_on::text as on, a.prepared_by, a.client_id, m.ledger_account as account
         from arrivals a join money_accounts m on m.id = a.money_account_id where a.id = '${aid}'`))[0];
    const refs = async (aid: string) => q<Record<string, unknown>>(
      `select case when scope like 'bank:%' then 'bank' else scope end as scope, reference, kind, released_at is null as live from arrival_refs where arrival_id = '${aid}' order by kind, reference`);
    const parts = async (aid: string) => q<Record<string, unknown>>(
      `select kind, amount_minor::int as amount, account_code as account, reversed_at is not null as reversed from arrival_allocations where arrival_id = '${aid}' order by created_at, kind`);
    const evidence = async (aid: string) => q<Record<string, unknown>>(`select kind, rank, attempt_id, added_by from arrival_evidence where arrival_id = '${aid}' order by added_at`);

    // The transfer that paid two invoices: one arrival, two receipts, the reference held once.
    const transfer = await arrivalOf('receipts', R(1));
    expect(await arrivalOf('receipts', R(2))).toBe(transfer);
    expect(await arrival(transfer)).toEqual({ state: 'confirmed', origin: 'hand', amount: 3_000, on: '2026-11-20', prepared_by: U(1), client_id: CL, account: '1010' });
    expect(await refs(transfer)).toEqual([{ scope: 'bank', reference: 'FT100', kind: 'typed', live: true }]);
    expect(await parts(transfer)).toEqual([{ kind: 'invoice', amount: 1_000, account: '1100', reversed: false }, { kind: 'invoice', amount: 2_000, account: '1100', reversed: false }]);
    expect(await evidence(transfer)).toEqual([{ kind: 'typed', rank: 4, attempt_id: null, added_by: U(1) }, { kind: 'typed', rank: 4, attempt_id: null, added_by: U(1) }]);

    // The reversed payment: its own arrival, reversed, its reference released; the corrected one holds it.
    const wrong = await arrivalOf('receipts', R(3));
    const right = await arrivalOf('receipts', R(4));
    expect(wrong).not.toBe(right);
    expect(await arrival(wrong)).toMatchObject({ state: 'reversed', origin: 'hand', amount: 9_999, account: '1020' });
    expect(await refs(wrong)).toEqual([{ scope: 'mpesa', reference: 'SKX1WRONG', kind: 'typed', live: false }]);
    expect(await parts(wrong)).toEqual([{ kind: 'invoice', amount: 9_999, account: '1100', reversed: true }]);
    expect(await arrival(right)).toMatchObject({ state: 'confirmed', amount: 3_000 });
    expect(await refs(right)).toEqual([{ scope: 'mpesa', reference: 'SKX1WRONG', kind: 'typed', live: true }]);

    // Paystack: one arrival for the whole 5,700, the invoice's part and the credit, both references.
    const online = await arrivalOf('receipts', R(5));
    expect(await arrivalOf('client_credits', K(1))).toBe(online);
    expect(await arrival(online)).toEqual({ state: 'confirmed', origin: 'paystack', amount: 5_700, on: '2026-11-22', prepared_by: null, client_id: CL, account: '1025' });
    expect(await refs(online)).toEqual([{ scope: 'paystack', reference: 'AXPAAAABBBBCCCC', kind: 'axyon', live: true }, { scope: 'paystack', reference: '777001', kind: 'provider_id', live: true }]);
    expect(await parts(online)).toEqual([{ kind: 'client_credit', amount: 700, account: '2025', reversed: false }, { kind: 'invoice', amount: 5_000, account: '1100', reversed: false }]);
    expect(await evidence(online)).toEqual([{ kind: 'provider', rank: 1, attempt_id: A(1), added_by: null }]);

    // A credit with no receipt: an arrival of its own, from the provider's confirmation.
    const creditOnly = await arrivalOf('client_credits', K(2));
    expect(await arrival(creditOnly)).toEqual({ state: 'confirmed', origin: 'mpesa', amount: 400, on: '2026-11-23', prepared_by: null, client_id: CL, account: '1020' });
    expect(await refs(creditOnly)).toEqual([{ scope: 'mpesa', reference: 'SKCREDIT01', kind: 'mpesa_code', live: true }]);
    expect(await evidence(creditOnly)).toEqual([{ kind: 'provider', rank: 1, attempt_id: A(2), added_by: null }]);

    // Recorded under the checkout id, code later: both are held, so the code typed by hand is caught.
    expect(await refs(await arrivalOf('receipts', R(6)))).toEqual([{ scope: 'mpesa', reference: 'WSCO6', kind: 'checkout_id', live: true }, { scope: 'mpesa', reference: 'SKLATE0001', kind: 'mpesa_code', live: true }]);

    // No reference: an arrival with none. A look-alike reference on a separate payment: kept apart, and marked.
    const bare = await arrivalOf('receipts', R(7));
    expect(await refs(bare)).toEqual([]);
    expect(await arrival(bare)).toMatchObject({ state: 'confirmed', amount: 800, client_id: null });
    const alike = await arrivalOf('receipts', R(8));
    expect(alike).not.toBe(transfer);
    expect(await refs(alike)).toEqual([{ scope: 'bank', reference: 'FT100', kind: 'typed', live: false }]);

    // Counts: eight receipts and two credits under eight arrivals, every live one adding up.
    expect(await q(`select count(*)::int as n from arrivals`)).toEqual([{ n: 8 }]);
    expect(await q(`select count(*)::int as n from arrivals a where a.state = 'confirmed'
        and a.amount_minor <> (select coalesce(sum(l.amount_minor), 0) from arrival_allocations l where l.arrival_id = a.id and l.reversed_at is null)`)).toEqual([{ n: 0 }]);
    expect(await q(`select count(*)::int as n from document_events where doc_type = 'arrival'`)).toEqual([{ n: 9 }]);

    // Both companies: four money accounts, the two new ledger accounts, and the banking grants.
    expect(await q(`select company_id, string_agg(kind || ':' || ledger_account, ' ' order by ledger_account) as m from money_accounts group by 1 order by 1`)).toEqual([
      { company_id: C(1), m: 'bank:1010 mpesa:1020 paystack:1025 wise:1035' }, { company_id: C(2), m: 'bank:1010 mpesa:1020 paystack:1025 wise:1035' },
    ]);
    expect(await q(`select count(*)::int as n from accounts where code in ('2030', '4590')`)).toEqual([{ n: 4 }]);
    expect(await q(`select r.name, string_agg(p.action, ',' order by p.action) as actions from roles r join role_permissions p on p.role_id = r.id
                     where r.company_id = '${C(2)}' and p.module = 'banking' group by 1 order by 1`)).toEqual([
      { name: 'Accountant', actions: 'create,edit,view' }, { name: 'Owner', actions: 'admin,approve,create,delete,edit,export,view' }, { name: 'Viewer', actions: 'view' },
    ]);

    // Every table is held to its policies again, the owner included.
    expect(await q(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity`)).toEqual([]);
    expect(await q(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity and relname not in ('axyon_schema_migrations', 'private_deployment')`)).toEqual([]);
    await as(pg, 'axyon_owner', async () => {
      for (const t of ['arrivals', 'arrival_refs', 'arrival_evidence', 'arrival_allocations', 'money_accounts', 'receipts', 'client_credits', 'payment_attempts', 'worker_jobs', 'worker_runs']) {
        expect((await pg.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n, t).toBe(0);
      }
    });

    // From here on the database insists: a receipt names its arrival, and a credit its arrival and client.
    const refuse = async (sql: string) => {
      try {
        await pg.exec(sql);
        return null;
      } catch (err) {
        return (err as { code?: string }).code;
      }
    };
    expect(await refuse(`insert into receipts (company_id, invoice_id, receipt_date, channel, reference, amount_minor, match_kind, journal_entry_id, created_by)
      values ('${C(1)}', '${I(1)}', '2026-11-27', 'bank', 'NOARRIVAL', 100, 'part', '${E(201)}', '${U(1)}')`)).toBe('23514');
    expect(await refuse(`insert into client_credits (company_id, client_id, channel, reference, amount_minor, journal_entry_id, arrival_id)
      values ('${C(1)}', null, 'bank', 'NOCLIENT', 100, '${E(201)}', '${transfer}')`)).toBe('23514');
  });

  it('stops, changing nothing, when the worker’s role was not made first, and says what to run', async () => {
    const pg = await databaseBefore0027(false);
    await pg.exec(company(1));
    let message = '';
    try {
      await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: through0027(), log: quiet }));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/axyon_worker does not exist/);
    expect(message).toMatch(/bootstrap\.sql/);
    expect((await pg.query<{ t: string | null }>(`select to_regclass('public.arrivals')::text as t`)).rows[0]!.t).toBeNull();
    expect((await pg.query(`select 1 from pg_roles where rolname = 'axyon_worker'`)).rows).toEqual([]);
    // Once an administrator has made the role (bootstrap.sql), the same migration goes through.
    await pg.exec(`create role axyon_worker nologin`);
    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: through0027(), log: quiet }));
    expect(result.applied).toEqual(['0027_arrivals.sql']);
  });
});
