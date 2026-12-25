'use client';

import { Check, CircleCheck, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { canOpen } from '@/lib/access';
import { api, ApiError, type JournalRequest } from '@/lib/api';
import { impliedRate, type OwnValueJournal, showRate } from '@/lib/currencies';
import { kenyaDateTime } from '@/lib/etims';
import { formatMoney } from '@/lib/money';
import { amt, shortDate } from '@/lib/periods';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

const COLUMNS: Record<'journal' | 'preparedBy' | 'decision' | 'amount', Column<JournalRequest>> = {
  journal: { value: (j) => j.date, first: 'desc' },
  preparedBy: { value: (j) => j.preparedBy },
  decision: { value: (j) => j.status },
  amount: { value: (j) => j.total, first: 'desc' },
};

const REASON = { control_account: 'Touches bank, receivables, payables or tax accounts', over_limit: 'At or over the approval limit' } as const;

/** Manual journals waiting for a second person, and the ones already decided. */
export default function JournalsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Journals />
    </Suspense>
  );
}

function Journals() {
  const params = useSearchParams();
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const { data, error, reload } = useApi<JournalRequest[]>(`/v1/companies/${companyId}/journals/requests`);
  const { data: own } = useApi<{ items: OwnValueJournal[] }>(`/v1/companies/${companyId}/currencies/USD/own-value-journals`);
  const [problem, setProblem] = useState<string | null>(null);

  const [notes, setNotes] = useState<Record<string, string>>({});

  async function decide(j: JournalRequest, approve: boolean) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/journals/requests/${j.id}/decision`, { method: 'POST', body: { approve, note: notes[j.id]?.trim() || null } });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save the decision.');
    }
  }

  const pending = (data ?? []).filter((j) => j.status === 'pending');
  const done = useMemo(() => (data ?? []).filter((j) => j.status !== 'pending'), [data]);
  const { sorted, sort, toggle } = useSort('journals-decided', done, COLUMNS, { key: 'journal', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((j) => j.id).join());

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small">← Reports</Link>
        <div className="row-between"><h1 className="title">Journals</h1>{canOpen('newJournal', can) && <Link className="btn btn-primary" href={`/c/${companyId}/reports/journals/new`}><Plus size={17} aria-hidden /> New journal</Link>}</div>
        <p className="lead" style={{ marginTop: 6 }}>Manual journals that touch money accounts, or are large, need a second person before they reach the books. Nobody approves their own.</p>
      </div>
      {(params.get('sent') || params.get('posted')) && (
        <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{params.get('sent') ? 'Sent for approval. It reaches the books once a second person approves it.' : 'Journal posted to the books.'}</span></div>
      )}
      <ErrorNote message={error ?? problem} />
      <section className="stack" style={{ gap: 10 }}>
        <h2 className="heading">Waiting for approval</h2>
        {pending.length === 0 && <p className="muted">Nothing waiting.</p>}
        {pending.map((j) => (
          <article key={j.id} className="card stack" style={{ gap: 10 }}>
            <div className="row-between">
              <div>
                <b>{j.memo}</b>
                <div className="small muted">{shortDate(j.date)} · prepared by {j.preparedBy} · {REASON[j.reason]}</div>
              </div>
              <div className="figure" style={{ fontWeight: 600 }}>KES&nbsp;{amt(j.total)}</div>
            </div>
            <table className="table">
              <thead><tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
              <tbody>{j.lines.map((l, i) => <tr key={i}><td><span className="code">{l.account}</span> {l.name}{l.dimensions?.division ? <span className="small muted"> · {l.dimensions.division}</span> : ''}{l.foreign && <span className="small figure" style={{ display: 'block' }}>{formatMoney(l.foreign.amount, l.foreign.currency)} <span className="muted">at {impliedRate((l.debit ?? l.credit)!, l.foreign.amount)} to the dollar</span></span>}</td><td className="num figure">{l.debit ? amt(l.debit) : ''}</td><td className="num figure">{l.credit ? amt(l.credit) : ''}</td></tr>)}</tbody>
            </table>
            {j.dayRate !== undefined && <p className="small muted" style={{ margin: 0 }}>{j.dayRate ? `The day’s rate is ${showRate(j.dayRate.rate)}${j.dayRate.date === j.date ? '' : `, from ${shortDate(j.dayRate.date)}`}. Read it beside the rate each line implies.` : 'There is no rate for that day, so this can’t be approved until one is entered.'}</p>}
            {j.dayRate?.typed && (
              <p className="note note-warning" role="note" style={{ margin: 0 }}>
                {j.dayRate.typed.byPreparer ? <>{j.dayRate.typed.by}, who prepared this journal, also typed that rate</> : <>{j.dayRate.typed.by} typed that rate</>} on {kenyaDateTime(j.dayRate.typed.at)}. It is more than 5% away from {showRate(j.dayRate.typed.near.rate)}, the rate on {shortDate(j.dayRate.typed.near.date)}. Check it before the journal is approved.
              </p>
            )}
            {j.canDecide && j.rateApproval === 'no' && <p className="small" style={{ margin: 0 }}>You entered the exchange rate this uses, so someone else who may approve journals approves it.</p>}
            {j.canDecide && j.rateApproval === 'note' && (
              <div className="field">
                <label htmlFor={`note-${j.id}`}>Why it is right</label>
                <input id={`note-${j.id}`} className="input" maxLength={300} value={notes[j.id] ?? ''} onChange={(e) => setNotes((n) => ({ ...n, [j.id]: e.target.value }))} />
                <span className="hint">You entered the exchange rate it uses, and nobody else can approve it. It is kept as approved by one signer.</span>
              </div>
            )}
            {j.canDecide ? (
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn" onClick={() => decide(j, false)}><X size={15} aria-hidden /> Reject</button>
                <button className="btn btn-primary" disabled={j.rateApproval === 'no' || (j.rateApproval === 'note' && (notes[j.id] ?? '').trim().length < 3)} onClick={() => decide(j, true)}><Check size={15} aria-hidden /> Approve and post</button>
              </div>
            ) : (
              <p className="small muted">Waiting for someone else to approve.</p>
            )}
          </article>
        ))}
      </section>
      {own && own.items.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Dollars not at the day’s rate</h2>
          <p className="small muted" style={{ margin: 0 }}>Posted by the owner for dollars already held, with why.</p>
          {own.items.map((e) => (
            <article key={e.id} className="card stack" style={{ gap: 6 }}>
              <div><b>{e.memo}</b><div className="small muted">{shortDate(e.date)} · posted by {e.by}</div></div>
              {e.lines.map((l, i) => <div key={i} className="small figure"><span className="code">{l.account}</span> {l.name}: {l.kes < 0 ? 'out ' : ''}{formatMoney(l.dollars, 'USD')} at KES&nbsp;{l.rate} to the dollar</div>)}
              <p className="small" style={{ margin: 0, overflowWrap: 'anywhere' }}>{e.reason}</p>
            </article>
          ))}
        </section>
      )}
      {done.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Decided</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <SortTh k="journal" sort={sort} onSort={toggle}>Journal</SortTh>
                  <SortTh k="preparedBy" sort={sort} onSort={toggle}>Prepared by</SortTh>
                  <SortTh k="decision" sort={sort} onSort={toggle}>Decision</SortTh>
                  <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
                </tr>
              </thead>
              <tbody ref={body}>
                {sorted.map((j) => (
                  <tr key={j.id} data-key={j.id}>
                    <td>{j.memo}<span className="small muted" style={{ display: 'block' }}>{shortDate(j.date)}</span></td>
                    <td>{j.preparedBy}</td>
                    <td><span className={`tag ${j.status === 'approved' ? 'tag-success' : 'tag-critical'}`}>{j.status === 'approved' ? 'Approved' : 'Rejected'}</span> <span className="small muted">by {j.decidedBy}{j.oneSigner ? ', one signer' : ''}</span></td>
                    <td className="num figure">{amt(j.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
