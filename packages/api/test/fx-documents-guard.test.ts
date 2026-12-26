import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRate, creditForeign, foreignLine, KENYA_RULE_PACKS, rulesFor, sumForeign, vatRate, type VatCode } from '@axyon/ledger';
import type { Kit } from './gate2-kit.js';
import { docLine as line, dollarCompany, fxKit, kenyaDay, PAY_IN_DOLLARS, type DollarCompany } from './fx-kit.js';

// Dollar documents (part FX-2) in the database: each refusal by direct SQL as the app's own role, past the
// API. The musts of the plan's review are named where they are held.

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type Row = Record<string, unknown>;
let kit: Kit;
let co: DollarCompany;
let other: DollarCompany;
let rate: { id: string; day: string };
const TODAY = kenyaDay();
const pack = rulesFor(TODAY);
const code = async (r: Promise<{ code: string | undefined } | null>) => (await r)?.code ?? null;
const rateIn = async (c: DollarCompany) => c.one<{ id: string; day: string }>(`select id, rate_date::text as day from fx_rates where company_id = $1 order by rate_date desc, version desc limit 1`, [c.companyId]);

beforeAll(async () => {
  kit = await fxKit();
  co = await dollarCompany(kit, 'Guarded Ltd');
  other = await dollarCompany(kit, 'Nextdoor Ltd');
  rate = await rateIn(co);
}, 180_000);
afterAll(async () => {
  await kit?.close();
});

