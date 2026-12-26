import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrations } from '@axyon/db';
import { PGlite } from '@electric-sql/pglite';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Settings › Money accounts: list, add, rename, archive and bring back. What the owner may do was
// tested with the accounts themselves (arrivals.test.ts); this is what the page adds.

let kit: Kit;
let o: Awaited<ReturnType<typeof onboard>>;
let acc: Awaited<ReturnType<typeof member>>;
let hr: Awaited<ReturnType<typeof member>>;

interface Item { id: string; kind: string; name: string; ledgerAccount: string; lastFour: string | null; archived: boolean; standard: boolean }
const list = async (c = o.c) => (await c.get(`${o.base}/money-accounts`)).body as { items: Item[]; canEdit: boolean };
const find = async (name: string) => (await list()).items.find((a) => a.name === name)!;
const add = async (kind: string, name: string) => (await o.c.post(`${o.base}/money-accounts`, { kind, name })).body as Item;
const put = async (id: string, body: Record<string, unknown>, c = o.c) => {
  const r = await c.put(`${o.base}/money-accounts/${id}`, body);
  return r.status === 200 ? (r.body as Item) : { status: r.status, ...(r.body.error as { code: string; message: string }) };
};
let payer: string | undefined;
async function paidInto(moneyAccountId: string, reference: string) {
  payer ??= (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B', email: 'pay@jaribio.co.ke' })).body.id;
  const clientId = payer;
  const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [line('Support', 100_000)] })).body;
  return { inv, receipt: await o.c.post(`${o.base}/invoices/${inv.id}/receipts`, { date: '2026-12-05', channel: 'bank', amount: 116_000, reference, requestKey: randomUUID(), moneyAccountId }) };
}
const journal = (debit: string, credit: string, amount: number, c = o.c) =>
  c.post(`${o.base}/journals`, { date: '2026-12-06', memo: 'Moving money', lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }] });

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'));
  o = await onboard(kit, 'ian@accounts.co.ke', 'Accounts Ltd');
  acc = await member(kit, o.companyId, 'acc@accounts.co.ke', 'Accountant');
  hr = await member(kit, o.companyId, 'hr@accounts.co.ke', 'HR');
});
afterAll(async () => {
  await kit.close();
});

