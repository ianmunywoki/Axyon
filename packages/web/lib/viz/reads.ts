// Reads (help articles): the published articles opened most, each with its last 13 weeks as bars. Pure
// layout, so it can be tested.

import { type ArticleSummary, opens } from '@/lib/article';

export interface ReadRow { id: string; title: string; total: number; bars: { x: number; h: number; n: number }[] }
/** A bar's share of its week, in a drawing 100 wide. */
export const READ_BAR = 5.6;

/** The most opened first; articles nobody opened are left to the table. Every row shares one scale, so heights compare. */
export function layoutReads(articles: readonly Pick<ArticleSummary, 'id' | 'title' | 'weeks'>[], o: { rows: number; height: number }): { rows: ReadRow[]; total: number; hidden: number; peak: number } {
  const read = articles.map((a) => ({ a, total: opens(a) })).filter((x) => x.total > 0).sort((x, y) => y.total - x.total || x.a.title.localeCompare(y.a.title));
  const top = read.slice(0, o.rows);
  const peak = Math.max(1, ...top.flatMap((x) => x.a.weeks));
  return {
    total: read.reduce((n, x) => n + x.total, 0), hidden: read.length - top.length, peak,
    rows: top.map(({ a, total }) => ({
      id: a.id, title: a.title, total,
      // A week with any opens at all is always seen.
      bars: a.weeks.map((n, i) => ({ x: ((i + 0.5) / a.weeks.length) * 100 - READ_BAR / 2, h: n === 0 ? 0 : Math.max(3, Math.round((n / peak) * o.height)), n })),
    })),
  };
}
