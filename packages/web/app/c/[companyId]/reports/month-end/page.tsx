'use client';

import { Check, Lock, LockOpen, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type MonthEnd, type MonthEndStep, type MonthEndStepKey } from '@/lib/api';
import { useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { useRoving } from '@/lib/roving';
import { useApi } from '@/lib/useApi';
import { railSummary } from '@/lib/viz/closeRail';
import '../../../../recurring-month-end.css';
import { PageSkeleton } from '@/components/Skeleton';

const monthName = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const lastMonth = (today: string) => {
  const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};
const when = (at: string) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A typed balance in cents: zero and overdrawn (a minus sign) allowed. */
function balance(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const neg = /^[-−]/.test(t);
  const rest = t.replace(/^[-−]\s*/, '');
  if (/^(KES|KSH|KSHS)?\s*0+(\.0{1,2})?$/i.test(rest)) return 0;
  const v = parseMoney(rest);
  return v === null ? null : neg ? -v : v;
}

const TITLE: Record<MonthEndStepKey, string> = {
  unpaid_invoices: 'Unpaid invoices reviewed',
  bills_entered: 'Supplier bills entered',
  bank_mpesa: 'Bank and M-Pesa balances agreed',
  petty_cash: 'Petty cash counted',
  payroll: 'Payroll posted',
  journals: 'No journals waiting for approval',
  vat: 'VAT summary looked at',
  withholding: 'Withholding certificates recorded',
};

export default function MonthEndPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <MonthEndChecklist />
    </Suspense>
  );
}

function MonthEndChecklist() {
  const { companyId } = useParams<{ companyId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const month = /^\d{4}-\d{2}$/.test(params.get('month') ?? '') ? params.get('month')! : lastMonth(todayIso());
  const path = `/v1/companies/${companyId}/month-end/${month}`;
  const { data: m, error, setData } = useApi<MonthEnd>(path);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reason, setReason] = useState('');
  const base = `/c/${companyId}`;

  async function call(url: string, method: 'PUT' | 'POST' | 'DELETE', body?: unknown) {
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<MonthEnd>(url, { method, ...(body !== undefined ? { body } : {}) }));
      return true;
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save that.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  const links: Partial<Record<MonthEndStepKey, { href: string; label: string }>> = m ? {
    unpaid_invoices: { href: `${base}/reports/aged-receivables`, label: 'Money owed by age' },
    bills_entered: { href: `${base}/spend`, label: 'Bills' },
    journals: { href: `${base}/reports/journals`, label: 'Journals' },
    vat: { href: `${base}/reports/vat`, label: 'VAT summary' },
    withholding: { href: `${base}/reports/withholding`, label: 'Withholding certificates' },
  } : {};

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`${base}/reports`} className="small">← Reports</Link>
        <div className="row-between">
          <h1 className="title">Month-end close</h1>
          <label className="month-pick small">
            Month
            <input type="month" className="input" value={month} max={todayIso().slice(0, 7)} onChange={(e) => e.target.value && router.replace(`${base}/reports/month-end?month=${e.target.value}`)} />
          </label>
        </div>
        <p className="lead" style={{ marginTop: 6 }}>Go through each step for {monthName(month)}. Once every step is ticked, or skipped with a reason, close the month: nothing more can then be posted on or before its last day.</p>
      </div>
      <ErrorNote message={error ?? problem} />

      {m && <CloseRail m={m} />}

      {m && (
        <>
          {m.closed && (
            <div className="alert alert-success" role="status"><Lock size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{monthName(m.month)} is closed. The books are locked through {formatDate(m.lockedThrough!)}.</span></div>
          )}
          {m.credit && !m.credit.agree && (
            <div className="alert alert-warning" role="note"><span>Account 2025, clients’ credit, holds {formatMoney(m.credit.books)}, and the credits themselves come to {formatMoney(m.credit.credits)}{m.credit.clients.length ? ` (${m.credit.clients.slice(0, 5).join(', ')})` : ''}. A journal probably touched it. Ask your accountant to look before you close.</span></div>
          )}
          <ol className="plain-list" aria-label={`Steps for ${monthName(m.month)}`}>
            {m.steps.map((s) => (
              <StepRow key={s.key} step={s} m={m} busy={busy} link={links[s.key]}
                onSet={(body) => call(`${path}/steps/${s.key}`, 'PUT', body)}
                onClear={() => call(`${path}/steps/${s.key}`, 'DELETE')} />
            ))}
          </ol>

          {!m.closed && m.canClose && (
            <section className="stack" style={{ gap: 8 }}>
              <div className="row" style={{ gap: 12 }}>
                <button className="btn btn-primary" disabled={busy || m.open > 0 || !m.monthOver} onClick={() => call(`${path}/close`, 'POST', {})}>
                  <Lock size={15} aria-hidden /> Close {monthName(m.month)}
                </button>
                <span className="small muted">
                  {m.open > 0 ? `${plural(m.open, 'step')} still open.` : !m.monthOver ? 'The month can be closed once it is over.' : 'Every step is done. Closing locks the books through the last day of the month.'}
                </span>
              </div>
            </section>
          )}
          {!m.closed && !m.canClose && <p className="small muted">Closing the month needs permission to approve reports. Ask the owner.</p>}

          {m.closed && m.canReopen && (
            <section className="stack" style={{ gap: 8 }}>
              {!reopening ? (
                <div><button className="btn" onClick={() => setReopening(true)}><LockOpen size={15} aria-hidden /> Reopen {monthName(m.month)}</button></div>
              ) : (
                <form className="step-actions" onSubmit={async (e) => {
                  e.preventDefault();
                  if (await call(`${path}/reopen`, 'POST', { reason })) {
                    setReopening(false);
                    setReason('');
                  }
                }}>
                  <div className="field" style={{ flex: 1, minWidth: 240 }}>
                    <label htmlFor="reopen-why">Why is it being reopened?</label>
                    <input id="reopen-why" className="input" style={{ maxWidth: 'none' }} value={reason} maxLength={300} required onChange={(e) => setReason(e.target.value)} placeholder="For example: a late bill from KPLC" />
                  </div>
                  <button className="btn btn-primary" disabled={busy || reason.trim().length < 3}>Reopen</button>
                  <button type="button" className="btn btn-ghost" onClick={() => setReopening(false)}>Cancel</button>
                  <p className="small muted" style={{ flexBasis: '100%', margin: 0 }}>Any later month that was closed opens again too. This is recorded.</p>
                </form>
              )}
            </section>
          )}
        </>
      )}
    </main>
  );
}

