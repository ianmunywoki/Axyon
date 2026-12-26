import { randomUUID } from 'node:crypto';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lookOverAccount } from '../src/services/statement-links.js';
import { asApp, makeKit, refusal, type Client, type Kit, type member } from './gate2-kit.js';
import { company, customRole, held, invoice, lineOn, team, type Co } from './inbox-kit.js';

// What Axyon links by itself (0069): the bank's own reference and a Paystack payout, each with one condition
// broken at a time; the same asked of the database by SQL; what a person's undo stops; and what is kept of
// the lines it leaves. The levels are the engine's own tests' (packages/ledger).

type Mem = Awaited<ReturnType<typeof member>>;
type Acct = { id: string; ledger: string };
let kit: Kit;
let co: Co;
let acc: Mem;
let reader: Mem;
let supplier: string;
const D = '2026-12-05';
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
/** Written past the triggers: what other parts make, where only its rows matter here. */
async function plainly(run: () => Promise<unknown>) {
  await kit.pg.exec('set session_replication_role = replica');
  try { await run(); } finally { await kit.pg.exec('set session_replication_role = origin'); }
}
let n = 0;
/** A money account of its own for each test. */
const account = (kind: 'bank' | 'mpesa' = 'bank') => one<Acct>(
  `with a as (insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, 'Test account', 'asset', 'Cash and cash equivalents') returning code)
   insert into money_accounts (company_id, kind, name, ledger_account) select $1, $4, $3, code from a returning id, ledger_account as ledger`, [co.companyId, String(8800 + ++n), `Links ${n}`, kind]);
async function entry(ledger: string, amount: number, on = D, type = 'journal', reversalOf: string | null = null): Promise<string> {
  const id = randomUUID();
  await kit.pg.transaction(async (tx) => {
    await tx.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, prepared_by, reversal_of) select $1::uuid, $2, coalesce(max(seq), 0) + 1, $3, 'By hand', $5, $1::uuid::text, $4, $6 from journal_entries where company_id = $2`, [id, co.companyId, on, co.userId, type, reversalOf]);
    await tx.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, 1, $3, $4, $5), ($1, $2, 2, '3000', $5, $4)`, [co.companyId, id, ledger, Math.max(0, amount), Math.max(0, -amount)]);
  });
  return id;
}
/** A bill paid from this account with this reference. */
async function paid(ledger: string, amount: number, reference: string, on = D, channel = 'bank'): Promise<string> {
  const bill = await co.c.post(`${co.base}/bills`, { supplierId: supplier, billDate: '2026-11-01', supplierReference: `B-${randomUUID().slice(0, 8)}`, lines: [{ description: 'Paper', net: amount, vat: 'exempt', account: '6130' }] });
  expect(bill.status, JSON.stringify(bill.body)).toBe(201);
  const e = await entry(ledger, -amount, on, 'bill_payment');
  await plainly(async () => {
    const { id } = await one<{ id: string }>(`insert into bill_payments (company_id, bill_id, payment_date, channel, reference, amount_minor, journal_entry_id, created_by) values ($1, $2, $3, $8, $4, $5, $6, $7) returning id`, [co.companyId, bill.body.id, on, reference, amount, e, co.userId, channel]);
    await kit.pg.query(`update journal_entries set source_id = $2 where id = $1`, [e, id]);
  });
  return e;
}
/** A Paystack payout into this account: booked with its entry, unless said otherwise. */
async function payout(a: Acct, net: number, o: { on?: string; state?: 'booked' | 'pending' } = {}): Promise<string | null> {
  const e = o.state === 'pending' ? null : await entry(a.ledger, net, o.on ?? D, 'settlement');
  await plainly(() => kit.pg.query(`insert into provider_settlements (company_id, origin, provider_id, state, settled_on, entry_date, gross_minor, fees_minor, deductions_minor, net_minor, payout_account_id, journal_entry_id, booked_at) values ($1, 'provider', $2, $3, $4, $5, $6, 1000, 0, $7, $8, $9, $10)`,
    [co.companyId, `ST${++n}x${randomUUID().slice(0, 6)}`, o.state ?? 'booked', o.on ?? D, e ? o.on ?? D : null, net + 1000, net, a.id, e, e ? '2026-12-06T08:00:00Z' : null]));
  return e;
}
const line = async (acct: string, amount: number, on = D, o: Parameters<typeof lineOn>[5] = {}) => (await lineOn(kit, co.companyId, acct, amount, on, { bankId: null, ...o })).line;
const look = (acct: string) => lookOverAccount(kit.deps, co.companyId, acct);
const matchOf = async (l: string) => (await all<{ id: string; door: string; by: string | null; arrival: string | null; entry: string | null }>(
  `select h.id, h.door, h.made_by as by, m.arrival_id as arrival, m.journal_entry_id as entry from statement_match_lines x join statement_matches h on h.id = x.match_id join statement_match_moves m on m.match_id = h.id where x.statement_line_id = $1 and x.live`, [l]))[0];
