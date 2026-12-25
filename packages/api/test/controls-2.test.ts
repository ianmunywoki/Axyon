import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITABLE_GRANTS } from '../src/services/permissions.js';
import { CONTROL_ACCOUNTS, SECOND_PERSON_ACCOUNTS } from '../src/services/reports.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Two of Ian's decisions of 24 Dec 2026 (AP-025, items 3 and 6), migration 0056. docs/DECISIONS.md,
// "Petty cash without 'Everything', and more accounts a journal can't touch alone".

const nowMs = Date.parse('2026-12-17T08:00:00Z');
const TODAY = '2026-12-17';
let kit: Kit;
let A: Awaited<ReturnType<typeof onboard>>;
let accountant: Awaited<ReturnType<typeof member>>;
let base: string;

beforeAll(async () => {
  kit = await makeKit(nowMs);
  A = await onboard(kit, 'ian@controls2.example', 'Second Ltd');
  base = A.base;
  accountant = await member(kit, A.companyId, 'books@controls2.example', 'Accountant');
}, 120_000);
afterAll(async () => {
  await kit?.close();
});

describe('item 6: a journal against payroll liabilities, stock or goods received not invoiced needs a second person', () => {
  const ACCOUNTS = ['1200', '2005', '2120', '2125', '2127', '2130', '2135', '2140', '2145', '2150'];

  it('keeps one list in the API and in the database', async () => {
    expect([...SECOND_PERSON_ACCOUNTS].sort()).toEqual(ACCOUNTS);
    const { rows } = await kit.pg.query<{ a: string[] }>(`select journal_second_person_accounts() as a`);
    expect([...rows[0]!.a].sort()).toEqual(ACCOUNTS);
    // None of them is a control account for other kinds of entry: stock and payroll post to them every day.
    for (const a of ACCOUNTS) expect(CONTROL_ACCOUNTS.has(a), a).toBe(false);
  });

  it('whatever its size, in the API and by SQL as the app’s role; the owner posts alone, and other accounts are as before', async () => {
    const listed = (await accountant.c.get(`${base}/accounts`)).body as { code: string; control: boolean }[];
    for (const account of ACCOUNTS) {
      expect(listed.find((a) => a.code === account)?.control, account).toBe(true);
      // KES 10, the Accountant's own.
      const j = await accountant.c.post(`${base}/journals`, { date: TODAY, memo: 'Tidy up', lines: [{ account: '6100', debit: 1_000 }, { account, credit: 1_000 }] });
      expect(j.body, `${account} ${JSON.stringify(j.body)}`).toMatchObject({ status: 'pending', reason: 'control_account' });
      const direct = await refusal(() => asApp(kit, A.companyId, accountant.id, async (q) => {
        const e = randomUUID();
        await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by)
                 values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', 'journal', $4, $5)`, [e, A.companyId, TODAY, randomUUID(), accountant.id]);
        await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, '6100', 1000, 0), ($1, $2, 2, $3, 0, 1000)`, [A.companyId, e, account]);
      }));
      expect([direct?.code, direct?.message], account).toEqual(['42501', 'A journal at or above the limit, or touching a control account, waits for a second person']);
    }
    // The owner's own journal against one posts; the owner approves the Accountant's; a journal between two cost accounts is the Accountant's to post.
    const own = await A.c.post(`${base}/journals`, { date: TODAY, memo: 'PAYE correction', lines: [{ account: '6000', debit: 1_000 }, { account: '2120', credit: 1_000 }] });
    expect(own.body.status, JSON.stringify(own.body)).toBe('posted');
    const waiting = await accountant.c.post(`${base}/journals`, { date: TODAY, memo: 'Net pay correction', lines: [{ account: '6000', debit: 2_000 }, { account: '2150', credit: 2_000 }] });
    expect((await A.c.post(`${base}/journals/requests/${waiting.body.requestId}/decision`, { approve: true })).status).toBe(200);
    const plain = await accountant.c.post(`${base}/journals`, { date: TODAY, memo: 'Reclassify', lines: [{ account: '6100', debit: 1_000 }, { account: '6900', credit: 1_000 }] });
    expect(plain.body.status, JSON.stringify(plain.body)).toBe('posted');
  });
});

describe('item 3: "Everything in petty cash" is gone', () => {
  it('is not offered on the Roles page, and can’t be given through the API', async () => {
    expect(EDITABLE_GRANTS.pettycash).toEqual(['view', 'create', 'edit', 'approve']);
    const page = await A.c.get(`${base}/roles`);
    expect(page.body.editable.pettycash).toEqual(['view', 'create', 'edit', 'approve']);
    const made = await A.c.post(`${base}/roles`, { name: 'Cashier', grants: ['pettycash:view', 'pettycash:admin'] });
    expect(made.status).toBe(400);
  });

  it('on upgrade, a role that held it keeps what it could do, as the four plain grants, and the owner’s role is untouched', async () => {
    const db = new PGlite();
    try {
      const all = migrations();
      for (const m of all.filter((x) => x.name < '0056')) await db.exec(m.sql);
      await db.exec(`
        insert into workspaces (id, name) values ('00000000-0000-4000-8000-000100000001', 'W');
        insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('00000000-0000-4000-8000-000200000001', '00000000-0000-4000-8000-000100000001', 'business', 'active', 'o@old.example');
        insert into users (id, email, display_name) values ('00000000-0000-4000-8000-000300000001', 'o@old.example', 'O');
        insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id)
          values ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000100000001', '00000000-0000-4000-8000-000200000001', 'Old Ltd', '00000000-0000-4000-8000-000300000001');
        insert into roles (id, company_id, name, is_system) values
          ('00000000-0000-4000-8000-000500000001', '00000000-0000-4000-8000-000400000001', 'Owner', true),
          ('00000000-0000-4000-8000-000500000002', '00000000-0000-4000-8000-000400000001', 'Cashier', false),
          ('00000000-0000-4000-8000-000500000003', '00000000-0000-4000-8000-000400000001', 'Office', false),
          ('00000000-0000-4000-8000-000500000004', '00000000-0000-4000-8000-000400000001', 'Reader', false);
        insert into role_permissions (company_id, role_id, module, action) values
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000001', 'pettycash', 'admin'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000001', 'pettycash', 'view'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000002', 'pettycash', 'admin'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000003', 'pettycash', 'admin'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000003', 'pettycash', 'view'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000003', 'crm', 'admin'),
          ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000004', 'pettycash', 'view');
      `);
      for (const m of all.filter((x) => x.name >= '0056')) await db.exec(m.sql);
      const { rows } = await db.query<{ g: string }>(
        `select r.name || ' ' || p.module || ':' || p.action as g from role_permissions p join roles r on r.id = p.role_id where p.module not in ('automation', 'agents') order by 1`); // (Rules and AI agents came later: upgrade-rules.test.ts, upgrade-agents.test.ts.)
      expect(rows.map((r) => r.g)).toEqual([
        'Cashier pettycash:approve', 'Cashier pettycash:create', 'Cashier pettycash:edit', 'Cashier pettycash:view',
        'Office crm:admin', 'Office pettycash:approve', 'Office pettycash:create', 'Office pettycash:edit', 'Office pettycash:view',
        // The standard Owner role holds everything, by every action: left as it is.
        'Owner pettycash:admin', 'Owner pettycash:view',
        'Reader pettycash:view',
      ]);
      // And nobody can be given it again, by SQL either.
      await expect(db.query(`insert into role_permissions (company_id, role_id, module, action) values ('00000000-0000-4000-8000-000400000001', '00000000-0000-4000-8000-000500000004', 'pettycash', 'admin')`))
        .rejects.toThrow(/Everything in petty cash/);
    } finally {
      await db.close();
    }
  });
});
