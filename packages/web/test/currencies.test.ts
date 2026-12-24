import { kindOf, usedFor } from '@/lib/moneyAccounts';
import { describe, expect, it } from 'vitest';
import { atRate, farFromRate, impliedRate, isRate, isWeekend, kesAt, showRate } from '@/lib/currencies';

describe('dollars on screen', () => {
  it('shows a rate with at least two decimals and loses none it has', () => {
    expect(['129.000000', '129.450000', '129.123456', '129.100000'].map(showRate)).toEqual(['129.00', '129.45', '129.123456', '129.10']);
    expect(['129', '129.45', ' 129.5 '].every(isRate)).toBe(true);
    expect(['129,4', '1e2', '', '1290', '129.1234567'].some(isRate)).toBe(false);
  });
  it('works shillings out as the books do, and says when two amounts are far apart', () => {
    expect(kesAt(500_000, '129.000000')).toBe(64_500_000);
    expect(kesAt(-1, '129')).toBeNull();
    expect([12_899, 12_900, 12_901, 12_898, 12_902].map((k) => atRate(k, 100, '129'))).toEqual([true, true, true, false, false]);
    expect(farFromRate(13_545, 100, '129')).toBe(false);
    expect(farFromRate(13_546, 100, '129')).toBe(true);
    expect(impliedRate(64_500_000, 500_000)).toBe('129.0000');
    expect(impliedRate(1000, 3)).toBe('333.3333');
    expect(isWeekend('2026-12-26')).toBe(true);
    expect(isWeekend('2026-12-24')).toBe(false);
  });
});

describe('Settings › Money accounts', () => {
  it('says which accounts hold dollars', () => {
    expect(kindOf({ kind: 'bank', currency: 'USD' })).toBe('Bank account, in US dollars');
    expect(kindOf({ kind: 'bank', currency: 'KES' })).toBe('Bank account');
    expect(usedFor({ kind: 'bank', standard: false, currency: 'USD' })).toContain('dollars');
  });
});
