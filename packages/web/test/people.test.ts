import { describe, expect, it } from 'vitest';
import { days, monthName } from '@/lib/people';

describe('people and payroll wording', () => {
  it('names a pay month in full', () => {
    expect(monthName('2026-12')).toBe('December 2026');
    expect(monthName('2027-01')).toBe('January 2027');
  });
  it('writes days of leave plainly', () => {
    expect(days(1)).toBe('1 day');
    expect(days(4)).toBe('4 days');
    expect(days(1.75)).toBe('1.75 days');
    expect(days(10.5)).toBe('10.5 days');
  });
});