const proven = (l: string, way: 'reference' | 'payout') => all(`select * from statement_link_proven($1, $2)`, [l, way]);
const view = async (acct: string, c: Client = co.c) => (await c.get(`${co.base}/money-accounts/${acct}/matching`)).body;

beforeAll(async () => {
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
  co = await company(kit, 'ian@links.co.ke', 'Links Ltd');
  await customRole(kit, co.companyId, 'Reads statements', ['statements:view']);
  const join = team(kit, co, 'links.co.ke');
  [acc, reader] = [await join('Accountant'), await join('Reads statements')];
  supplier = (await co.c.post(`${co.base}/suppliers`, { name: 'Siri Traders', kraPin: 'P051112225K', defaultAccount: '6130' })).body.id;
}, 120_000);
afterAll(async () => { await kit?.close(); });
beforeEach(() => { kit.clock.ms += 61_000; });

describe('by the bank’s own reference', () => {
  it('links a bill payment, with nobody behind it, posting nothing, and says so once in the audit log', async () => {
    const a = await account();
    const e = await paid(a.ledger, 45_000, 'FT 2612-0501');
    const l = await line(a.id, -45_000, '2026-12-07', { bankId: 'FT26120501', description: 'EFT SIRI TRADERS', payer: 'SIRI' });
    const before = await one(`select count(*)::int as n from journal_entries`);
    expect(await look(a.id)).toEqual({ linked: 1, made: 0 });
    expect(await matchOf(l)).toMatchObject({ door: 'reference', by: null, entry: e });
    expect(await one(`select count(*)::int as n from journal_entries`)).toEqual(before);
    expect(await look(a.id)).toEqual({ linked: 0, made: 0 });
    expect(await all(`select actor_id, detail from audit_log where action = 'statement.linked' and target_id = $1`, [a.id])).toEqual([{ actor_id: null, detail: { byReference: 1, byPayout: 0 } }]);
    // The page says whose it is beside the bank's words, so that a wrong one is seen.
    expect(await view(a.id)).toMatchObject({ linkedCount: 1, matchCount: 0, matches: [], linked: [{ lines: [{ description: 'EFT SIRI TRADERS', payer: 'SIRI' }], moves: [{ what: 'A bill payment', detail: expect.stringContaining('Siri Traders') }] }] });
    expect(JSON.stringify((await view(a.id, reader.c)).linked)).not.toContain('Siri Traders');
  });

  it('links an M-Pesa payment that still waits for a person, and makes no second one', async () => {
    const inv = await invoice(co, 100_000);
    const h = await held(kit, co, inv.id, { said: 23_400, code: 'SKLINKS001', paidOn: D });
    const mpesa = (await one<{ id: string }>(`select money_account_id as id from arrivals where id = $1`, [h.arrival])).id;
    const l = await line(mpesa, 23_400, D, { bankId: 'SKLINKS001' });
    expect(await look(mpesa)).toEqual({ linked: 1, made: 0 });
    expect(await matchOf(l)).toMatchObject({ door: 'reference', arrival: h.arrival });
    expect(await one(`select kind, rank from arrival_evidence where arrival_id = $1 and statement_line_id = $2`, [h.arrival, l])).toEqual({ kind: 'statement', rank: 2 });
    expect(await one(`select count(*)::int as n from arrivals where amount_minor = 23400`)).toEqual({ n: 1 });
  });

  it.each<[string, (a: Acct) => Promise<string>]>([
    ['the amount is a cent out', async (a) => { await paid(a.ledger, 10_001, 'FTNEAR0001'); return line(a.id, -10_000, D, { bankId: 'FTNEAR0001' }); }],
    ['it goes the other way', async (a) => { await paid(a.ledger, 10_100, 'FTNEAR0002'); return line(a.id, 10_100, D, { bankId: 'FTNEAR0002' }); }],
    ['it is only in the bank’s words', async (a) => { await paid(a.ledger, 10_200, 'FTNEAR0003'); return line(a.id, -10_200, D, { description: 'EFT FTNEAR0003' }); }],
    ['it is only where the payer types', async (a) => { await paid(a.ledger, 10_300, 'FTNEAR0004'); return line(a.id, -10_300, D, { payer: 'FTNEAR0004' }); }],
    ['the bank wrote it with other words', async (a) => { await paid(a.ledger, 10_400, 'FTNEAR0005'); return line(a.id, -10_400, D, { bankId: 'PAY FTNEAR0005' }); }],
    ['it has no digit in it', async (a) => { await paid(a.ledger, 10_500, 'RENTDECEMBER'); return line(a.id, -10_500, D, { reference: 'RENTDECEMBER' }); }],
    ['it is a phone number', async (a) => { await paid(a.ledger, 10_600, '0712345678'); return line(a.id, -10_600, D, { reference: '0712345678' }); }],
    ['two payments hold it', async (a) => { await paid(a.ledger, 10_700, 'FTNEAR0006'); await paid(a.ledger, 10_700, 'FTNEAR0006', D, 'mpesa'); return line(a.id, -10_700, D, { bankId: 'FTNEAR0006' }); }],
    ['a payment of another amount holds it too', async (a) => { await paid(a.ledger, 10_750, 'FTNEAR0016'); await paid(a.ledger, 990, 'FTNEAR0016', D, 'mpesa'); return line(a.id, -10_750, D, { bankId: 'FTNEAR0016' }); }],
    ['two lines carry it', async (a) => { await paid(a.ledger, 10_800, 'FTNEAR0007'); await line(a.id, -10_800, D, { reference: 'FTNEAR0007' }); return line(a.id, -10_800, D, { bankId: 'FTNEAR0007' }); }],
    ['the bank could be using it again, over three days apart', async (a) => { await paid(a.ledger, 10_900, 'FTNEAR0008', '2026-12-01'); return line(a.id, -10_900, D, { bankId: 'FTNEAR0008' }); }],
    ['its payment was reversed', async (a) => { await entry(a.ledger, 11_000, D, 'reversal', await paid(a.ledger, 11_000, 'FTNEAR0009')); return line(a.id, -11_000, D, { bankId: 'FTNEAR0009' }); }],
    ['its payment is on another account', async (a) => { await paid((await account()).ledger, 11_100, 'FTNEAR0010'); return line(a.id, -11_100, D, { bankId: 'FTNEAR0010' }); }],
  ])('links nothing when %s, and the database proves nothing either', async (why, make) => {
    const a = await account();
    const l = await make(a);
    expect((await look(a.id)).linked, why).toBe(0);
    expect(await proven(l, 'reference'), why).toEqual([]);
  });

  it('links nothing across the end of a locked month, where a person says why', async () => {
    const a = await account();
    await paid(a.ledger, 11_200, 'FTNEAR0011', '2026-11-30');
    const l = await line(a.id, -11_200, '2026-12-01', { bankId: 'FTNEAR0011' });
    expect(await proven(l, 'reference')).toHaveLength(1);
    await plainly(() => kit.pg.query(`insert into period_locks (company_id, locked_through, locked_by) values ($1, '2026-11-30', $2)`, [co.companyId, co.userId]));
    const [linked, proves] = [(await look(a.id)).linked, await proven(l, 'reference')];
    await plainly(() => kit.pg.query(`delete from period_locks where company_id = $1`, [co.companyId]));
    expect([linked, proves]).toEqual([0, []]);
  });

  it('never takes an invoice’s number for proof', async () => {
    const inv = await invoice(co, 100_000);
    const main = (await one<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank' order by created_at limit 1`, [co.companyId])).id;
    const code = inv.number.replace(/[^A-Za-z0-9]/g, '');
    expect((await co.c.post(`${co.base}/invoices/${inv.id}/receipts`, { date: D, channel: 'bank', amount: 41_000, reference: code, requestKey: randomUUID() })).status).toBe(201);
    const l = await line(main, 41_000, D, { reference: code });
    expect((await look(main)).linked).toBe(0);
    expect(await proven(l, 'reference')).toEqual([]);
  });
});

describe('by a Paystack payout', () => {
  it('links the payout’s own entry, and offers nothing else for the money', async () => {
    const a = await account();
    const e = await payout(a, 812_300);
    const l = await line(a.id, 812_300, '2026-12-08', { description: 'PAYSTACK' });
    expect(await look(a.id)).toEqual({ linked: 1, made: 0 });
    expect(await matchOf(l)).toMatchObject({ door: 'payout', by: null, entry: e });
  });

  it.each<[string, (a: Acct) => Promise<string>]>([
    ['it isn’t in the books yet', async (a) => { await payout(a, 501_000, { state: 'pending' }); return line(a.id, 501_000, D, { description: 'PAYSTACK' }); }],
    ['two payouts are for that amount', async (a) => { await payout(a, 502_000); await payout(a, 502_000, { on: '2026-12-04' }); return line(a.id, 502_000, D, { description: 'PAYSTACK' }); }],
    ['another is on its way for that amount', async (a) => { await payout(a, 502_500); await payout(a, 502_500, { on: '2026-12-04', state: 'pending' }); return line(a.id, 502_500, D, { description: 'PAYSTACK' }); }],
    ['two lines are for that amount', async (a) => { await payout(a, 503_000); await line(a.id, 503_000, D, { description: 'PAYSTACK A' }); return line(a.id, 503_000, D, { description: 'PAYSTACK' }); }],
    ['something else in the books is for that amount', async (a) => { await payout(a, 504_000); await entry(a.ledger, 504_000); return line(a.id, 504_000, D, { description: 'PAYSTACK' }); }],
    ['it came more than nine days after', async (a) => { await payout(a, 505_000, { on: '2026-11-20' }); return line(a.id, 505_000, D, { description: 'PAYSTACK' }); }],
    ['it came two days before', async (a) => { await payout(a, 506_000, { on: '2026-12-07' }); return line(a.id, 506_000, D, { description: 'PAYSTACK' }); }],
    ['it was paid into another account', async (a) => { await payout(await account(), 507_000); return line(a.id, 507_000, D, { description: 'PAYSTACK' }); }],
  ])('links nothing when %s, and the database proves nothing either', async (why, make) => {
    const a = await account();
    const l = await make(a);
    expect((await look(a.id)).linked, why).toBe(0);
    expect(await proven(l, 'payout'), why).toEqual([]);
  });

  it('leaves it to a person when the line names a client, though the amounts would prove it', async () => {
    const a = await account();
    await payout(a, 508_000);
    const l = await line(a.id, 508_000, D, { description: 'JARIBIO CLINIC INVOICE' });
    expect(await proven(l, 'payout')).toHaveLength(1);
    expect(await look(a.id)).toEqual({ linked: 0, made: 0 });
    expect(await matchOf(l)).toBeUndefined();
  });
});

describe('a link, once made', () => {
  it('is ended by a person as any match, never made again, and is then theirs to make', async () => {
    const a = await account();
    const e = await paid(a.ledger, 61_000, 'FTONCE0001');
    const l = await line(a.id, -61_000, D, { bankId: 'FTONCE0001' });
    await look(a.id);
    const m = (await matchOf(l))!;
    expect((await acc.c.post(`${co.base}/statement-matches/${m.id}/end`, { reason: 'It was the other supplier' })).status).toBe(200);
    expect(await look(a.id)).toEqual({ linked: 0, made: 0 });
    expect(await proven(l, 'reference')).toEqual([]);
    const body = { lineIds: [l], moves: [{ entryId: e, lineNo: 1 }] };
    const plan = await acc.c.post(`${co.base}/statement-matches/plan`, body);
    expect((await acc.c.post(`${co.base}/statement-matches`, { ...body, stamp: plan.body.stamp, requestKey: randomUUID() })).status).toBe(201);
    expect((await matchOf(l))!.door).toBe('person');
  });

  it('holds no withdrawal up: it ends with its statement, and the right file links again', async () => {
    const a = await account();
    await paid(a.ledger, 62_000, 'FTGONE0001');
    const s = await lineOn(kit, co.companyId, a.id, -62_000, D, { bankId: 'FTGONE0001' });
    await look(a.id);
    expect((await matchOf(s.line))!.door).toBe('reference');
    expect((await acc.c.get(`${co.base}/statements/${s.import}`)).body).toMatchObject({ held: null, canWithdraw: true });
    const r = await acc.c.post(`${co.base}/statements/${s.import}/withdraw`, { reason: 'The wrong file' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await matchOf(s.line)).toBeUndefined();
    const again = await line(a.id, -62_000, D, { bankId: 'FTGONE0001' });
    expect((await look(a.id)).linked).toBe(1);
    expect((await matchOf(again))!.door).toBe('reference');
  });
});

describe('by SQL', () => {
  const make = (who: string | null, l: string, way: string, to: { entry?: string; arrival?: string }, acct: string) => refusal(() => asApp(kit, co.companyId, who, async (q) => {
    const id = randomUUID();
    await q(`insert into statement_matches (id, company_id, money_account_id, door, made_by) values ($1, $2, $3, $4, $5)`, [id, co.companyId, acct, way, who]);
    await q(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) values ($1, $2, $3, $4)`, [id, co.companyId, acct, l]);
    await q(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id, journal_entry_id, line_no) values ($1, $2, $3, $4, $5, $6)`, [id, co.companyId, acct, to.arrival ?? null, to.entry ?? null, to.entry ? 1 : null]);
  }));
  const unproven = { code: 'P0036', message: expect.stringContaining('nothing proves that link') };

  it('makes only what the database proves, and no person makes one as Axyon’s', async () => {
    const a = await account();
    // The same amount and the bank's words, and no reference: a person's to say.
    const e = await entry(a.ledger, -71_000);
    const l = await line(a.id, -71_000, D, { description: 'RENT' });
    for (const way of ['reference', 'payout']) expect(await make(null, l, way, { entry: e }, a.id), way).toMatchObject(unproven);
    expect((await make(null, l, 'person', { entry: e }, a.id))?.code).toBe('42501');
    // A line that proves one payment, pointed at another of the same amount.
    const [right, wrong] = [await paid(a.ledger, 72_000, 'FTSQL00001'), await entry(a.ledger, -72_000)];
    const l2 = await line(a.id, -72_000, D, { bankId: 'FTSQL00001' });
    expect(await make(null, l2, 'reference', { entry: wrong }, a.id)).toMatchObject(unproven);
    expect(await make(null, l2, 'payout', { entry: right }, a.id)).toMatchObject(unproven);
    expect(await make(co.userId, l2, 'reference', { entry: right }, a.id)).toMatchObject({ code: '42501', message: expect.stringContaining('only Axyon links') });
    expect(await make(null, l2, 'reference', { entry: right }, a.id)).toBeNull();
  });

  it('proves nothing of a line from before the opening balances', async () => {
    const a = await account();
    await paid(a.ledger, 73_000, 'FTEARLY001', '2026-11-20');
    const l = await line(a.id, -73_000, '2026-11-20', { bankId: 'FTEARLY001' });
    expect(await proven(l, 'reference')).toHaveLength(1);
    const batch = randomUUID();
    await plainly(() => kit.pg.query(`insert into import_batches (id, company_id, kind, file_sha256, row_count, added, skipped, opening_date, journal_entry_id, created_by) values ($1, $2, 'opening_balances', decode(repeat('00', 32), 'hex'), 1, 1, 0, '2026-11-30', $1, $3)`, [batch, co.companyId, co.userId]));
    const after = await proven(l, 'reference');
    await plainly(() => kit.pg.query(`delete from import_batches where id = $1`, [batch]));
    expect(after).toEqual([]);
  });

  // Each row proves its link first; then one thing changes, written past every other guard, and the proof is gone.
  describe('proves nothing once', () => {
    type Set = { a: Acct; l: string; e: string | null; arrival: string | null };
    const change = (sql: string, params: unknown[]) => plainly(() => kit.pg.query(sql, params));
    let k = 0;
    const code = () => `FTONLY${String(++k).padStart(4, '0')}`;
    /** A payment in the books, held by this reference. */
    async function arrived(a: Acct, amount: number, ref: string, scope: string): Promise<string> {
      const id = randomUUID();
      await plainly(async () => {
        await kit.pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, confirmed_at) values ($1, $2, $3, $4, $5, 'confirmed', 'hand', now())`, [id, co.companyId, a.id, amount, D]);
        await kit.pg.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind) values ($1, $2, $3, $4, 'typed')`, [co.companyId, id, scope, ref]);
      });
      return id;
    }
    const byBill = (kind: 'bank' | 'mpesa' = 'bank', lineDay = D) => async (): Promise<Set> => {
      const [a, c] = [await account(kind), code()];
      return { a, e: await paid(a.ledger, 20_000 + k, c), l: await line(a.id, -20_000 - k, lineDay, { bankId: c }), arrival: null };
    };
    const byPayment = (kind: 'bank' | 'mpesa' = 'bank') => async (): Promise<Set> => {
      const [a, c] = [await account(kind), code()];
      return { a, e: null, arrival: await arrived(a, 30_000 + k, c, kind === 'bank' ? `bank:${a.id}` : kind), l: await line(a.id, 30_000 + k, D, { bankId: c }) };
    };
    const byPayout = async (): Promise<Set> => {
      const a = await account();
      return { a, e: await payout(a, 600_000 + ++k), l: await line(a.id, 600_000 + k, D, { description: 'PAYSTACK' }), arrival: null };
    };
    /** Another match: of this line, or of the same thing in the books. */
    const matched = async (s: Set, l: string, e: string) => {
      const id = randomUUID();
      await change(`insert into statement_matches (id, company_id, money_account_id, door, made_by) values ($1, $2, $3, 'person', $4)`, [id, co.companyId, s.a.id, co.userId]);
      await change(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) values ($1, $2, $3, $4)`, [id, co.companyId, s.a.id, l]);
      await change(`insert into statement_match_moves (match_id, company_id, money_account_id, journal_entry_id, line_no) values ($1, $2, $3, $4, 1)`, [id, co.companyId, s.a.id, e]);
    };

    it.each<[string, 'reference' | 'payout', () => Promise<Set>, (s: Set) => Promise<unknown>]>([
      ['the account is in dollars', 'reference', byBill(), (s) => change(`update money_accounts set currency = 'USD' where id = $1`, [s.a.id])],
      ['the account is Paystack’s own', 'reference', byBill(), (s) => change(`update money_accounts set kind = 'paystack' where id = $1`, [s.a.id])],
      ['the statement was withdrawn', 'reference', byBill(), (s) => change(`update statement_lines set state = 'withdrawn' where id = $1`, [s.l])],
      ['the line is matched to something else', 'reference', byBill(), async (s) => matched(s, s.l, await entry(s.a.ledger, -5))],
      ['what it proves is matched to another line', 'reference', byBill(), async (s) => matched(s, await line(s.a.id, -7), s.e!)],
      ['what the payer types holds it, and not the bank’s own id', 'reference', byBill('mpesa'), (s) => change(`update statement_lines set reference = bank_id, bank_id = null where id = $1`, [s.l])],
      ['the payment was set aside', 'reference', byPayment(), (s) => change(`update arrivals set state = 'set_aside', set_aside_reason = 'test_payment', set_aside_by = $2, set_aside_at = now() where id = $1`, [s.arrival, co.userId])],
      ['the payment let the reference go', 'reference', byPayment(), (s) => change(`update arrival_refs set released_at = now() where arrival_id = $1`, [s.arrival])],
      ['the reference is another bank’s', 'reference', byPayment(), async (s) => change(`update arrival_refs set scope = $2 where arrival_id = $1`, [s.arrival, `bank:${(await account()).id}`])],
      ['the payment is on another account', 'reference', byPayment('mpesa'), async (s) => change(`update arrivals set money_account_id = $2 where id = $1`, [s.arrival, (await account('mpesa')).id])],
      ['the payment was made from a line itself', 'reference', byPayment(), (s) => change(`update arrivals set origin = 'statement' where id = $1`, [s.arrival])],
      ['they are over 31 days apart', 'reference', byBill('mpesa', '2026-11-04'), (s) => change(`update statement_lines set line_date = '2026-11-03' where id = $1`, [s.l])],
      ['the payout is on its way', 'payout', byPayout, (s) => change(`update provider_settlements set state = 'pending', booked_at = null, journal_entry_id = null where journal_entry_id = $1`, [s.e])],
      ['the payout was put in the books for another amount', 'payout', byPayout, (s) => change(`update journal_lines set debit_minor = debit_minor + 1 where entry_id = $1 and line_no = 1`, [s.e])],
      ['the payout was reversed', 'payout', byPayout, (s) => entry(s.a.ledger, -600_000 - k, D, 'reversal', s.e)],
      ['another payout in the books is for that amount', 'payout', byPayout, (s) => payout(s.a, 600_000 + k, { on: '2026-12-04' })],
      ['a payout for it is still on its way', 'payout', byPayout, (s) => payout(s.a, 600_000 + k, { on: '2026-12-04', state: 'pending' })],
      ['another line is for that amount', 'payout', byPayout, (s) => line(s.a.id, 600_000 + k, '2026-12-07')],
      ['a journal is for that amount', 'payout', byPayout, (s) => entry(s.a.ledger, 600_000 + k)],
    ])('%s', async (_why, way, make, then) => {
      const s = await make();
      expect(await proven(s.l, way)).toMatchObject([{ arrival_id: s.arrival, journal_entry_id: s.e }]);
      await then(s);
      expect(await proven(s.l, way)).toEqual([]);
    });

    it('takes a duplicate’s reference for the payment it repeats', async () => {
      const [a, c] = [await account(), code()];
      const first = await arrived(a, 31_500, code(), `bank:${a.id}`);
      const again = await arrived(a, 31_500, c, `bank:${a.id}`);
      await change(`update arrivals set state = 'set_aside', set_aside_reason = 'duplicate_of', duplicate_of = $2, set_aside_by = $3, set_aside_at = now() where id = $1`, [again, first, co.userId]);
      expect(await proven(await line(a.id, 31_500, D, { bankId: c }), 'reference')).toMatchObject([{ arrival_id: first }]);
    });
  });

  it('reads neither the bank’s words nor who paid', async () => {
    const { d } = await one<{ d: string }>(`select pg_get_functiondef(oid) as d from pg_proc where proname = 'statement_link_proven'`);
    expect(d).not.toMatch(/description|payer_text/);
  });
});

describe('what it thinks of the lines it leaves', () => {
  it('is kept as ids and codes, said with the reader’s own rights, and written by Axyon alone', async () => {
    const a = await account();
    await paid(a.ledger, 81_000, 'FTTHINK001', '2026-12-04');
    const l = await line(a.id, -81_000, D, { description: 'NYAMBURA WANJIRU LTD FTTHINK001', payer: 'NYAMBURA' });
    await look(a.id);
    const kept = await one<{ level: string; suggestions: unknown }>(`select level, suggestions from statement_suggestions where statement_line_id = $1`, [l]);
    expect(kept.level).toBe('strong');
    expect(JSON.stringify(kept)).not.toMatch(/NYAMBURA|WANJIRU|Siri|FTTHINK|81000/i);
    expect((await view(a.id)).open).toMatchObject([{ id: l, looks: { sure: true, what: 'A bill payment', detail: expect.stringContaining('Siri Traders') } }]);
    expect((await view(a.id, reader.c)).open).toMatchObject([{ id: l, looks: { sure: true, what: 'A bill payment', detail: null } }]);
    expect((await co.c.get(`${co.base}/statement-lines/${l}/choices`)).body.looks).toMatchObject({ sure: true, key: expect.stringMatching(/^entry:/) });
    for (const sql of [`delete from statement_suggestions`, `update statement_suggestions set level = 'possible'`, `insert into statement_suggestions (statement_line_id, company_id, money_account_id, level, suggestions) values ('${l}', '${co.companyId}', '${a.id}', 'strong', '[]') on conflict do nothing`]) {
      expect((await refusal(() => asApp(kit, co.companyId, co.userId, (q) => q(sql))))?.code, sql).toBe('42501');
    }
  });

  it('keeps money in from waiting while it could be money going back, until somebody says', async () => {
    const a = await account();
    await entry(a.ledger, -9_900, '2026-12-01');
    const back = await line(a.id, 9_900, D, { description: 'REVERSAL OF CHARGE' });
    expect(await look(a.id)).toEqual({ linked: 0, made: 0 });
    expect((await view(a.id)).open).toMatchObject([{ id: back, looks: { what: 'Money going back', sure: false } }]);
    expect((await acc.c.post(`${co.base}/statement-lines/${back}/none-of-these`)).status).toBe(200);
  });

  it('is said on Home a week on, to whoever may match, and not before', async () => {
    const seen = async (c: Client) => (await c.get(`${co.base}/home`)).body.attention.find((x: { kind: string }) => x.kind === 'statement_unexplained');
    const before = (await seen(acc.c))?.count ?? 0;
    const a = await account();
    await line(a.id, -83_000, '2026-12-03');
    await line(a.id, -83_100, '2026-12-04');
    expect(await seen(acc.c)).toMatchObject({ tone: 'warning', count: before + 1 });
    expect(await seen(reader.c)).toBeUndefined();
  });

  it('looks again when asked, by somebody who may match', async () => {
    const a = await account();
    const l = await line(a.id, -82_000, D, { bankId: 'FTAGAIN001' });
    await look(a.id);
    await paid(a.ledger, 82_000, 'FTAGAIN001');
    expect((await reader.c.post(`${co.base}/money-accounts/${a.id}/look-again`)).status).toBe(403);
    expect((await acc.c.post(`${co.base}/money-accounts/${randomUUID()}/look-again`)).status).toBe(404);
    expect((await acc.c.post(`${co.base}/money-accounts/${a.id}/look-again`)).status).toBe(200);
    await kit.flush();
    expect((await matchOf(l))!.door).toBe('reference');
  });
});

describe('the functions 0069 wrote again', () => {
  const text = (name: string, upTo: (file: string) => boolean): string[] => {
    let found = '';
    for (const m of migrations().filter((x) => upTo(x.name))) {
      const at = [...m.sql.matchAll(new RegExp(`^create (or replace )?function ${name}\\(`, 'gm'))].pop()?.index;
      if (at === undefined) continue;
      found = m.sql.slice(at, m.sql.indexOf('$$', m.sql.indexOf('$$', at) + 2));
    }
    return found.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--'));
  };
  const mine = migrations().find((m) => m.name.endsWith('_statement_links.sql'))!.name;
  it.each([['guard_statement_match', 1], ['guard_statement_match_side', 1], ['assert_statement_match', 0], ['statement_withdrawal', 3]] as const)('%s keeps its other lines', (name, most) => {
    const left = text(name, (f) => f <= mine);
    const gone = text(name, (f) => f < mine).filter((l) => { const at = left.indexOf(l); if (at < 0) return true; left.splice(at, 1); return false; });
    expect(gone.length, gone.join('\n')).toBe(most);
  });
});
