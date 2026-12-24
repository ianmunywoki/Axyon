import { describe, expect, it } from 'vitest';
import { fxBeyond, impliedRate, kesBeyond, Ledger, rateMillionths, toKes, type Account } from '../src/index.js';

// Foreign amounts in the engine (part FX-1). toKes is compared with the database's fx_to_kes over
// 100,000 pairs in packages/api/test/fx-guard.test.ts.

const chart: Account[] = [
  { code: '1010', name: 'Bank', type: 'asset', statementLine: 'Cash', currency: 'KES' },
  { code: '1015', name: 'Dollars', type: 'asset', statementLine: 'Cash', currency: 'USD' },
  { code: '3400', name: 'Opening', type: 'equity', statementLine: 'Equity' },
];
const entry = (lines: object[]) => ({ date: '2026-12-24', memo: 'x', preparedBy: 'a', lines: lines as never });
const usd = (amount: number) => ({ fx: { currency: 'USD' as const, amount } });

describe('rates and rounding', () => {
  it('rounds half away from zero, once for each line, in whole numbers', () => {
    expect(toKes(100_000, '129')).toBe(12_900_000);
    expect(toKes(1, '129.5')).toBe(130);
    expect(toKes(1, '129.499999')).toBe(129);
    expect(toKes(0, '129')).toBe(0);
    // Past 2^53 in the product, exact in the answer (must 4).
    expect(toKes(1_000_000_000_000, '999.999999')).toBe(999_999_999_000_000);
    // A total is the sum of its rounded lines, not a rounded total.
    expect(toKes(1, '129.5') + toKes(1, '129.5')).toBe(260);
    expect(toKes(2, '129.5')).toBe(259);
  });
  it('reads a rate as text and nothing else', () => {
    expect(rateMillionths('129.4')).toBe(129_400_000n);
    for (const bad of ['', '0', '1e2', '129,4', '129.1234567', '-1', ' 129', 129 as never]) expect(() => rateMillionths(bad), String(bad)).toThrow(/rate/);
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => toKes(bad, '129')).toThrow();
  });
  it('5% is not over 5%', () => {
    expect(fxBeyond(105n, 100n, 5)).toBe(false);
    expect(fxBeyond(10_501n, 10_000n, 5)).toBe(true);
    expect([impliedRate(1000, 3), impliedRate(13_120_000, 100_000, 6), impliedRate(1, 0)]).toEqual(['333.3333', '131.200000', '']);
    expect(kesBeyond(15_480, 100, '129', 20)).toBe(false);
    expect(kesBeyond(15_481, 100, '129', 20)).toBe(true);
  });
});

describe('the engine', () => {
  const ledger = (accounts = chart) => new Ledger({ companyId: 'c', accounts });
  it('asks a foreign account for its amount, refuses one on a KES account, and reverses it whole', () => {
    const l = ledger();
    expect(() => l.check(entry([{ account: '1015', debit: 129 }, { account: '3400', credit: 129 }]))).toThrow(/needs its USD amount/);
    expect(() => l.check(entry([{ account: '1010', debit: 129, ...usd(1) }, { account: '3400', credit: 129 }]))).toThrow(/shillings only/);
    expect(() => l.check(entry([{ account: '1015', debit: 129, ...usd(-1) }, { account: '3400', credit: 129 }]))).toThrow(/can't be used/);
    const e = l.post(entry([{ account: '1015', debit: 129, ...usd(1) }, { account: '3400', credit: 129 }]));
    const back = l.reverse(e.id, { date: '2026-12-24', by: 'a', reason: 'typed twice' });
    expect(back.lines[0]).toMatchObject({ account: '1015', debit: 0, credit: 129, fx: { currency: 'USD', amount: 1 } });
    expect('fx' in back.lines[1]!).toBe(false);
  });
  it('asks nothing of an account it was given no currency for, so old entries are replayed as they were', () => {
    const l = ledger(chart.map(({ currency: _, ...a }) => a));
    expect(l.post(entry([{ account: '1015', debit: 129 }, { account: '3400', credit: 129 }])).lines).toHaveLength(2);
  });
});
