'use client';

import { Plus, Store } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { SpendTabs } from '@/components/SpendTabs';
import { hundred, SUPPLIER_PICKS, supplierMatchesPick, supplierPickLabel, TheHundred } from '@/components/viz/TheHundred';
import { PickChip } from '@/components/viz/VizFrame';
import type { SupplierSummary } from '@/lib/api';
import { whtLabel } from '@/lib/labels';
import { pickMatches, useCheckedPick, useLinked, useReducedMotion } from '@/lib/linked';
import { formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'name' | 'pin' | 'wht' | 'billed' | 'owed', Column<SupplierSummary>> = {
  name: { value: (s) => s.name },
  pin: { value: (s) => s.kraPin },
  wht: { value: (s) => whtLabel(s.whtCategory) },
  billed: { value: (s) => s.billedThisYear, first: 'desc' },
  owed: { value: (s) => s.owed, first: 'desc' },
};

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function SuppliersPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data, error, loading } = useApi<SupplierSummary[]>(`/v1/companies/${companyId}/suppliers`);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  // Only picks The Hundred makes; anything else in the address is ignored, then dropped.
  const pick = linked.pick && (SUPPLIER_PICKS as readonly string[]).includes(linked.pick.kind) ? linked.pick : null;
  const reduce = useReducedMotion();
  const { groups } = useMemo(() => hundred(data ?? []), [data]);
  useCheckedPick(linked, !!data, (p) => pickMatches(p, SUPPLIER_PICKS, data ?? [], (q, s) => supplierMatchesPick(q, s.id, groups)));
  const rows = useMemo(() => (pick ? (data ?? []).filter((s) => supplierMatchesPick(pick, s.id, groups)) : data), [data, pick, groups]);
  const { sorted, sort, toggle } = useSort('suppliers', rows, COLUMNS, { key: 'name', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((s) => s.id).join());
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);
  const base = `/c/${companyId}/spend/suppliers`;
  const newBill = can('bills:create') ? `/c/${companyId}/spend/bills/new` : null;

  // "You owe" is what suppliers will be paid, after withholding tax: the same figure as on Bills.
  const owed = (data ?? []).reduce((t, s) => t + s.owed, 0);
  const owedGross = (data ?? []).reduce((t, s) => t + s.owedGross, 0);
  const owing = (data ?? []).filter((s) => s.owed > 0).length;
  const top = groups.find((g) => !g.pooled && g.dots > 0);
  // Which group a hovered row belongs to, so a row in "Others" lights the pooled dots too.
  const hot = (s: SupplierSummary) => !!hover && (hover === s.id || groups.some((g) => g.key === hover && g.ids.includes(s.id)));

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Suppliers</h1>
        {can('bills:create') && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New supplier</Link>}
      </div>

      <p className="lead">
        {data && data.length > 0 ? (
          <>
            {owed > 0
              ? <>You owe {owing} supplier{owing === 1 ? '' : 's'} <b className="figure" style={{ color: 'var(--ink)' }}>{fig(owed)}</b>.</>
              : 'You owe your suppliers nothing.'}
            {owedGross > owed && <> That is what they will be paid: <span className="figure">{fig(owedGross)}</span> billed, less <span className="figure">{fig(owedGross - owed)}</span> withholding tax you pay to KRA.</>}
            {top && top.dots < 100 && <> Of every 100 shillings spent this year, <b className="figure" style={{ color: 'var(--ink)' }}>{top.dots}</b> went to {top.name}.</>}
            {top && top.dots === 100 && <> All of this year’s spend went to {top.name}.</>}
          </>
        ) : ' '}
      </p>

      {!error && (
        <TheHundred suppliers={data} linked={linked} onPick={setPick} supplierHref={(id) => `${base}/${id}`} newBillHref={newBill} />
      )}

      <ErrorNote message={error} />
      {pick && <div className="viz-tools"><PickChip pick={pick} label={supplierPickLabel(pick, data, groups)} onClear={() => setPick(null)} /></div>}
      {data && data.length === 0 && !loading ? (
        <div className="card empty"><Store size={24} aria-hidden className="muted" /><p className="heading">No suppliers yet</p><p className="muted">Add the people and firms you pay: landlord, internet, freelancers, software.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Supplier</SortTh>
                <SortTh k="pin" sort={sort} onSort={toggle}>KRA PIN</SortTh>
                <SortTh k="wht" sort={sort} onSort={toggle}>Withholding</SortTh>
                <SortTh k="billed" sort={sort} onSort={toggle} num>Billed this year</SortTh>
                <SortTh k="owed" sort={sort} onSort={toggle} num>You owe</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((s) => (
                <tr key={s.id} data-key={s.id} className="link" data-hot={hot(s) || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(s.id); }} onPointerLeave={() => setHover(null)}
                  onClick={() => router.push(`${base}/${s.id}`)}>
                  <td><Link href={`${base}/${s.id}`}>{s.name}</Link><span className="code" style={{ display: 'block' }}>{s.code}</span></td>
                  <td className="mono small">{s.kraPin ?? <span style={{ color: 'var(--warning-ink)' }}>Missing</span>}</td>
                  <td className="small">{whtLabel(s.whtCategory)}</td>
                  <td className="num figure">{formatMoney(s.billedThisYear)}</td>
                  <td className="num figure" style={{ fontWeight: s.owed ? 600 : undefined }}>
                    {formatMoney(s.owed)}
                    {s.owedGross > s.owed && <span className="small muted" style={{ display: 'block', fontWeight: 400 }}>{formatMoney(s.owedGross)} before withholding</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={3}>{sorted.length} supplier{sorted.length === 1 ? '' : 's'}</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, s) => t + s.billedThisYear, 0))}</td>
                  <td className="num figure">
                    {formatMoney(sorted.reduce((t, s) => t + s.owed, 0))}
                    {sorted.some((s) => s.owedGross > s.owed) && (
                      <span className="small muted" style={{ display: 'block', fontWeight: 400 }}>after withholding tax</span>
                    )}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}
