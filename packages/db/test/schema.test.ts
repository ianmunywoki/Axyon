import { PGlite, type Transaction } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/index.js';

const ID = {
  w1: '00000000-0000-4000-8000-000000000001',
  w2: '00000000-0000-4000-8000-000000000002',
  s1: '00000000-0000-4000-8000-000000000011',
  s2: '00000000-0000-4000-8000-000000000012',
  s3: '00000000-0000-4000-8000-000000000013',
  a: '00000000-0000-4000-8000-0000000000a1', // RADD
  b: '00000000-0000-4000-8000-0000000000b1', // another tenant
  ian: '00000000-0000-4000-8000-000000000101',
  fm: '00000000-0000-4000-8000-000000000102',
  other: '00000000-0000-4000-8000-000000000103',
  roleA: '00000000-0000-4000-8000-000000000201',
  roleB: '00000000-0000-4000-8000-000000000202',
};

let db: PGlite;

/** Run as the application role inside one company, the way the API does. */
async function asCompany<T>(company: string, user: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query('set local role axyon_app');
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [company, user]);
    return fn(tx);
  });
}

async function postEntry(
  tx: Transaction,
  entry: { id: string; seq: number; date: string; preparedBy: string; approvedBy?: string; reversalOf?: string },
  lines: [account: string, debit: number, credit: number][],
  company = ID.a,
) {
  await tx.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, approved_by, reversal_of)
     values ($1::uuid, $2, $3, $4, 'test', $5, $1::text, $6, $7, $8)`,
    [entry.id, company, entry.seq, entry.date, entry.reversalOf ? 'reversal' : 'journal', entry.preparedBy, entry.approvedBy ?? null, entry.reversalOf ?? null],
  );
  let n = 0;
  for (const [account, debit, credit] of lines) {
    await tx.query(
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`,
      [entry.id, company, ++n, account, debit, credit],
    );
  }
}

async function rejects(p: Promise<unknown>, match: RegExp | string) {
  await expect(p).rejects.toThrow(match);
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeAll(async () => {
  db = new PGlite();
  for (const m of migrations()) await db.exec(m.sql);

  await db.exec(`
    insert into workspaces (id, name) values ('${ID.w1}', 'RADD'), ('${ID.w2}', 'Other');
    insert into subscriptions (id, workspace_id, plan, billing_email) values
      ('${ID.s1}', '${ID.w1}', 'business', 'billing@radd.co.ke'),
      ('${ID.s2}', '${ID.w2}', 'growth', 'billing@other.co.ke'),
      ('${ID.s3}', '${ID.w1}', 'starter', 'billing@radd.co.ke');
    insert into users (id, email, display_name) values
      ('${ID.ian}', 'ian@radd.co.ke', 'Ian'),
      ('${ID.fm}', 'finance@radd.co.ke', 'Finance manager'),
      ('${ID.other}', 'owner@other.co.ke', 'Other owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, kra_pin, owner_user_id) values
      ('${ID.a}', '${ID.w1}', '${ID.s1}', 'RADD Ltd', 'P051234567A', '${ID.ian}'),
      ('${ID.b}', '${ID.w2}', '${ID.s2}', 'Other Ltd', null, '${ID.other}');
    insert into roles (id, company_id, name, is_system) values
      ('${ID.roleA}', '${ID.a}', 'Owner', true), ('${ID.roleB}', '${ID.b}', 'Owner', true);
    insert into memberships (company_id, user_id, role_id) values
      ('${ID.a}', '${ID.ian}', '${ID.roleA}'), ('${ID.a}', '${ID.fm}', '${ID.roleA}'),
      ('${ID.b}', '${ID.other}', '${ID.roleB}');
    -- What every real company's Owner role holds for the ledger: since 0029a the database lets a manual
    -- journal through only for someone who may post one, and the books be locked only by someone who may.
    insert into role_permissions (company_id, role_id, module, action) values
      ('${ID.a}', '${ID.roleA}', 'journals', 'create'), ('${ID.a}', '${ID.roleA}', 'reports', 'approve'),
      ('${ID.b}', '${ID.roleB}', 'journals', 'create'), ('${ID.b}', '${ID.roleB}', 'reports', 'approve');
    insert into accounts (company_id, code, name, type, statement_line) values
      ('${ID.a}', '1010', 'Bank', 'asset', 'Cash'), ('${ID.a}', '3000', 'Share capital', 'equity', 'Share capital'),
      ('${ID.a}', '6700', 'Depreciation', 'expense', 'Depreciation'),
      ('${ID.b}', '1010', 'Bank', 'asset', 'Cash'), ('${ID.b}', '3000', 'Share capital', 'equity', 'Share capital');
  `);
});

describe('ledger guarantees in the database', () => {
  it('accepts a balanced entry', async () => {
    await asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1001), seq: 1, date: '2026-11-01', preparedBy: ID.ian }, [['1010', 1_000_000, 0], ['3000', 0, 1_000_000]]));
    const { rows } = await asCompany(ID.a, ID.ian, (tx) => tx.query<{ n: number }>('select count(*)::int as n from journal_lines'));
    expect(rows[0]!.n).toBe(2);
  });

  it('refuses an unbalanced entry when the transaction commits, and keeps nothing', async () => {
    await rejects(
      asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1002), seq: 2, date: '2026-11-02', preparedBy: ID.ian }, [['1010', 500, 0], ['3000', 0, 400]])),
      /unbalanced/,
    );
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from journal_entries where id = '${uuid(1002)}'`);
    expect(rows[0]!.n).toBe(0);
  });

  it('refuses a one-line entry and a line with both a debit and a credit', async () => {
    await rejects(asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1003), seq: 3, date: '2026-11-02', preparedBy: ID.ian }, [['1010', 0, 0]])), /check constraint/);
    await rejects(asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1004), seq: 4, date: '2026-11-02', preparedBy: ID.ian }, [['1010', 100, 0]])), /at least two lines/);
  });

  it('is append-only, even for a database administrator', async () => {
    await rejects(db.query(`update journal_lines set debit_minor = 1 where entry_id = '${uuid(1001)}'`), /not allowed/);
    await rejects(db.query(`delete from journal_entries where id = '${uuid(1001)}'`), /not allowed/);
    await rejects(asCompany(ID.a, ID.ian, (tx) => tx.query(`delete from journal_entries where id = '${uuid(1001)}'`)), /permission denied/);
  });

  it('blocks self-approval', async () => {
    await rejects(
      asCompany(ID.a, ID.fm, (tx) => postEntry(tx, { id: uuid(1005), seq: 5, date: '2026-11-03', preparedBy: ID.fm, approvedBy: ID.fm }, [['6700', 100, 0], ['1010', 0, 100]])),
      /check constraint/,
    );
  });

  it('allows one reversal per entry', async () => {
    await asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1006), seq: 6, date: '2026-11-04', preparedBy: ID.ian, reversalOf: uuid(1001) }, [['1010', 0, 1_000_000], ['3000', 1_000_000, 0]]));
    await rejects(
      asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1007), seq: 7, date: '2026-11-04', preparedBy: ID.ian, reversalOf: uuid(1001) }, [['1010', 0, 1_000_000], ['3000', 1_000_000, 0]])),
      /duplicate key/,
    );
  });

  it('refuses entries in a locked period', async () => {
    await asCompany(ID.a, ID.ian, (tx) => tx.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, '2026-10-31', $2)`, [ID.a, ID.ian]));
    await rejects(
      asCompany(ID.a, ID.ian, (tx) => postEntry(tx, { id: uuid(1008), seq: 8, date: '2026-10-15', preparedBy: ID.ian }, [['6700', 100, 0], ['1010', 0, 100]])),
      /locked through/,
    );
  });
});

