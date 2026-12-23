'use client';

import { BadgeCheck, Clock, ExternalLink, RefreshCw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { type EtimsOnDocument, kenyaDateTime, MODE_LABEL } from '@/lib/etims';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { ErrorNote } from './ErrorNote';
import '@/app/etims.css';

/**
 * eTIMS on an invoice or credit note: what KRA returned once it has the document; while it waits,
 * why, and a way to send it now; and, when the company issues on KRA's portal by hand, the number
 * from the portal. Anyone who sees the document sees this; sending and recording need the rights.
 */
export function EtimsCard({ companyId, kind, docId, number, etims, canSend, canRecord, onChange }: {
  companyId: string;
  kind: 'invoice' | 'credit_note';
  docId: string;
  number: string;
  etims: EtimsOnDocument;
  /** May press "Send now" and enter a rate (invoices:create). */
  canSend: boolean;
  /** May record the number from KRA's portal (invoices:create; for a credit note, invoices:edit). */
  canRecord: boolean;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState(etims.manualNumber ?? '');
  const [rate, setRate] = useState(etims.rate ? String(etims.rate.rate) : '');
  const [source, setSource] = useState<'cbk' | 'entered'>(etims.rate?.source ?? 'cbk');
  const [rateDate, setRateDate] = useState(etims.rate?.date ?? todayIso());
  const base = `/v1/companies/${companyId}`;
  const s = etims.submission;
  const what = kind === 'invoice' ? 'invoice' : 'credit note';

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
    } finally {
      setBusy(false);
    }
  }
  const retry = () => act(async () => {
    const r = await api<{ ok: boolean; error?: string }>(`${base}/etims/submissions/${s!.id}/retry`, { method: 'POST', body: {} });
    if (!r.ok && r.error) setError(r.error);
  });
  const saveNumber = (value: string | null) => act(() =>
    api(`${base}/${kind === 'invoice' ? 'invoices' : 'credit-notes'}/${docId}/etims-number`, { method: 'PUT', body: { number: value } }));
  const saveRate = () => act(() => api(`${base}/invoices/${docId}/etims-rate`, { method: 'PUT', body: { rate: rate.trim(), source, date: rateDate } }));

  // Nothing to show: eTIMS is off, nothing was recorded, and this person can't record anything.
  if (!s && etims.mode === 'off' && !etims.manualNumber && !canRecord) return null;
  const foreign = etims.currency !== 'KES';

  return (
    <section className="stack" style={{ gap: 8 }}>
      <h2 className="heading">KRA eTIMS</h2>
      <div className="card stack etims-card">
        <ErrorNote message={error} />
        {s?.status === 'sent' && s.control ? (
          <>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="chip tone-success"><BadgeCheck size={13} aria-hidden /> With KRA</span>
              {s.mode === 'sandbox' && <span className="chip tone-warning"><span className="dot" aria-hidden />Sandbox: a test, not a tax invoice</span>}
            </div>
            <dl className="etims-kv">
              <dt>Receipt no.</dt><dd className="mono">{s.control.receiptNo}{s.control.totalReceipts ? ` / ${s.control.totalReceipts}` : ''}</dd>
              <dt>Control unit (SCU)</dt><dd className="mono">{s.control.sdcId}</dd>
              <dt>Date and time</dt><dd>{kenyaDateTime(s.control.time)}</dd>
              <dt>Internal data</dt><dd className="mono">{s.control.internalData}</dd>
              <dt>Signature</dt><dd className="mono">{s.control.signature}</dd>
              {s.reported?.rate && <><dt>Reported in KES</dt><dd>{formatMoney(s.reported.gross)} at {s.reported.rate}</dd></>}
            </dl>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <a className="btn btn-sm" href={s.control.qrUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} aria-hidden /> Check on KRA</a>
              <span className="small muted">These details and their QR code are printed on the {what}.</span>
            </div>
          </>
        ) : s ? (
          <>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {s.lastError
                ? <span className="chip tone-critical"><TriangleAlert size={13} aria-hidden /> Not with KRA yet</span>
                : <span className="chip tone-warning"><Clock size={13} aria-hidden /> Waiting to go to KRA</span>}
              <span className="small muted">{MODE_LABEL[s.mode]} · eTIMS no. {s.invcNo}</span>
            </div>
            {s.lastError && <p style={{ margin: 0 }}>{s.lastError}</p>}
            <p className="small muted" style={{ margin: 0 }}>
              {s.nextAttemptAt ? `Axyon tries again by itself around ${kenyaDateTime(s.nextAttemptAt)}.` : s.lastError ? 'It waits here until that is sorted out, then “Send now”.' : 'It goes on the next round, or now if you send it.'}
              {s.attempts > 0 ? ` Tried ${s.attempts} time${s.attempts === 1 ? '' : 's'}.` : ''}
            </p>
            {canSend && (
              <div className="row" style={{ gap: 8 }}>
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={retry}><RefreshCw size={14} aria-hidden /> {s.lastError ? 'Retry' : 'Send now'}</button>
                <Link className="btn btn-ghost btn-sm" href={`/c/${companyId}/invoices/etims`}>See the queue</Link>
              </div>
            )}
          </>
        ) : (
          <>
            {etims.manualNumber
              ? <p style={{ margin: 0 }}>Issued on KRA’s portal as <b className="mono">{etims.manualNumber}</b>. The number is printed on the {what}.</p>
              : etims.mode === 'off'
                ? <p className="muted" style={{ margin: 0 }}>Issue {number} on KRA’s eTIMS portal the same day, then record the eTIMS number here so the two stay matched.</p>
                : <p className="muted" style={{ margin: 0 }}>This {what} was issued outside Axyon’s eTIMS connection{kind === 'credit_note' ? ' (its invoice didn’t go through it)' : ''}. Raise it on KRA’s portal, then record its number here.</p>}
            {canRecord && (
              <form className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); void saveNumber(manual.trim() || null); }}>
                <label className="field" style={{ flex: 1, minWidth: 180 }}>
                  <span className="label">eTIMS number from KRA’s portal</span>
                  <input className="input mono" value={manual} maxLength={80} onChange={(e) => setManual(e.target.value.toUpperCase())} placeholder="As printed on the eTIMS invoice" />
                </label>
                <button className="btn btn-sm" disabled={busy || manual.trim() === (etims.manualNumber ?? '')}>{etims.manualNumber && !manual.trim() ? 'Remove' : 'Save'}</button>
              </form>
            )}
          </>
        )}

        {kind === 'invoice' && foreign && s?.status !== 'sent' && (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>
              This invoice is in {etims.currency}. KRA takes invoices in Kenya shillings, so it is reported at the rate you record here. Axyon never guesses one.
              {etims.rate ? ` Recorded: ${etims.rate.rate} (${etims.rate.source === 'cbk' ? 'Central Bank rate' : 'your own rate'} for ${formatDate(etims.rate.date)}).` : ''}
            </p>
            {canSend && (
              <form className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); void saveRate(); }}>
                <label className="field" style={{ width: 130 }}><span className="label">KES for 1 {etims.currency}</span>
                  <input className="input mono num" inputMode="decimal" required value={rate} onChange={(e) => setRate(e.target.value)} placeholder="129.25" /></label>
                <label className="field"><span className="label">Where it is from</span>
                  <select className="select" value={source} onChange={(e) => setSource(e.target.value as 'cbk' | 'entered')}>
                    <option value="cbk">Central Bank of Kenya, for the day</option>
                    <option value="entered">Our own rate</option>
                  </select></label>
                <label className="field"><span className="label">Rate’s date</span>
                  <input className="input" type="date" required max={todayIso()} value={rateDate} onChange={(e) => setRateDate(e.target.value)} /></label>
                <button className="btn btn-sm" disabled={busy || !rate.trim()}>Save rate</button>
              </form>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
