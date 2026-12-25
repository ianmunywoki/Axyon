import { describe, expect, it } from 'vitest';
import { entranceStep, newEntrance } from '../lib/viz/entrance';
import { LD_MAX_BLOCKS, type LdTask, loadLayout, loadRows, loadTotals, taskKind } from '../lib/viz/load';
import { elapsedShare, isLate, paceLabel, paceLayout, paceOrder, paceTotals, type PcProject, projectMatches } from '../lib/viz/pace';
import { changeFromBefore, headlineRun, niceTicks, payStackLayout, type PsRun, runGroups, spreadLabels } from '../lib/viz/payStack';
import { keyOf, parseKey } from '../lib/viz/pick';
import {
  daysInWeek, leaveWords, rcMatchesEmployee, rcMatchesLeave, type RcEmployee, type RcLeave, rcWindow, rollCallKeys, rollCallLayout, rollCallTotals,
  rollCallWeeks, weekName,
} from '../lib/viz/rollCall';

// Part V1 of the round-2 visuals: the pure layouts behind Roll Call, Pay Stack, Pace and Load.

const TODAY = '2026-12-17'; // Thursday; the week runs 14 to 20 December

const emp = (id: string, division: string | null, extra: Partial<RcEmployee> = {}): RcEmployee => ({
  id, name: `Person ${id}`, division, status: 'active', contractType: 'permanent', startDate: '2022-01-10', endDate: null, ...extra,
});
const lv = (id: string, employeeId: string, startDate: string, endDate: string, status: RcLeave['status'] = 'approved'): RcLeave => ({
  id, employeeId, employee: `Person ${employeeId}`, typeName: 'Annual leave', startDate, endDate, days: 1, status,
});

