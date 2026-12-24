/**
 * The command bar's "Recently opened", as kept on this computer: only what kind of thing it was
 * and its id. No name, number, amount or KRA PIN is ever stored. A recent is shown only once the
 * person's live list has loaded and still holds it, so its words always come from the server,
 * under the person's current permissions, and never from storage.
 */

export const RECENT_KINDS = ['invoice', 'quote', 'bill', 'client', 'supplier', 'deal', 'lead', 'project', 'task', 'person', 'request'] as const;
export type RecentKind = (typeof RECENT_KINDS)[number];
export interface RecentRef { kind: RecentKind; id: string }

export const RECENT_KEPT = 8;
const ID = /^[\w-]{1,64}$/;

/**
 * Read what storage holds for this person. Anything written by someone else on this computer, or
 * not in the expected shape, is ignored; anything older that carried words keeps only kind and id.
 */
export function parseRecents(raw: string | null, userId: string): RecentRef[] {
  if (!raw) return [];
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!v || typeof v !== 'object') return [];
  const { by, items } = v as { by?: unknown; items?: unknown };
  if (by !== userId || !Array.isArray(items)) return [];
  const out: RecentRef[] = [];
  for (const it of items as { kind?: unknown; id?: unknown }[]) {
    if (!it || typeof it !== 'object') continue;
    if (!RECENT_KINDS.includes(it.kind as RecentKind) || typeof it.id !== 'string' || !ID.test(it.id)) continue;
    if (out.some((r) => r.kind === it.kind && r.id === it.id)) continue;
    out.push({ kind: it.kind as RecentKind, id: it.id });
    if (out.length === RECENT_KEPT) break;
  }
  return out;
}

/** What goes into storage: kind and id, nothing else. */
export function serializeRecents(userId: string, items: readonly RecentRef[]): string {
  return JSON.stringify({ by: userId, items: items.slice(0, RECENT_KEPT).map(({ kind, id }) => ({ kind, id })) });
}

/** Put one at the front, once. */
export function addRecent(items: readonly RecentRef[], r: RecentRef): RecentRef[] {
  return [{ kind: r.kind, id: r.id }, ...items.filter((x) => !(x.kind === r.kind && x.id === r.id))].slice(0, RECENT_KEPT);
}

/**
 * The recents to show, in order, each with its live entry: only kinds the person may still see,
 * only once that kind's list has loaded, and only if it still holds the item.
 */
export function liveRecents<E>(items: readonly RecentRef[], lists: Partial<Record<RecentKind, readonly (E & { id: string })[]>>, max: number): (E & { id: string })[] {
  const out: (E & { id: string })[] = [];
  for (const r of items) {
    const live = lists[r.kind]?.find((e) => e.id === r.id);
    if (!live) continue;
    out.push(live);
    if (out.length === max) break;
  }
  return out;
}

/** Two lists of the same things, the first one's entries winning, without repeats. */
export function mergeById<T extends { id: string }>(a: readonly T[], b: readonly T[]): T[] {
  const seen = new Set(a.map((x) => x.id));
  return [...a, ...b.filter((x) => !seen.has(x.id))];
}

/** The part of the browser's storage that stripOldRecents uses; its stored items are its own keys. */
export type RecentsStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Recents written before only ids were kept carried names, amounts and KRA PINs. Rewrite each such
 * entry with kind and id only, for the person who wrote it, or remove it when it can't be read.
 * Entries already in the new shape are left alone. May throw when storage is blocked.
 */
export function stripOldRecents(storage: RecentsStorage): void {
  for (const key of Object.keys(storage)) {
    if (!key.startsWith('axyon.recent.')) continue;
    const raw = storage.getItem(key);
    if (!raw || !raw.includes('"label"')) continue;
    let by: unknown;
    try {
      by = (JSON.parse(raw) as { by?: unknown } | null)?.by;
    } catch {
      by = null;
    }
    if (typeof by === 'string') storage.setItem(key, serializeRecents(by, parseRecents(raw, by)));
    else storage.removeItem(key);
  }
}