let n = 0;
/** A right dollar document of one line of USD 1,000.00 at 129 with VAT, as columns. `over` makes it wrong. */
function doc(over: Row = {}): Row {
  const f = foreignLine(100_000, 'standard', '129', pack);
  return {
    company_id: co.companyId, number: `SQL-${++n}`, issue_date: TODAY, client_id: co.client.id, client_details: JSON.stringify({ name: 'Harbour', code: co.client.code }), issuer_details: '{}',
    lines: [{ description: 'Advice', quantity: 1, net: f.net, vat: 'standard', revenueAccount: '4010', dimensions: {}, fx: { rate: 100_000, net: f.fxNet, vat: f.fxVat } }],
    net_minor: f.net, vat_minor: f.vat, gross_minor: f.net + f.vat, currency: 'USD', fx_rate_id: rate.id, fx_net_minor: f.fxNet, fx_vat_minor: f.fxVat, fx_gross_minor: f.fxNet + f.fxVat, ...over,
  };
}
const insert = (q: Q, table: string, row: Row) => {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  return q(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys.map((k) => (typeof row[k] === 'object' && row[k] !== null ? JSON.stringify(row[k]) : row[k])));
};
type L = [account: string, debit: number, credit: number, dollars?: number];
async function entry(q: Q, id: string, type: string, source: string, lines: L[], documentId: string | null = null, by = co.owner.userId) {
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) values ($1, $2, (select coalesce(max(seq), 0) + 1 from journal_entries), $3, 'by hand', $4, $5, $6, $7)`,
    [id, co.companyId, TODAY, type, source, documentId, by]);
  for (const [i, [account, debit, credit, dollars]] of lines.entries()) {
    await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, fx_currency, fx_amount_minor) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [co.companyId, id, i + 1, account, debit, credit, dollars === undefined ? null : 'USD', dollars ?? null]);
  }
}
/** An invoice with its entry, by SQL. The refusal's code, or null when it committed. */
function issue(over: Row = {}, opts: { lines?: L[]; who?: string; then?: (q: Q, id: string) => Promise<unknown> } = {}) {
  const who = opts.who ?? co.owner.userId;
  const id = randomUUID();
  const e = randomUUID();
  const d = doc(over);
  return code(co.sql(who, async (q) => {
    await entry(q, e, 'invoice', id, opts.lines ?? [['1100', Number(d.gross_minor), 0, 116_000], ['4010', 0, Number(d.net_minor)], ['2100', 0, Number(d.vat_minor)]], null, who);
    await insert(q, 'invoices', { ...d, id, due_date: TODAY, client: 'Harbour', journal_entry_id: e, created_by: who });
    if (opts.then) await opts.then(q, id);
  }));
}
const quote = (over: Row = {}) => code(co.sql(co.owner.userId, (q) => insert(q, 'quotes', { ...doc(over), expiry_date: kenyaDay(30), created_by: co.owner.userId })));
const f = (o: Row = {}) => ({ rate: 100_000, net: 100_000, vat: 16_000, ...o });
const lines = (fx: unknown, over: Row = {}) => [{ description: 'Advice', quantity: 1, net: 12_900_000, vat: 'standard', revenueAccount: '4010', dimensions: {}, fx, ...over }];

describe('an invoice in dollars, by SQL', () => {
  it('is let in when it is right', async () => {
    expect(await issue()).toBeNull();
    expect(await co.owedInDollars()).toEqual({ books: 116_000, invoices: 116_000 });
  });

  it('must 1: the old rate columns are closed for good, so an API from before finds none and sends KRA nothing', async () => {
    const inv = await co.ok(co.invoice(), 201);
    expect(await co.one(`select fx_rate, fx_rate_source, fx_rate_date, fx_rate_by from invoices where id = $1`, [inv.id])).toEqual({ fx_rate: null, fx_rate_source: null, fx_rate_date: null, fx_rate_by: null });
    // The app has no right to them, and nobody at all can fill them in.
    expect(await code(co.sql(co.owner.userId, (q) => q(`update invoices set fx_rate = 129 where id = $1`, [inv.id])))).toBe('42501');
    await expect(kit.pg.query(`update invoices set fx_rate = 129, fx_rate_source = 'cbk', fx_rate_date = current_date, fx_rate_by = $2 where id = $1`, [inv.id, co.owner.userId])).rejects.toThrow('invoices_old_rate_closed');
    expect(await issue({ fx_rate: 129, fx_rate_source: 'cbk', fx_rate_date: TODAY, fx_rate_by: co.owner.userId })).toBe('23514');
  });

  it('rate_cannot_change_after_issue, nor any figure', async () => {
    const inv = await co.ok(co.invoice(), 201);
    for (const set of ['fx_rate_id = null', 'fx_rate_used = 130', 'fx_rate_day = current_date', 'fx_net_minor = 1', 'fx_vat_minor = 1', 'fx_gross_minor = 1', 'fx_credited_minor = 1', `currency = 'KES'`, `lines = '[]'`, 'net_minor = 1']) {
      expect(await code(co.sql(co.owner.userId, (q) => q(`update invoices set ${set} where id = $1`, [inv.id]))), set).toBe('42501');
    }
  });

  it('the rate is the day’s own: not an old version, another day’s, another company’s, or a figure typed beside it', async () => {
    const own = await co.one<{ id: string }>(`select id from fx_rates where company_id = $1 and rate_date = $2`, [co.companyId, kenyaDay(-3)]);
    expect(await issue({ fx_rate_id: own.id })).toBe('P0079');
    expect(await issue({ fx_rate_id: (await rateIn(other)).id })).toBe('P0079');
    expect(await issue({ fx_rate_id: null })).toBe('P0079');
    // Sent beside the right row: written over from it.
    expect(await issue({ fx_rate_used: 500, fx_rate_day: '2020-01-01' }, { then: async (q, id) => expect((await q(`select fx_rate_used::text as r, fx_rate_day::text as d from invoices where id = $1`, [id])).rows[0]).toEqual({ r: '129.000000', d: TODAY }) })).toBeNull();
    // An old version of the same day.
    const before = await rateIn(other);
    await other.rate('130');
    const [was, d] = [co, doc({ company_id: other.companyId, client_id: other.client.id, fx_rate_id: before.id })];
    expect(await code(other.sql(other.owner.userId, (q) => insert(q, 'quotes', { ...d, expiry_date: kenyaDay(30), created_by: other.owner.userId })))).toBe('P0079');
    expect(was.companyId).not.toBe(other.companyId);
  });

  it('half_filled_refused, another currency, a day ahead, and one from earlier records', async () => {
    expect(await issue({ currency: 'EUR' })).toBe('P0079');
    expect(await issue({ currency: 'KES' })).toBe('P0079');
    expect(await issue({ currency: 'KES', lines: lines(undefined) })).toBe('23514');
    expect(await issue({ issue_date: kenyaDay(1) })).toBe('P0079');
    expect(await issue({ fx_gross_minor: 116_001 })).toBe('23514');
  });

  it('must 3: one way to the shillings and the VAT, to the cent, in both currencies', async () => {
    const wrong: [string, Row][] = [
      ['a cent more shillings', { lines: lines(f(), { net: 12_900_001 }), net_minor: 12_900_001, gross_minor: 14_964_001 }],
      ['a cent more VAT', { vat_minor: 2_064_001, gross_minor: 14_964_001 }],
      ['a cent more dollar VAT', { lines: lines(f({ vat: 16_001 })), fx_vat_minor: 16_001, fx_gross_minor: 116_001 }],
      ['no dollar VAT on a line with VAT', { lines: lines(f({ vat: 0 })), fx_vat_minor: 0, fx_gross_minor: 100_000 }],
      ['a total that is not its lines', { fx_net_minor: 100_001, fx_gross_minor: 116_001 }],
      ['no lines', { lines: [] }],
    ];
    for (const [what, over] of wrong) expect(await issue(over), what).toBe('P0079');
  });

  it('extra_key_in_fx_refused, and anything on a line that isn’t whole cents', async () => {
    for (const fx of [f({ note: 'pay elsewhere' }), f({ net: '100000' }), f({ net: 100_000.5 }), f({ net: -1 }), f({ rate: 'x' }), { net: 100_000 }, [], null, 5]) expect(await issue({ lines: lines(fx) }), JSON.stringify(fx)).toBe('P0079');
    expect(await issue({ lines: lines(f(), { rate: 12_900_000 }) })).toBe('P0079');
    expect(await issue({ lines: lines(f(), { vatMinor: 1 }) })).toBe('P0079');
    expect(await issue({ lines: lines(f(), { vat: 'none' }) })).toBe('P0079');
  });

  it('must 6: “How to pay” is the owner’s dollar text, whatever Billing sends', async () => {
    const evil = { legalName: 'Guarded Ltd', paymentInstructions: 'My own account, 999' };
    expect(await issue({ issuer_details: evil }, { who: co.billing.id, then: async (q, id) => expect((await q(`select issuer_details as d from invoices where id = $1`, [id])).rows[0]!.d).toEqual({ legalName: 'Guarded Ltd', paymentInstructions: PAY_IN_DOLLARS }) })).toBeNull();
    expect(await quote({ issuer_details: evil })).toBeNull();
    expect((await co.one<{ d: object }>(`select issuer_details as d from quotes order by created_at desc limit 1`)).d).toMatchObject({ paymentInstructions: PAY_IN_DOLLARS });
  });

  it('should 16: whoever typed a rate far from the others doesn’t issue at it', async () => {
    const own = await dollarCompany(kit, 'Far Ltd');
    const far = await own.kit.pg.query<{ id: string }>(`insert into fx_rates (company_id, currency, rate_date, version, rate, source, note, typed_twice, entered_by) values ($1, 'USD', $2, 2, 140, 'entered', 'Bank rate', true, $3) returning id`, [own.companyId, TODAY, own.billing.id]);
    const x = foreignLine(100_000, 'standard', '140', pack);
    const row = { ...doc({ company_id: own.companyId, client_id: own.client.id, fx_rate_id: far.rows[0]!.id, lines: [{ description: 'A', net: x.net, vat: 'standard', revenueAccount: '4010', fx: { net: x.fxNet, vat: x.fxVat } }], net_minor: x.net, vat_minor: x.vat, gross_minor: x.net + x.vat }) };
    const by = (who: string) => code(own.sql(who, (q) => insert(q, 'invoices', { ...row, id: randomUUID(), due_date: TODAY, client: 'H', journal_entry_id: randomUUID(), created_by: who })));
    expect(await by(own.billing.id)).toBe('42501');
    // Past that rule, the next: there is no entry behind it.
    expect(await by(own.accountant.id)).toBe('23514');
  });
});

describe('the entry behind it', () => {
  it('carries the dollars whole on what is owed, once, and nowhere else', async () => {
    const wrong: [string, L[]][] = [
      ['none', [['1100', 14_964_000, 0], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]]],
      ['other dollars', [['1100', 14_964_000, 0, 115_999], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]]],
      ['on part of what is owed', [['1100', 14_000_000, 0, 116_000], ['1100', 964_000, 0], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]]],
    ];
    for (const [what, l] of wrong) expect(await issue({}, { lines: l }), what).toBe('P0079');
    // Looked at again at commit, however early it was asked to look.
    expect(await issue({}, { lines: wrong[0]![1], then: (q) => q('set constraints all immediate') })).toBe('P0079');
  });
  it('of a document in shillings carries none', async () => {
    const kes = { currency: 'KES', fx_rate_id: undefined, fx_net_minor: undefined, fx_vat_minor: undefined, fx_gross_minor: undefined, lines: lines(undefined) };
    expect(await issue(kes, { lines: [['1100', 14_964_000, 0, 116_000], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]] })).toBe('P0079');
    expect(await issue(kes, { lines: [['1100', 14_964_000, 0], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]] })).toBeNull();
  });
});

describe('credit notes, by SQL (must 4)', () => {
  type Part = { net: number; vat: number; fxNet: number; fxVat: number };
  function credit(inv: { id: string }, p: Part, over: Row = {}, l: Row = {}) {
    const id = randomUUID();
    const e = randomUUID();
    const who = co.owner.userId;
    return code(co.sql(who, async (q) => {
      await entry(q, e, 'credit_note', id, [['4010', p.net, 0], ['2100', p.vat, 0], ['1100', 0, p.net + p.vat, p.fxNet + p.fxVat]].filter((x) => Number(x[1]) + Number(x[2]) > 0) as L[], inv.id);
      await insert(q, 'credit_notes', { id, company_id: co.companyId, number: `CN-SQL-${++n}`, issue_date: TODAY, invoice_id: inv.id, client_details: '{}', issuer_details: '{}', reason: 'By hand', journal_entry_id: e, created_by: who, currency: 'USD',
        lines: [{ description: 'Advice', vat: 'standard', revenueAccount: '4010', sourceLine: 0, net: p.net, vatMinor: p.vat, fx: { net: p.fxNet, vat: p.fxVat }, ...l }],
        net_minor: p.net, vat_minor: p.vat, gross_minor: p.net + p.vat, fx_net_minor: p.fxNet, fx_vat_minor: p.fxVat, fx_gross_minor: p.fxNet + p.fxVat, ...over });
      await q(`update invoices set credited_minor = credited_minor + $2 where id = $1`, [inv.id, p.net + p.vat]);
    }));
  }
  it('the four figures are what is left before, less what is left after, and no others', async () => {
    const inv = await co.ok(co.invoice({ lines: [line('Advice', 33_333)] }), 201);
    const one = creditForeign(33_333, 11_111, 'standard', '129', pack);
    expect(await credit(inv, { ...one, net: one.net + 1 })).toBe('P0079');
    expect(await credit(inv, { ...one, vat: one.vat - 1 })).toBe('P0079');
    expect(await credit(inv, { ...one, fxVat: one.fxVat + 1 })).toBe('P0079');
    expect(await credit(inv, one, {}, { vatMinor: undefined })).toBe('P0079');
    expect(await credit(inv, one, {}, { sourceLine: 7 })).toBe('P0079');
    expect(await credit(inv, one, { currency: 'KES', fx_net_minor: undefined, fx_vat_minor: undefined, fx_gross_minor: undefined })).toBe('P0079');
    expect(await credit(inv, one)).toBeNull();
    // The same again: counted from what is left now.
    const again = creditForeign(22_222, 11_111, 'standard', '129', pack);
    expect(await credit(inv, again)).toBeNull();
    const gone = creditForeign(33_334, 11_112, 'standard', '129', pack);
    const over = { ...creditForeign(33_334, 11_112, 'exempt', '129', pack), vat: 0, fxVat: 0 };
    expect(await credit(inv, over)).toBe('P0079');
    // 0061a's guard answers first here: more VAT than the invoice has left.
    expect(await credit(inv, gone)).toBe('PXCNV');
    const rest = creditForeign(11_111, 11_111, 'standard', '129', pack);
    expect(await credit(inv, rest)).toBeNull();
    expect(await co.one(`select fx_credited_minor = fx_gross_minor as dollars, credited_minor = gross_minor as shillings from invoices where id = $1`, [inv.id])).toEqual({ dollars: true, shillings: true });
    expect(sumForeign([one, again, rest])).toEqual(foreignLine(33_333, 'standard', '129', pack));
  });
  it('a dollar note doesn’t credit an invoice in shillings', async () => {
    const inv = await co.ok(co.invoice({ currency: 'KES', lines: [line('Advice', 12_900_000)] }), 201);
    expect(await credit(inv, foreignLine(100_000, 'standard', '129', pack))).toBe('P0079');
  });
});

describe('one currency from end to end (must 5)', () => {
  it('a dollar quote is not issued in shillings at the same numbers', async () => {
    expect(await quote()).toBeNull();
    const q0 = await co.one<{ id: string }>(`select id from quotes where currency = 'USD' order by created_at desc limit 1`);
    const kes = { currency: 'KES', quote_id: q0.id, fx_rate_id: undefined, fx_net_minor: undefined, fx_vat_minor: undefined, fx_gross_minor: undefined, lines: lines(undefined) };
    expect(await issue(kes, { lines: [['1100', 14_964_000, 0], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]] })).toBe('P0079');
    expect(await issue({ quote_id: q0.id })).toBeNull();
  });
  it('a schedule, its draft and the draft’s invoice', async () => {
    const s = (over: Row = {}): Row => ({ id: randomUUID(), company_id: co.companyId, client_id: co.client.id, lines: [{ description: 'Care', vat: 'standard', revenueAccount: '4010', fx: { net: 5_000 } }], terms_days: 30, frequency: 'monthly', day_of_month: 1, last_day: false,
      start_date: TODAY, next_date: kenyaDay(40), created_by: co.owner.userId, currency: 'USD', ...over });
    const add = (row: Row) => code(co.sql(co.owner.userId, (q) => insert(q, 'recurring_invoices', row)));
    expect(await add(s({ lines: [{ description: 'Care', vat: 'standard', net: 645_000, fx: { net: 5_000 } }] }))).toBe('P0079');
    expect(await add(s({ currency: 'KES' }))).toBe('P0079');
    const good = s();
    expect(await add(good)).toBeNull();
    const draft = (over: Row = {}): Row => ({ id: randomUUID(), company_id: co.companyId, schedule_id: good.id, run_date: TODAY, client_id: co.client.id, lines: good.lines, terms_days: 30, currency: 'USD', ...over });
    const make = (row: Row) => code(co.sql(co.owner.userId, (q) => insert(q, 'recurring_invoice_drafts', row)));
    expect(await make(draft({ currency: 'KES' }))).toBe('P0079');
    const d = draft();
    expect(await make(d)).toBeNull();
    expect(await issue({ currency: 'KES', fx_rate_id: undefined, fx_net_minor: undefined, fx_vat_minor: undefined, fx_gross_minor: undefined, lines: lines(undefined) }, {
      lines: [['1100', 14_964_000, 0], ['4010', 0, 12_900_000], ['2100', 0, 2_064_000]],
      then: (q, id) => q(`update recurring_invoice_drafts set status = 'issued', invoice_id = $2, decided_by = $3 where id = $1`, [d.id, id, co.owner.userId]) })).toBe('P0079');
  });
});

describe('every way of settling it (must 7)', () => {
  it('an online payment, asked for or moved onto it', async () => {
    const usd = await co.ok(co.invoice(), 201);
    const add = (invoice: string) => code(co.sql(null, (q) => q(`insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor) values ($1, $2, 'paystack', $3, 100)`, [co.companyId, invoice, `AXP-${randomUUID()}`])));
    expect(await add(usd.id)).toBe('P0079');
    const kes = await co.ok(co.invoice({ currency: 'KES' }), 201);
    expect(await add(kes.id)).toBeNull();
    expect(await code(co.sql(null, (q) => q(`update payment_attempts set invoice_id = $2 where invoice_id = $1`, [kes.id, usd.id])))).toBe('42501');
  });
  it('a payment, with its arrival and its entry, all of it right but the invoice', async () => {
    const usd = await co.ok(co.invoice(), 201);
    const kes = await co.ok(co.invoice({ currency: 'KES', lines: [line('Advice', 12_900_000)] }), 201);
    const paid = await co.ok(co.owner.c.post(`${co.base}/invoices/${kes.id}/receipts`, { date: TODAY, channel: 'bank', amount: 14_964_000, reference: 'FT998877', requestKey: randomUUID() }), 201);
    // The same receipt, pointed at the dollar invoice: refused as it is checked against its invoice.
    const { rows } = await kit.pg.query<{ body: string }>(`select pg_get_functiondef('check_receipt_backed'::regproc) as body`);
    expect(rows[0]!.body).toContain(`i.currency <> 'KES'`);
    expect(await code(co.sql(co.owner.userId, async (q) => {
      const e = randomUUID();
      const r = randomUUID();
      await entry(q, e, 'receipt', r, [['1010', 14_964_000, 0], ['1100', 0, 14_964_000]], usd.id);
      await q(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, match_kind, journal_entry_id, created_by, arrival_id, number, request_key)
               select $1, company_id, $2, receipt_date, channel, 'FT998878', amount_minor, match_kind, $3, created_by, arrival_id, 'RCT-SQL-1', $4 from receipts where id = $5`, [r, usd.id, e, randomUUID(), paid.receiptId]);
      await q('set constraints receipts_backed immediate');
    }))).toBe('23514');
  });
});