describe('Roll Call', () => {
  const { from, to } = rcWindow(TODAY);
  const team = [emp('a', 'Digital'), emp('b', 'Digital'), emp('c', 'Cybersecurity'), emp('d', null), emp('gone', 'Digital', { status: 'left' })];
  const leave = [
    lv('l1', 'a', '2026-12-14', '2026-12-18'),
    lv('l2', 'b', '2026-12-16', '2026-12-22', 'pending'),
    lv('l3', 'c', '2026-12-17', '2026-12-17'),
    lv('l4', 'a', '2027-01-20', '2027-02-05'), // runs past the window
    lv('l5', 'c', '2026-12-10', '2026-12-14'), // starts before it
    lv('l6', 'd', '2026-12-15', '2026-12-15', 'declined'),
    lv('l7', 'gone', '2026-12-15', '2026-12-16'),
  ];

  it('shows six weeks from this Monday, and moves four weeks at a time', () => {
    expect(rcWindow(TODAY)).toEqual({ from: '2026-12-14', to: '2027-01-24' });
    expect(rcWindow(TODAY, 4)).toEqual({ from: '2027-01-11', to: '2027-02-21' });
    expect(rcWindow('2026-12-20', -4).from).toBe('2026-11-16');
  });

  it('counts people, divisions, who is away this week and what is waiting', () => {
    const people = team.filter((e) => e.status !== 'left');
    expect(rollCallTotals(people, leave, TODAY)).toEqual({ people: 4, divisions: 3, awayThisWeek: 2, waiting: 1 });
    // For a pick, only the table's rows count.
    expect(rollCallTotals(people.filter((e) => e.division === 'Digital'), leave, TODAY)).toEqual({ people: 2, divisions: 1, awayThisWeek: 1, waiting: 1 });
  });

  it('draws approved and waiting leave in the window, with square ends where it runs past', () => {
    const L = rollCallLayout({ employees: team, leave, from, to, x1: 570 });
    expect(L.dayW).toBe(10);
    expect(L.bars.map((b) => b.leave.id).sort()).toEqual(['l1', 'l2', 'l3', 'l4', 'l5']);
    const l4 = L.bars.find((b) => b.leave.id === 'l4')!;
    expect([l4.clipL, l4.clipR]).toEqual([false, true]);
    expect(l4.x + l4.w).toBeLessThanOrEqual(570);
    const l5 = L.bars.find((b) => b.leave.id === 'l5')!;
    expect([l5.clipL, l5.clipR, l5.x]).toEqual([true, false, 150]);
    // Divisions A to Z, "No division" last; nobody who has left.
    expect(L.rows.filter((r) => r.kind === 'division').map((r) => (r.kind === 'division' ? r.label : ''))).toEqual(['Cybersecurity · 1', 'Digital · 2', 'No division · 1']);
    expect(L.rows.filter((r) => r.kind === 'person')).toHaveLength(4);
    // Two away (approved) on the 17th: a and c. b is only waiting.
    expect(L.counts.map((c) => [c.iso, c.n])).toEqual([['2026-12-14', 2], ['2026-12-17', 2]]);
  });

  it('is calm for nobody away, and for one person', () => {
    const none = rollCallLayout({ employees: [emp('x', 'Digital')], leave: [], from, to, x1: 600 });
    expect(none.bars).toEqual([]);
    expect(none.counts).toEqual([]);
    const row = none.rows.find((r) => r.kind === 'person')!;
    expect(row.h).toBe(26); // three people or fewer get taller rows
    expect(rollCallLayout({ employees: [], leave: [], from, to, x1: 600 }).rows).toEqual([]);
  });

  it('pins a start and a fixed-term contract’s end inside the window', () => {
    const L = rollCallLayout({
      employees: [emp('n', 'Digital', { startDate: '2026-12-21' }), emp('f', 'Digital', { contractType: 'fixed_term', endDate: '2027-01-08' }), emp('p', 'Digital', { endDate: '2027-01-08' })],
      leave: [], from, to, x1: 570,
    });
    expect(L.pins.map((p) => p.id).sort()).toEqual(['ends:f', 'starts:n']);
  });

  it('collapses quiet divisions past 12 people, and caps person rows at 14 behind "+ N more"', () => {
    const many = Array.from({ length: 500 }, (_, i) => emp(`e${i}`, `Division ${i % 20}`));
    const away = many.filter((_, i) => i % 20 < 3).slice(0, 30).map((e, i) => lv(`v${i}`, e.id, '2026-12-21', '2026-12-23'));
    const L = rollCallLayout({ employees: many, leave: away, from, to, x1: 800 });
    const divisions = L.rows.filter((r) => r.kind === 'division');
    expect(divisions).toHaveLength(20);
    expect(divisions.filter((r) => r.kind === 'division' && r.collapsed)).toHaveLength(17);
    expect(divisions.find((r) => r.kind === 'division' && r.collapsed)!.kind === 'division' && (divisions.find((r) => r.kind === 'division' && r.collapsed) as { label: string }).label).toMatch(/· 25 · nobody away$/);
    expect(L.rows.filter((r) => r.kind === 'person')).toHaveLength(14);
    const more = L.rows.find((r) => r.kind === 'more')!;
    expect(more.kind === 'more' && more.hidden).toBe(75 - 14);
    const all = rollCallLayout({ employees: many, leave: away, from, to, x1: 800, expanded: true });
    expect(all.rows.filter((r) => r.kind === 'person')).toHaveLength(75);
    expect(all.bars).toHaveLength(30);
  });

  it('matches table rows to a pick or a hover', () => {
    const a = team[0]!;
    const d = team[3]!;
    expect(rcMatchesEmployee({ kind: 'employee', id: 'a' }, a, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'division', id: 'Digital' }, a, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'division', id: 'none' }, d, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'day', id: '2026-12-18' }, a, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'day', id: '2026-12-15' }, d, leave)).toBe(false); // declined leave is not leave
    expect(rcMatchesEmployee({ kind: 'week', id: '2027-01-18' }, a, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'leave', id: 'l1' }, a, leave)).toBe(true);
    expect(rcMatchesEmployee({ kind: 'invoice', id: 'a' }, a, leave)).toBe(false);
    expect(rcMatchesLeave({ kind: 'week', id: '2026-12-21' }, leave[1]!)).toBe(true);
    expect(rcMatchesLeave({ kind: 'employee', id: 'c' }, leave[2]!)).toBe(true);
    expect(rcMatchesLeave({ kind: 'leave', id: 'l9' }, leave[2]!)).toBe(false);
  });

  it('puts the keyboard list in drawn order: each row’s bars, then its pins', () => {
    const L = rollCallLayout({ employees: [...team, emp('n', 'Cybersecurity', { startDate: '2026-12-28' })], leave, from, to, x1: 570 });
    const keys = rollCallKeys(L, (b) => leaveWords(b.leave));
    // Cybersecurity first (c, then n), then Digital (a, b).
    expect(keys.map((k) => k.id)).toEqual(['leave:l5', 'leave:l3', 'pin:starts:n', 'leave:l1', 'leave:l4', 'leave:l2']);
    expect(keys.find((k) => k.id === 'leave:l2')!.text).toBe('Person b, annual leave, 16 to 22 Dec, waiting');
  });

  it('writes the narrow form week by week', () => {
    const weeks = rollCallWeeks(team, leave, from, to, TODAY);
    expect(weeks.map((w) => w.label)).toEqual(['This week', 'Next week', 'Week of 28 Dec', 'Week of 4 Jan', 'Week of 11 Jan', 'Week of 18 Jan']);
    expect(weeks[0]!.away).toBe(2);
    expect(weeks[0]!.entries.map((e) => e.text)).toEqual(['Person c, Mon', 'Person a, Mon to Fri', 'Person b, Wed to Sun', 'Person c, Thu']);
    expect(weeks[0]!.entries.find((e) => e.leave.id === 'l2')!.waiting).toBe(true);
    expect(daysInWeek({ startDate: '2026-12-01', endDate: '2027-01-01' }, '2026-12-14')).toBe('all week');
    expect(weekName('2026-12-07', TODAY)).toBe('Last week');
  });
});

