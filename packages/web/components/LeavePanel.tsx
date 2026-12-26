'use client';

import { KENYA_HOLIDAY_YEARS } from '@axyon/ledger';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { formatDate, todayIso } from '@/lib/money';
import { days, LEAVE_STATUS, type LeaveSummary, type LeaveType } from '@/lib/people';
import { ErrorNote } from './ErrorNote';
import { Mark } from './PeopleTabs';

/** Leave balances for the year as plain rows, then the requests. Used on an employee's page and on "My record". */
export function LeavePanel({ leave, own, onCancel }: { leave: LeaveSummary; own?: boolean; onCancel?: (id: string) => void }) {
  return (
    <div className="stack">
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Leave in {leave.year}</th><th className="num">A year</th><th className="num">Earned so far</th><th className="num">Taken</th><th className="num">Waiting</th><th className="num">Left</th></tr></thead>
          <tbody>
            {leave.balances.map((b) => (
              <tr key={b.type}>
                <td>{b.name}<span className="small muted" style={{ display: 'block' }}>{b.statutory ? b.basis : `${b.basis}`}</span></td>
                <td className="num figure">{b.perYear}</td>
                <td className="num figure">{b.earned}</td>
                <td className="num figure">{b.taken}</td>
                <td className="num figure">{b.pending || '–'}</td>
                <td className="num figure" style={{ fontWeight: 600 }}>{b.left}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small muted">Working days leave out Saturdays, Sundays and Kenyan public holidays. Axyon has the holidays of {KENYA_HOLIDAY_YEARS.join(' and ')}, and for any other year leaves out weekends alone. A holiday declared after leave was asked for isn’t taken off it: cancel and ask again. Leave carried over from last year is not shown.</p>
      {leave.requests.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Request</th><th>Dates</th><th className="num">Days</th><th>Status</th>{own && <th />}</tr></thead>
            <tbody>
              {leave.requests.map((r) => (
                <tr key={r.id}>
                  <td>{r.typeName}{r.reason && <span className="small muted" style={{ display: 'block' }}>{r.reason}</span>}</td>
                  <td className="small">{formatDate(r.startDate)}{r.endDate !== r.startDate && <> to {formatDate(r.endDate)}</>}</td>
                  <td className="num figure">{r.days}</td>
                  <td><Mark tone={LEAVE_STATUS[r.status].tone}>{LEAVE_STATUS[r.status].label}</Mark>{r.decidedBy && <span className="small muted" style={{ display: 'block' }}>by {r.decidedBy}{r.decisionNote ? `: ${r.decisionNote}` : ''}</span>}</td>
                  {own && <td className="num">{r.status === 'pending' && onCancel && <button className="btn btn-ghost" onClick={() => onCancel(r.id)}>Withdraw</button>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Ask for leave: for yourself (`path` ends in /me/leave) or, by HR, for an employee. */
export function LeaveForm({ path, employeeId, types, onDone }: { path: string; employeeId?: string; types: LeaveType[]; onDone: () => void }) {
  const [type, setType] = useState('annual');
  const [startDate, setStart] = useState(todayIso());
  const [endDate, setEnd] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const rule = types.find((t) => t.code === type);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await api<{ days: number }>(path, { method: 'POST', body: { employeeId, type, startDate, endDate, reason } });
      setDone(`Sent: ${days(res.days)} of ${rule?.name.toLowerCase() ?? 'leave'}, waiting for approval.`);
      setReason('');
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={send}>
      <ErrorNote message={error} />
      {done && <p className="alert alert-success" role="status">{done}</p>}
      <div className="grid-3">
        <label className="field"><span className="label">Kind of leave</span>
          <select className="select" value={type} onChange={(e) => setType(e.target.value)}>{types.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}</select>
        </label>
        <label className="field"><span className="label">First day</span><input className="input" type="date" required value={startDate} onChange={(e) => { setStart(e.target.value); if (e.target.value > endDate) setEnd(e.target.value); }} /></label>
        <label className="field"><span className="label">Last day</span><input className="input" type="date" required min={startDate} value={endDate} onChange={(e) => setEnd(e.target.value)} /></label>
      </div>
      {rule && <p className="small muted">{rule.basis} Counted in {rule.unit} days.</p>}
      <label className="field"><span className="label">Reason (optional)</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></label>
      <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Ask for leave'}</button></div>
    </form>
  );
}
