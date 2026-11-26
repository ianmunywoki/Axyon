import { describe, expect, it } from 'vitest';
import { addDaysIso, formatMoney, parseMoney } from '../lib/money';

describe('money in the interface', () => {
  it('reads what people type as cents', () => {
    expect(parseMoney('120,000')).toBe(12_000_000);
    expect(parseMoney('47650.5')).toBe(4_765_050);
    expect(parseMoney('KES 1,200.05')).toBe(120_005);
    expect(parseMoney(' 0.01 ')).toBe(1);
  });

  it('refuses anything ambiguous', () => {
    for (const bad of ['', 'abc', '1.234', '-5', '0', '1e5', '12.3.4', '١٢٣']) expect(parseMoney(bad)).toBeNull();
  });

  it('writes money with its currency', () => {
    expect(formatMoney(11_600_000)).toBe('KES 116,000.00');
    expect(formatMoney(-500)).toBe('−KES 5.00');
    expect(addDaysIso('2026-11-19', 30)).toBe('2026-12-19');
  });
});
