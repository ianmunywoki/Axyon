'use client';

import { Armchair, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { AssetAdditions } from '@/components/AssetAdditions';
import { AssetTabs } from '@/components/AssetTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { Renewals, renewalPickLabel } from '@/components/viz/Renewals';
import { PickChip } from '@/components/viz/VizFrame';
import { type Asset, type AssetList, CONDITION, renewalTone, renewalWords } from '@/lib/assets';
import { useLinked } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { parseKey, usePickFilter } from '@/lib/viz/pick';
import { RENEWAL_PICKS, renewalMatches } from '@/lib/viz/renewals';
import '@/app/assets.css';

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');
const soonest = (a: Asset) => [...a.renewals].sort((x, y) => (x.days ?? 0) - (y.days ?? 0))[0];
const COLUMNS: Record<'tag' | 'name' | 'category' | 'holder' | 'cost' | 'book' | 'due' | 'status', Column<Asset>> = {
  tag: { value: (a) => a.tag },
  name: { value: (a) => a.name },
  category: { value: (a) => a.category },
  holder: { value: (a) => a.holder?.name },
  cost: { value: (a) => a.cost, first: 'desc' },
  book: { value: (a) => a.bookValue, first: 'desc' },
  due: { value: (a) => { const r = soonest(a); return r ? (r.days ?? 0) : null; } },
  status: { value: (a) => (a.status === 'disposed' ? 9 : Object.keys(CONDITION).indexOf(a.condition)) },
};

/** The asset register: what the company owns and depreciates, who holds it, and what falls due on it. */
export default function AssetsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const base = `/c/${companyId}/assets`;
  const { data, error, loading, reload } = useApi<AssetList>(`/v1/companies/${companyId}/assets`);
  const { can } = useCompany();
  const [showGone, setShowGone] = useState(false);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;

  const all = useMemo(() => data?.assets ?? [], [data]);
  const gone = all.filter((a) => a.status === 'disposed').length;
  const shown = useMemo(() => (data ? (showGone ? data.assets : data.assets.filter((a) => a.status === 'active')) : undefined), [data, showGone]);
  const { rows: picked, chipLabel, pick } = usePickFilter(linked, {
    kinds: RENEWAL_PICKS,
    rows: shown,
    matches: renewalMatches,
    label: (p) => renewalPickLabel(p, all),
  });
  const { sorted, sort, toggle } = useSort('assets', picked, COLUMNS, { key: 'tag', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((a) => a.id).join());
  const hk = parseKey(hover);
  const lit = (a: Asset) => !!hk && renewalMatches(hk, a);
  const differ = data?.books.filter((b) => !b.agrees) ?? [];

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Assets</h1>
        <div className="row" style={{ gap: 8 }}>
          {can('assets:create') && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New asset</Link>}
        </div>
      </div>
      <p className="lead">
        {data && data.totals.count > 0 && (
          <>You have <b className="figure" style={{ color: 'var(--ink)' }}>{data.totals.count}</b> {data.totals.count === 1 ? 'asset' : 'assets'} that cost <span className="figure">{fig(data.totals.cost)}</span>, worth <b className="figure" style={{ color: 'var(--ink)' }}>{fig(data.totals.bookValue)}</b> in the books today.</>
        )}
        {data && <> Anything that cost more than {fig(data.limit)} is an asset; the rest are <Link href={`${base}/equipment`}>small items</Link>.</>}
      </p>
      <ErrorNote message={error} />

      {data && data.disposalsWaiting > 0 && (
        <p className="note note-warning" role="note">{data.disposalsWaiting === 1 ? 'A disposal is' : `${data.disposalsWaiting} disposals are`} waiting for your approval. Open the asset marked “Disposal waiting”.</p>
      )}
      <AssetAdditions companyId={companyId} onDone={reload} />
      {data && data.toRegister.length > 0 && (
        <section className="card asset-section" aria-labelledby="reg-h">
          <h2 className="heading" id="reg-h" style={{ fontSize: 15 }}>Bought and not yet in the register</h2>
          <p className="small muted" style={{ margin: 0 }}>These bill lines were booked to an asset account. Register each so it is depreciated and can be tracked.</p>
          <ul className="held-list">
            {data.toRegister.map((l) => (
              <li key={`${l.billId}.${l.line}`}>
                <span><b>{l.description}</b><span className="small muted" style={{ display: 'block' }}>{l.billNumber} · {l.supplier} · {formatDate(l.billDate)} · <span className="figure">{fig(l.cost)}</span></span></span>
                <Link className="btn btn-sm" href={`${base}/new?bill=${l.billId}&line=${l.line}`}>Register</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {differ.length > 0 && (
        <section className="card asset-section" aria-labelledby="books-h" style={{ borderLeft: '3px solid var(--warning-dot)', borderRadius: 0 }}>
          <h2 className="heading" id="books-h" style={{ fontSize: 15 }}>The register and the books differ</h2>
          <ul className="asset-books">
            {differ.map((b) => (
              <li key={b.account}><span>{b.account} {b.name}</span><span className="figure">register {fig(b.register)} · books {fig(b.ledger)}</span></li>
            ))}
          </ul>
          <p className="small muted" style={{ margin: 0 }}>Usual causes: an asset in the opening balances not yet registered (or registered without being in them), or a journal posted straight to the account.</p>
        </section>
      )}

      {data && <Renewals assets={all} linked={linked} onPick={setPick} hrefOf={(id) => `${base}/${id}`} />}
      <PickChip pick={pick} label={chipLabel} onClear={() => setPick(null)} />

      {data && all.length === 0 && !loading ? (
        <div className="card empty">
          <Armchair size={24} aria-hidden className="muted" />
          <p className="heading">No assets yet</p>
          <p className="muted">Record the bill for a laptop, a desk or a vehicle, then choose “Make this an asset” on its line. No bill? Choose “New asset”. Axyon depreciates it each month and keeps track of who holds it.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Assets. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="tag" sort={sort} onSort={toggle}>Tag</SortTh>
                <SortTh k="name" sort={sort} onSort={toggle}>Asset</SortTh>
                <SortTh k="category" sort={sort} onSort={toggle}>Category</SortTh>
                <SortTh k="holder" sort={sort} onSort={toggle}>Held by</SortTh>
                <SortTh k="cost" sort={sort} onSort={toggle} num>Cost</SortTh>
                <SortTh k="book" sort={sort} onSort={toggle} num>Book value</SortTh>
                <SortTh k="due" sort={sort} onSort={toggle}>Coming up</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Condition</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((a) => {
                const r = soonest(a);
                return (
                  <tr key={a.id} data-key={a.id} className="link" data-hot={lit(a) || undefined}
                    onPointerEnter={(ev) => { if (ev.pointerType !== 'touch') setHover(`asset:${a.id}`); }} onPointerLeave={() => setHover(null)}
                    onClick={() => router.push(`${base}/${a.id}`)}>
                    <td className="code">{a.tag}</td>
                    <td><Link href={`${base}/${a.id}`}>{a.name}</Link>{(a.registration || a.serialNumber) && <span className="small muted" style={{ display: 'block' }}>{a.registration ?? a.serialNumber}</span>}</td>
                    <td className="small">{a.category}</td>
                    <td className="small">{a.holder?.name ?? '–'}{a.location && <span className="muted" style={{ display: 'block' }}>{a.location}</span>}</td>
                    <td className="num figure">{fig(a.cost)}</td>
                    <td className="num figure">{a.status === 'disposed' ? '–' : fig(a.bookValue)}</td>
                    <td className="small">{r ? <span className={`asset-due tone-${renewalTone(r)}`}>{renewalWords(r)}</span> : '–'}{a.renewals.length > 1 && <span className="muted asset-due">and {a.renewals.length - 1} more</span>}</td>
                    <td>
                      {a.status === 'disposed'
                        ? <Mark tone="neutral">Disposed{a.disposedOn ? ` ${formatDate(a.disposedOn)}` : ''}</Mark>
                        : <Mark tone={CONDITION[a.condition].tone}>{CONDITION[a.condition].label}</Mark>}
                      {a.disposalPending && <span className="small" style={{ display: 'block', color: 'var(--warning-ink)' }}>Disposal waiting</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {gone > 0 && <div><button className="btn btn-ghost" onClick={() => setShowGone((s) => !s)}>{showGone ? 'Hide' : 'Show'} {gone} disposed</button></div>}
    </main>
  );
}
