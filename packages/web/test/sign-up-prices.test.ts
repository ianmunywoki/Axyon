import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// No price of Axyon's own is written in the code: an unconfirmed one would be an offer RADD never made
// (docs/DECISIONS.md, 25 Dec 2026). Prices are data that Ian publishes.
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const PRICE = /(?:KES|KSh|Ksh)\W{0,8}\d|\\u00a0\d|\d{1,3},\d{3}|\d\s*(?:a|per)\s+(?:month|year)/;

describe('prices of plans', () => {
  it('are not on the sign-up page, nor in the code that signs a company up', () => {
    for (const f of ['web/app/signup/page.tsx', 'web/components/AuthFrame.tsx', 'api/src/services/onboarding.ts']) expect(read(f).match(PRICE)?.[0], f).toBeUndefined();
    for (const old of ['KES\\u00a04,900 a month', 'from KES 150,000', '14,900', 'KES 49 per year']) expect(old).toMatch(PRICE);
  });

  it('stand beside a plan name nowhere in the web app', () => {
    const files = ['web/app', 'web/components', 'web/lib'].flatMap((d) => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => join(d, f)));
    const beside = /\b(?:Starter|Growth|Business|Enterprise)\b[^\n]{0,40}(?:KES|KSh|\d{1,3},\d{3})/;
    expect(files.filter((f) => beside.test(read(f)))).toEqual([]);
    expect(files.length).toBeGreaterThan(100);
  });

  it('are not needed to sign up: the page says so, and offers no plan that is agreed by hand', () => {
    const page = read('web/app/signup/page.tsx');
    expect(page).toContain('Prices aren’t published yet');
    // Nor is a free month or a promise about paying RADD's word yet.
    for (const f of ['web/app/signup/page.tsx', 'web/app/sign-in/page.tsx']) expect(read(f)).not.toMatch(/month free|one-month|asked to pay/i);
    expect([...page.matchAll(/value: '([a-z]+)'/g)].map((m) => m[1])).toEqual(['starter', 'growth', 'business']);
  });
});