describe('money accounts, for the page', () => {
  it('marks the four standard accounts, and says who may change anything', async () => {
    const mine = await list();
    expect(mine.canEdit).toBe(true);
    expect(mine.items.map((a) => [a.name, a.standard])).toEqual([['Bank', true], ['M-Pesa', true], ['Paystack', true], ['Wise', true]]);
    expect((await list(acc.c)).canEdit).toBe(false);
    expect((await hr.c.get(`${o.base}/money-accounts`)).status).toBe(403);
    expect((await add('bank', 'KCB savings')).standard).toBe(false);
  });

  it('keeps the standard accounts, because Axyon posts to them by itself', async () => {
    // KCB savings is live, so Bank is not the last of its kind. It stays all the same.
    const bank = await find('Bank');
    expect(await put(bank.id, { archived: true })).toMatchObject({ status: 409, code: 'STANDARD_ACCOUNT' });
    expect(await put((await find('Wise')).id, { archived: true })).toMatchObject({ code: 'LAST_OF_KIND' });
    expect((await list()).items.some((a) => a.archived)).toBe(false);
    // The reason: a bill is paid from it whatever else the company has.
    const s = (await o.c.post(`${o.base}/suppliers`, { name: 'Kenya Net', kraPin: 'P051112223K', whtCategory: 'none', defaultAccount: '6120' })).body;
    const bill = (await o.c.post(`${o.base}/bills`, { supplierId: s.id, billDate: '2026-12-01', supplierReference: 'KN-1', lines: [{ description: 'Internet', net: 1_000_000, vat: 'exempt', account: '6120' }] })).body;
    expect((await o.c.post(`${o.base}/bills/${bill.id}/payment`, { date: '2026-12-05', channel: 'bank' })).status).toBeLessThan(300);
    const { rows } = await kit.pg.query<{ account_code: string }>(`select l.account_code from journal_lines l join journal_entries e on e.id = l.entry_id where e.company_id = $1 and e.source_type = 'bill_payment' and l.credit_minor > 0`, [o.companyId]);
    expect(rows).toEqual([{ account_code: '1010' }]);
  });

  it('refuses to archive an account that holds money, or that something waiting would post to', async () => {
    const kcb = await find('KCB savings');
    expect((await journal('1011', '1010', 500_000)).body.status).toBe('posted');
    expect(await put(kcb.id, { archived: true })).toMatchObject({ status: 409, code: 'NOT_EMPTY' });
    expect((await journal('1010', '1011', 500_000)).body.status).toBe('posted');
    // A journal over the limit waits for a second person: 1011 is empty until then.
    const waiting = await journal('1011', '1010', 90_000_000, acc.c);
    expect(waiting.body.status).toBe('pending');
    expect(await put(kcb.id, { archived: true })).toMatchObject({ code: 'STILL_IN_USE', message: expect.stringContaining('waiting for approval') });
    expect((await o.c.post(`${o.base}/journals/requests/${waiting.body.requestId}/decision`, { approve: false })).status).toBe(200);
    // Money waiting to be recorded in it.
    const arrival = randomUUID();
    await kit.pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, 5000, '2026-12-08', 'to_confirm', 'statement')`, [arrival, o.companyId, kcb.id]);
    expect(await put(kcb.id, { archived: true })).toMatchObject({ code: 'STILL_IN_USE', message: expect.stringContaining('waiting to be recorded') });
    await kit.pg.query(`update arrivals set state = 'set_aside', set_aside_reason = 'test_payment', set_aside_by = $2, set_aside_at = now() where id = $1`, [arrival, o.userId]);
    expect(await put(kcb.id, { archived: true })).toMatchObject({ archived: true });
  });

  it('brings an account back, and keeps its name for it while it is away', async () => {
    const kcb = await find('KCB savings');
    expect((await o.c.post(`${o.base}/money-accounts`, { kind: 'bank', name: 'kcb savings' })).body.error).toMatchObject({ code: 'NAME_TAKEN', message: expect.stringContaining('Bring it back') });
    // Named alike before 0052 (by an administrator here): the second can't come back until one is renamed.
    const other = await add('bank', 'Stanbic');
    await kit.pg.query(`update money_accounts set name = 'KCB savings' where id = $1`, [other.id]);
    expect(await put(kcb.id, { archived: false })).toMatchObject({ status: 409, code: 'NAME_TAKEN' });
    expect(await put(other.id, { name: 'Stanbic' })).toMatchObject({ name: 'Stanbic' });
    expect(await put(kcb.id, { archived: false, name: 'KCB first' })).toMatchObject({ archived: false, name: 'KCB first', ledgerAccount: '1011' });
    // It takes money again once it is back.
    const { receipt } = await paidInto(kcb.id, 'FT1');
    expect(receipt.status).toBe(201);
  });

  it('refuses names that would mislead: another line of the books, or a whole account number', async () => {
    const kcb = await find('KCB first');
    for (const name of ['bank, KES current', 'Trade receivables', 'M-Pesa paybill and till']) expect(await put(kcb.id, { name }), name).toMatchObject({ code: 'NAME_TAKEN' });
    for (const name of ['Equity 0123456789012', 'Till 5225331', 'Equity 0123 456 789 012', 'Equity 0123.456.789']) expect(await put(kcb.id, { name }), name).toMatchObject({ status: 400, code: 'WHOLE_NUMBER' });
    expect(await put(kcb.id, { hintWords: ['0123456789012'] })).toMatchObject({ code: 'WHOLE_NUMBER' });
    for (const name of ['KCB 2026-2027', 'Paybill 522522', 'KCB first']) expect(await put(kcb.id, { name }), name).toMatchObject({ name });
  });

  it('shows an added account’s new name in the reports, and leaves the chart’s own names alone', async () => {
    const first = await find('KCB first');
    await put(first.id, { name: 'KCB operations' });
    await put((await find('Bank')).id, { name: 'Equity current' });
    const flow = (await o.c.get(`${o.base}/reports/cash-flow`)).body.accounts as { code: string; name: string }[];
    expect(flow.find((a) => a.code === '1011')!.name).toBe('KCB operations');
    expect(flow.find((a) => a.code === '1010')!.name).toBe('Bank, KES current');
    // Another company's 1011 is its own.
    const other = await onboard(kit, 'ann@next.co.ke', 'Next Door Ltd');
    await other.c.post(`${other.base}/money-accounts`, { kind: 'bank', name: 'Stanbic' });
    await put(first.id, { name: 'KCB main' });
    const { rows } = await kit.pg.query(`select name from accounts where company_id = $1 and code = '1011'`, [other.companyId]);
    expect(rows).toEqual([{ name: 'Stanbic' }]);
  });
});

describe('an archived account takes nothing more', () => {
  let shut: Item;
  let receiptId: string;
  const entry = (code: string, who: string, lines = 2) => (q: (sql: string, params?: unknown[]) => Promise<unknown>) => (async () => {
    const id = randomUUID();
    await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by) select $1, $2, max(seq) + 1, '2026-12-08', 'By SQL', 'journal', $4, $3 from journal_entries`, [id, o.companyId, who, id]);
    await q(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, 100, 0)${lines === 2 ? `, ($1, $2, 2, '1010', 0, 100)` : ''}`, [id, o.companyId, code]);
  })();
  const request = (code: string, who: string) => (q: (sql: string, params?: unknown[]) => Promise<unknown>) =>
    q(`insert into journal_requests (company_id, entry_date, memo, lines, total_minor, reason, prepared_by) values ($1, '2026-12-08', 'By SQL', $2::jsonb, 100, 'control_account', $3)`,
      [o.companyId, JSON.stringify([{ account: '1010', credit: 100 }, { account: code, debit: 100 }]), who]);

  beforeAll(async () => {
    shut = await add('bank', 'Absa');
    receiptId = (await paidInto(shut.id, 'ABSA1')).receipt.body.receiptId;
    await journal('1010', shut.ledgerAccount, 116_000);
    expect(await put(shut.id, { archived: true })).toMatchObject({ archived: true });
  });

  it('through the API: a journal, a journal sent for approval, and a payment taken back, each naming the account to bring back', async () => {
    const nothing = async () => (await kit.pg.query(`select (select count(*) from journal_entries where company_id = $1)::int as e, (select count(*) from journal_requests where company_id = $1)::int as r`, [o.companyId])).rows[0];
    const before = await nothing();
    for (const r of [await journal(shut.ledgerAccount, '1010', 5_000), await journal(shut.ledgerAccount, '1010', 90_000_000, acc.c), await o.c.post(`${o.base}/receipts/${receiptId}/reversal`, { reason: 'Recorded by mistake' })]) {
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'ACCOUNT_ARCHIVED', message: expect.stringContaining('Bring back Absa first') });
    }
    expect(await nothing()).toEqual(before);
    // Brought back, the payment can be taken back.
    await put(shut.id, { archived: false });
    expect((await o.c.post(`${o.base}/receipts/${receiptId}/reversal`, { reason: 'Recorded by mistake' })).status).toBeLessThan(300);
    await journal(shut.ledgerAccount, '1010', 116_000);
    expect(await put(shut.id, { archived: true })).toMatchObject({ archived: true });
  });

  it('by SQL as the app role: refused for the owner too, and the same statement stands on an account in use', async () => {
    for (const who of [o.userId, acc.id]) {
      expect(await refusal(() => asApp(kit, o.companyId, who, entry(shut.ledgerAccount, who)))).toMatchObject({ code: 'P0052', message: expect.stringContaining('Absa is archived') });
      expect(await refusal(() => asApp(kit, o.companyId, who, request(shut.ledgerAccount, who)))).toMatchObject({ code: 'P0052' });
    }
    const undo = new Error('undo');
    for (const run of [entry('1011', o.userId), request('1011', o.userId)]) {
      expect(await refusal(() => asApp(kit, o.companyId, o.userId, async (q) => { await run(q); throw undo; }))).toMatchObject({ message: 'undo' });
    }
  });
});

describe('the rules hold in the database, as the app role', () => {
  const archive = (id: string, who = o.userId) => refusal(() => asApp(kit, o.companyId, who, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [id, who])));
  const change = (sql: string, params: unknown[], who = o.userId) => refusal(() => asApp(kit, o.companyId, who, (q) => q(sql, params)));

  it('refuses each reason to stay, for the owner; everyone else is refused outright', async () => {
    const item = async (name: string) => (await find(name)).id;
    expect(await archive(await item('Paystack'))).toMatchObject({ code: 'P0052', message: expect.stringContaining('last_of_kind') });
    // An empty standard account, with another of its kind in use.
    await add('mpesa', 'Second till');
    expect(await archive(await item('M-Pesa'))).toMatchObject({ code: 'P0052', message: expect.stringContaining('standard') });
    const till = await find('Second till');
    expect((await journal(till.ledgerAccount, '1010', 700)).body.status).toBe('posted');
    expect(await archive(till.id)).toMatchObject({ message: expect.stringContaining('not_empty') });
    await journal('1010', till.ledgerAccount, 700);
    const waiting = (await journal(till.ledgerAccount, '1010', 90_000_000, acc.c)).body;
    expect(await archive(till.id)).toMatchObject({ message: expect.stringContaining('journal_waiting') });
    await o.c.post(`${o.base}/journals/requests/${waiting.requestId}/decision`, { approve: false });
    const arrival = randomUUID();
    await kit.pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin) values ($1, $2, $3, 5000, '2026-12-08', 'to_confirm', 'statement')`, [arrival, o.companyId, till.id]);
    expect(await archive(till.id)).toMatchObject({ message: expect.stringContaining('money_waiting') });
    await kit.pg.query(`update arrivals set state = 'set_aside', set_aside_reason = 'test_payment', set_aside_by = $2, set_aside_at = now() where id = $1`, [arrival, o.userId]);
    expect(await archive(till.id, acc.id)).toMatchObject({ code: '42501' });
    // Not by the way of an upsert either.
    const upsert = `insert into money_accounts (id, company_id, kind, name, ledger_account, created_by, updated_by) select id, company_id, kind, name, ledger_account, $2, $2 from money_accounts where id = $1 on conflict (id) do update set archived_at = now(), updated_by = $2`;
    expect(await change(upsert, [await item('M-Pesa'), o.userId])).toMatchObject({ code: 'P0052' });
    // Nothing holds it now. Posting and archiving in one transaction doesn't slip past either.
    expect(await refusal(() => asApp(kit, o.companyId, o.userId, async (q) => {
      await q(`update money_accounts set archived_at = now(), updated_by = $2 where id = $1`, [till.id, o.userId]);
      await q(`insert into journal_requests (company_id, entry_date, memo, lines, total_minor, reason, prepared_by) values ($1, '2026-12-08', 'x', $2::jsonb, 100, 'control_account', $3)`, [o.companyId, JSON.stringify([{ account: till.ledgerAccount, debit: 100 }]), o.userId]);
    }))).toMatchObject({ code: 'P0052' });
    expect(await archive(till.id)).toBeNull();
  });

  it('refuses a name in use, a name of the chart, and a whole number', async () => {
    const till = await find('Second till');
    const rename = (name: string, more = '') => change(`update money_accounts set name = $2, updated_by = $3${more} where id = $1`, [till.id, name, o.userId]);
    expect(await rename('kcb MAIN', ', archived_at = null')).toMatchObject({ code: 'P0052' });
    expect(await rename('Trade receivables')).toMatchObject({ code: 'P0052' });
    for (const name of ['Till 5225331', 'Acc 0123 456 789', 'Acc 0123.456.789']) expect(await rename(name), name).toMatchObject({ code: 'P0052' });
    expect(await change(`update money_accounts set hint_words = array['0123456789012'], updated_by = $2 where id = $1`, [till.id, o.userId])).toMatchObject({ code: 'P0052' });
  });

  it('makes no account already archived, nor on a ledger account that is not for its kind, for the owner either', async () => {
    const insert = (kind: string, code: string, shut: boolean, more = '') => change(
      `insert into money_accounts (company_id, kind, name, ledger_account, archived_at, created_by, updated_by) values ($1, $2, $3, $4, ${shut ? 'now()' : 'null'}, $5, $5)${more}`, [o.companyId, kind, `By SQL ${code}`, code, o.userId]);
    const lines = async () => (await kit.pg.query(`select ledger_account, archived_at from money_accounts where company_id = $1 order by 1`, [o.companyId])).rows;
    const before = await lines();
    // The reviewer's proof: receivables made a money account and shut, and the next invoice refused.
    expect(await insert('bank', '1100', true)).toMatchObject({ code: 'P0052', message: expect.stringContaining('starts in use') });
    await kit.pg.query(`insert into accounts (company_id, code, name, type, statement_line) values ($1, '1019', 'Spare', 'asset', 'Cash and cash equivalents')`, [o.companyId]);
    expect(await insert('bank', '1019', true)).toMatchObject({ code: 'P0052', message: expect.stringContaining('starts in use') });
    expect(await insert('bank', '1019', true, ' on conflict do nothing')).toMatchObject({ code: 'P0052' });
    for (const [kind, code] of [['bank', '1100'], ['bank', '1015'], ['mpesa', '1030'], ['mpesa', '1019'], ['paystack', '1019'], ['wise', '2000']] as const) {
      expect(await insert(kind, code, false), `${kind} ${code}`).toMatchObject({ code: 'P0052', message: expect.stringContaining('not for this kind') });
    }
    expect(await lines()).toEqual(before);
    expect((await paidInto((await find('KCB main')).id, 'AFTER1')).receipt.status).toBe(201);
    // In use and on a code of its kind, the owner's own insert stands.
    expect(await insert('bank', '1019', false)).toBeNull();
  });

  it('lets the owner alone rename a line of the chart, and nobody change the rest of it', async () => {
    const hijack = `update accounts set name = 'HIJACK' where code = '1010'`;
    const employee = await member(kit, o.companyId, 'emp@accounts.co.ke', 'Employee');
    for (const who of [acc.id, hr.id, employee.id]) expect(await change(hijack, [], who)).toMatchObject({ code: '42501' });
    expect(await change(`update accounts set statement_line = 'Other receivables' where code = '1011'`, [])).toMatchObject({ code: '42501' });
    expect(await change(`update accounts set is_active = false where code = '1010'`, [])).toMatchObject({ code: '42501' });
    expect((await kit.pg.query(`select name from accounts where company_id = $1 and code = '1010'`, [o.companyId])).rows).toEqual([{ name: 'Bank, KES current' }]);
  });

  it('keeps the account Paystack pays out to, whichever of 0046 and 0052 came first', async () => {
    const co = await add('bank', 'Co-op');
    const there = (await kit.pg.query(`select 1 from pg_attribute where attrelid = 'payment_settings'::regclass and attname = 'paystack_payout_account' and not attisdropped`)).rows.length > 0;
    // 0046's column, added after 0052 as it would be if it merged later.
    if (!there) await kit.pg.exec(`alter table payment_settings add column paystack_payout_account uuid`);
    await kit.pg.query(`insert into payment_settings (company_id, hook_id, paystack_payout_account) values ($1, 'made-up-hook-for-this-test', $2) on conflict (company_id) do update set paystack_payout_account = $2`, [o.companyId, co.id]);
    expect(await put(co.id, { archived: true })).toMatchObject({ code: 'STILL_IN_USE', message: expect.stringContaining('Paystack pays out to Co-op') });
    expect(await archive(co.id)).toMatchObject({ code: 'P0052', message: expect.stringContaining('payouts') });
    await kit.pg.query(`update payment_settings set paystack_payout_account = null where company_id = $1`, [o.companyId]);
    expect(await put(co.id, { archived: true })).toMatchObject({ archived: true });
  });
});