describe('Pay Stack', () => {
  const run = (id: string, period: string, status: PsRun['status'], net: number, extra: Partial<PsRun['parts']> = {}): PsRun => {
    const parts = { netPay: net, paye: 30_000, nssf: 5_000, shif: 4_000, housingLevy: 2_000, helb: 0, advances: 0, otherDeductions: 0, employer: { nssf: 5_000, housingLevy: 2_000, nita: 100 }, ...extra };
    const gross = parts.netPay + parts.paye + parts.nssf + parts.shif + parts.housingLevy + parts.helb + parts.advances + parts.otherDeductions;
    return { id, period, status, employees: 3, gross, netPay: net, employerCost: 7_100, stillToPay: 0, statutoryDue: '2026-12-09', parts };
  };

  it('splits a run into what staff get, what is taken from pay, and what the employer adds', () => {
    const g = runGroups(run('r', '2026-11', 'approved', 100_000, { helb: 3_000 }));
    expect(g.staff).toBe(100_000);
    expect(g.taken).toBe(44_000);
    expect(g.employer).toBe(7_100);
    expect(g.other).toBe(0);
    expect(g.takenParts.map((p) => p.label)).toEqual(['PAYE', 'NSSF', 'SHIF', 'Housing levy', 'HELB']);
    // A gross that the parts don't explain shows as "Other" in group 2.
    const odd = { ...run('r', '2026-11', 'approved', 100_000), gross: 141_500 };
    expect(runGroups(odd).other).toBe(500);
    expect(runGroups(odd).takenParts.at(-1)).toEqual({ label: 'Other', amount: 500 });
  });

  it('speaks for the latest approved run, or the one picked, against the approved run before', () => {
    const runs = [run('d', '2026-12', 'draft', 120_000), run('n', '2026-11', 'approved', 104_000), run('o', '2026-10', 'approved', 100_000)];
    expect(headlineRun(runs, null)!.id).toBe('n');
    expect(headlineRun(runs, 'd')!.id).toBe('d');
    expect(headlineRun([run('d', '2026-12', 'draft', 1)], null)).toBeNull();
    const ch = changeFromBefore(runs, runs[1]!)!;
    expect(ch.period).toBe('2026-10');
    expect(Math.round(ch.share * 1000)).toBe(Math.round(((104_000 + 41_000 + 7_100) / (100_000 + 41_000 + 7_100) - 1) * 1000));
    expect(changeFromBefore(runs, runs[0]!)).toBeNull(); // a draft
    expect(changeFromBefore(runs, runs[2]!)).toBeNull(); // nothing before
  });

  it('draws columns oldest first, stacked to scale with 2px gaps, the latest 12 only', () => {
    const runs = Array.from({ length: 15 }, (_, i) => run(`r${i}`, `2026-${String((i % 12) + 1).padStart(2, '0')}`.replace(/^2026/, i >= 12 ? '2027' : '2026'), 'approved', 100_000 + i * 1000));
    const L = payStackLayout(runs, 1000);
    expect(L.columns).toHaveLength(12);
    expect(L.columns[0]!.run.period < L.columns[11]!.run.period).toBe(true);
    for (const c of L.columns) {
      const [staff, taken, employer] = c.segments;
      expect(staff!.y + staff!.h).toBeCloseTo(L.plotBottom, 6);
      expect(staff!.y - (taken!.y + taken!.h)).toBeCloseTo(2, 6);
      expect(taken!.y - (employer!.y + employer!.h)).toBeCloseTo(2, 6);
      expect(staff!.h / c.run.parts.netPay).toBeCloseTo(L.scale, 9);
      expect(c.grossY).toBe(taken!.y);
      expect(c.top).toBeGreaterThanOrEqual(L.plotTop - 1e-6);
    }
    expect(L.ticks).toHaveLength(3);
  });

  it('keeps one to three runs at full width, left-aligned', () => {
    const L = payStackLayout([run('a', '2026-11', 'approved', 100_000)], 900);
    expect(L.columns).toHaveLength(1);
    expect(L.columns[0]!.w).toBe(56);
    expect(L.labelX).toBe(L.columns[0]!.x + 56 + 14);
  });

  it('chooses round ticks and spreads labels apart', () => {
    expect(niceTicks(95_130_000)).toEqual([40_000_000, 80_000_000, 120_000_000]);
    expect(niceTicks(900)).toEqual([300, 600, 900]);
    expect(niceTicks(87_126_000)).toEqual([30_000_000, 60_000_000, 90_000_000]);
    expect(niceTicks(0)).toEqual([]);
    expect(spreadLabels([100, 104, 106], 16, 0, 300)).toEqual([100, 116, 132]);
    expect(spreadLabels([290, 295], 16, 0, 300)).toEqual([284, 300]);
  });
});

