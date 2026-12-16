// Pay Stack: what payroll costs each month and where the money goes. One column per pay run,
// oldest left: net pay to staff at the bottom, what is taken from pay for KRA and the funds above
// it (their top is gross pay), and what the employer adds on top, hollow. Pure: runs in, shapes out.
// Only ever fed from GET /payroll/runs, which needs payroll:view.

import { stackBlocks } from './stack';
import { wholeKes } from './format';

export interface PayParts {
  netPay: number;
  paye: number;
  nssf: number;
  shif: number;
  housingLevy: number;
  helb: number;
  advances: number;
  otherDeductions: number;
  employer: { nssf: number; housingLevy: number; nita: number };
}

export interface PsRun {
  id: string;
  period: string;
  status: 'draft' | 'approved';
  employees: number;
  gross: number;
  netPay: number;
  employerCost: number;
  stillToPay: number;
  statutoryDue: string;
  parts: PayParts;
}

export type PsGroup = 'staff' | 'taken' | 'employer';
export const PS_GROUP_NAMES: Record<PsGroup, string> = { staff: 'To staff', taken: 'Taken from pay', employer: 'Employer adds' };
export const PS_RUNS = 12;
export const PS_NARROW_RUNS = 6;

export interface PsPart { label: string; amount: number }

/** A run's three groups, with the parts of each. `other` is any of gross not accounted for (drawn in group 2). */
export function runGroups(r: PsRun) {
  const p = r.parts;
  const taken: PsPart[] = [
    { label: 'PAYE', amount: p.paye },
    { label: 'NSSF', amount: p.nssf },
    { label: 'SHIF', amount: p.shif },
    { label: 'Housing levy', amount: p.housingLevy },
    { label: 'HELB', amount: p.helb },
    { label: 'Advances', amount: p.advances },
    { label: 'Other deductions', amount: p.otherDeductions },
  ];
  const sumTaken = taken.reduce((t, x) => t + x.amount, 0);
  const other = r.gross - p.netPay - sumTaken;
  if (other > 0) taken.push({ label: 'Other', amount: other });
  const employer: PsPart[] = [
    { label: 'NSSF', amount: p.employer.nssf },
    { label: 'Housing levy', amount: p.employer.housingLevy },
    { label: 'NITA', amount: p.employer.nita },
  ];
  return {
    staff: p.netPay,
    taken: taken.reduce((t, x) => t + x.amount, 0),
    employer: employer.reduce((t, x) => t + x.amount, 0),
    takenParts: taken.filter((x) => x.amount > 0),
    employerParts: employer.filter((x) => x.amount > 0),
    /** Gross pay not explained by net pay and the deductions: 0 when the run adds up. */
    other: Math.max(0, other),
  };
}

/** What a run costs the business: gross pay and what the employer adds. */
export const runCost = (r: PsRun) => r.gross + r.employerCost;

/** The runs drawn, oldest first: the latest 12 (the API sends newest first). */
export const runsShown = (runs: readonly PsRun[], n = PS_RUNS) => [...runs].sort((a, b) => b.period.localeCompare(a.period)).slice(0, n).reverse();

/** The run the total line speaks for: the one picked, or the latest approved. */
export function headlineRun(runs: readonly PsRun[], pickedId: string | null): PsRun | null {
  const picked = pickedId ? runs.find((r) => r.id === pickedId) : undefined;
  if (picked) return picked;
  return [...runs].filter((r) => r.status === 'approved').sort((a, b) => b.period.localeCompare(a.period))[0] ?? null;
}

/** "4% more than October": against the approved run before it, when both are approved. */
export function changeFromBefore(runs: readonly PsRun[], r: PsRun): { share: number; period: string } | null {
  if (r.status !== 'approved') return null;
  const before = [...runs].filter((x) => x.status === 'approved' && x.period < r.period).sort((a, b) => b.period.localeCompare(a.period))[0];
  if (!before || runCost(before) <= 0) return null;
  return { share: runCost(r) / runCost(before) - 1, period: before.period };
}

/** Three round ticks covering `max`, as close above it as a round step allows. */
export function niceTicks(max: number, n = 3): number[] {
  if (!(max > 0)) return [];
  const raw = max / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((k) => k * mag).find((s) => s >= raw - 1e-9) ?? 10 * mag;
  return Array.from({ length: n }, (_, i) => Math.round(step * (i + 1)));
}

