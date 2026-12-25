import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, line, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// The table guards (migration 0058) against people who hold some grants: what the register's probes,
// made as someone with none (table-guards.test.ts), can't show. Each by SQL as the app's own role.

const TODAY = '2026-12-17';
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
let kit: Kit;
let A: Co;
let accountant: Mem; let billing: Mem; let buyer: Mem; let partner: Mem; let viewer: Mem; let sales: Mem;
let client: string; let supplier: string; let box: string;

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!;
const as = (who: string | null, work: (q: Q) => Promise<unknown>) => refusal(() => asApp(kit, A.companyId, who, work));
const code = async (who: string | null, text: string, params: unknown[] = []) => (await as(who, (q) => q(text, params)))?.code ?? 'let in';
const ok = (r: { status: number; body: unknown }, status = 201) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body as Record<string, never> & { id: string }; };

async function entry(q: Q, who: string, type: string, source: string, lines: [string, number, number][], document: string | null = null) {
  const e = randomUUID();
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by)
           values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7)`, [e, A.companyId, TODAY, type, source, document, who]);
  let n = 0;
  for (const [account, dr, cr] of lines) await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [A.companyId, e, ++n, account, dr, cr]);
  return e;
}
const invoice = async () => ok(await A.c.post(`${A.base}/invoices`, { clientId: client, issueDate: TODAY, lines: [line('Advice', 1_000_000)] }));
const bill = async (who: Mem | Co = buyer) => ok(await who.c.post(`${A.base}/bills`, {
  supplierId: supplier, billDate: TODAY, dueDate: TODAY, reference: `S-${randomBytes(4).toString('hex')}`, etimsNumber: `ET-${randomBytes(4).toString('hex')}`,
  lines: [{ description: 'Paper', net: 100_000, vat: 'exempt', account: '6100' }],
}));

beforeAll(async () => {
  kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`), {}, { ordinaryOwner: true });
  A = await onboard(kit, 'ian@tables.example', 'Tables Ltd');
  accountant = await member(kit, A.companyId, 'books@tables.example', 'Accountant');
  billing = await member(kit, A.companyId, 'billing@tables.example', 'Billing');
  buyer = await member(kit, A.companyId, 'buyer@tables.example', 'Purchases');
  partner = await member(kit, A.companyId, 'partner@tables.example', 'Owner');
  viewer = await member(kit, A.companyId, 'viewer@tables.example', 'Viewer');
  sales = await member(kit, A.companyId, 'sales@tables.example', 'Sales');
  client = ok(await A.c.post(`${A.base}/clients`, { name: 'Mto Water', kraPin: 'P051234567B' })).id;
  supplier = ok(await A.c.post(`${A.base}/suppliers`, { name: 'Karatasi Ltd', kraPin: 'P051234567C' })).id;
  box = ok(await A.c.post(`${A.base}/petty-cash/boxes`, { name: 'Office', custodianId: accountant.id, float: 5_000_000 })).id;
}, 120_000);
afterAll(async () => { await kit?.close(); });

