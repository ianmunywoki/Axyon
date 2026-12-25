'use client';

import { AlertTriangle, Check, CircleCheck, Download, Info, Lock, Printer, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type AccountTransactions, type TrialBalance, type TrialBalanceRow } from '@/lib/api';
import { downloadCsv } from '@/lib/csv';
import { PRESETS, amt, presetRange, previousRange, shortDate, type Preset } from '@/lib/periods';
import { formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { CardSkeleton } from '@/components/Skeleton';

type View = 'simple' | 'working' | 'adjusted';

const GROUPS: { type: TrialBalanceRow['type']; plain: string; standard: string }[] = [
  { type: 'asset', plain: 'What you own', standard: 'Assets' },
  { type: 'liability', plain: 'What you owe', standard: 'Liabilities' },
  { type: 'equity', plain: 'Owners’ stake', standard: 'Equity' },
  { type: 'revenue', plain: 'Income', standard: 'Revenue' },
  { type: 'expense', plain: 'Costs', standard: 'Expenses' },
];

/** A signed balance as "1,234.00 Dr" or "1,234.00 Cr". */
function Net({ v }: { v: number }) {
  if (!v) return <span className="muted">–</span>;
  return <>{amt(Math.abs(v))}<span className="dc">{v > 0 ? 'Dr' : 'Cr'}</span></>;
}

export default function TrialBalancePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { companyName } = useCompany();
  const [preset, setPreset] = useState<Preset>('this_month');
  const [range, setRange] = useState(presetRange('this_month'));
  const [compare, setCompare] = useState<'none' | 'previous' | 'last_year'>('none');
  const [view, setView] = useState<View>('simple');
  const [account, setAccount] = useState<TrialBalanceRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const lockDialog = useRef<HTMLDialogElement>(null);
  const prev = compare === 'previous' ? previousRange(preset, range) : null;
  const path = `/v1/companies/${companyId}/reports/trial-balance?${new URLSearchParams({ from: range.from, to: range.to, compare, ...(prev ?? {}) })}`;
  const { data: tb, error, loading, reload } = useApi<TrialBalance>(path);

  const groups = useMemo(() => GROUPS.map((g) => ({ ...g, rows: (tb?.lines ?? []).filter((l) => l.type === g.type) })).filter((g) => g.rows.length), [tb]);

  async function toggleReview(row: TrialBalanceRow) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/reports/reviews`, {
        method: 'POST',
        body: { periodEnd: range.to, code: row.code, reviewed: !row.review || row.review.stale },
      });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save the review.');
    }
  }

  async function lockBooks() {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/books/lock`, { method: 'POST', body: { through: range.to } });
      lockDialog.current?.close();
      reload();
    } catch (err) {
      lockDialog.current?.close();
      setProblem(err instanceof ApiError ? err.message : 'Could not lock the books.');
    }
  }

  function exportCsv() {
    if (!tb) return;
    const rows: (string | number)[][] = [[`Trial balance, ${companyName}`], [`${tb.from} to ${tb.to}`], []];
    rows.push(['Code', 'Account', 'Type', 'Opening', 'Debits', 'Credits', 'Closing debit', 'Closing credit', 'Adjustments', 'Unadjusted', ...(tb.compare ? [`Closing ${tb.compare.to}`] : [])]);
    for (const l of tb.lines) {
      rows.push([l.code, l.name, l.type, l.opening / 100, l.debit / 100, l.credit / 100, Math.max(l.closing, 0) / 100, Math.max(-l.closing, 0) / 100, l.adjustments / 100, l.unadjusted / 100, ...(tb.compare ? [(l.compare ?? 0) / 100] : [])]);
    }
    rows.push(['', 'Total', '', '', tb.totals.periodDebit / 100, tb.totals.periodCredit / 100, tb.totals.closingDebit / 100, tb.totals.closingCredit / 100]);
    downloadCsv(`trial-balance-${tb.to}.csv`, rows);
  }

  const cols = view === 'simple' ? 2 + (tb?.compare ? 1 : 0) : 3;

  return (
    <main className="page">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <div className="row-between">
          <div>
            <h1 className="title">Trial balance</h1>
            <p className="muted" style={{ marginTop: 4 }}>
              {companyName} · {tb ? `${shortDate(tb.from)} to ${shortDate(tb.to)}` : '…'}
              {tb?.lockedThrough && <> · <Lock size={12} aria-hidden style={{ verticalAlign: -1 }} /> books locked through {shortDate(tb.lockedThrough)}</>}
            </p>
          </div>
          {tb && (
            <span className={`tag ${tb.balanced ? 'tag-success' : 'tag-critical'}`} style={{ height: 30, padding: '0 14px', fontSize: 13 }}>
              {tb.balanced ? <><Check size={14} aria-hidden style={{ marginRight: 6 }} /> Balanced · KES&nbsp;{amt(tb.totals.closingDebit)} each side</> : 'Out of balance'}
            </span>
          )}
        </div>
      </div>

      <div className="report-bar">
        <div className="field">
          <label htmlFor="period">Period</label>
          <select id="period" className="select" value={preset} onChange={(e) => { const p = e.target.value as Preset; setPreset(p); if (p !== 'custom') setRange(presetRange(p)); }}>
            {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
        </div>
        {preset === 'custom' && (
          <>
            <div className="field"><label htmlFor="from">From</label><input id="from" type="date" className="input" value={range.from} max={range.to} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} /></div>
            <div className="field"><label htmlFor="to">To</label><input id="to" type="date" className="input" value={range.to} min={range.from} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} /></div>
          </>
        )}
        <div className="field">
          <label htmlFor="compare">Compare with</label>
          <select id="compare" className="select" value={compare} onChange={(e) => setCompare(e.target.value as typeof compare)}>
            <option value="none">Nothing</option>
            <option value="previous">The period before</option>
            <option value="last_year">Same period last year</option>
          </select>
        </div>
        <div className="segmented" role="group" aria-label="Columns" style={{ marginLeft: 'auto' }}>
          {([['simple', 'Simple'], ['working', 'Working'], ['adjusted', 'Adjusted']] as const).map(([v, l]) => (
            <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>
          ))}
        </div>
      </div>
      <p className="small muted" style={{ marginTop: -14 }}>
        {view === 'simple' && 'Each account’s balance at the end of the period.'}
        {view === 'working' && 'Opening balance, what moved during the period, and the closing balance.'}
        {view === 'adjusted' && 'Balances before and after manual journals (depreciation, accruals, corrections).'}
      </p>

      <ErrorNote message={error ?? problem} />

      {tb && tb.notes.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          {tb.notes.map((n, i) => (
            <div key={i} className={`note note-${n.tone}`}>
              {n.tone === 'info' ? <Info size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /> : <AlertTriangle size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />}
              <span>
                {n.text}
                {n.invoices && n.invoices.length > 0 && (
                  <> {' '}{n.invoices.map((inv, j) => <span key={inv.id}>{j ? ', ' : ''}<Link href={`/c/${companyId}/invoices/${inv.id}`}>{inv.number}</Link></span>)}</>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {tb && (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <th style={{ width: 70 }}>Code</th>
                <th>Account</th>
                {view === 'simple' && <><th className="num">Debit</th><th className="num">Credit</th>{tb.compare && <th className="num">{shortDate(tb.compare.to)}</th>}</>}
                {view === 'working' && <><th className="num">Opening</th><th className="num">Debits</th><th className="num">Credits</th><th className="num">Closing</th></>}
                {view === 'adjusted' && <><th className="num">Before adjustments</th><th className="num">Adjustments</th><th className="num">Adjusted</th></>}
                {tb.canReview && <th className="num" style={{ width: 80 }}>Reviewed</th>}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <GroupRows key={g.type} g={g} view={view} tb={tb} cols={cols} onOpen={setAccount} onReview={toggleReview} />
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td />
                <td>Total</td>
                {view === 'simple' && <><td className="num figure">{amt(tb.totals.closingDebit)}</td><td className="num figure">{amt(tb.totals.closingCredit)}</td>{tb.compare && <td />}</>}
                {view === 'working' && <><td /><td className="num figure">{amt(tb.totals.periodDebit)}</td><td className="num figure">{amt(tb.totals.periodCredit)}</td><td /></>}
                {view === 'adjusted' && <><td /><td className="num figure">{amt(tb.totals.adjustmentsDebit)}</td><td /></>}
                {tb.canReview && <td className="num small">{tb.reviewedCount}/{tb.lines.length}</td>}
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {tb && (
        <div className="row no-print" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button className="btn btn-ghost" onClick={exportCsv}><Download size={16} aria-hidden /> Excel (CSV)</button>
          <button className="btn btn-ghost" onClick={() => window.print()}><Printer size={16} aria-hidden /> PDF or print</button>
          {tb.canLock && (!tb.lockedThrough || tb.lockedThrough < tb.to) && (
            <button className="btn" onClick={() => lockDialog.current?.showModal()}><Lock size={16} aria-hidden /> Lock books through {shortDate(tb.to)}</button>
          )}
        </div>
      )}

      <dialog ref={lockDialog} className="dialog" aria-labelledby="lock-title">
        <div className="dialog-body">
          <h2 id="lock-title" className="heading">Lock the books through {shortDate(range.to)}?</h2>
          <p className="muted">Nothing can be posted on or before that date afterwards: no invoices, payments or journals. Only the company owner can reopen them, with a reason that goes in the audit log.</p>
          {tb && tb.reviewedCount < tb.lines.length && <p className="small" style={{ color: 'var(--warning)' }}>{tb.lines.length - tb.reviewedCount} account{tb.lines.length - tb.reviewedCount === 1 ? '' : 's'} not reviewed yet.</p>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => lockDialog.current?.close()}>Cancel</button>
            <button className="btn btn-primary" onClick={lockBooks}><Lock size={15} aria-hidden /> Lock</button>
          </div>
        </div>
      </dialog>

      {account && <AccountDrawer companyId={companyId} row={account} from={range.from} to={range.to} onClose={() => setAccount(null)} />}
    </main>
  );
}

function GroupRows({ g, view, tb, cols, onOpen, onReview }: {
  g: { plain: string; standard: string; rows: TrialBalanceRow[] };
  view: View;
  tb: TrialBalance;
  cols: number;
  onOpen: (r: TrialBalanceRow) => void;
  onReview: (r: TrialBalanceRow) => void;
}) {
  return (
    <>
      <tr className="tb-group">
        <td colSpan={2 + cols + (view === 'working' ? 1 : 0) + (tb.canReview ? 1 : 0)}>{g.plain} <span className="std">· {g.standard}</span></td>
      </tr>
      {g.rows.map((r) => (
        <tr key={r.code} className="tb-row" onClick={() => onOpen(r)}>
          <td className="code">{r.code}</td>
          <td><button className="link-btn" style={{ fontWeight: 500, color: 'var(--ink)', padding: 0, textAlign: 'left' }} onClick={(e) => { e.stopPropagation(); onOpen(r); }}>{r.name}</button>{r.foreign && <span className="small muted figure" style={{ display: 'block' }}>Holds {formatMoney(r.foreign.amount, r.foreign.currency)}</span>}</td>
          {view === 'simple' && (
            <>
              <td className="num figure">{r.closing > 0 ? amt(r.closing) : ''}</td>
              <td className="num figure">{r.closing < 0 ? amt(-r.closing) : ''}</td>
              {tb.compare && <td className="num figure muted"><Net v={r.compare ?? 0} /></td>}
            </>
          )}
          {view === 'working' && (
            <>
              <td className="num figure muted"><Net v={r.opening} /></td>
              <td className="num figure">{r.debit ? amt(r.debit) : ''}</td>
              <td className="num figure">{r.credit ? amt(r.credit) : ''}</td>
              <td className="num figure"><Net v={r.closing} /></td>
            </>
          )}
          {view === 'adjusted' && (
            <>
              <td className="num figure muted"><Net v={r.unadjusted} /></td>
              <td className="num figure">{r.adjustments ? <Net v={r.adjustments} /> : ''}</td>
              <td className="num figure"><Net v={r.closing} /></td>
            </>
          )}
          {tb.canReview && (
            <td className="num" onClick={(e) => e.stopPropagation()}>
              <button
                className={`review-btn${r.review?.stale ? ' is-stale' : ''}`}
                aria-pressed={Boolean(r.review && !r.review.stale)}
                aria-label={r.review ? (r.review.stale ? `${r.name}: changed since ${r.review.by} reviewed it. Review again` : `${r.name}: reviewed by ${r.review.by}. Clear`) : `Mark ${r.name} reviewed`}
                title={r.review ? `${r.review.stale ? 'Changed since reviewed by' : 'Reviewed by'} ${r.review.by}${r.review.note ? `: ${r.review.note}` : ''}` : 'Mark reviewed'}
                onClick={() => onReview(r)}
              >
                {r.review?.stale ? '!' : <Check size={14} aria-hidden />}
              </button>
            </td>
          )}
        </tr>
      ))}
    </>
  );
}

function AccountDrawer({ companyId, row, from, to, onClose }: { companyId: string; row: TrialBalanceRow; from: string; to: string; onClose: () => void }) {
  const { data, error } = useApi<AccountTransactions>(`/v1/companies/${companyId}/reports/accounts/${row.code}?from=${from}&to=${to}`);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
        <div className="drawer-head">
          <div>
            <div className="code">{row.code}</div>
            <h2 id="drawer-title" className="heading">{row.name}</h2>
            <div className="small muted">{shortDate(from)} to {shortDate(to)}</div>
          </div>
          <button ref={close} className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <div className="drawer-body">
          <ErrorNote message={error} />
          {!data ? !error && <CardSkeleton rows={6} /> : (
            <table className="table">
              <thead><tr><th>Date</th><th>What</th><th className="num">In / out</th><th className="num">Balance</th></tr></thead>
              <tbody>
                <tr><td colSpan={3} className="muted">Opening balance</td><td className="num figure"><Net v={data.opening} /></td></tr>
                {data.transactions.map((t, i) => (
                  <tr key={`${t.entryId}-${i}`}>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{shortDate(t.date)}</td>
                    <td style={{ fontSize: 13 }}>
                      {t.invoice ? <Link href={`/c/${companyId}/invoices/${t.invoice.id}`}>{t.invoice.number}</Link> : t.entryMemo}
                      {t.client && <span className="small muted"> · {t.client.name}</span>}
                      {t.adjusting && <span className="tag" style={{ marginLeft: 6 }}>Journal</span>}
                      {t.valueReason && <span className="small" style={{ display: 'block' }}>Not at the day’s rate: {t.valueReason}</span>}
                      {t.memo !== t.entryMemo && !t.invoice && <span className="small muted" style={{ display: 'block' }}>{t.memo}</span>}
                    </td>
                    <td className="num figure">{t.debit ? amt(t.debit) : <span style={{ color: 'var(--ink-muted)' }}>−{amt(t.credit)}</span>}</td>
                    <td className="num figure"><Net v={t.balance} /></td>
                  </tr>
                ))}
                {data.transactions.length === 0 && <tr><td colSpan={4} className="muted">Nothing moved in this period.</td></tr>}
              </tbody>
              <tfoot><tr><td colSpan={3}>{data.truncated ? 'Balance after the first 2,000 entries' : 'Closing balance'}</td><td className="num figure"><Net v={data.closing} /></td></tr></tfoot>
            </table>
          )}
          {data && row.review && (
            <p className="small muted" style={{ padding: '10px 12px' }}>
              <CircleCheck size={13} aria-hidden style={{ verticalAlign: -2 }} /> {row.review.stale ? 'Changed since' : 'Reviewed by'} {row.review.by}{row.review.note ? `: “${row.review.note}”` : ''}
            </p>
          )}
        </div>
      </aside>
    </>
  );
}
