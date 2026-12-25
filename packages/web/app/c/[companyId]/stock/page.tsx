'use client';

import { Package, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { StockTabs } from '@/components/StockTabs';
import { StockCover } from '@/components/viz/StockCover';
import { PickChip } from '@/components/viz/VizFrame';
import { pickMatches, useCheckedPick, useLinked } from '@/lib/linked';
import { formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { unitFor, coverWords, qty, type StockItemRow, type StockList } from '@/lib/stock';
import { useApi } from '@/lib/useApi';
import { COVER_PICKS, COVER_WORDS, coverMatches, coverState, type CoverState } from '@/lib/viz/stockCover';
import '@/app/stock.css';

const COLUMNS: Record<'name' | 'onHand' | 'reorder' | 'onOrder' | 'days' | 'value', Column<StockItemRow>> = {
  name: { value: (i) => i.name },
  onHand: { value: (i) => (i.kind === 'stocked' ? i.onHand : null), first: 'desc' },
  reorder: { value: (i) => i.reorderLevel },
  onOrder: { value: (i) => i.onOrder, first: 'desc' },
  // Soonest to run out first; items that aren't selling or aren't stocked last.
  days: { value: (i) => (i.kind === 'stocked' && i.onHand <= 0 ? -1 : i.daysLeft) },
  value: { value: (i) => i.value ?? null, first: 'desc' },
};

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function StockPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [q, setQ] = useState('');
  const { data, error, loading } = useApi<StockList>(`/v1/companies/${companyId}/stock/items`);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const pick = linked.pick && (COVER_PICKS as readonly string[]).includes(linked.pick.kind) ? linked.pick : null;
  const all = useMemo(() => data?.items ?? [], [data]);
  useCheckedPick(linked, !!data, (p) => pickMatches(p, COVER_PICKS, all, coverMatches));
  const base = `/c/${companyId}/stock`;

  const shown = useMemo(() => {
    let list = all;
    if (pick) list = list.filter((i) => coverMatches(pick, i));
    const n = q.trim().toLowerCase();
    if (n) list = list.filter((i) => [i.name, i.sku ?? ''].some((s) => s.toLowerCase().includes(n)));
    return list;
  }, [all, pick, q]);
  const { sorted, sort, toggle } = useSort('stock', shown, COLUMNS, { key: 'days', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((i) => i.id).join());

  const money = !!data?.seesMoney;
  const stocked = shown.filter((i) => i.kind === 'stocked');
  const low = stocked.filter((i) => i.belowReorder).length;
  const shownValue = shown.reduce((t, i) => t + (i.value ?? 0), 0);
  const pickLabel = pick ? (pick.kind === 'item' ? all.find((i) => i.id === pick.id)?.name : COVER_WORDS[pick.id as CoverState]) ?? null : null;
  // The same sentence over the visual and under the table: always what the table shows.
  const total = (
    <>
      {money && <><b className="figure">{fig(shownValue)}</b> of stock in </>}
      <b className="figure">{shown.length}</b> item{shown.length === 1 ? '' : 's'}
      {low > 0 && <> · <b className="figure" style={{ color: 'var(--warning-ink)' }}>{low}</b> to reorder</>}
    </>
  );

  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Stock</h1>
        {can('inventory:edit') && <Link className="btn btn-primary" href={`${base}/items/new`}><Plus size={18} aria-hidden /> New item</Link>}
      </div>
      <p className="lead">
        {data ? (all.length === 0 ? 'No goods yet. Add the things you buy and sell, then receive or count them in.'
          : `What you hold, where, and how long it will last at the rate it sold over the last ${data.windowDays} days.`) : ' '}
      </p>
      <ErrorNote message={error} />

      {!error && all.length > 0 && (
        <StockCover items={all} windowDays={data!.windowDays} linked={linked} onPick={setPick} total={total}
          itemHref={(id) => `${base}/items/${id}`} orderHref={can('purchasing:create') ? `/c/${companyId}/spend/orders/new` : null} />
      )}

      {all.length > 0 && (
        <div className="row-between viz-tools-row">
          <div className="viz-tools"><PickChip pick={pick} label={pickLabel} onClear={() => setPick(null)} /></div>
          <div className="combo-input search">
            <Search size={16} aria-hidden className="muted" />
            <input className="input" aria-label="Search items" placeholder="Name or code" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
      )}

      {shown.length === 0 && !loading && !error ? (
        <div className="card empty">
          <Package size={24} aria-hidden className="muted" />
          <p className="heading">{all.length === 0 ? 'No goods yet' : 'Nothing matches'}</p>
          {all.length === 0 && can('inventory:edit') && <Link className="btn btn-primary" href={`${base}/items/new`}>New item</Link>}
          {all.length > 0 && <button type="button" className="btn" onClick={() => { setQ(''); setPick(null); }}>Show every item</button>}
        </div>
      ) : !error && (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Item</SortTh>
                <SortTh k="onHand" sort={sort} onSort={toggle} num>On hand</SortTh>
                <SortTh k="reorder" sort={sort} onSort={toggle} num>Reorder at</SortTh>
                <SortTh k="onOrder" sort={sort} onSort={toggle} num>On order</SortTh>
                <SortTh k="days" sort={sort} onSort={toggle}>Will last</SortTh>
                {money && <SortTh k="value" sort={sort} onSort={toggle} num>Value</SortTh>}
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((i) => {
                const state = i.kind === 'stocked' ? coverState(i) : null;
                return (
                  <tr key={i.id} data-key={i.id} className="link" data-hot={hover === i.id || undefined} data-low={state === 'low' || undefined} data-out={state === 'out' || undefined}
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(i.id); }} onPointerLeave={() => setHover(null)}
                    onClick={() => router.push(`${base}/items/${i.id}`)}>
                    <td><Link href={`${base}/items/${i.id}`}>{i.name}</Link>{i.sku && <span className="code" style={{ display: 'block' }}>{i.sku}</span>}</td>
                    <td className="num figure">{i.kind === 'stocked' ? <>{qty(i.onHand)}{i.unit && <span className="small muted"> {unitFor(i.onHand, i.unit)}</span>}</> : <span className="muted small">Not counted</span>}</td>
                    <td className="num figure">{i.reorderLevel === null ? '–' : qty(i.reorderLevel)}</td>
                    <td className="num figure">{i.onOrder > 0 ? qty(i.onOrder) : '–'}</td>
                    <td>
                      {state === 'out' ? <span className="chip tone-critical"><span className="dot" />Out of stock</span>
                        : state === 'low' ? <span className="chip tone-warning"><span className="dot" />Reorder{i.daysLeft !== null ? ` · ${coverWords(i.daysLeft)}` : ''}</span>
                        : state === 'idle' ? <span className="muted small">Not selling</span>
                        : state === 'ok' ? coverWords(i.daysLeft ?? 0) : '–'}
                    </td>
                    {money && <td className="num figure">{i.kind === 'stocked' ? formatMoney(i.value ?? 0) : '–'}</td>}
                  </tr>
                );
              })}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={5}>{sorted.length} item{sorted.length === 1 ? '' : 's'}{low > 0 ? ` · ${low} to reorder` : ''}</td>
                  {money && <td className="num figure">{formatMoney(shownValue)}</td>}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}
