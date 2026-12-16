'use client';

import { CalendarDays } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { Mark, PeopleTabs } from '@/components/PeopleTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { LEAVE_STATUS, type LeaveRequest, type LeaveType } from '@/lib/people';
import { useApi } from '@/lib/useApi';

export default function LeavePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const base = `/v1/companies/${companyId}/people/leave`;
  const { data, error, loading, reload } = useApi<{ requests: (LeaveRequest & { canDecide: boolean })[]; can: { decide: boolean; add: boolean }; leaveTypes: LeaveType[] }>(base);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const waiting = data?.requests.filter((r) => r.status === 'pending') ?? [];

  async function decide(id: string, decision: 'approve' | 'decline') {
    setBusy(id);
    setProblem(null);
    try {
      await api(`${base}/${id}/decision`, { method: 'POST', body: { decision } });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not save that. Try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="page page-narrow">
      <PeopleTabs companyId={companyId} linked={can('people:me')} />
      <h1 className="title">Leave</h1>
      <p className="lead">{data && (waiting.length > 0 ? <><b className="figure" style={{ color: 'var(--ink)' }}>{waiting.length}</b> request{waiting.length === 1 ? ' is' : 's are'} waiting for an answer.</> : 'No leave requests are waiting.')}</p>
      <ErrorNote message={error ?? problem} />
      {data && data.requests.length === 0 && !loading ? (
        <div className="card empty"><CalendarDays size={24} aria-hidden className="muted" /><p className="heading">No leave yet</p><p className="muted">Requests appear here when people ask for leave, or when you record it on an employee’s page.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead><tr><th>Employee</th><th>Leave</th><th>Dates</th><th className="num">Days</th><th>Status</th><th /></tr></thead>
            <tbody>
              {data?.requests.map((r) => (
                <tr key={r.id}>
                  <td><Link href={`/c/${companyId}/people/${r.employeeId}`}>{r.employee}</Link><span className="code" style={{ display: 'block' }}>{r.employeeNumber}</span></td>
                  <td>{r.typeName}{r.reason && <span className="small muted" style={{ display: 'block' }}>{r.reason}</span>}</td>
                  <td className="small">{formatDate(r.startDate)}{r.endDate !== r.startDate && <> to {formatDate(r.endDate)}</>}</td>
                  <td className="num figure">{r.days}</td>
                  <td><Mark tone={LEAVE_STATUS[r.status].tone}>{LEAVE_STATUS[r.status].label}</Mark>{r.decidedBy && <span className="small muted" style={{ display: 'block' }}>by {r.decidedBy}</span>}</td>
                  <td className="num">
                    {r.status === 'pending' && r.canDecide && (
                      <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        <button className="btn" disabled={busy === r.id} onClick={() => decide(r.id, 'decline')}>Decline</button>
                        <button className="btn btn-primary" disabled={busy === r.id} onClick={() => decide(r.id, 'approve')}>Approve</button>
                      </span>
                    )}
                    {r.status === 'pending' && !r.canDecide && data.can.decide && <span className="small muted">Someone else decides your own</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="card">
        <summary className="heading" style={{ cursor: 'pointer' }}>What the law gives</summary>
        <ul className="stack small" style={{ gap: 6, marginTop: 12, paddingLeft: 18 }}>
          {data?.leaveTypes.map((t) => <li key={t.code}><b>{t.name}</b>: {t.daysPerYear} {t.unit} days. <span className="muted">{t.basis}</span></li>)}
        </ul>
        <p className="small muted" style={{ marginTop: 8 }}>A summary of the Employment Act, not yet checked by a lawyer. Your contracts may give more.</p>
      </details>
    </main>
  );
}
