import { expect } from 'vitest';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/**
 * What the currency tests share (part FX-1, migration 0059): a company with an owner and the roles that
 * touch rates and journals. The clock is the real one, because the database judges "today" by its own.
 */
export const kenyaDay = (offset = 0) => new Date(Date.now() + 3 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
export const FROM_BANK = { source: 'entered', note: 'Equity Bank, mean' };
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export async function fxCompany(kit: Kit, name = 'Dollar Ltd') {
  const slug = name.toLowerCase().replace(/[^a-z]/g, '');
  const owner = await onboard(kit, `ian@${slug}.example`, name);
  const people = {
    accountant: await member(kit, owner.companyId, `books@${slug}.example`, 'Accountant'),
    billing: await member(kit, owner.companyId, `billing@${slug}.example`, 'Billing'),
    viewer: await member(kit, owner.companyId, `audit@${slug}.example`, 'Viewer'),
    sales: await member(kit, owner.companyId, `sales@${slug}.example`, 'Sales'),
    // Holds the standard Owner role, and is not the company's registered owner.
    partner: await member(kit, owner.companyId, `partner@${slug}.example`, 'Owner'),
  };
  const base = owner.base;
  const usd = `${base}/currencies/USD`;
  const ok = async (r: Promise<{ status: number; body: any }>, status = 200) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const x = await r;
    expect(x.status, JSON.stringify(x.body)).toBe(status);
    return x.body;
  };
  return {
    kit, owner, ...people, base, usd, ok, companyId: owner.companyId,
    on: () => ok(owner.c.put(usd, { on: true })),
    /** A day's rate, by the owner, typed twice so that its size is never the point. */
    rate: async (rate: string, date = kenyaDay()) => {
      const seen = (await kit.pg.query<{ v: number }>(`select coalesce(max(version), 0)::int as v from fx_rates where company_id = $1 and rate_date = $2`, [owner.companyId, date])).rows[0]!.v;
      return ok(owner.c.post(`${usd}/rates`, { rate, rateAgain: rate, date, ...FROM_BANK, seenVersion: seen }), 201);
    },
    account: (n = 'Equity dollars', kind = 'bank') => ok(owner.c.post(`${base}/money-accounts`, { kind, name: n, currency: 'USD' }), 201) as Promise<{ id: string; ledgerAccount: string; currency: string }>,
    /** Dollars in: Dr the account, Cr opening balance equity, posted by the owner. */
    dollarsIn: (code: string, kes: number, dollars: number, date = kenyaDay()) =>
      ok(owner.c.post(`${base}/journals`, { date, memo: 'Dollars held before Axyon', valueReason: 'What the bank paid at the time', lines: [{ account: code, debit: kes, foreign: { currency: 'USD', amount: dollars } }, { account: '3400', credit: kes }] }), 201) as Promise<{ id: string }>,
    /** SQL as the app's own role, as one person. The database's refusal, or null. */
    sql: (who: string | null, fn: (q: Q) => Promise<unknown>) => refusal(() => asApp(kit, owner.companyId, who, fn)),
    one: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows[0]!,
  };
}
export type FxCompany = Awaited<ReturnType<typeof fxCompany>>;
export const fxKit = () => makeKit(Date.now());

export const PAY_IN_DOLLARS = 'Equity Bank, USD account 0123, SWIFT EQBLKENA';
/** A line of a document as a form sends it: `rate` is in the document's own currency. */
export const docLine = (description: string, rate: number, over: Record<string, unknown> = {}) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010', ...over });

/** A company with dollars on, a rate of 129 three days ago and today, dollar and shilling "How to pay", and a client. */
export async function dollarCompany(kit: Kit, name: string) {
  const co = await fxCompany(kit, name);
  await co.on();
  await co.ok(co.owner.c.put(co.usd, { paymentInstructions: PAY_IN_DOLLARS }));
  await co.ok(co.owner.c.put(`${co.base}/settings/company`, { paymentInstructions: 'Paybill 522522, account RADD' }));
  await co.rate('129', kenyaDay(-3));
  await co.rate('129');
  const client = (await co.ok(co.owner.c.post(`${co.base}/clients`, { name: 'Harbour Freight', kraPin: 'P051234567A' }), 201)) as { id: string; code: string };
  return {
    ...co, client,
    invoice: (over: Record<string, unknown> = {}, who: { c: { post: (u: string, b?: unknown) => Promise<{ status: number; body: any }> } } = co.owner) => // eslint-disable-line @typescript-eslint/no-explicit-any
      who.c.post(`${co.base}/invoices`, { clientId: client.id, issueDate: kenyaDay(), currency: 'USD', lines: [docLine('Advice', 100_000)], ...over }),
    /** An entry's lines, as they stand in the books. */
    entry: async (id: string) => (await kit.pg.query<{ account: string; debit: number; credit: number; dollars: number | null }>(
      `select account_code as account, debit_minor::float8 as debit, credit_minor::float8 as credit, fx_amount_minor::float8 as dollars from journal_lines where entry_id = $1 order by line_no`, [id])).rows,
    /** The dollars on receivables, and what the dollar invoices still owe: always the same. */
    owedInDollars: async () => (await kit.pg.query<{ books: number; invoices: number }>(
      `select (select coalesce(sum(case when debit_minor > 0 then fx_amount_minor else -fx_amount_minor end), 0)::float8 from journal_lines where company_id = $1 and account_code = '1100' and fx_currency = 'USD') as books,
              (select coalesce(sum(fx_gross_minor - fx_credited_minor), 0)::float8 from invoices where company_id = $1 and currency = 'USD') as invoices`, [co.companyId])).rows[0]!,
  };
}
export type DollarCompany = Awaited<ReturnType<typeof dollarCompany>>;

/**
 * An invoice in shillings turned into one in dollars where it lies, as the schema's owner: for tests of parts
 * that take shillings alone, at whatever clock they run. Its dollars are whole and its rate a real row's.
 */
export async function turnToDollars(pg: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, invoiceId: string) {
  await pg.query(`insert into company_currencies (company_id, currency, enabled_by, updated_by) select company_id, 'USD', created_by, created_by from invoices where id = $1 on conflict do nothing`, [invoiceId]);
  await pg.query(`insert into fx_rates (company_id, currency, rate_date, version, rate, source, note, entered_by) select company_id, 'USD', issue_date, 1, 129, 'entered', 'Bank rate', created_by from invoices where id = $1 on conflict do nothing`, [invoiceId]);
  await pg.query(`update invoices i set currency = 'USD', fx_rate_id = r.id, fx_rate_day = r.rate_date, fx_rate_used = r.rate, fx_net_minor = 100, fx_vat_minor = 16, fx_gross_minor = 116, fx_credited_minor = 0
                    from fx_rates r where i.id = $1 and r.company_id = i.company_id and r.currency = 'USD' and r.rate_date = i.issue_date and r.version = 1`, [invoiceId]);
}
