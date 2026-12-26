import type { Kit } from './gate2-kit.js';

/**
 * A price list for tests. The figures are nobody's prices: round numbers, chosen to be told apart. Published
 * as `npm run plans` does, by the owner of the schema.
 */
export const TEST_LIST = { starter: [120_000, 11_000, 3], growth: [240_000, 22_000, 5], business: [360_000, 33_000, 10] } as const;
export async function publish(pg: Kit['pg'], change: Partial<Record<keyof typeof TEST_LIST, readonly [number, number, number]>> = {}, from?: string): Promise<void> {
  const day = from ?? (await pg.query<{ d: string }>(`select nairobi_today()::text as d`)).rows[0]!.d;
  const common = { payrollPersonMinor: 700, vatIncluded: false, effectiveFrom: day };
  const list = Object.entries({ ...TEST_LIST, ...change }).map(([plan, [yearlyMinor, monthlyMinor, seats]]) => ({ plan, yearlyMinor, monthlyMinor, seats, ...common }));
  await pg.query(`select publish_plans($1::jsonb, 'A Tester')`, [JSON.stringify([...list, { plan: 'enterprise', yearlyMinor: null, monthlyMinor: null, seats: null, ...common }])]);
}
/** Terms agreed by hand, with this many seats: the short way to a limit in a test. */
export const agree = (pg: Kit['pg'], companyId: string, seats: number | null, plan = 'enterprise') =>
  pg.query(`select agree_terms($1::uuid, $2::jsonb, 'A Tester')`, [companyId, JSON.stringify({ plan, cycle: 'yearly', seats })]);
