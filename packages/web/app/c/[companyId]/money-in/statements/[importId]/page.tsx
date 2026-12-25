'use client';

import { Download, Search, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ClosedPage } from '@/components/ClosedPage';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { CardSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { canOpen } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import { downloadCsv } from '@/lib/csv';
import { formatDate, formatMoney } from '@/lib/money';
import { amt } from '@/lib/periods';
import { type Column, useSort } from '@/lib/sort';
import { accountName, type StatementDetail } from '@/lib/statements';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import '@/app/statements.css';

type Line = StatementDetail['lines'][number];
const COLUMNS: Record<'date' | 'details' | 'out' | 'in' | 'balance', Column<Line>> = {
  // By place on the statement, so lines of one day keep the bank's order.
  date: { value: (l) => l.position },
  details: { value: (l) => l.description },
  out: { value: (l) => (l.amount < 0 ? -l.amount : null), first: 'desc' },
  in: { value: (l) => (l.amount > 0 ? l.amount : null), first: 'desc' },
  balance: { value: (l) => l.balance, first: 'desc' },
};
/** Why a statement can't be withdrawn yet. */
const HOLDS: Record<NonNullable<StatementDetail['held']>, string> = {
  matched: 'Some of these lines are matched, so this statement can’t be withdrawn. Unmatch those first, under their account’s lines.',
  decided: 'Some of these lines are payments somebody has decided, so this statement can’t be withdrawn. Undo those first, in Money in.',
  owner: 'Somebody decided one of these payments before, and it was undone, so only the owner can withdraw this statement.',
};
/** Rows drawn at first: a year's statement can have thousands. */
const FIRST = 200;
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });

/** One statement: what it adds up to, every line as the bank wrote it, and taking it back. */
export default function StatementPage() {
  const { can } = useCompany();
  return canOpen('statements', can) ? <Statement /> : <ClosedPage title="Statement" cannot="see bank and M-Pesa statements" />;
}

