'use client';

import type { Sort } from '@/lib/sort';

/**
 * A column title that sorts its table. The button carries the name; `aria-sort` sits on the
 * sorted column only. Right-aligned (number) columns put the arrow before the title so the
 * figures stay lined up.
 */
export function SortTh<K extends string>({ k, sort, onSort, children, num, className, style }: {
  k: K;
  sort: Sort<K>;
  onSort: (k: K) => void;
  children: React.ReactNode;
  num?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  const active = sort.key === k;
  return (
    <th
      className={[num && 'num', 'th-sortable', active && 'th-sorted', className].filter(Boolean).join(' ')}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
      style={style}
    >
      <button type="button" className="th-sort" onClick={() => onSort(k)}>
        <span>{children}</span>
        <svg className={`th-arrow ${active ? sort.dir : 'idle'}`} width="10" height="12" viewBox="0 0 10 12" aria-hidden>
          <path className="up" d="M5 1.5 8.5 5h-7z" />
          <path className="down" d="M5 10.5 1.5 7h7z" />
        </svg>
      </button>
    </th>
  );
}