describe('tenant isolation', () => {
  it('shows a company only its own ledger', async () => {
    const { rows } = await asCompany(ID.b, ID.other, (tx) => tx.query<{ n: number }>('select count(*)::int as n from journal_entries'));
    expect(rows[0]!.n).toBe(0);
  });

  it("refuses writing into another company's books", async () => {
    await rejects(
      asCompany(ID.b, ID.other, (tx) => postEntry(tx, { id: uuid(1009), seq: 9, date: '2026-11-05', preparedBy: ID.other }, [['1010', 100, 0], ['3000', 0, 100]], ID.a)),
      /row-level security/,
    );
  });

  it('shows only the people, workspace and subscription of the current company', async () => {
    const people = await asCompany(ID.b, ID.other, (tx) => tx.query<{ email: string }>('select email from users order by email'));
    expect(people.rows.map((r) => r.email)).toEqual(['owner@other.co.ke']);
    const ws = await asCompany(ID.b, ID.other, (tx) => tx.query<{ name: string }>('select name from workspaces'));
    expect(ws.rows.map((r) => r.name)).toEqual(['Other']);
    const subs = await asCompany(ID.a, ID.ian, (tx) => tx.query<{ plan: string }>('select plan from subscriptions'));
    expect(subs.rows.map((r) => r.plan)).toEqual(['business']);
  });

  it('sees nothing without a company set', async () => {
    const { rows } = await db.transaction(async (tx) => {
      await tx.query('set local role axyon_app');
      return tx.query<{ n: number }>('select count(*)::int as n from accounts');
    });
    expect(rows[0]!.n).toBe(0);
  });
});

describe('one subscription runs one company', () => {
  it('refuses a second company on the same subscription', async () => {
    await rejects(
      db.query(`insert into companies (workspace_id, subscription_id, legal_name, owner_user_id) values ('${ID.w1}', '${ID.s1}', 'RADD Two Ltd', '${ID.ian}')`),
      /duplicate key/,
    );
  });

  it('refuses a company paid for by a subscription in another workspace', async () => {
    await rejects(
      db.query(`insert into companies (workspace_id, subscription_id, legal_name, owner_user_id) values ('${ID.w2}', '${ID.s3}', 'Cross Ltd', '${ID.ian}')`),
      /foreign key/,
    );
  });

  it('allows a second company in the same workspace with its own subscription', async () => {
    await db.query(`insert into companies (workspace_id, subscription_id, legal_name, owner_user_id) values ('${ID.w1}', '${ID.s3}', 'RADD Labs Ltd', '${ID.ian}')`);
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from companies where workspace_id = '${ID.w1}'`);
    expect(rows[0]!.n).toBe(2);
  });
});

describe('audit log', () => {
  it('can be written by the app but never changed', async () => {
    await asCompany(ID.a, ID.ian, (tx) =>
      tx.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2::uuid, 'role.changed', 'membership', $3::text)`, [ID.a, ID.ian, ID.ian]),
    );
    await rejects(db.query(`delete from audit_log`), /not allowed/);
  });
});