describe('Pace', () => {
  const pr = (id: string, extra: Partial<PcProject> = {}): PcProject => ({
    id, name: `Project ${id}`, clientName: null, status: 'active', startDate: '2026-11-01', endDate: '2027-01-31', budget: 1_000_000, timeValue: 0, hours: 0,
    openTasks: 0, overdueTasks: 0, someTimeUnrated: false, ...extra,
  });

  it('orders over budget first, then furthest ahead of time, then planned, then done; cancelled are left out', () => {
    const list = [
      pr('done', { status: 'done', timeValue: 900_000 }),
      pr('calm', { timeValue: 100_000 }),
      pr('ahead', { timeValue: 900_000 }),
      pr('over', { timeValue: 1_200_000 }),
      pr('planned', { status: 'planned', startDate: '2027-01-05' }),
      pr('cancelled', { status: 'cancelled' }),
      pr('nobudget', { budget: null, hours: 64 }),
    ];
    expect(paceOrder(list, TODAY).map((p) => p.id)).toEqual(['over', 'ahead', 'calm', 'nobudget', 'planned', 'done']);
    expect(paceTotals(list)).toEqual({ drawn: 6, underWay: 4, budgeted: 5_000_000, used: 3_100_000, cancelled: 1 });
  });

  it('works out the time gone and lateness by the middle of today', () => {
    expect(elapsedShare(pr('a', { startDate: '2026-12-17', endDate: '2026-12-17' }), TODAY)).toBe(0.5);
    expect(elapsedShare(pr('a', { startDate: '2027-01-01', endDate: '2027-01-31' }), TODAY)).toBe(0);
    expect(elapsedShare(pr('a', { startDate: '2026-11-01', endDate: '2026-11-30' }), TODAY)).toBe(1);
    expect(elapsedShare(pr('a', { startDate: null }), TODAY)).toBeNull();
    expect(isLate(pr('a', { endDate: '2026-12-10' }), TODAY)).toBe(true);
    expect(isLate(pr('a', { endDate: '2026-12-10', status: 'done' }), TODAY)).toBe(false);
  });

  it('labels each bar plainly', () => {
    expect(paceLabel(pr('a', { timeValue: 620_000, startDate: '2026-12-01', endDate: '2026-12-31' }), TODAY)).toBe('62% used, 53% of the time gone');
    expect(paceLabel(pr('a', { timeValue: 1_084_000 }), TODAY)).toMatch(/^over by KES\u00a0840, \d+% of the time gone$/);
    expect(paceLabel(pr('a', { budget: null, hours: 64 }), TODAY)).toBe('64 h logged · no budget');
    expect(paceLabel(pr('a', { status: 'planned', startDate: '2027-01-04' }), TODAY)).toBe('planned, starts 4 Jan');
  });

  it('draws the plan, the fill and a late tail on one calendar that includes today', () => {
    const L = paceLayout([pr('late', { endDate: '2026-12-01', timeValue: 500_000 }), pr('ok', { timeValue: 2_000_000, budget: 1_000_000 })], TODAY, 900);
    expect(L.from <= '2026-11-01' && L.to >= TODAY).toBe(true);
    const late = L.rows.find((r) => r.project.id === 'late')!;
    expect(late.late).not.toBeNull();
    expect(late.burnW).toBeCloseTo(late.trackW * 0.5, 6);
    const over = L.rows.find((r) => r.project.id === 'ok')!;
    expect(over.burnW).toBeCloseTo(over.trackW, 6); // never past the plan's end
    expect(L.rows.every((r) => r.thick === 22)).toBe(true); // three or fewer
  });

  it('puts projects without dates last under their own heading, and caps at ten rows', () => {
    const many = Array.from({ length: 500 }, (_, i) => pr(`p${i}`, i % 50 === 0 ? { startDate: null, endDate: null } : { timeValue: (i * 7919) % 1_500_000 }));
    const L = paceLayout(many, TODAY, 1000);
    expect(L.rows).toHaveLength(10);
    expect(L.more).toEqual({ y: expect.any(Number), hidden: 490, collapse: false });
    const all = paceLayout(many, TODAY, 1000, true);
    expect(all.rows).toHaveLength(500);
    expect(all.noDatesY).not.toBeNull();
    expect(all.rows.slice(-10).every((r) => r.undated && r.trackW === 160)).toBe(true);
  });

  it('matches projects to picks: one, over budget, late tasks, or a person’s', () => {
    const p = pr('a', { timeValue: 1_200_000, overdueTasks: 2 });
    expect(projectMatches({ kind: 'state', id: 'over' }, p)).toBe(true);
    expect(projectMatches({ kind: 'state', id: 'late' }, p)).toBe(true);
    expect(projectMatches({ kind: 'state', id: 'late' }, { ...p, status: 'done' })).toBe(false);
    expect(projectMatches({ kind: 'person', id: 'u1' }, p, [{ projectId: 'a', assigneeId: 'u1' }])).toBe(true);
    expect(projectMatches({ kind: 'person', id: 'none' }, p, [{ projectId: 'a', assigneeId: null }])).toBe(true);
    expect(projectMatches({ kind: 'person', id: 'u2' }, p, [{ projectId: 'a', assigneeId: 'u1' }])).toBe(false);
  });
});