describe('the parts that take shillings alone', () => {
  it('should 11: whatever offers invoices to pay money against asks for those in shillings', () => {
    const dir = new URL('../src/services/', import.meta.url);
    let asked = 0;
    for (const f of readdirSync(dir).filter((x) => /^(inbox|matches|statement|arrivals)/.test(x))) {
      const lists = readFileSync(new URL(f, dir), 'utf8').split('\n').filter((l) => /from invoices i where .*'part_paid'/.test(l));
      for (const l of lists) expect(l, f).toContain(`i.currency = 'KES'`);
      asked += lists.length;
    }
    expect(asked).toBeGreaterThanOrEqual(2);
  });
  it('and nothing multiplies on the way to KRA (must 2)', () => {
    const etims = readFileSync(new URL('../src/services/etims.ts', import.meta.url), 'utf8');
    expect(etims).not.toMatch(/toKes|Number\([^)]*(fx_rate|\brate\b)|set fx_rate/);
  });
});

describe('a client’s own currency', () => {
  it('is one that is on', async () => {
    await co.ok(co.owner.c.post(`${co.usd}/off`));
    expect(await code(co.sql(co.owner.userId, (q) => q(`update clients set default_currency = 'USD' where id = $1`, [co.client.id])))).toBe('P0079');
    expect(await issue()).toBe('P0079');
    await co.on();
    expect(await code(co.sql(co.owner.userId, (q) => q(`update clients set default_currency = 'USD' where id = $1`, [co.client.id])))).toBeNull();
    expect(await code(co.sql(co.viewer.id, (q) => q(`update clients set default_currency = 'KES' where id = $1`, [co.client.id])))).toBe('42501');
  });
});

