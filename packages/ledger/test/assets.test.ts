import { describe, expect, it } from 'vitest';
import {
  addMonths,
  allowanceClass,
  capitaliseEntry,
  chargesThrough,
  depreciationEntry,
  disposalEntry,
  KENYA_CAPITAL_ALLOWANCES,
  KENYA_SERVICES_CHART,
  Ledger,
  LedgerError,
  monthEnd,
  monthlyCharge,
  openingAssetEntry,
  schedule,
  taxAllowanceFor,
  type DepreciableAsset,
} from '../src/index.js';

const ledger = () => new Ledger({ companyId: 'radd', accounts: KENYA_SERVICES_CHART, now: () => '2026-12-17T00:00:00Z' });
const net = (e: { lines: { account: string; debit?: number; credit?: number }[] }) => {
  const out: Record<string, number> = {};
  for (const l of e.lines) out[l.account] = (out[l.account] ?? 0) + (l.debit ?? 0) - (l.credit ?? 0);
  return out;
};
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as LedgerError).code;
  }
  return null;
};
const laptop: DepreciableAsset = { cost: 120_000_00, residual: 0, method: 'straight_line', lifeMonths: 36, firstMonth: '2026-03' };
const computers = { asset: '1500', accumulated: '1505', expense: '6700' };

describe('months', () => {
  it('counts, adds and ends months', () => {
    expect(addMonths('2026-11', 3)).toBe('2027-02');
    expect(monthEnd('2026-02')).toBe('2026-02-28');
    expect(monthEnd('2028-02')).toBe('2028-02-29');
    expect(monthEnd('2026-12')).toBe('2026-12-31');
    expect(code(() => monthEnd('2026-13'))).toBe('INVALID_DATE');
  });
});

describe('straight line', () => {
  it('charges a full month in the month of acquisition and spreads the cost exactly over the life', () => {
    // Bought on any day in March: March is charged in full; nothing before it.
    expect(monthlyCharge(laptop, '2026-02', 0)).toBe(0);
    expect(monthlyCharge(laptop, '2026-03', 0)).toBe(3_333_33);
    const plan = schedule(laptop);
    expect(plan).toHaveLength(36);
    expect(plan[0]).toEqual({ month: '2026-03', amount: 3_333_33, bookValue: 116_666_67 });
    expect(plan.at(-1)!.month).toBe('2029-02');
    expect(plan.at(-1)!.bookValue).toBe(0);
    expect(plan.reduce((t, p) => t + p.amount, 0)).toBe(120_000_00);
    // Every month within a cent of the even share.
    for (const p of plan) expect(Math.abs(p.amount - 120_000_00 / 36)).toBeLessThan(1);
  });

  it('stops at the residual value', () => {
    const plan = schedule({ ...laptop, residual: 12_000_00 });
    expect(plan.reduce((t, p) => t + p.amount, 0)).toBe(108_000_00);
    expect(plan.at(-1)!.bookValue).toBe(12_000_00);
  });

  it('catches up the months not yet charged, then charges nothing more once used up', () => {
    const due = chargesThrough(laptop, 0, null, '2026-06');
    expect(due.map((d) => d.month)).toEqual(['2026-03', '2026-04', '2026-05', '2026-06']);
    const after = chargesThrough(laptop, due.reduce((t, d) => t + d.amount, 0), '2026-06', '2026-08');
    expect(after.map((d) => d.month)).toEqual(['2026-07', '2026-08']);
    expect(chargesThrough(laptop, 120_000_00, '2029-02', '2030-01')).toEqual([]);
  });

  it('an asset brought in part-used carries on over what is left of its life', () => {
    // Three years' life, bought March 2025, 15 months charged already: 21 months left.
    const charges = chargesThrough({ ...laptop, firstMonth: '2025-03' }, 50_000_00, '2026-05', '2028-02');
    expect(charges).toHaveLength(21);
    expect(charges.reduce((t, c) => t + c.amount, 0)).toBe(70_000_00);
  });

  it('a shorter life applies from the next month on, never restating the past', () => {
    // Six months charged at 36 months, then the life becomes 24: the rest spreads over the 18 left.
    const charged = 6 * 3_333_33 + 2;
    const next = monthlyCharge({ ...laptop, lifeMonths: 24 }, '2026-09', charged);
    expect(next).toBe(Math.round((120_000_00 - charged) / 18));
  });
});

