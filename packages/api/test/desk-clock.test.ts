import { KENYA_PUBLIC_HOLIDAYS } from '@axyon/ledger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addWorkingMinutes, DEFAULT_HOURS, workingMinutesBetween, type WeekHours } from '../src/services/desk-clock.js';
import { makeKit, refusal, type Kit } from './gate2-kit.js';

// The help desk's clock, twice: the pure module the screens use, and the database's own, which keeps the due
// times (migration 0045). Every case here runs through both.

/** A moment in Nairobi. */
const at = (s: string) => new Date(`${s.replace(' ', 'T')}:00+03:00`);
const day = (opens: number, closes: number) => ({ opens: opens * 60, closes: closes * 60 });
const SATURDAYS: WeekHours = [day(8, 17), day(8, 17), day(8, 17), day(8, 17), day(8, 17), day(9, 13), null];
const NIGHT_AND_DAY: WeekHours = Array.from({ length: 7 }, () => ({ opens: 0, closes: 1440 }));
const HOURS = 60;

let kit: Kit;
const columns = (h: WeekHours) => [h.map((d) => d?.opens ?? null), h.map((d) => d?.closes ?? null)] as const;
const dbAdd = async (from: Date, minutes: number, h: WeekHours) =>
  (await kit.pg.query<{ t: Date }>(`select desk_work_add($1::timestamptz, $2::int, $3::int[], $4::int[]) as t`, [from.toISOString(), minutes, ...columns(h)])).rows[0]!.t.getTime();
const dbBetween = async (a: Date, b: Date, h: WeekHours) =>
  (await kit.pg.query<{ n: number }>(`select desk_work_between($1::timestamptz, $2::timestamptz, $3::int[], $4::int[]) as n`, [a.toISOString(), b.toISOString(), ...columns(h)])).rows[0]!.n;

beforeAll(async () => { kit = await makeKit(Date.now()); }, 60_000);
afterAll(async () => { await kit?.close(); });

describe('when something is due', () => {
  it.each<[string, string, number, WeekHours, string]>([
    ['within a day', '2026-12-22 09:00', 2 * HOURS, DEFAULT_HOURS, '2026-12-22 11:00'],
    ['across a night', '2026-12-22 16:30', 1 * HOURS, DEFAULT_HOURS, '2026-12-23 08:30'],
    ['to the very end of a day, not the next morning', '2026-12-22 15:00', 2 * HOURS, DEFAULT_HOURS, '2026-12-22 17:00'],
    ['across a weekend', '2026-12-18 16:00', 2 * HOURS, DEFAULT_HOURS, '2026-12-21 09:00'],
    ['raised on a Sunday', '2026-12-20 14:00', 1 * HOURS, DEFAULT_HOURS, '2026-12-21 09:00'],
    ['raised before work', '2026-12-22 05:10', 1 * HOURS, DEFAULT_HOURS, '2026-12-22 09:00'],
    ['raised after work', '2026-12-22 21:45', 1 * HOURS, DEFAULT_HOURS, '2026-12-23 09:00'],
    ['across Christmas and the weekend after it', '2026-12-24 16:00', 2 * HOURS, DEFAULT_HOURS, '2026-12-28 09:00'],
    ['raised on Christmas Day', '2026-12-25 10:00', 1 * HOURS, DEFAULT_HOURS, '2026-12-28 09:00'],
    ['over New Year’s Day', '2026-12-31 16:59', 2, DEFAULT_HOURS, '2027-01-04 08:01'],
    ['over a day off in place of a Sunday', '2027-10-08 16:00', 2 * HOURS, DEFAULT_HOURS, '2027-10-12 09:00'],
    ['with Saturday mornings', '2026-12-18 16:00', 4 * HOURS, SATURDAYS, '2026-12-19 12:00'],
    ['Boxing Day on a working Saturday', '2026-12-24 16:00', 2 * HOURS, SATURDAYS, '2026-12-28 09:00'],
    ['a normal request, three working days', '2026-12-21 10:00', 24 * HOURS, DEFAULT_HOURS, '2026-12-23 16:00'],
    ['with nobody ever asleep', '2026-12-22 23:30', 1 * HOURS, NIGHT_AND_DAY, '2026-12-23 00:30'],
  ])('%s', async (_what, from, minutes, hours, due) => {
    expect(addWorkingMinutes(at(from), minutes, hours)).toEqual(at(due));
    expect(await dbAdd(at(from), minutes, hours)).toBe(at(due).getTime());
    expect(workingMinutesBetween(at(from), at(due), hours)).toBe(minutes);
    expect(await dbBetween(at(from), at(due), hours)).toBe(minutes);
  });

  it('counts nothing between two moments nobody works, and nothing backwards', async () => {
    for (const [a, b] of [['2026-12-25 09:00', '2026-12-27 18:00'], ['2026-12-22 18:00', '2026-12-23 07:00'], ['2026-12-23 12:00', '2026-12-22 12:00']] as const) {
      expect(workingMinutesBetween(at(a), at(b), DEFAULT_HOURS)).toBe(0);
      expect(await dbBetween(at(a), at(b), DEFAULT_HOURS)).toBe(0);
    }
  });
});

describe('the module and the database', () => {
  it('have the same holidays', async () => {
    const { rows } = await kit.pg.query<{ day: string; name: string }>(`select day::text as day, name from kenya_holidays order by day`);
    expect(rows).toEqual(KENYA_PUBLIC_HOLIDAYS.map((h) => ({ day: h.date, name: h.name })));
  });

  it('agree on 400 moments, targets and weeks picked at random', async () => {
    // A fixed seed, so a failure can be run again.
    let x = 20261224;
    const rand = (n: number) => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return x % n; };
    for (let i = 0; i < 400; i++) {
      const week: WeekHours = Array.from({ length: 7 }, (_, d) => {
        if (d !== 2 && rand(4) === 0) return null;
        const opens = rand(700);
        return { opens, closes: opens + 300 + rand(1440 - 300 - opens) };
      });
      const from = new Date(Date.parse('2026-01-01T00:00:00Z') + rand(700) * 86_400_000 + rand(86_400) * 1000);
      const minutes = 1 + rand(6000);
      const to = new Date(from.getTime() + rand(40 * 86_400) * 1000);
      const label = JSON.stringify({ i, week, from, minutes, to });
      expect(await dbAdd(from, minutes, week), label).toBe(addWorkingMinutes(from, minutes, week).getTime());
      expect(await dbBetween(from, to, week), label).toBe(workingMinutesBetween(from, to, week));
    }
  }, 60_000);

  it('refuse a week that no due time could be found in', async () => {
    const ok = async (o: unknown, c: unknown) => (await kit.pg.query<{ ok: boolean | null }>(`select desk_hours_ok($1::int[], $2::int[]) as ok`, [o, c])).rows[0]!.ok ?? false;
    const none = Array(7).fill(null);
    expect(await ok(...columns(DEFAULT_HOURS))).toBe(true);
    for (const [o, c] of [[none, none], [[480], [1020]], [[480, ...none.slice(1)], [700, ...none.slice(1)]], [[480, ...none.slice(1)], none], [[1000, 0, 0, ...none.slice(3)], [900, 1440, 1440, ...none.slice(3)]], [[-5, 0, 0, ...none.slice(3)], [900, 1440, 1440, ...none.slice(3)]]]) expect(await ok(o, c), JSON.stringify([o, c])).toBe(false);
    expect((await refusal(() => kit.pg.query(`insert into desk_settings (company_id, opens, closes) values (gen_random_uuid(), $1, $1)`, [none])))?.code).toBe('23514');
  });
});
