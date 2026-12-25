// The shelf (Documents › Files): the files of the last year by the week they were added, one block for
// each file, tinted by kind. Pure layout, so it can be tested.

import type { Attachment, FileKind } from '@/lib/attachments';

export type Tint = 'picture' | 'pdf' | 'office' | 'other';
export const TINTS: { tint: Tint; label: string }[] = [
  { tint: 'pdf', label: 'PDFs' }, { tint: 'office', label: 'Office files' }, { tint: 'picture', label: 'Pictures' }, { tint: 'other', label: 'Text and email' },
];
const TINT: Record<FileKind, Tint> = { image: 'picture', pdf: 'pdf', word: 'office', excel: 'office', powerpoint: 'office', csv: 'office', text: 'other', email: 'other' };
export const tintOf = (k: FileKind): Tint => TINT[k];

const DAY = 86_400_000;
export const WEEKS = 53;
/** The Monday of the week a moment falls in, in Kenya. */
export function weekOf(iso: string | number): string {
  const t = (typeof iso === 'number' ? iso : Date.parse(iso)) + 3 * 3_600_000;
  const day = Math.floor(t / DAY);
  // 1 January 1970 was a Thursday.
  return new Date((day - ((day + 3) % 7)) * DAY).toISOString().slice(0, 10);
}

export interface Block { x: number; y: number; w: number; h: number; tint: Tint }
export interface ShelfWeek { week: string; x: number; w: number; top: number; count: number; blocks: Block[] }
export interface ShelfLayout { width: number; height: number; base: number; weeks: ShelfWeek[]; months: { x: number; label: string }[]; shown: number }

type Shelved = Pick<Attachment, 'id' | 'kind' | 'addedAt'>;

/**
 * This week at the right, a year ago at the left. A block is one file, as tall as fits: in a very busy
 * week blocks grow thin, and below 3 pixels the gaps between them go, so heights always compare.
 */
export function layoutShelf(files: readonly Shelved[], o: { now: number; width: number; tall?: number }): ShelfLayout {
  const tall = o.tall ?? 112;
  const step = o.width / WEEKS;
  const w = Math.max(2, Math.min(18, step - (step > 9 ? 3 : 1.5)));
  const last = Date.parse(`${weekOf(o.now)}T00:00:00Z`);
  const by = new Map<string, Shelved[]>();
  for (const f of files) {
    const k = weekOf(f.addedAt);
    by.set(k, [...(by.get(k) ?? []), f]);
  }
  const names = Array.from({ length: WEEKS }, (_, i) => new Date(last - (WEEKS - 1 - i) * 7 * DAY).toISOString().slice(0, 10));
  const most = Math.max(1, ...names.map((n) => by.get(n)?.length ?? 0));
  const cell = Math.min(14, tall / most);
  const gap = cell >= 3 ? Math.min(2, cell * 0.25) : 0;
  const base = 6 + Math.ceil(Math.min(tall, cell * most));
  const order = TINTS.map((t) => t.tint);
  const weeks = names.map((week, i): ShelfWeek => {
    const here = [...(by.get(week) ?? [])].sort((a, b) => order.indexOf(tintOf(a.kind)) - order.indexOf(tintOf(b.kind)) || a.addedAt.localeCompare(b.addedAt));
    const x = i * step + (step - w) / 2;
    return {
      week, x, w, count: here.length, top: base - here.length * cell,
      blocks: here.map((f, n) => ({ x, w, y: base - (n + 1) * cell + gap, h: cell - gap, tint: tintOf(f.kind) })),
    };
  });
  // A month is named where its first full week starts, if there is room.
  const every = o.width < 520 ? 3 : o.width < 800 ? 2 : 1;
  const starts = names.flatMap((n, i) => (Number(n.slice(8)) <= 7 ? [{ x: i * step, month: Number(n.slice(5, 7)), label: new Date(`${n}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) }] : []));
  const months = starts.filter((m, i) => (starts.length - 1 - i) % every === 0 && m.x < o.width - 24).map(({ x, label }) => ({ x, label }));
  return { width: o.width, height: base + 24, base, weeks, months, shown: weeks.reduce((n, k) => n + k.count, 0) };
}

/** "Week of 22 Dec", with the year when it isn't this one. */
export function weekWords(week: string, now: number): string {
  if (week === weekOf(now)) return 'This week';
  if (week === weekOf(now - 7 * DAY)) return 'Last week';
  const y = week.slice(0, 4) !== weekOf(now).slice(0, 4);
  return `Week of ${new Date(`${week}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(y ? { year: 'numeric' } : {}), timeZone: 'UTC' })}`;
}