describe('reducing balance', () => {
  const car: DepreciableAsset = { cost: 2_400_000_00, residual: 0, method: 'reducing_balance', rateBp: 2500, firstMonth: '2026-01' };
  it('charges a twelfth of the yearly rate on the book value each month', () => {
    expect(monthlyCharge(car, '2026-01', 0)).toBe(50_000_00);
    expect(monthlyCharge(car, '2026-02', 50_000_00)).toBe(48_958_33);
    const year = chargesThrough(car, 0, null, '2026-12');
    expect(year).toHaveLength(12);
    const total = year.reduce((t, c) => t + c.amount, 0);
    // Close to (1 - (1 - 0.25/12)^12) of the cost: about 22.4%.
    expect(total / car.cost).toBeGreaterThan(0.22);
    expect(total / car.cost).toBeLessThan(0.23);
  });
  it('never goes below the residual value, and copes with very large costs exactly', () => {
    const nearlyDone = monthlyCharge({ ...car, residual: 100_000_00 }, '2040-01', 2_299_999_00);
    expect(nearlyDone).toBe(1_00);
    expect(monthlyCharge({ ...car, cost: 1_000_000_000_000 }, '2026-01', 0)).toBe(20_833_333_333);
  });
  it('refuses a rate outside 0.01% to 100% and a life outside 1 to 1,200 months', () => {
    expect(code(() => monthlyCharge({ ...car, rateBp: 0 }, '2026-01', 0))).toBe('INVALID_RATE');
    expect(code(() => monthlyCharge({ ...laptop, lifeMonths: 0 }, '2026-03', 0))).toBe('INVALID_LIFE');
    expect(code(() => monthlyCharge({ ...laptop, residual: laptop.cost }, '2026-03', 0))).toBe('INVALID_AMOUNT');
  });
});

describe('asset postings', () => {
  it('making a bill line an asset moves its cost from the expense to the asset account', () => {
    const e = capitaliseEntry({ id: 'a1', date: '2026-03-04', name: 'Dell laptop', amount: 120_000_00, toAccount: '1500', fromAccount: '6130', billId: 'b1', preparedBy: 'u1' });
    expect(net(e)).toEqual({ '1500': 120_000_00, '6130': -120_000_00 });
    expect(e.source).toEqual({ type: 'asset', id: 'a1', documentId: 'b1' });
    expect(() => ledger().post(e)).not.toThrow();
    expect(code(() => capitaliseEntry({ id: 'a1', date: '2026-03-04', name: 'x', amount: 5, toAccount: '1500', fromAccount: '1500', billId: 'b', preparedBy: 'u' }))).toBe('INVALID_LINE');
  });

  it('an asset from earlier records comes in at cost, less depreciation, against opening balance equity', () => {
    const e = openingAssetEntry({ id: 'a2', date: '2026-05-31', name: 'Toyota Probox', cost: 1_800_000_00, accumulated: 600_000_00, accounts: { asset: '1520', accumulated: '1525', expense: '6700' }, preparedBy: 'u1' });
    expect(net(e)).toEqual({ '1520': 1_800_000_00, '1525': -600_000_00, '3400': -1_200_000_00 });
    expect(() => ledger().post(e)).not.toThrow();
    const used = openingAssetEntry({ id: 'a3', date: '2026-05-31', name: 'Old desk', cost: 10_000_00, accumulated: 10_000_00, accounts: { asset: '1510', accumulated: '1515', expense: '6700' }, preparedBy: 'u1' });
    expect(net(used)).toEqual({ '1510': 10_000_00, '1515': -10_000_00 });
    expect(code(() => openingAssetEntry({ id: 'x', date: '2026-05-31', name: 'x', cost: 10, accumulated: 11, accounts: computers, preparedBy: 'u' }))).toBe('INVALID_AMOUNT');
  });

  it('a month’s depreciation is one journal on the month’s last day, added up by account', () => {
    const e = depreciationEntry({
      id: 'r1', month: '2026-11', preparedBy: 'u1',
      charges: [
        { accounts: computers, amount: 3_333_33 },
        { accounts: computers, amount: 1_000_00 },
        { accounts: { asset: '1520', accumulated: '1525', expense: '6700' }, amount: 50_000_00 },
        { accounts: computers, amount: 0 },
      ],
    })!;
    expect(e.date).toBe('2026-11-30');
    expect(e.source).toEqual({ type: 'depreciation', id: 'r1' });
    expect(net(e)).toEqual({ '6700': 54_333_33, '1505': -4_333_33, '1525': -50_000_00 });
    expect(() => ledger().post(e)).not.toThrow();
    expect(depreciationEntry({ id: 'r2', month: '2026-11', preparedBy: 'u1', charges: [{ accounts: computers, amount: 0 }] })).toBeNull();
  });
});