describe('Load', () => {
  const tk = (id: string, assigneeId: string | null, dueDate: string | null, extra: Partial<LdTask> = {}): LdTask => ({
    id, title: `Task ${id}`, projectId: 'p1', projectName: 'Fleet', assigneeId, assigneeName: assigneeId ? `Name ${assigneeId}` : null, dueDate, status: 'todo', ...extra,
  });

  it('sorts people by late work, then open work, and leaves out personal and finished tasks', () => {
    const rows = loadRows([
      tk('1', 'kev', '2026-12-10'), tk('2', 'kev', '2026-12-20'), tk('3', 'ian', '2026-12-01'), tk('4', 'ian', '2026-12-02'),
      tk('5', null, null), tk('6', 'kev', null, { projectId: null }), tk('7', 'kev', '2026-12-01', { status: 'done' }), tk('8', 'ann', '2027-02-01'),
    ], TODAY);
    expect(rows.map((r) => [r.key, r.open, r.late])).toEqual([['ian', 2, 2], ['kev', 2, 1], ['ann', 1, 0], ['none', 1, 0]]);
    expect(rows[1]!.tasks.map((t) => t.kind)).toEqual(['late', 'soon']);
    expect(loadTotals(rows)).toEqual({ open: 6, late: 3, people: 3 });
    expect(rows.find((r) => r.key === 'none')!.name).toBe('Nobody yet');
  });

  it('sorts blocks late, due within a week, later, then no date', () => {
    expect(['2026-12-16', '2026-12-17', '2026-12-24', '2026-12-25', null].map((d) => taskKind(tk('x', 'a', d), TODAY))).toEqual(['late', 'soon', 'soon', 'later', 'none']);
  });

  it('wraps blocks in the row and stops at 40 with the rest counted', () => {
    const tasks = Array.from({ length: 500 }, (_, i) => tk(`t${i}`, `u${i % 5}`, i % 3 ? '2026-12-01' : null));
    const rows = loadRows(tasks, TODAY);
    const L = loadLayout(rows, 900, false);
    expect(L.rows).toHaveLength(5);
    for (const r of L.rows) {
      expect(r.blocks).toHaveLength(LD_MAX_BLOCKS);
      expect(r.overflow).toBe(60);
      expect(Math.max(...r.blocks.map((b) => b.x))).toBeLessThanOrEqual(900 - 232);
    }
    const narrow = loadLayout(rows.slice(0, 1), 390, true);
    expect(narrow.size).toBe(12);
    expect(Math.max(...narrow.rows[0]!.blocks.map((b) => b.x + 12))).toBeLessThanOrEqual(390);
  });
});

describe('Shared: entrance once, and keys', () => {
  it('plays the entrance on first load only, then just for marks added in the same view', () => {
    let s = entranceStep(newEntrance(), 'w1', null);
    expect(s.subject).toBeNull();
    s = entranceStep(s, 'w1', ['a', 'b']);
    expect([...s.entering]).toEqual(['a', 'b']);
    const same = entranceStep(s, 'w1', ['a', 'b']);
    expect(same).toBe(s); // revalidating changes nothing
    s = entranceStep(s, 'w1', ['a', 'b', 'c']);
    expect(s.entering.has('c')).toBe(true);
    s = entranceStep(s, 'w2', ['a', 'd']);
    expect(s.entering.size).toBe(0); // a new window cross-fades instead
    expect(s.swapped).toBe(true);
  });

  it('reads and writes hover keys', () => {
    expect(keyOf('employee', 'x1')).toBe('employee:x1');
    expect(parseKey('pin:ends:x1')).toEqual({ kind: 'pin', id: 'ends:x1' });
    expect(parseKey('nonsense')).toBeNull();
    expect(parseKey(null)).toBeNull();
  });
});
