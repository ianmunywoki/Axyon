import { describe, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '../../api/src/services/permissions';
import { canOpen, describeRole, EVERYONE_CAN, railItems } from '@/lib/access';
import { methodWords, monthName, type Renewal, renewalTone, renewalWords, toCents, toKm } from '@/lib/assets';
import { layoutRenewals, RENEWAL_LANES, renewalKey, renewalMatches } from '@/lib/viz/renewals';

const grants = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!.grants.map(([m, a]) => `${m}:${a}`);
const can = (list: string[]) => (p: string) => list.includes(p) || list.includes(`${p.split(':')[0]}:admin`);
const due = (what: Renewal['what'], days: number | null, extra: Partial<Renewal> = {}): Renewal => ({ assetId: `a-${what}-${days}`, tag: 'AST-0001', name: 'Hilux', what, date: days === null ? null : '2026-12-30', days, ...extra });

describe('assets wording', () => {
  it('says what is coming up, in plain words', () => {
    expect(renewalWords(due('insurance', 13))).toBe('Insurance ends in 13 days');
    expect(renewalWords(due('insurance', 1))).toBe('Insurance ends in 1 day');
    expect(renewalWords(due('warranty', 0))).toBe('Warranty ends today');
    expect(renewalWords(due('insurance', -3))).toBe('Insurance ended 3 days ago');
    expect(renewalWords(due('inspection', -7))).toBe('Inspection was due 7 days ago');
    expect(renewalWords(due('service', 19))).toBe('Service due in 19 days');
    expect(renewalWords(due('service', 0))).toBe('Service is due today');
    expect(renewalWords(due('service', null, { km: 650 }))).toBe('Service due in 650 km');
    expect(renewalWords(due('service', null, { km: 1000 }))).toBe('Service due in 1,000 km');
    expect(renewalWords(due('service', null, { km: -40 }))).toBe('Service due in 0 km');
  });

  it('colours a renewal by status alone: red overdue, amber within 30 days or by mileage', () => {
    expect(renewalTone({ days: -1 })).toBe('critical');
    expect(renewalTone({ days: 0 })).toBe('warning');
    expect(renewalTone({ days: 30 })).toBe('warning');
    expect(renewalTone({ days: 31 })).toBe('neutral');
    expect(renewalTone({ days: null })).toBe('warning');
  });

  it('describes a depreciation method the way an owner would say it', () => {
    expect(methodWords({ method: 'straight_line', lifeMonths: 36, rateBp: null })).toBe('Straight line over 3 years');
    expect(methodWords({ method: 'straight_line', lifeMonths: 12, rateBp: null })).toBe('Straight line over 1 year');
    expect(methodWords({ method: 'straight_line', lifeMonths: 30, rateBp: null })).toBe('Straight line over 30 months');
    expect(methodWords({ method: 'reducing_balance', lifeMonths: null, rateBp: 3000 })).toBe('Reducing balance at 30% a year');
    expect(methodWords({ method: 'reducing_balance', lifeMonths: null, rateBp: 1250 })).toBe('Reducing balance at 12.5% a year');
  });

  it('names months and reads typed amounts and odometer readings', () => {
    expect(monthName('2026-11')).toBe('November 2026');
    expect(monthName('2026-13')).toBe('2026-13');
    expect(monthName('soon')).toBe('soon');
    expect(toCents('8,190')).toBe(819_000);
    expect(toCents('KES 60.50')).toBe(6_050);
    expect(toCents('')).toBeNull();
    expect(toCents('0')).toBeNull();
    expect(toCents('-5')).toBeNull();
    expect(toCents('1.234')).toBeNull();
    expect(toKm('59,200')).toBe(59_200);
    expect(toKm('0')).toBe(0);
    expect(toKm('59.5')).toBeNull();
    expect(toKm('far')).toBeNull();
    expect(toKm('12345678')).toBeNull();
  });
});

describe('the renewals visual', () => {
  const opts = { width: 760, gutter: 92, laneH: 28 };

  it('puts each renewal in its lane at its day: overdue in the pocket, a service by mileage at today', () => {
    const l = layoutRenewals([due('insurance', 45), due('inspection', -7), due('service', null, { km: 650 }), due('warranty', 90), due('insurance', 120)], opts);
    expect(l.lanes.map((x) => x.what)).toEqual(RENEWAL_LANES);
    expect(l.lanes.map((x) => x.count)).toEqual([1, 1, 1, 1]);
    const at = (what: string) => l.marks.find((m) => m.what === what)!;
    // Halfway along the 90 days.
    expect(at('insurance').x).toBe(Math.round(l.xToday + (l.x1 - l.xToday) / 2));
    expect(at('warranty').x).toBe(l.x1);
    expect(at('service')).toMatchObject({ x: l.xToday, tone: 'warning' });
    expect(at('inspection').x).toBeLessThan(l.xToday);
    expect(at('inspection').x).toBeGreaterThan(l.x0);
    expect(at('inspection').tone).toBe('critical');
    expect(l.overdue).toBe(1);
    // Beyond the horizon: not drawn.
    expect(l.marks).toHaveLength(4);
    expect(l.ticks.map((t) => t.label)).toEqual(['Today', '30 days', '60 days', '90 days']);
    expect(l.ticks[0]!.x).toBe(l.xToday);
    // Every mark sits inside its own lane.
    for (const m of l.marks) {
      const lane = l.lanes.find((x) => x.what === m.what)!;
      expect(m.y).toBeGreaterThanOrEqual(lane.top);
      expect(m.y).toBeLessThanOrEqual(lane.top + opts.laneH);
    }
    expect(l.height).toBe(4 + 4 * 28 + 18);
  });

  it('steps marks that would touch apart, so each can be pointed at, and gives each its own key', () => {
    const same = [0, 1, 2].map((n) => due('insurance', 20, { assetId: `v${n}`, tag: `AST-000${n}` }));
    const l = layoutRenewals(same, opts);
    expect(new Set(l.marks.map((m) => m.y)).size).toBe(3);
    expect(new Set(l.marks.map((m) => m.id)).size).toBe(3);
    expect(l.marks.map((m) => m.renewal.tag)).toEqual(['AST-0000', 'AST-0001', 'AST-0002']);
    expect(renewalKey({ assetId: 'v1', what: 'insurance' })).toBe('v1.insurance');
    // Far apart: all on the lane's line.
    const apart = layoutRenewals([due('service', 5), due('service', 60)], opts);
    expect(new Set(apart.marks.map((m) => m.y)).size).toBe(1);
    // A narrow screen still has room for the days.
    expect(layoutRenewals(same, { width: 120, gutter: 76, laneH: 24 }).x1).toBeGreaterThan(76 + 44);
  });

  it('filters the register by a picked asset or a picked kind of renewal, and by nothing else', () => {
    const hilux = { id: 'h', renewals: [due('insurance', 13), due('service', 19)] };
    const laptop = { id: 'l', renewals: [due('warranty', 24)] };
    expect(renewalMatches({ kind: 'asset', id: 'h' }, hilux)).toBe(true);
    expect(renewalMatches({ kind: 'asset', id: 'h' }, laptop)).toBe(false);
    expect(renewalMatches({ kind: 'renewal', id: 'warranty' }, laptop)).toBe(true);
    expect(renewalMatches({ kind: 'renewal', id: 'warranty' }, hilux)).toBe(false);
    expect(renewalMatches({ kind: 'client', id: 'h' }, hilux)).toBe(false);
  });
});

describe('who sees assets', () => {
  it('shows Assets to the roles that hold it, and making an asset to whoever may add one', () => {
    const rail = (name: string) => railItems(can(grants(name))).map((i) => i.label);
    expect(rail('Accountant')).toContain('Assets');
    expect(rail('Viewer')).toContain('Assets');
    for (const name of ['HR', 'Employee', 'Sales', 'Billing', 'Purchases', 'Project manager']) expect(rail(name), name).not.toContain('Assets');
    expect(canOpen('newAsset', can(grants('Accountant')))).toBe(true);
    expect(canOpen('newAsset', can(grants('Viewer')))).toBe(false);
    // Without sight of bills too (0063): an asset can come with no bill. The bill's own way still asks for it, on the page and in the API.
    expect(canOpen('newAsset', can(['assets:view', 'assets:create']))).toBe(true);
    for (const page of ['assets', 'equipment', 'vehicles', 'depreciation', 'assetTax'] as const) {
      expect(canOpen(page, can(grants('Viewer'))), page).toBe(true);
      expect(canOpen(page, can(grants('HR'))), page).toBe(false);
    }
    expect(describeRole(['assets:approve']).can).toEqual(['Approve a disposal, or an asset with no bill, that someone else asked for']);
    expect(describeRole(grants('HR')).cannotSee).toContain('Assets');
    expect(describeRole(grants('Viewer')).cannotSee).not.toContain('Assets');
    expect(EVERYONE_CAN.some((line) => line.includes('equipment'))).toBe(true);
  });
});