export interface PsSegment {
  group: PsGroup;
  y: number;
  h: number;
  /** Inner split lines (group 2 only): the y of each hairline. */
  hairlines: number[];
}

export interface PsColumn {
  run: PsRun;
  x: number;
  w: number;
  segments: PsSegment[];
  /** Top of the whole column, and of gross pay (staff and taken). */
  top: number;
  grossY: number;
}

export interface PsLayout {
  columns: PsColumn[];
  ticks: { value: number; y: number; label: string }[];
  plotTop: number;
  plotBottom: number;
  height: number;
  axisW: number;
  /** Where the direct labels start. */
  labelX: number;
  scale: number;
}

const PLOT_TOP = 14;
const PLOT_BOTTOM = 204;
const GAP = 2;
const COL_MAX = 56;
const COL_GAP = 16;
const AXIS_W = 40;
const LABEL_W = 176;

export function payStackLayout(runs: readonly PsRun[], width: number): PsLayout {
  const shown = runsShown(runs);
  const groups = shown.map(runGroups);
  const max = Math.max(0, ...groups.map((g) => g.staff + g.taken + g.employer));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] ?? 1;
  const plotH = PLOT_BOTTOM - PLOT_TOP;
  const scale = (plotH - 2 * GAP) / top;
  const n = shown.length;
  const room = Math.max(0, width - AXIS_W - LABEL_W);
  const w = n <= 3 ? COL_MAX : Math.max(8, Math.min(COL_MAX, (room - COL_GAP * (n - 1)) / Math.max(1, n)));
  const gap = n <= 3 ? COL_GAP : Math.min(COL_GAP, Math.max(4, w * 0.3));
  const columns: PsColumn[] = shown.map((run, i) => {
    const g = groups[i]!;
    const x = AXIS_W + 8 + i * (w + gap);
    const st = stackBlocks(
      [{ id: 'staff', value: g.staff }, { id: 'taken', value: g.taken }, { id: 'employer', value: g.employer }],
      { extent: plotH, scale, min: 0, gap: GAP, max: Infinity },
    );
    const segments: PsSegment[] = st.blocks.map((b) => {
      const y = PLOT_BOTTOM - b.at - b.size;
      const hairlines: number[] = [];
      if (b.id === 'taken') {
        // A hairline above each part tall enough to stand alone (6px), the top part excepted.
        let at = PLOT_BOTTOM - b.at;
        g.takenParts.forEach((p, k) => {
          const h = p.amount * scale;
          at -= h;
          if (h >= 6 && k < g.takenParts.length - 1) hairlines.push(at);
        });
      }
      return { group: b.id as PsGroup, y, h: b.size, hairlines };
    });
    const staff = segments.find((s) => s.group === 'staff');
    const taken = segments.find((s) => s.group === 'taken');
    const grossY = taken ? taken.y : staff ? staff.y : PLOT_BOTTOM;
    return { run, x, w, segments, top: Math.min(PLOT_BOTTOM, ...segments.map((s) => s.y)), grossY };
  });
  const last = columns[columns.length - 1];
  return {
    columns,
    ticks: ticks.map((v) => ({ value: v, y: PLOT_BOTTOM - v * scale, label: v.toString() })),
    plotTop: PLOT_TOP,
    plotBottom: PLOT_BOTTOM,
    height: PLOT_BOTTOM + 40,
    axisW: AXIS_W,
    labelX: last ? last.x + last.w + 14 : AXIS_W + 8,
    scale,
  };
}

/** Labels at the given heights, pushed apart so none is closer than `gap` px to the next. */
export function spreadLabels(ys: readonly number[], gap: number, lo: number, hi: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const out = order.map((o) => o.y);
  for (let k = 1; k < out.length; k++) out[k] = Math.max(out[k]!, out[k - 1]! + gap);
  const over = out.length ? out[out.length - 1]! - hi : 0;
  if (over > 0) for (let k = 0; k < out.length; k++) out[k] = out[k]! - over;
  for (let k = 0; k < out.length; k++) out[k] = Math.max(out[k]!, lo + k * gap);
  const res = new Array<number>(ys.length);
  order.forEach((o, k) => { res[o.i] = out[k]!; });
  return res;
}

/** "PAYE 148,200 · NSSF 17,280": the parts of a group in words. */
export const partsText = (parts: readonly PsPart[]) => parts.map((p) => `${p.label} ${wholeKes(p.amount)}`).join(' · ');
