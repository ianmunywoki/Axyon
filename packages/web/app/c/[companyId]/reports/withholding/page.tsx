'use client';

import { CircleCheck, Hourglass } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type WhtData } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const ageDays = (d: string) => Math.round((Date.parse(`${todayIso()}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86_400_000);

/** Income tax clients withheld from payments: a credit against your own tax, once their certificate arrives. */
export default function WithholdingPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data: w, error, reload } = useApi<WhtData>(`/v1/companies/${companyId}/reports/withholding`);
  const [open, setOpen] = useState<string | null>(null);
  const [num, setNum] = useState('');
  const [date, setDate] = useState(todayIso());
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function record(receiptId: string) {
    setBusy(true);
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/receipts/${receiptId}/certificate`, { method: 'POST', body: { number: num.trim(), date } });
      setOpen(null);
      setNum('');
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not record the certificate.');
    } finally {
      setBusy(false);
    }
  }

  const received = (w?.items ?? []).filter((i) => i.certificate);
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small">← Reports</Link>
        <h1 className="title">Withholding certificates</h1>
        <p className="lead" style={{ marginTop: 6 }}>When a client withholds 5% income tax, it’s your money held at KRA. Collect their certificate from iTax and record it here to claim it.</p>
      </div>
      <ErrorNote message={error ?? problem} />

      {w && (
        <div className="stat-strip">
          <div><span className="small muted">Waiting for certificates</span><b className="figure" style={{ color: w.pendingCount ? 'var(--warning-ink)' : undefined }}>{formatMoney(w.pendingTotal)}</b><span className="small muted">{w.pendingCount} payment{w.pendingCount === 1 ? '' : 's'}</span></div>
          <div><span className="small muted">Certificates in</span><b className="figure" style={{ color: 'var(--success)' }}>{formatMoney(received.reduce((t, i) => t + i.amount, 0))}</b><span className="small muted">ready to claim on iTax</span></div>
          <div><span className="small muted">Oldest waiting</span><b className="figure">{w.pendingCount ? `${Math.max(...w.items.filter((i) => !i.certificate).map((i) => ageDays(i.date)))} days` : '–'}</b><span className="small muted">since payment</span></div>
        </div>
      )}

      {w && w.items.length === 0 && <div className="card empty"><p className="heading">No tax withheld yet</p><p className="muted">When a client pays less 5% income tax, it shows up here to collect.</p></div>}

      {w && w.items.length > 0 && (
        <div className="people-list">
          {w.items.map((i) => {
            const age = ageDays(i.date);
            return (
              <div key={i.receiptId} className="wht-row">
                <span className={`wht-state ${i.certificate ? 'ok' : age > 30 ? 'late' : ''}`} aria-hidden>{i.certificate ? <CircleCheck size={16} /> : <Hourglass size={15} />}</span>
                <div className="wht-who" style={{ minWidth: 0, flex: 1 }}>
                  <div><b>{i.client}</b>{i.clientCode && <span className="code"> · {i.clientCode}</span>}</div>
                  <div className="small muted">
                    Paid <Link href={`/c/${companyId}/invoices/${i.invoice.id}`} className="mono">{i.invoice.number}</Link> on {formatDate(i.date)}
                    {i.certificate ? <> · certificate <span className="mono">{i.certificate.number}</span>, {formatDate(i.certificate.date)}</> : <> · {age} day{age === 1 ? '' : 's'} waiting</>}
                  </div>
                  {open === i.receiptId && (
                    <form className="row wht-form" onSubmit={(e) => { e.preventDefault(); void record(i.receiptId); }}>
                      <input className="input mono" placeholder="Certificate number from iTax" value={num} onChange={(e) => setNum(e.target.value.toUpperCase())} maxLength={60} required autoFocus aria-label="Certificate number" />
                      <input className="input" type="date" value={date} min={i.date} max={todayIso()} onChange={(e) => setDate(e.target.value)} aria-label="Certificate date" required />
                      <button className="btn btn-primary btn-sm" disabled={busy}>Save</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(null)}>Cancel</button>
                    </form>
                  )}
                </div>
                <span className="figure" style={{ fontWeight: 600 }}>{formatMoney(i.amount)}</span>
                {!i.certificate && w.canRecord && open !== i.receiptId ? (
                  <button className="btn btn-sm" onClick={() => { setOpen(i.receiptId); setNum(''); setDate(todayIso()); }}>Certificate in</button>
                ) : <span className="tag tag-success" style={{ visibility: i.certificate ? 'visible' : 'hidden' }}>Received</span>}
              </div>
            );
          })}
        </div>
      )}
    </main>
  );
}
