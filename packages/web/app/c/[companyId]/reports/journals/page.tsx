'use client';

import { Check, CircleCheck, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type JournalRequest } from '@/lib/api';
import { amt, shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';

const REASON = { control_account: 'Touches bank, receivables, payables or tax accounts', over_limit: 'KES 250,000 or more' } as const;

/** Manual journals waiting for a second person, and the ones already decided. */
export default function JournalsPage() {
  return (
    <Suspense fallback={<main className="page muted">Loading…</main>}>
      <Journals />
    </Suspense>
  );
}

function Journals() {
  const params = useSearchParams();
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, reload } = useApi<JournalRequest[]>(`/v1/companies/${companyId}/journals/requests`);
  const [problem, setProblem] = useState<string | null>(null);

  async function decide(j: JournalRequest, approve: boolean) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/journals/requests/${j.id}/decision`, { method: 'POST', body: { approve } });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save the decision.');
    }
  }

  const pending = (data ?? []).filter((j) => j.status === 'pending');
  const done = (data ?? []).filter((j) => j.status !== 'pending');

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small">← Reports</Link>
        <div className="row-between"><h1 className="title">Journals</h1><Link className="btn btn-primary" href={`/c/${companyId}/reports/journals/new`}><Plus size={17} aria-hidden /> New journal</Link></div>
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
              <div className="figure" style={{ fontWeight: 600 }}>KES {amt(j.total)}</div>
            </div>
            <table className="table">
              <thead><tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
              <tbody>{j.lines.map((l, i) => <tr key={i}><td><span className="code">{l.account}</span> {l.name}{l.dimensions?.division ? <span className="small muted"> · {l.dimensions.division}</span> : ''}</td><td className="num figure">{l.debit ? amt(l.debit) : ''}</td><td className="num figure">{l.credit ? amt(l.credit) : ''}</td></tr>)}</tbody>
            </table>
            {j.canDecide ? (
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn" onClick={() => decide(j, false)}><X size={15} aria-hidden /> Reject</button>
                <button className="btn btn-primary" onClick={() => decide(j, true)}><Check size={15} aria-hidden /> Approve and post</button>
              </div>
            ) : (
              <p className="small muted">Waiting for someone else to approve.</p>
            )}
          </article>
        ))}
      </section>
      {done.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Decided</h2>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Journal</th><th>Prepared by</th><th>Decision</th><th className="num">Amount</th></tr></thead>
              <tbody>
                {done.map((j) => (
                  <tr key={j.id}>
                    <td>{j.memo}<span className="small muted" style={{ display: 'block' }}>{shortDate(j.date)}</span></td>
                    <td>{j.preparedBy}</td>
                    <td><span className={`tag ${j.status === 'approved' ? 'tag-success' : 'tag-critical'}`}>{j.status === 'approved' ? 'Approved' : 'Rejected'}</span> <span className="small muted">by {j.decidedBy}</span></td>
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