function StepRow({ step: s, m, busy, link, onSet, onClear }: {
  step: MonthEndStep;
  m: MonthEnd;
  busy: boolean;
  link?: { href: string; label: string };
  onSet: (body: { state: 'done' | 'skipped'; note?: string; figures?: { bank?: number; mpesa?: number } }) => Promise<boolean>;
  onClear: () => void;
}) {
  const [skipping, setSkipping] = useState(false);
  const [why, setWhy] = useState('');
  const [bank, setBank] = useState('');
  const [mpesa, setMpesa] = useState('');
  const live = s.live as Record<string, number> & { accounts?: { code: string; name: string; balance: number; foreign?: { currency: string; amount: number } }[] } | null;
  const canTick = m.canTick && s.state === 'open';
  const isBank = s.key === 'bank_mpesa';
  const bankCents = balance(bank);
  const mpesaCents = balance(mpesa);
  const bankOk = (bank === '' || bankCents !== null) && (mpesa === '' || mpesaCents !== null) && (bankCents !== null || mpesaCents !== null);

  let facts: string | null = null;
  if (s.key === 'unpaid_invoices' && live) facts = live.count ? `${plural(live.count, 'invoice')} still unpaid, ${live.overdue} due by the month end · ${formatMoney(live.amount!)}` : 'No unpaid invoices.';
  if (s.key === 'bills_entered' && live) facts = `${plural(live.count!, 'bill')} dated this month · ${formatMoney(live.amount!)}`;
  if (s.key === 'journals' && live) facts = live.waiting ? `${plural(live.waiting, 'journal')} waiting for approval. Approve or reject ${live.waiting === 1 ? 'it' : 'them'} first.` : 'Nothing waiting.';
  if (s.key === 'withholding' && live) facts = live.missing ? `${plural(live.missing, 'payment')} this month with tax held back and no certificate yet · ${formatMoney(live.amount!)}` : 'Every certificate for this month is in.';
  if (s.key === 'petty_cash') facts = 'Count the cash in the box and check it against the petty cash book.';
  if (s.key === 'payroll') facts = 'Check that this month’s payroll, PAYE and statutory deductions are in the books.';

  return (
    <li id={`step-${s.key}`} tabIndex={-1} className="step-row">
      <span className="mark" data-state={s.state === 'open' ? undefined : s.state} aria-hidden>{s.state === 'done' && <Check size={13} strokeWidth={2.5} />}</span>
      <div className="grow">
        <b>{TITLE[s.key]}</b>
        <span className="sr-only"> · {s.state === 'open' ? 'open' : s.state === 'done' ? 'done' : 'skipped'}</span>
        {facts && <div className="small muted">{facts}</div>}
        {isBank && live?.accounts && (
          <div className="small muted">In the books on {formatDate(m.to)}: {live.accounts.map((a) => `${a.name} ${formatMoney(a.balance)}${a.foreign ? ` (${formatMoney(a.foreign.amount, a.foreign.currency)})` : ''}`).join(' · ')}</div>
        )}
        {s.state === 'done' && !s.auto && s.by && (
          <div className="small">Ticked by {s.by}, {when(s.at!)}{s.figures ? ` · statements: ${[s.figures.bank !== undefined && `bank ${formatMoney(s.figures.bank)}`, s.figures.mpesa !== undefined && `M-Pesa ${formatMoney(s.figures.mpesa)}`].filter(Boolean).join(', ')}` : ''}</div>
        )}
        {s.state === 'skipped' && <div className="small">Skipped by {s.by}, {when(s.at!)}: {s.note}</div>}
        {link && <div className="small"><Link href={link.href}>{link.label}</Link></div>}

        {canTick && !skipping && (
          <div className="step-actions">
            {isBank && (
              <>
                <div className="field"><label htmlFor="bal-bank" className="small">Bank, per statement (KES)</label><input id="bal-bank" className="input mono num" inputMode="decimal" value={bank} onChange={(e) => setBank(e.target.value)} /></div>
                <div className="field"><label htmlFor="bal-mpesa" className="small">M-Pesa, per statement (KES)</label><input id="bal-mpesa" className="input mono num" inputMode="decimal" value={mpesa} onChange={(e) => setMpesa(e.target.value)} /></div>
              </>
            )}
            {s.key !== 'journals' && (
              <button className="btn btn-sm btn-primary" disabled={busy || (isBank && !bankOk)}
                onClick={() => onSet({ state: 'done', ...(isBank ? { figures: { ...(bankCents !== null ? { bank: bankCents } : {}), ...(mpesaCents !== null ? { mpesa: mpesaCents } : {}) } } : {}) })}>
                <Check size={14} aria-hidden /> {isBank ? 'Balances agree' : 'Done'}
              </button>
            )}
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setSkipping(true)}>Skip</button>
          </div>
        )}
        {canTick && skipping && (
          <form className="step-actions" onSubmit={async (e) => {
            e.preventDefault();
            if (await onSet({ state: 'skipped', note: why })) setSkipping(false);
          }}>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label htmlFor={`why-${s.key}`} className="small">Why skip it this month?</label>
              <input id={`why-${s.key}`} className="input" style={{ maxWidth: 'none' }} value={why} maxLength={300} required onChange={(e) => setWhy(e.target.value)} />
            </div>
            <button className="btn btn-sm btn-primary" disabled={busy || why.trim().length < 3}>Skip</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSkipping(false)}>Cancel</button>
          </form>
        )}
        {m.canTick && s.state !== 'open' && !s.auto && (
          <div className="step-actions"><button className="link-btn small" disabled={busy} onClick={onClear}><Undo2 size={13} aria-hidden style={{ verticalAlign: -2 }} /> Undo</button></div>
        )}
      </div>
    </li>
  );
}

