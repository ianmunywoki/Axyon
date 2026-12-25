import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { addDaysIso, formatMoney, moneyDigits, parseMoney } from '../lib/money';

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
    expect(formatMoney(11_600_000)).toBe('KES\u00a0116,000.00');
    expect(formatMoney(-500)).toBe('−KES\u00a05.00');
    expect(moneyDigits(-4_765_050)).toBe('−47,650.50');
    expect(addDaysIso('2026-11-19', 30)).toBe('2026-12-19');
  });

  it('never lets the figure fall to the next line: no page writes "KES" and a figure with an ordinary space', () => {
    const web = fileURLToPath(new URL('../', import.meta.url));
    const files = ['app', 'components', 'lib'].flatMap((d) => readdirSync(`${web}${d}`, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => `${d}/${f}`));
    expect(files.length).toBeGreaterThan(150);
    const loose = files.flatMap((f) => readFileSync(`${web}${f}`, 'utf8').split('\n')
      .flatMap((l, i) => (!/^\s*(\/\/|\/?\*)/.test(l) && /KES (\$?\{(?!etims)|\d)/.test(l) ? [`${f}:${i + 1}`] : [])));
    expect(loose).toEqual([]);
  });
});