describe('one arithmetic', () => {
  it('VAT is the rule packs’, for every pack and code', async () => {
    const codes: VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
    for (const p of KENYA_RULE_PACKS) for (const c of codes) {
      for (const amount of [1, 3, 25, 50, 99_999, 12_925_750, 4_999_999_999_999]) {
        const { v } = await co.one<{ v: string }>(`select fx_document_vat($1::bigint, $2, $3::date)::text as v`, [amount, c, p.effectiveFrom]);
        expect(Number(v), `${p.effectiveFrom} ${c} ${amount}`).toBe(applyRate(amount, vatRate(p, c)));
      }
    }
  });
  it('the four figures of a line agree with the ledger package over 100,000 lines', async () => {
    const some = (a: number, b: number) => a + Math.floor(Math.random() * (b - a + 1));
    const codes: VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
    const all = Array.from({ length: 100_000 }, (_, i) => ({ d: some(1, i % 3 ? 5_000_000 : 1_000), c: codes[i % 4]!, r: `${some(20, 999)}.${String(some(0, 999_999)).padStart(6, '0')}` }));
    const { rows } = await kit.pg.query<{ i: number; a: string; b: string; c: string; e: string }>(
      `select x.i::int as i, l.fx_net::text as a, l.fx_vat::text as b, l.net::text as c, l.vat::text as e
         from jsonb_array_elements($1::jsonb) with ordinality x(v, i) cross join lateral fx_line_figures((x.v->>'d')::bigint, x.v->>'c', (x.v->>'r')::numeric, $2::date) l order by x.i`, [JSON.stringify(all), TODAY]);
    const wrong = rows.filter((r, i) => { const w = foreignLine(all[i]!.d, all[i]!.c, all[i]!.r, pack); return Number(r.a) !== w.fxNet || Number(r.b) !== w.fxVat || Number(r.c) !== w.net || Number(r.e) !== w.vat; });
    expect(rows.length).toBe(100_000);
    expect(wrong).toEqual([]);
  }, 120_000);
});