/**
 * How far through the close the month is: one segment per step, in step order, filled green when
 * done, grey when skipped, an empty outline while open. Each segment is a button that brings its
 * step into view; the rail is one Tab stop, and the arrow keys move along it.
 */
function CloseRail({ m }: { m: MonthEnd }) {
  const ref = useRef<HTMLDivElement>(null);
  const roving = useRoving(ref);
  const reduce = useReducedMotion();
  const firstMonth = useRef(m.month);
  const go = (key: MonthEndStepKey) => {
    const row = document.getElementById(`step-${key}`);
    if (!row) return;
    row.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    row.focus({ preventScroll: true });
  };
  const words = (st: MonthEndStep['state']) => (m.closed ? 'done, the month is closed' : st);
  return (
    <div key={m.month} className={`close-rail${m.month !== firstMonth.current ? ' viz-swap' : ''}`}>
      <span className="close-rail-text">{m.closed ? `Closed · ${railSummary(m.steps)}` : railSummary(m.steps)}</span>
      <div ref={ref} className="close-rail-steps" role="group" aria-label={`Steps for ${monthName(m.month)}: ${railSummary(m.steps)}`} {...roving}>
        {m.steps.map((s) => (
          <button key={s.key} type="button" className="close-rail-seg" data-state={m.closed ? 'done' : s.state}
            aria-label={`${TITLE[s.key]}: ${words(s.state)}`} title={TITLE[s.key]} onClick={() => go(s.key)}>
            <span className="close-rail-bar" aria-hidden><span className="close-rail-fill" /></span>
          </button>
        ))}
      </div>
    </div>
  );
}