describe('the chart of accounts', () => {
  it('is nobody’s to change but the owner’s, who adds and renames only what holds money', async () => {
    const add = `insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, 'Mine', $3, $4)`;
    for (const who of [accountant.id, partner.id, viewer.id]) {
      expect(await code(who, add, [A.companyId, '1201', 'asset', 'Inventories'])).toBe('42501');
      expect(await code(who, `update accounts set name = 'Nothing owed' where code = '2150'`)).toBe('42501');
    }
    for (const set of [`type = 'expense'`, `is_active = false`, `statement_line = 'x'`]) expect(await code(A.userId, `update accounts set ${set} where code = '2150'`)).toBe('42501');
    expect(await code(A.userId, `update accounts set name = 'Nothing owed' where code = '2150'`)).toBe('42501');
    expect(await code(A.userId, add, [A.companyId, '1201', 'asset', 'Inventories'])).toBe('42501');
    // Settings › Money accounts, and renaming the line of an account that holds money.
    ok(await A.c.post(`${A.base}/money-accounts`, { kind: 'bank', name: 'Second bank' }));
    expect(await code(A.userId, `update accounts set name = 'Main bank' where code = '1010'`)).toBe('let in');
    expect(await code(partner.id, `update accounts set name = 'Main bank' where code = '1010'`)).toBe('42501');
  });
  it('is not written by the joining role either, once the company is there; nor is anything else of its', async () => {
    const joining = async (text: string, params: unknown[]) => (await refusal(() => kit.pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_provisioner`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true)`, [A.companyId]);
      await tx.query(text, params);
    })))?.code ?? 'let in';
    const role = (await one<{ id: string }>(`select id from roles where company_id = $1 and name = 'Viewer'`, [A.companyId])).id;
    expect(await joining(`insert into accounts (company_id, code, name, type, statement_line) values ($1, '1299', 'x', 'asset', 'Cash and cash equivalents')`, [A.companyId])).toBe('42501');
    expect(await joining(`insert into money_accounts (company_id, kind, name, ledger_account) values ($1, 'bank', 'x', '1010')`, [A.companyId])).toBe('42501');
    expect(await joining(`insert into roles (company_id, name, is_system) values ($1, 'x', true)`, [A.companyId])).toBe('42501');
    expect(await joining(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'users', 'admin')`, [A.companyId, role])).toBe('42501');
    expect(await joining(`insert into memberships (company_id, user_id, role_id) values ($1, $2, $3)`, [A.companyId, randomUUID(), role])).toBe('42501');
    expect(await joining(`insert into audit_log (company_id, actor_id, action, target_type, target_id) values ($1, $2, 'invoice.deleted', 'x', 'x')`, [A.companyId, A.userId])).toBe('42501');
  });
  it('hidden fields are nobody’s to write until something builds them', async () => {
    expect((await as(A.userId, (q) => q(`insert into masked_fields (company_id, role_id, field) select company_id, id, 'x' from roles limit 1`)))?.message).toMatch(/permission denied/);
  });
});

describe('payroll liabilities, stock and goods received not invoiced (review of pull request 77, M1)', () => {
  it('are not reached by an invoice, a credit note, a bill or a claim', async () => {
    const inv = (cr: string) => as(billing.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, billing.id, 'invoice', id, [['1100', 200_000_000, 0], [cr, 0, 200_000_000]]);
      await q(`insert into invoices (id, company_id, number, issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
               values ($1, $2, $3, $4, $4, 'Mto', '[]', 200000000, 0, 200000000, $5, $6)`, [id, A.companyId, `INV-2026-9${randomBytes(3).toString('hex')}`, TODAY, e, billing.id]);
    });
    for (const cr of ['1200', '2150']) expect((await inv(cr))?.message, cr).toMatch(/an invoice entry records an invoice/);
    expect(await inv('4010')).toBeNull();

    const real = await invoice();
    const note = (dr: string) => as(accountant.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, accountant.id, 'credit_note', id, [[dr, 100_000, 0], ['1100', 0, 100_000]], real.id);
      await q(`insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
               values ($1, $2, $3, $4, $5, '{}', '{}', 'By hand', '[]', 100000, 0, 100000, $6, $7)`, [id, A.companyId, `CN-2026-9${randomBytes(3).toString('hex')}`, TODAY, real.id, e, accountant.id]);
    });
    expect((await note('2150'))?.message).toMatch(/a credit note entry records a credit note/);
    expect(await note('4010')).toBeNull();

    const made = await bill();
    const cols = (await kit.pg.query<{ c: string }>(`select string_agg(quote_ident(column_name), ', ') as c from information_schema.columns where table_name = 'bills' and column_name not in ('id', 'number', 'journal_entry_id', 'supplier_reference', 'etims_invoice_number', 'created_at', 'net_minor', 'vat_minor', 'gross_minor', 'wht_minor')`)).rows[0]!.c;
    const forgedBill = (dr: string) => as(buyer.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, buyer.id, 'bill', id, [[dr, 300_000_000, 0], ['2000', 0, 300_000_000]]);
      await q(`insert into bills (id, number, journal_entry_id, supplier_reference, etims_invoice_number, net_minor, vat_minor, gross_minor, wht_minor, ${cols})
               select $1, $2, $3, $2, $2, 300000000, 0, 300000000, 0, ${cols} from bills where id = $4`, [id, `BILL-2026-9${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`, e, made.id]);
    });
    for (const dr of ['2150', '1200', '2005', '2120']) expect((await forgedBill(dr))?.message, dr).toMatch(/a bill entry records a bill/);
    expect(await forgedBill('6100')).toBeNull();

    const claim = ok(await sales.c.post(`${A.base}/claims`, { title: 'Taxi', lines: [{ date: TODAY, description: 'Taxi', account: '6400', amount: 150_000 }] }));
    ok(await accountant.c.post(`${A.base}/claims/${claim.id}/decision`, { approve: true }), 200);
    const pay = (dr: string) => as(accountant.id, async (q) => {
      const e = await entry(q, accountant.id, 'expense_claim', claim.id, [[dr, 150_000, 0], ['1010', 0, 150_000]]);
      await q(`update expense_claims set status = 'paid', paid_by = $2, paid_at = now(), payment_date = $3, channel = 'bank', journal_entry_id = $4 where id = $1`, [claim.id, accountant.id, TODAY, e]);
    });
    expect((await pay('2150'))?.message).toMatch(/a claim entry records an approved claim/);
    ok(await accountant.c.post(`${A.base}/claims/${claim.id}/payment`, { date: TODAY, channel: 'bank' }));
  });

  it('an inventory account beside 1200 needs a second person too, in the API and by SQL', async () => {
    // Added by Axyon itself: no route adds one today.
    await kit.pg.query(`insert into accounts (company_id, code, name, type, statement_line) values ($1, '1201', 'Stock, Mombasa', 'asset', 'Inventories')`, [A.companyId]);
    const j = await accountant.c.post(`${A.base}/journals`, { date: TODAY, memo: 'Tidy', lines: [{ account: '6100', debit: 1_000 }, { account: '1201', credit: 1_000 }] });
    expect(j.body, JSON.stringify(j.body)).toMatchObject({ status: 'pending', reason: 'control_account' });
    expect((await as(accountant.id, (q) => entry(q, accountant.id, 'journal', randomUUID(), [['6100', 1_000, 0], ['1201', 0, 1_000]])))?.code).toBe('42501');
    expect((await A.c.post(`${A.base}/journals`, { date: TODAY, memo: 'Tidy', lines: [{ account: '6100', debit: 1_000 }, { account: '1201', credit: 1_000 }] })).body.status).toBe('posted');
  });
});

describe('a document and the entry that records it', () => {
  it('a bill is paid with its own payment, posted now, by someone who may pay bills', async () => {
    const b = await bill();
    const pay = `insert into bill_payments (id, company_id, bill_id, payment_date, channel, reference, amount_minor, wht_minor, journal_entry_id, created_by)
                 values (gen_random_uuid(), $1, $2, $3, 'bank', 'X-1', 100000, 0, (select id from journal_entries order by seq limit 1), $4)`;
    // An entry that was there already; and someone who may not pay, in their own name.
    expect(await code(partner.id, pay, [A.companyId, b.id, TODAY, partner.id])).toBe('23514');
    expect(await code(accountant.id, pay, [A.companyId, b.id, TODAY, accountant.id])).toBe('42501');
    expect(await code(viewer.id, pay, [A.companyId, b.id, TODAY, viewer.id])).toBe('42501');
    for (const who of [viewer.id, buyer.id, accountant.id, partner.id]) expect(await code(who, `update bills set status = 'paid' where id = $1`, [b.id])).toBe('42501');
    ok(await partner.c.post(`${A.base}/bills/${b.id}/payment`, { date: TODAY, channel: 'bank', reference: 'FT-1' }));
    expect(await code(partner.id, `update bills set status = 'unpaid' where id = $1`, [b.id])).toBe('42501');
  });
  it('an invoice is paid, part paid or credited only as its payments and credit notes say', async () => {
    const i = await invoice();
    const set = (what: string) => `update invoices set ${what} where id = '${i.id}'`;
    for (const status of ['paid', 'part_paid', 'credited', 'void']) expect(await code(accountant.id, set(`status = '${status}'`)), status).toBe('23514');
    expect(await code(billing.id, set(`status = 'paid'`))).toBe(await one<{ n: number }>(`select count(*)::int as n from role_permissions p join roles r on r.id = p.role_id where r.name = 'Billing' and p.module = 'payments' and p.action = 'create'`).then((r) => (r.n ? '23514' : '42501')));
    expect(await code(viewer.id, set(`status = 'paid'`))).toBe('42501');
    expect(await code(accountant.id, set('credited_minor = 100'))).toBe('23514');
    expect(await code(null, set(`status = 'paid'`))).toBe('23514');
    expect(await code(accountant.id, `insert into invoices (id, company_id, number, issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
      select gen_random_uuid(), company_id, 'INV-2026-9999', issue_date, due_date, client, lines, net_minor, vat_minor, gross_minor, journal_entry_id, $1 from invoices where id = $2`, [accountant.id, i.id])).toBe('23514');
  });
  it('a client’s credit is the money that arrived; petty cash moves by what its entry moves', async () => {
    const credit = `insert into client_credits (company_id, client_id, channel, reference, amount_minor, journal_entry_id, arrival_id) values ($1, $2, 'bank', 'FAKE', 900000, $3, $4)`;
    const i = await invoice();
    ok(await accountant.c.post(`${A.base}/invoices/${i.id}/receipts`, { date: TODAY, channel: 'bank', amount: 100_000, reference: 'FT-CREDIT-1', requestKey: randomUUID() }));
    const r = await one<{ e: string; a: string }>(`select journal_entry_id as e, arrival_id as a from receipts where invoice_id = $1`, [i.id]);
    expect(await code(accountant.id, credit, [A.companyId, client, r.e, r.a])).toBe('23514');
    // With no person, only money a provider confirmed is held as credit (0053).
    expect(await code(null, credit, [A.companyId, client, r.e, r.a])).toBe('42501');
    expect(await code(viewer.id, credit, [A.companyId, client, r.e, r.a])).toBe('42501');

    const top = ok(await accountant.c.post(`${A.base}/petty-cash/boxes/${box}/top-ups`, { date: TODAY, channel: 'bank', amount: 2_000_000 }));
    expect(top).toBeTruthy();
    const move = `insert into petty_cash_movements (company_id, box_id, movement_date, kind, amount_minor, source_id, journal_entry_id, memo) values ($1, $2, $3, 'topup', $4, $5, $6, 'x')`;
    const t = await one<{ id: string; e: string }>(`select id, journal_entry_id as e from petty_cash_topups limit 1`);
    expect(await code(accountant.id, move, [A.companyId, box, TODAY, 2_000_000, t.id, t.e])).toBe('23514');
    expect((await as(accountant.id, async (q) => {
      const id = randomUUID();
      const e = await entry(q, accountant.id, 'transfer', id, [['1030', 100, 0], ['1010', 0, 100]]);
      await q(`insert into petty_cash_topups (id, company_id, box_id, topup_date, channel, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, $4, 'bank', 100, $5, $6)`, [id, A.companyId, box, TODAY, e, accountant.id]);
      await q(move, [A.companyId, box, TODAY, 90_000, id, e]);
    }))?.code).toBe('23514');
  });
});

describe('evidence', () => {
  it('the audit log is written in one’s own name, now; and with no person, in nobody’s', async () => {
    const say = (actor: string | null, action = 'invoice.deleted', at = 'now()') => [`insert into audit_log (company_id, actor_id, action, target_type, target_id, at) values ($1, $2, $3, 'x', 'x', ${at})`, [A.companyId, actor, action]] as const;
    expect(await code(viewer.id, ...say(A.userId))).toBe('42501');
    expect(await code(null, ...say(A.userId))).toBe('42501');
    expect(await code(partner.id, ...say(partner.id, 'roles.reviewed'))).toBe('42501');
    expect(await code(viewer.id, ...say(null, 'test.line', `'2020-01-01'`))).toBe('let in');
    expect(await one(`select actor_id, at > now() - interval '1 hour' as now from audit_log where action = 'test.line'`)).toEqual({ actor_id: viewer.id, now: true });
  });
  it('timelines and news: by who may do what they tell of, never “the client opened it”', async () => {
    const i = await invoice();
    const add = (kind: string, actor: string | null) => [`insert into document_events (company_id, doc_type, doc_id, kind, actor_id) values ($1, 'invoice', $2, $3, $4)`, [A.companyId, i.id, kind, actor]] as const;
    for (const who of [A.userId, billing.id]) expect(await code(who, ...add('viewed', who))).toBe('42501');
    expect(await code(viewer.id, ...add('shared', viewer.id))).toBe('42501');
    expect(await code(billing.id, ...add('shared', A.userId))).toBe('42501');
    expect(await code(null, ...add('shared', null))).toBe('42501');
    expect(await code(A.userId, `update document_events set at = now()`)).toBe('42501');
    expect(await code(viewer.id, `insert into activity_events (company_id, type, subject_type, subject_id) values ($1, 'payment.received', 'receipt', 'x')`, [A.companyId])).toBe('42501');
  });
  it('news is about something this company has, of the kind it tells of (review of pull request 81, L1)', async () => {
    const i = await invoice();
    const tell = (type: string, subject: string, about: string) => code(billing.id, `insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1, $2, $3, $4, '{"gross": 1}')`, [A.companyId, type, subject, about]);
    expect(await tell('invoice.issued', 'invoice', randomUUID())).toBe('23514');
    expect(await tell('invoice.issued', 'invoice', 'INV-1')).toBe('23514');
    expect(await tell('invoice.issued', 'receipt', i.id)).toBe('23514');
    expect(await tell('invoice.issued', 'invoice', i.id)).toBe('let in');
  });
  it('a session is never made somebody else’s, not even by the role that signs people in', async () => {
    const signing = (sql: string) => refusal(() => kit.pg.transaction(async (tx) => { await tx.query('set local role axyon_auth'); await tx.query(sql, [A.userId]); }));
    expect((await signing('update sessions set user_id = $1'))?.message).toMatch(/permission denied/);
    expect((await signing(`update sessions set mfa_passed = true, expires_at = now() + interval '9 years' where user_id = $1`))?.message).toMatch(/permission denied/);
    expect(await signing('update sessions set last_seen_at = now() where user_id = $1')).toBeNull();
  });
  it('a month and an account are signed off in one’s own name, and stay once the books are locked', async () => {
    const tick = `insert into month_end_steps (company_id, month, step, state, done_by) values ($1, $2, 'vat', 'done', $3)`;
    expect(await code(accountant.id, tick, [A.companyId, '2026-10-01', A.userId])).toBe('42501');
    expect(await code(viewer.id, tick, [A.companyId, '2026-10-01', viewer.id])).toBe('42501');
    ok(await accountant.c.req('PUT', `${A.base}/month-end/2026-10/steps/vat`, { state: 'done' }), 200);
    ok(await accountant.c.post(`${A.base}/reports/reviews`, { periodEnd: '2026-10-31', code: '1010', reviewed: true }), 200);
    ok(await A.c.post(`${A.base}/books/lock`, { through: '2026-10-31' }), 200);
    for (const who of [accountant.id, A.userId]) {
      expect(await code(who, `delete from month_end_steps where step = 'vat'`)).toBe('42501');
      expect(await code(who, `delete from account_reviews where account_code = '1010'`)).toBe('42501');
      expect(await code(who, tick, [A.companyId, '2026-09-01', who])).toBe('42501');
    }
  });
});

describe('links, details, the pipeline and what waits', () => {
  it('a client link: by who sends documents, in their name, for one of ours, 180 days at most, switched off once', async () => {
    const i = await invoice();
    const make = (by: string, doc = i.id, days = 180) => [`insert into document_links (company_id, doc_type, doc_id, token_hash, token_sealed, created_by, expires_at) values ($1, 'invoice', $2, $3, 'x', $4, now() + make_interval(days => $5))`,
      [A.companyId, doc, randomBytes(32), by, days]] as const;
    expect(await code(viewer.id, ...make(viewer.id))).toBe('42501');
    expect(await code(billing.id, ...make(A.userId))).toBe('42501');
    expect(await code(billing.id, ...make(billing.id, randomUUID()))).toBe('42501');
    expect(await code(billing.id, ...make(billing.id, i.id, 400))).toBe('42501');
    ok(await billing.c.post(`${A.base}/documents/invoice/${i.id}/link`), 200);
    expect(await code(viewer.id, `update document_links set revoked_at = now() where doc_id = $1`, [i.id])).toBe('42501');
    ok(await A.c.req('DELETE', `${A.base}/documents/invoice/${i.id}/link`), 200);
    expect(await code(A.userId, `update document_links set revoked_at = null where doc_id = $1`, [i.id])).toBe('42501');
  });
  it('the company’s details need settings:edit; brand and payment details stay as they were', async () => {
    for (const who of [viewer.id, billing.id]) expect(await code(who, `update companies set kra_pin = 'P059999999Z'`)).toBe('42501');
    expect(await code(partner.id, `update companies set payment_instructions = 'Pay me'`)).toBe('42501');
  });
  it('whoever opens the pipeline first gets the six stages, and may add nothing of their own', async () => {
    const add = `insert into crm_stages (company_id, name, position, probability, outcome) values ($1, $2, $3, $4, 'open')`;
    for (const who of [viewer.id, sales.id]) expect(await code(who, add, [A.companyId, 'Mine', 1, 10])).toBe('42501');
    const seen = await sales.c.get(`${A.base}/crm/stages`);
    expect(seen.status).toBe(200);
    expect((await one<{ n: number }>(`select count(*)::int as n from crm_stages where company_id = $1`, [A.companyId])).n).toBe(6);
    expect(await code(sales.id, add, [A.companyId, 'New', 1, 10])).toBe('42501');
    expect(await code(sales.id, `update crm_stages set probability = 99 where name = 'New'`)).toBe('42501');
  });
  it('an online payment never begins as paid, and never becomes so without the money', async () => {
    const i = await invoice();
    const start = (status: string) => [`insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status) values ($1, $2, 'paystack', $3, 100, $4)`, [A.companyId, i.id, `AXP-${randomBytes(6).toString('hex')}`, status]] as const;
    // The payouts' guard (0046) answers first with no person set, in its own code.
    for (const [who, says] of [[null, '23514'], [accountant.id, '42501'], [viewer.id, '42501']] as const) expect(await code(who, ...start('succeeded'))).toBe(says);
    expect(await code(viewer.id, ...start('created'))).toBe('42501');
    expect(await code(null, ...start('created'))).toBe('let in');
    for (const who of [null, accountant.id]) expect(await code(who, `update payment_attempts set status = 'succeeded' where invoice_id = $1`, [i.id])).toMatch(/42501|23514/); // 0046's guard asks for Paystack's figures first
    expect(await code(accountant.id, `insert into payment_events (company_id, provider, event_key, body) values ($1, 'paystack', 'x', '{}')`, [A.companyId])).toBe('42501');
  });
  it('a line of a bank statement goes only with its statement, by who may withdraw one', async () => {
    const bank = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [A.companyId])).id;
    const [profile, imported] = [randomUUID(), randomUUID()];
    await kit.pg.exec(`set session_replication_role = replica`);
    await kit.pg.query(`insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count, first_date, last_date, status, imported_by)
                        values ($1, $2, $3, $4, 'a.csv', 10, $5, $5, 1, 1, 1, 0, 0, $6, $6, 'live', $7)`, [imported, A.companyId, bank, profile, 'a'.repeat(64), TODAY, accountant.id]);
    await kit.pg.query(`insert into statement_lines (company_id, money_account_id, import_id, position, row_no, line_date, amount_minor, description, fingerprint, occurrence) values ($1, $2, $3, 1, 1, $4, 100, 'x', repeat('a', 64), 1)`, [A.companyId, bank, imported, TODAY]);
    await kit.pg.exec(`set session_replication_role = origin`);
    // Someone who sees every line and may import, and may not withdraw; and work with no person set.
    const role = randomUUID();
    await kit.pg.query(`insert into roles (id, company_id, name) values ($1, $2, 'Importer')`, [role, A.companyId]);
    for (const [m, a] of [['statements', 'view'], ['banking', 'create']]) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, $3, $4)`, [A.companyId, role, m, a]);
    const importer = await member(kit, A.companyId, 'importer@guards.co.ke', 'Importer');
    for (const who of [null, importer.id]) expect(await code(who, `update statement_lines set state = 'withdrawn'`)).toBe('42501');
    // For whoever may, never without its statement (0044a).
    expect(await code(accountant.id, `update statement_lines set state = 'withdrawn'`)).toBe('P0036');
    expect(await code(accountant.id, `update statement_imports set status = 'withdrawn', withdrawn_reason = 'Wrong account' where id = $1`, [imported])).toBe('let in');
  });
  it('a quote is answered and invoiced once, by who may', async () => {
    const quote = ok(await billing.c.post(`${A.base}/quotes`, { clientId: client, issueDate: TODAY, lines: [line('Audit', 500_000)] }));
    const set = (what: string) => `update quotes set ${what} where id = '${quote.id}'`;
    expect(await code(viewer.id, set(`status = 'accepted', responded_via = 'staff'`))).toBe('42501');
    expect(await code(A.userId, set(`status = 'accepted', responded_via = 'client'`))).toBe('42501');
    const i = await invoice();
    expect(await code(A.userId, set(`status = 'converted', invoice_id = '${i.id}'`))).toBe('42501');
  });
  it('numbers are taken one at a time', async () => {
    expect(await code(viewer.id, `insert into expense_claim_counters (company_id, year, last) values ($1, 2027, 40)`, [A.companyId])).toBe('42501');
    expect(await code(viewer.id, `update expense_claim_counters set last = last + 5`)).toBe('42501');
    expect(await code(viewer.id, `insert into etims_item_seq (company_id, last_no) values ($1, 1)`, [A.companyId])).toBe('42501');
  });
});
