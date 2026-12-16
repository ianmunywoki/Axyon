// Load: who is carrying the most open and late project work. One row per person with open tasks
// in a project (and one for tasks nobody has yet); each open task is a small block, late first.
// Personal tasks (no project) are not counted. Pure: tasks in, rows and blocks out.

import { addDays } from './time';
import { NOBODY } from './pace';

export interface LdTask {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  status: 'todo' | 'in_progress' | 'waiting' | 'done';
}

export type LdKind = 'late' | 'soon' | 'later' | 'none';
const KIND_RANK: Record<LdKind, number> = { late: 0, soon: 1, later: 2, none: 3 };

export const taskKind = (t: LdTask, today: string): LdKind =>
  !t.dueDate ? 'none' : t.dueDate < today ? 'late' : t.dueDate <= addDays(today, 7) ? 'soon' : 'later';

export interface LdRow {
  key: string;
  name: string;
  tasks: { task: LdTask; kind: LdKind }[];
  open: number;
  late: number;
}

export const LD_MAX_BLOCKS = 40;

/** Open project tasks by person, most late first, then most open; "Nobody yet" for unassigned. */
export function loadRows(tasks: readonly LdTask[], today: string): LdRow[] {
  const by = new Map<string, LdRow>();
  for (const t of tasks) {
    if (!t.projectId || t.status === 'done') continue;
    const key = t.assigneeId ?? NOBODY;
    const row = by.get(key) ?? { key, name: t.assigneeId ? t.assigneeName ?? 'Someone' : 'Nobody yet', tasks: [], open: 0, late: 0 };
    const kind = taskKind(t, today);
    row.tasks.push({ task: t, kind });
    row.open++;
    if (kind === 'late') row.late++;
    by.set(key, row);
  }
  const rows = [...by.values()];
  for (const r of rows) r.tasks.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || (a.task.dueDate ?? '').localeCompare(b.task.dueDate ?? '') || a.task.title.localeCompare(b.task.title));
  return rows.sort((a, b) => b.late - a.late || b.open - a.open || a.name.localeCompare(b.name));
}

/** "23 open tasks across 4 people · 5 late": people counts only those with a name, not "Nobody yet". */
export function loadTotals(rows: readonly LdRow[]) {
  return {
    open: rows.reduce((t, r) => t + r.open, 0),
    late: rows.reduce((t, r) => t + r.late, 0),
    people: rows.filter((r) => r.key !== NOBODY).length,
  };
}

export interface LdBlock { task: LdTask; kind: LdKind; x: number; y: number }
export interface LdRowLayout { row: LdRow; y: number; h: number; nameY: number; blocks: LdBlock[]; overflow: number; labelX: number; labelY: number }

/**
 * Lay the rows out. Wide: name on the left (150), blocks wrapping in the middle, the label on the
 * right. Narrow: name above, blocks under it, the label below. Past 40 blocks, "+N".
 */
export function loadLayout(rows: readonly LdRow[], width: number, narrow: boolean): { rows: LdRowLayout[]; height: number; size: number } {
  const size = narrow ? 12 : 14;
  const step = size + 3;
  const left = narrow ? 2 : 150;
  const labelW = narrow ? 0 : 220;
  const area = Math.max(step, width - left - labelW - (narrow ? 4 : 12));
  const perLine = Math.max(1, Math.floor((area + 3) / step));
  const out: LdRowLayout[] = [];
  let y = 4;
  for (const row of rows) {
    const drawn = row.tasks.slice(0, LD_MAX_BLOCKS);
    const overflow = row.tasks.length - drawn.length;
    const slots = drawn.length + (overflow ? 2 : 0); // "+12" takes about two blocks' room
    const lines = Math.max(1, Math.ceil(slots / perLine));
    const top = narrow ? y + 20 : y + 4;
    const blocks = drawn.map((b, i) => ({ ...b, x: left + (i % perLine) * step, y: top + Math.floor(i / perLine) * step }));
    const blocksH = lines * step - 3;
    const h = narrow ? 20 + blocksH + 22 : Math.max(22, blocksH + 8);
    out.push({
      row, y, h, nameY: narrow ? y + 14 : y + 4 + Math.min(blocksH, size) / 2 + 4, blocks, overflow,
      labelX: narrow ? left : width - labelW + 8,
      labelY: narrow ? top + blocksH + 16 : y + 4 + Math.min(blocksH, size) / 2 + 4,
    });
    y += h + (narrow ? 8 : 6);
  }
  return { rows: out, height: y, size };
}
