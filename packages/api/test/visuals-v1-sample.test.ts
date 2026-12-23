import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SAMPLE_NAME, createSampleCompany } from '../src/sample/company.js';
import { actIn, type SeedContext } from '../src/sample/kit.js';
import { addModuleSamples } from '../src/sample/modules.js';
import { SecretBox } from '../src/security/crypto.js';
import { listPayRuns } from '../src/services/payroll.js';
import { listEmployees, listLeave } from '../src/services/people.js';
import { listProjects, listTasks, timeByPerson } from '../src/services/projects.js';
import { loadLayout, loadRows, loadTotals } from '@/lib/viz/load';
import { paceLayout, paceTotals } from '@/lib/viz/pace';
import { headlineRun, payStackLayout, runCost, runGroups } from '@/lib/viz/payStack';
import { onTeam, rcWindow, rollCallLayout, rollCallTotals, rollCallWeeks } from '@/lib/viz/rollCall';
import { addDays, mondayOf } from '@/lib/viz/time';

// The round-2 visuals (Part V1) on the sample company: every pay run's parts add up to its gross
// pay, and each visual's total line equals the table under it.

const TODAY = '2026-12-17';
let pg: PGlite;
let ctx: SeedContext;

beforeAll(async () => {
  // The app and the database share one clock, as in the sample-data test.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T06:00:00Z`), shouldAdvanceTime: true });
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ('owner@seed.test', 'Sample Owner') returning id`);
  const owner = { id: rows[0]!.id, email: 'owner@seed.test', name: 'Sample Owner' };
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { onlinePayments: true });
  const made = await createSampleCompany(pg, deps, owner);
  ctx = { pg, deps, owner, today: TODAY, companyId: made.companyId, named: SAMPLE_NAME };
  await addModuleSamples(ctx);
}, 600_000);
afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

describe('visuals, part V1, on the sample company', () => {
  const asOwner = <T>(fn: Parameters<ReturnType<typeof actIn>>[1]) => actIn(ctx)(ctx.owner.id, fn) as Promise<T>;

  it('Pay Stack: each run’s net pay and deductions make its gross pay, with nothing left over', async () => {
    const list = await asOwner<Awaited<ReturnType<typeof listPayRuns>>>((sql, a) => listPayRuns(sql, ctx.deps, a));
    expect(list.runs.length).toBeGreaterThanOrEqual(3);
    for (const r of list.runs) {
      const g = runGroups(r);
      expect(g.other, r.period).toBe(0);
      expect(g.staff + g.taken, r.period).toBe(r.gross);
      expect(g.employer, r.period).toBe(r.employerCost);
    }
    // The total line is the latest approved run's row: gross pay and the employer's costs.
    const head = headlineRun(list.runs, null)!;
    expect(head.status).toBe('approved');
    expect(head.period).toBe('2026-11');
    expect(runCost(head)).toBe(head.gross + head.employerCost);
    const layout = payStackLayout(list.runs, 900);
    expect(layout.columns.map((c) => c.run.period)).toEqual(list.runs.map((r) => r.period).sort());
    expect(layout.columns[layout.columns.length - 1]!.run.status).toBe('draft');
  });

  it('Roll Call: the people counted are the table’s rows, and every request in the window is drawn', async () => {
    const people = await asOwner<Awaited<ReturnType<typeof listEmployees>>>((sql, a) => listEmployees(sql, a));
    const { from, to } = rcWindow(TODAY);
    expect(from).toBe('2026-12-14');
    expect(to).toBe('2027-01-24');
    const leave = (await asOwner<Awaited<ReturnType<typeof listLeave>>>((sql, a) => listLeave(sql, a, undefined, { from, to }))).requests;
    const employees = people.employees as Parameters<typeof rollCallLayout>[0]['employees'];
    const rows = onTeam(employees);
    const t = rollCallTotals(rows, leave as never, TODAY);
    expect(t.people).toBe(employees.filter((e) => e.status !== 'left').length);
    expect(t.divisions).toBe(new Set(rows.map((e) => e.division ?? '')).size);
    expect(t.awayThisWeek).toBe(1); // Mercy, this week
    expect(t.waiting).toBe(2);
    const layout = rollCallLayout({ employees, leave: leave as never, from, to, x1: 900 });
    const drawn = leave.filter((l) => (l.status === 'approved' || l.status === 'pending') && rows.some((e) => e.id === l.employeeId));
    expect(layout.bars.map((b) => b.leave.id).sort()).toEqual(drawn.map((l) => l.id).sort());
    expect(layout.rows.filter((r) => r.kind === 'person')).toHaveLength(rows.length);
    // Pins: a start, or a fixed-term contract's end, inside the six weeks.
    const inside = (iso: string | null) => !!iso && iso >= from && iso <= to;
    expect(layout.pins.map((p) => p.id).sort()).toEqual([
      ...rows.filter((e) => inside(e.startDate)).map((e) => `starts:${e.id}`),
      ...rows.filter((e) => e.contractType === 'fixed_term' && inside(e.endDate)).map((e) => `ends:${e.id}`),
    ].sort());
    // The narrow form lists the same requests week by week.
    const weeks = rollCallWeeks(employees, leave as never, from, to, TODAY);
    expect(weeks).toHaveLength(6);
    expect(new Set(weeks.flatMap((w) => w.entries.map((e) => e.leave.id)))).toEqual(new Set(drawn.map((l) => l.id)));
  });

  it('Pace and Load: totals equal the projects table and the open project tasks', async () => {
    const projects = await asOwner<Awaited<ReturnType<typeof listProjects>>>((sql, a) => listProjects(sql, ctx.deps, a));
    const t = paceTotals(projects as never);
    expect(t.drawn + t.cancelled).toBe(projects.length);
    expect(t.budgeted).toBe(projects.filter((p) => p.status !== 'cancelled').reduce((s, p) => s + (p.budget ?? 0), 0));
    expect(t.used).toBe(projects.filter((p) => p.status !== 'cancelled').reduce((s, p) => s + p.timeValue, 0));
    const pace = paceLayout(projects as never, TODAY, 1000);
    expect(pace.rows).toHaveLength(projects.filter((p) => p.status !== 'cancelled').length);
    // The Today line sits inside the calendar.
    expect(pace.from <= TODAY && TODAY <= pace.to).toBe(true);

    const tasks = await asOwner<Awaited<ReturnType<typeof listTasks>>>((sql, a) => listTasks(sql, a, { open: true }));
    const rows = loadRows(tasks as never, TODAY);
    const lt = loadTotals(rows);
    const inProjects = tasks.filter((x) => x.projectId !== null);
    expect(lt.open).toBe(inProjects.length);
    expect(lt.late).toBe(inProjects.filter((x) => x.dueDate !== null && x.dueDate < TODAY).length);
    expect(lt.late).toBeGreaterThan(0);
    const layout = loadLayout(rows, 900, false);
    expect(layout.rows.reduce((s, r) => s + r.blocks.length + r.overflow, 0)).toBe(lt.open);

    const monday = mondayOf(TODAY);
    const hours = await asOwner<Awaited<ReturnType<typeof timeByPerson>>>((sql, a) => timeByPerson(sql, a, { from: monday, to: addDays(monday, 6) }));
    const { rows: raw } = await pg.query<{ h: string }>(
      `select coalesce(sum(hours), 0)::text as h from time_entries where company_id = $1 and entry_date between $2::date and $3::date`, [ctx.companyId, monday, addDays(monday, 6)]);
    expect(hours.reduce((s, r) => s + r.hours, 0)).toBeCloseTo(Number(raw[0]!.h), 2);
  });
});