describe('disposals', () => {
  const base = { id: 'd1', date: '2026-12-10', name: 'Dell laptop', cost: 120_000_00, accounts: computers, vat: 'exempt' as const, preparedBy: 'u1', approvedBy: 'u2' };
  it('a sale above book value: the depreciation still due, the money in, and a gain', () => {
    const { entry, gain, bookValue } = disposalEntry({ ...base, accumulated: 30_000_00, catchUp: 3_333_33, proceeds: 100_000_00, channel: 'mpesa' });
    expect(bookValue).toBe(86_666_67);
    expect(gain).toBe(13_333_33);
    expect(net(entry)).toEqual({ '6700': 3_333_33, '1505': 30_000_00, '1020': 100_000_00, '1500': -120_000_00, '4520': -13_333_33 });
    expect(() => ledger().post(entry)).not.toThrow();
  });

  it('a sale below book value is a loss; output VAT on a standard-rated sale goes to 2100', () => {
    const { entry, gain, vat } = disposalEntry({ ...base, accumulated: 30_000_00, catchUp: 0, proceeds: 50_000_00, channel: 'bank', vat: 'standard' });
    expect(gain).toBe(-40_000_00);
    expect(vat).toBe(8_000_00);
    expect(net(entry)).toEqual({ '1505': 30_000_00, '1010': 58_000_00, '7020': 40_000_00, '1500': -120_000_00, '2100': -8_000_00 });
    expect(() => ledger().post(entry)).not.toThrow();
  });

  it('a write-off loses the whole book value; a sale needs to say where the money went', () => {
    const { entry, gain } = disposalEntry({ ...base, accumulated: 100_000_00, catchUp: 0, proceeds: 0, channel: null });
    expect(gain).toBe(-20_000_00);
    expect(net(entry)).toEqual({ '1505': 100_000_00, '7020': 20_000_00, '1500': -120_000_00 });
    expect(code(() => disposalEntry({ ...base, accumulated: 0, catchUp: 0, proceeds: 10, channel: null }))).toBe('INVALID_LINE');
    expect(code(() => disposalEntry({ ...base, accumulated: 100_000_00, catchUp: 30_000_00, proceeds: 0, channel: null }))).toBe('INVALID_AMOUNT');
  });

  it('a fully depreciated asset sold for exactly nothing leaves no gain or loss', () => {
    const { entry, gain } = disposalEntry({ ...base, accumulated: 120_000_00, catchUp: 0, proceeds: 0, channel: null });
    expect(gain).toBe(0);
    expect(net(entry)).toEqual({ '1505': 120_000_00, '1500': -120_000_00 });
  });
});

describe('capital allowances (draft, unreviewed)', () => {
  it('is marked draft and cites the Act and KRA', () => {
    expect(KENYA_CAPITAL_ALLOWANCES.status).toBe('draft-unreviewed');
    expect(KENYA_CAPITAL_ALLOWANCES.sources.some((s) => s.url.startsWith('https://www.kra.go.ke/'))).toBe(true);
    for (const s of KENYA_CAPITAL_ALLOWANCES.sources) expect(s.checked).toBe('2026-12-17');
    expect(allowanceClass('computers').rateBp).toBe(2500);
    expect(allowanceClass('furniture').rateBp).toBe(1000);
    expect(allowanceClass('motor_vehicles').rateBp).toBe(2500);
    expect(code(() => allowanceClass('yachts'))).toBe('UNKNOWN_CLASS');
  });

  it('equal instalments: the rate on cost each year from the year of first use until used up', () => {
    const cls = allowanceClass('computers');
    const years = [2026, 2027, 2028, 2029, 2030].map((year) => taxAllowanceFor({ cost: 120_000_00, firstYear: 2026, year, cls }));
    expect(years.map((y) => y.allowance)).toEqual([30_000_00, 30_000_00, 30_000_00, 30_000_00, 0]);
    expect(years[2]).toEqual({ writtenDownStart: 60_000_00, allowance: 30_000_00, writtenDownEnd: 30_000_00, balancing: null });
    expect(taxAllowanceFor({ cost: 120_000_00, firstYear: 2026, year: 2025, cls }).allowance).toBe(0);
  });

  it('50% in the first year, then 25% a year on what is left', () => {
    const cls = allowanceClass('manufacturing_machinery');
    const years = [2026, 2027, 2028, 2029, 2030, 2031].map((year) => taxAllowanceFor({ cost: 1_000_000_00, firstYear: 2026, year, cls }).allowance);
    expect(years).toEqual([500_000_00, 125_000_00, 125_000_00, 125_000_00, 125_000_00, 0]);
  });

  it('in the year of disposal: no allowance, and the sale price less the written-down value', () => {
    const cls = allowanceClass('furniture');
    const y = taxAllowanceFor({ cost: 100_000_00, firstYear: 2024, year: 2026, cls, disposal: { year: 2026, proceeds: 90_000_00 } });
    expect(y).toEqual({ writtenDownStart: 80_000_00, allowance: 0, writtenDownEnd: 0, balancing: 10_000_00 });
    const loss = taxAllowanceFor({ cost: 100_000_00, firstYear: 2024, year: 2026, cls, disposal: { year: 2026, proceeds: 0 } });
    expect(loss.balancing).toBe(-80_000_00);
  });
});