function Statement() {
  const { companyId, importId } = useParams<{ companyId: string; importId: string }>();
  const base = `/c/${companyId}/money-in/statements`;
  const { data, error, reload } = useApi<StatementDetail>(`/v1/companies/${companyId}/statements/${importId}`);
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const rows = useMemo(() => {
    const words = q.trim().toLowerCase();
    const figure = words.replace(/,/g, '');
    return (data?.lines ?? []).filter((l) => !words || [l.description, l.reference ?? '', l.bankId ?? '', l.payer ?? '', formatDate(l.date)].some((s) => s.toLowerCase().includes(words))
      || (/^[\d.]+$/.test(figure) && (Math.abs(l.amount) / 100).toFixed(2).startsWith(figure)));
  }, [data, q]);
  const { sorted, sort, toggle } = useSort('statement-lines', rows, COLUMNS, { key: 'date', dir: 'asc' });

  if (!data) return <main className="page page-narrow"><SalesTabs companyId={companyId} /><ErrorNote message={error} />{!error && <CardSkeleton />}</main>;
  const { import: s, account, lines } = data;
  const sum = (sign: 1 | -1) => lines.reduce((t, l) => (Math.sign(l.amount) === sign ? t + Math.abs(l.amount) : t), 0);
  const again = lines.filter((l) => l.again).length;

  async function withdraw() {
    setProblem(null);
    try {
      const r = await api<{ withdrawn: number; kept: number }>(`/v1/companies/${companyId}/statements/${importId}/withdraw`, { method: 'POST', body: { reason } });
      setDone(`Withdrawn, with ${plural(r.withdrawn, 'line')}.${r.kept ? ` ${plural(r.kept, 'line')} stay because another statement shows ${r.kept === 1 ? 'it' : 'them'} too.` : ''}`);
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not withdraw this statement. Nothing was changed.');
    } finally {
      setAsking(false);
    }
  }

  // Every cell goes through the one CSV helper, which stops a bank's or payer's words from running as a formula.
  const download = () => downloadCsv(`statement-${s.from}-to-${s.to}.csv`, [
    ['Date', 'Value date', 'Details', 'Reference', 'Transaction id', 'Who paid', 'Money out', 'Money in', 'Balance'],
    ...lines.map((l) => [l.date, l.valueDate, l.description, l.reference, l.bankId, l.payer, l.amount < 0 ? -l.amount / 100 : null, l.amount > 0 ? l.amount / 100 : null, l.balance === null ? null : l.balance / 100]),
  ]);

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="stack" style={{ gap: 6 }}>
        <BackLink fallback={{ href: base, label: 'Statements' }} name={`${account.name} statement`} />
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
          <h1 className="title">{formatDate(s.from)}{s.to !== s.from && ` to ${formatDate(s.to)}`}</h1>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button className="btn btn-ghost" onClick={download}><Download size={16} aria-hidden /> Excel (CSV)</button>
            {data.canWithdraw && <button className="btn" onClick={() => setAsking(true)}><Undo2 size={16} aria-hidden /> Withdraw</button>}
          </div>
        </div>
        <p className="lead">{accountName(account)}</p>
      </div>
      <ErrorNote message={problem ?? error} />
      {done && <div className="alert alert-success" role="status"><span>{done}</span></div>}
      {s.withdrawn && (
        <div className="soft-box" role="note">
          Withdrawn by {s.withdrawn.by} on {when(s.withdrawn.at)}: “{s.withdrawn.reason}”. It is kept as a record and counts for nothing.
        </div>
      )}
      <section className="card stack" style={{ gap: 10 }} aria-label="What this statement adds up to">
        <p className="st-sum">
          {s.opening !== null && s.closing !== null ? (
            <>Opened with <b>{formatMoney(s.opening)}</b> <span>plus <b>{amt(sum(1))}</b> in</span> <span>less <b>{amt(sum(-1))}</b> out</span> <span>closes with <b>{formatMoney(s.closing)}</b>.</span></>
          ) : (
            <><b>{formatMoney(sum(1))}</b> in and <b>{formatMoney(sum(-1))}</b> out. This file had no balances, so Axyon can’t check that no line is missing.</>
          )}
        </p>
        <p className="small muted">
          {plural(s.lines, 'line')} from {s.fileName}, imported by {s.by} on {when(s.at)}.
          {again > 0 && ` ${plural(again, 'line')} ${again === 1 ? 'was' : 'were'} already on an earlier statement and ${again === 1 ? 'is' : 'are'} counted once.`}
          {s.leftOut > 0 && ` ${plural(s.leftOut, 'row')} that ${s.leftOut === 1 ? 'is' : 'are'} not a payment, like a total, ${s.leftOut === 1 ? 'was' : 'were'} left out.`}
        </p>
        {data.held && !s.withdrawn && <p className="small muted">{HOLDS[data.held]}</p>}
      </section>

      <section className="stack" style={{ gap: 12 }} aria-labelledby="lines-h">
        <div className="row-between">
          <h2 className="heading" id="lines-h">Lines</h2>
          <div className="combo-input search">
            <Search size={16} aria-hidden className="muted" />
            <input className="input" aria-label="Search the lines" placeholder="Details, reference or amount" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        {sorted.length === 0 ? <p className="muted">Nothing matches “{q.trim()}”.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
                  <SortTh k="details" sort={sort} onSort={toggle}>Details</SortTh>
                  <SortTh k="out" sort={sort} onSort={toggle} num>Money out</SortTh>
                  <SortTh k="in" sort={sort} onSort={toggle} num>Money in</SortTh>
                  {s.opening !== null && <SortTh k="balance" sort={sort} onSort={toggle} num>Balance</SortTh>}
                </tr>
              </thead>
              <tbody>
                {(all ? sorted : sorted.slice(0, FIRST)).map((l) => (
                  <tr key={l.id} className={l.state === 'withdrawn' ? 'reversed' : undefined}>
                    <td className="st-date">{formatDate(l.date)}{l.time && <span className="small muted" style={{ display: 'block' }}>{l.time.slice(0, 5)}</span>}</td>
                    <td className="st-details">
                      {l.description || <span className="muted">No details</span>}
                      {(l.bankId || l.reference || l.payer) && <span className="small muted" style={{ display: 'block' }}>{[l.bankId, l.reference, l.payer].filter(Boolean).join(' · ')}</span>}
                      {l.again && <span className="small muted" style={{ display: 'block' }}>Also on an earlier statement</span>}
                      {l.state === 'matched' && <span className="small muted" style={{ display: 'block' }}>{l.explained ? 'In your books' : 'Waiting to be confirmed'}</span>}
                    </td>
                    <td className="num"><span className="figure">{l.amount < 0 ? amt(-l.amount) : ''}</span></td>
                    <td className="num"><span className="figure">{l.amount > 0 ? amt(l.amount) : ''}</span></td>
                    {s.opening !== null && <td className="num"><span className="figure">{l.balance === null ? '–' : amt(l.balance)}</span></td>}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}>{q.trim() ? `${plural(sorted.length, 'line')} found` : plural(sorted.length, 'line')}</td>
                  <td className="num figure">{amt(sorted.reduce((t, l) => t + Math.max(0, -l.amount), 0))}</td>
                  <td className="num figure">{amt(sorted.reduce((t, l) => t + Math.max(0, l.amount), 0))}</td>
                  {s.opening !== null && <td />}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {!all && sorted.length > FIRST && <div><button className="btn" onClick={() => setAll(true)}>Show all {sorted.length.toLocaleString('en-KE')} lines</button></div>}
        <p className="small muted"><Link href={`${base}/match/${account.id}`}>Match these lines to your books</Link> · <Link href={base}>All statements</Link></p>
      </section>

      {asking && (
        <ConfirmDialog
          title="Withdraw this statement?"
          danger
          confirm="Withdraw it"
          body={
            <span className="stack" style={{ gap: 10 }}>
              <span>Its lines stop counting, except any that another statement shows too, and payments they made that nobody has confirmed go with them. It stays on record with your reason, and the right file can then be imported. This can’t be undone.</span>
              <label className="field">
                <span className="label">Why</span>
                <input className="input" minLength={5} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="This was the other account’s file" />
              </label>
            </span>
          }
          onCancel={() => setAsking(false)}
          onConfirm={withdraw}
        />
      )}
    </main>
  );
}
