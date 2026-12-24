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