describe('upgrading a company that breaks today’s rules', () => {
  it('goes through, changes nothing, says how many, and lets the owner put it right', async () => {
    const files = migrations();
    const at = files.findIndex((m) => m.name.startsWith('0052'));
    const pg = new PGlite();
    // As in production: an owner that is no superuser, so forced row-level security applies to it.
    await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                   create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin; alter schema public owner to axyon_owner; set role axyon_owner;`);
    for (const m of files.slice(0, at)) await pg.exec(m.sql);
    await pg.exec(`reset role`);
    const [co, who] = [randomUUID(), randomUUID()];
    await pg.query(`insert into users (id, email, display_name) values ($1, 'old@old.co.ke', 'Old')`, [who]);
    await pg.exec(`
      insert into workspaces (id, name) values ('${co}', 'Old');
      insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${co}', '${co}', 'business', 'active', 'old@old.co.ke');
      insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${co}', '${co}', '${co}', 'Old Ltd', '${who}');
      -- As sign-up leaves every company: its owner is in it. (The owner's say ends with that, since 0065.)
      insert into roles (id, company_id, name, is_system) values ('${co}', '${co}', 'Owner', true);
      insert into memberships (company_id, user_id, role_id) values ('${co}', '${who}', '${co}');`);
    for (const [code, name, shut] of [['1010', 'Bank', true], ['1011', 'KCB', false], ['1012', 'kcb', false], ['1013', 'KCB', true]] as const) {
      await pg.query(`insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, $3, 'asset', 'Cash and cash equivalents')`, [co, code, `Line ${code}`]);
      await pg.query(`insert into money_accounts (company_id, kind, name, ledger_account, archived_at) values ($1, 'bank', $2, $3, $4)`, [co, name, code, shut ? '2026-12-01' : null]);
    }
    const now = async () => (await pg.query(`select ledger_account, name, archived_at is not null as shut from money_accounts order by 1`)).rows;
    const before = await now();
    const said: string[] = [];
    await pg.exec('set role axyon_owner');
    for (const m of files.slice(at)) await pg.exec(m.sql, { onNotice: (n) => { said.push(n.message ?? ''); } });
    await pg.exec('reset role');
    expect(await now()).toEqual(before);
    expect(said.filter((m) => m.startsWith('Axyon 0052'))).toEqual([expect.stringContaining('2 money accounts share a name'), expect.stringContaining('1 archived money accounts')]);
    // One of the two may still change its digits, and be renamed; the standard one comes back.
    const own = (sql: string) => refusal(() => pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [co, who]);
      await tx.query(sql.replaceAll('$me', `'${who}'`));
    }));
    expect(await own(`update money_accounts set last_four = '1234', updated_by = $me where ledger_account = '1012'`)).toBeNull();
    expect(await own(`update money_accounts set name = 'KCB two', updated_by = $me where ledger_account = '1012'`)).toBeNull();
    expect(await own(`update money_accounts set archived_at = null, updated_by = $me where ledger_account = '1010'`)).toBeNull();
    expect(await own(`update money_accounts set archived_at = null, updated_by = $me where ledger_account = '1013'`)).toMatchObject({ code: 'P0052' });
    // Row-level security is forced again on both tables.
    expect((await pg.query(`select relname from pg_class where relname in ('money_accounts', 'journal_lines') and relforcerowsecurity order by 1`)).rows).toHaveLength(2);
    await pg.close();
  });
});
