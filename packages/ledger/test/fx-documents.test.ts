import { describe, expect, it } from 'vitest';
import { creditForeign, creditNoteEntry, dollarTotals, foreignLine, invoiceEntry, rulesFor, sumForeign, toKes, type VatCode } from '../src/index.js';

// Dollar documents (part FX-2). The same figures are compared with the database's own over 100,000 lines
// in packages/api/test/fx-documents-guard.test.ts.

const pack = rulesFor('2026-12-26');
const some = (from: number, to: number) => from + Math.floor(Math.random() * (to - from + 1));

describe('a line in dollars', () => {
  it('is worth its dollars at the rate, with VAT on each currency’s own amount', () => {
    expect(foreignLine(100_000, 'standard', '129', pack)).toEqual({ fxNet: 100_000, fxVat: 16_000, net: 12_900_000, vat: 2_064_000 });
    expect(foreignLine(100_000, 'reduced', '129', pack)).toMatchObject({ fxVat: 8_000, vat: 1_032_000 });
    expect(foreignLine(100_000, 'exempt', '129.2575', pack)).toEqual({ fxNet: 100_000, fxVat: 0, net: 12_925_750, vat: 0 });
    // The two ways to the VAT differ here by 62 cents: this one is 16% of the shillings.
    const odd = foreignLine(2_803_928, 'standard', '129', pack);
    expect(odd.vat - toKes(odd.fxVat, '129')).toBe(62);
  });
  it('refuses more than can be worked out exactly', () => {
    expect(() => foreignLine(1_000_000_000_000, 'standard', '129', pack)).toThrow('too large');
    expect(() => foreignLine(1.5, 'standard', '129', pack)).toThrow();
  });
});

describe('crediting a line in parts', () => {
  it('comes back to nil in all four figures, over 20,000 lines in two to five parts', () => {
    const codes: VatCode[] = ['standard', 'reduced', 'zero', 'exempt'];
    let wrong = 0;
    for (let i = 0; i < 20_000; i++) {
      const rate = `${some(20, 999)}.${String(some(0, 999_999)).padStart(6, '0')}`;
      const code = codes[i % 4]!;
      const line = some(5, i % 2 ? 400 : 5_000_000);
      const parts = [];
      let left = line;
      for (let n = some(1, 4); n > 0 && left > 1; n--) {
        const take = some(1, left - 1);
        parts.push(creditForeign(left, take, code, rate, pack));
        left -= take;
      }
      parts.push(creditForeign(left, left, code, rate, pack));
      const whole = foreignLine(line, code, rate, pack);
      if (JSON.stringify(sumForeign(parts)) !== JSON.stringify(whole) || parts.some((p) => p.net < 1 || p.vat < 0 || p.fxVat < 0)) wrong++;
    }
    expect(wrong).toBe(0);
  });
  it('gives back no more than is left', () => {
    for (const bad of [0, 101, 0.5]) expect(() => creditForeign(100, bad, 'standard', '129', pack)).toThrow('left to credit');
  });
});

describe('the entries', () => {
  const line = { description: 'Advice', net: 12_900_000, vat: 'standard' as const, revenueAccount: '4010' };
  const base = { id: 'x', number: 'INV-1', date: '2026-12-26', client: 'CL-1', lines: [line], preparedBy: 'a' };
  it('carry the dollars on what the client owes, and nowhere else', () => {
    const fx = { currency: 'USD' as const, amount: 116_000 };
    expect(invoiceEntry({ ...base, foreign: fx }).lines.map((l) => [l.account, l.debit ?? 0, l.credit ?? 0, l.fx])).toEqual([['1100', 14_964_000, 0, fx], ['4010', 0, 12_900_000, undefined], ['2100', 0, 2_064_000, undefined]]);
    expect(creditNoteEntry({ ...base, invoiceId: 'i', foreign: fx }).lines.find((l) => l.account === '1100')).toMatchObject({ credit: 14_964_000, fx });
    expect(invoiceEntry(base).lines.some((l) => 'fx' in l)).toBe(false);
  });
  it('a repeating invoice is added up in dollars', () => {
    expect(dollarTotals([{ fx: { net: 100_000 }, vat: 'standard' }, { fx: { net: 50 }, vat: 'zero' }], '2026-12-26')).toEqual({ net: 100_050, vat: 16_000, gross: 116_050 });
  });
});
