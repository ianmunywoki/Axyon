'use client';

import { FileUp, Landmark } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { CardSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { CHAIN_PICKS, StatementChain } from '@/components/viz/StatementChain';
import { PickChip } from '@/components/viz/VizFrame';
import { canOpen } from '@/lib/access';
import { type Linked, type Pick, useLinked } from '@/lib/linked';
import { formatDate } from '@/lib/money';
import { amt } from '@/lib/periods';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { accountName, type StatementsList } from '@/lib/statements';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import { usePickFilter } from '@/lib/viz/pick';
import { dateSpan } from '@/lib/viz/time';

type Row = StatementsList['imports'][number] & { account: string };

const COLUMNS: Record<'dates' | 'account' | 'opening' | 'closing' | 'at' | 'by' | 'lines', Column<Row>> = {
  dates: { value: (r) => r.to, first: 'desc' },
  account: { value: (r) => r.account },
  opening: { value: (r) => r.opening, first: 'desc' },
  closing: { value: (r) => r.closing, first: 'desc' },
  at: { value: (r) => r.at, first: 'desc' },
  by: { value: (r) => r.by },
  lines: { value: (r) => r.lines, first: 'desc' },
};
const matches = (p: Pick, r: Row) => (p.kind === 'statement' ? r.id === p.id : p.kind === 'account' && r.accountId === p.id);

/**
 * Statements (Gate 2, G2-10): which days of each bank and M-Pesa account Axyon has seen, and every
 * statement brought in, each opening with the balance the one before it closed on. Nothing here is
 * in the books: each account's lines are matched to them on a page of its own.
 */
export default function StatementsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const base = `/c/${companyId}/money-in/statements`;
  const { data: list, error } = useApi<StatementsList>(`/v1/companies/${companyId}/statements`);
  const linked = useLinked();
  const mayImport = canOpen('importStatement', can);
  const rows = useMemo(() => {
    const names = new Map(list?.accounts.map((a) => [a.id, a.name]));
    return list?.imports.map((i): Row => ({ ...i, account: names.get(i.accountId) ?? '' }));
  }, [list]);
  const covered = list?.accounts.filter((a) => a.coverage.runs.length) ?? [];
  const gaps = covered.reduce((t, a) => t + a.coverage.gaps.length, 0);

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="row-between" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 16 }}>
        <div className="stack" style={{ gap: 8 }}>
          <h1 className="title">Statements</h1>
          <p className="lead">
            {!list ? ' ' : covered.length === 0 ? 'What the bank and M-Pesa say moved, to check your books against.' : (
              <>What the bank and M-Pesa say moved, on {plural(covered.length, 'account')}. {gaps ? <>There {gaps === 1 ? 'is' : 'are'} <b style={{ color: 'var(--ink)' }}>{plural(gaps, 'gap')}</b> to fill.</> : 'No days are missing in between.'}</>
            )}
          </p>
        </div>
        {mayImport && list && list.imports.length > 0 && <Link className="btn btn-primary" href={`${base}/import`}><FileUp size={16} aria-hidden /> Import a statement</Link>}
      </div>
      <ErrorNote message={error} />
      {!list && !error && <CardSkeleton />}
      {list && list.imports.length === 0 && (
        <div className="card empty">
          <Landmark size={24} aria-hidden className="muted" />
          <p className="heading">No statements yet</p>
          <p className="muted">Download a statement from your bank or the M-Pesa portal as a CSV file, and Axyon shows every line and checks that every balance follows.</p>
          {mayImport ? <Link className="btn btn-primary" href={`${base}/import`}><FileUp size={16} aria-hidden /> Import a statement</Link> : <p className="small muted">Someone who can import statements, like the Accountant, can add the first one.</p>}
        </div>
      )}
      {list && covered.length > 0 && <StatementChain list={list} linked={linked} onPick={linked.setPick} href={(id) => `${base}/${id}`} {...(mayImport ? { importHref: (id: string) => `${base}/import?account=${id}` } : {})} />}
      {list && covered.length > 0 && (
        <section className="stack" style={{ gap: 12 }} aria-labelledby="explain-h">
          <h2 className="heading" id="explain-h">Matched to your books</h2>
          <ul className="st-accounts">
            {covered.map((a) => (
              <li key={a.id}>
                <span><b>{accountName(a)}</b> <span className="muted">{a.toExplain ? `${plural(a.toExplain, 'line')} still to explain` : 'Every line is accounted for'}</span></span>
                <Link className="btn btn-sm" href={`${base}/match/${a.id}`} aria-label={`Open the lines of ${a.name}`}>Open lines</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {list && rows && rows.length > 0 && <Imports list={list} rows={rows} linked={linked} base={base} />}
    </main>
  );
}

function Imports({ list, rows, linked, base }: { list: StatementsList; rows: Row[]; linked: Linked; base: string }) {
  const router = useRouter();
  const { hover, setHover, setPick } = linked;
  const picked = usePickFilter(linked, {
    kinds: CHAIN_PICKS, rows, matches,
    label: (p) => {
      const r = rows.find((x) => matches(p, x));
      return r ? (p.kind === 'account' ? r.account : `${r.account}, ${dateSpan(r.from, r.to)}`) : null;
    },
  });
  const { sorted, sort, toggle } = useSort('statements', picked.rows ?? [], COLUMNS, { key: 'dates', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());
  const live = sorted.filter((r) => r.status === 'live');
  return (
    <section className="stack" style={{ gap: 12 }} aria-labelledby="brought-h">
      <div className="viz-tools">
        <h2 className="heading" id="brought-h">Brought in</h2>
        <PickChip pick={picked.pick} label={picked.chipLabel} onClear={() => setPick(null)} />
      </div>
      {list.total > list.imports.length && <p className="small muted" role="note">Showing the newest {list.imports.length} of {list.total.toLocaleString('en-KE')} statements.</p>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <SortTh k="dates" sort={sort} onSort={toggle}>Dates</SortTh>
              <SortTh k="account" sort={sort} onSort={toggle}>Account</SortTh>
              <SortTh k="opening" sort={sort} onSort={toggle} num>Opens with</SortTh>
              <SortTh k="closing" sort={sort} onSort={toggle} num>Closes with</SortTh>
              <SortTh k="at" sort={sort} onSort={toggle}>Imported</SortTh>
              <SortTh k="by" sort={sort} onSort={toggle}>By</SortTh>
              <SortTh k="lines" sort={sort} onSort={toggle} num>Lines</SortTh>
            </tr>
          </thead>
          <tbody ref={body}>
            {sorted.map((r) => (
              <tr key={r.id} data-key={r.id} className={`link${r.status === 'withdrawn' ? ' reversed' : ''}`} onClick={() => router.push(`${base}/${r.id}`)}
                data-hot={hover === r.id || hover === `account:${r.accountId}` || undefined}
                onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(r.id); }} onPointerLeave={() => setHover(null)}>
                <td><Link href={`${base}/${r.id}`} style={{ color: 'inherit' }} onClick={(e) => e.stopPropagation()}><span className="st-date">{formatDate(r.from)}</span>{r.to !== r.from && <> <span className="st-date">to {formatDate(r.to)}</span></>}</Link></td>
                <td>{r.account}</td>
                <td className="num"><span className="figure">{r.opening === null ? '–' : amt(r.opening)}</span></td>
                <td className="num"><span className="figure">{r.closing === null ? '–' : amt(r.closing)}</span></td>
                <td>{new Date(r.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' })}</td>
                <td>{r.by}</td>
                <td className="num">
                  <span className="figure">{r.lines.toLocaleString('en-KE')}</span>
                  {r.status === 'withdrawn' ? <span className="small" style={{ display: 'block' }}>Withdrawn</span> : r.own < r.lines && <span className="small muted" style={{ display: 'block' }}>{r.own.toLocaleString('en-KE')} counted here</span>}
                </td>
              </tr>
            ))}
          </tbody>
          {live.length > 0 && (
            <tfoot>
              <tr>
                <td colSpan={6}>{live.length === 1 ? 'Lines counted on this statement' : `Lines counted on these ${live.length} statements, each line once`}{live.length < sorted.length ? ' (withdrawn ones left out)' : ''}</td>
                <td className="num figure">{live.reduce((t, r) => t + r.own, 0).toLocaleString('en-KE')}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}
