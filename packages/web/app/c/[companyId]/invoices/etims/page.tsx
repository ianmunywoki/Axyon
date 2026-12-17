'use client';

import { BadgeCheck, Clock, RefreshCw, Send, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { PageSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { PickChip, VizFrame } from '@/components/viz/VizFrame';
import { api, ApiError } from '@/lib/api';
import { type EtimsQueue, kenyaDateTime, MODE_LABEL } from '@/lib/etims';
import { useCheckedPick, useLinked } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import '@/app/etims.css';

type Row = EtimsQueue['submissions'][number];
/** The day a document was queued, in Kenya. */
const dayOf = (r: Row) => new Date(new Date(r.queuedAt).getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
const STATE = (r: Row) => (r.status === 'sent' ? 2 : r.lastError ? 0 : 1);

const COLUMNS: Record<'document' | 'client' | 'gross' | 'state' | 'when', Column<Row>> = {
  document: { value: (r) => r.document },
  client: { value: (r) => r.client },
  gross: { value: (r) => r.gross, first: 'desc' },
  state: { value: STATE },
  when: { value: (r) => r.sentAt ?? r.queuedAt, first: 'desc' },
};

/** Sales › eTIMS: every invoice and credit note on its way to KRA, what reached it, and what is stuck and why. */
export default function EtimsQueuePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, reload } = useApi<EtimsQueue>(`/v1/companies/${companyId}/etims/submissions`);
  const linked = useLinked();
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const base = `/c/${companyId}`;

  // Fourteen days, oldest first, whether or not anything was queued on each.
  const days = useMemo(() => {
    if (!data) return [];
    const by = new Map(data.days.map((d) => [d.day, d]));
    return Array.from({ length: 14 }, (_, i) => {
      const day = new Date(Date.parse(`${data.today}T00:00:00Z`) - (13 - i) * 86_400_000).toISOString().slice(0, 10);
      return by.get(day) ?? { day, sent: 0, waiting: 0 };
    });
  }, [data]);
  const rows = useMemo(() => {
    const all = data?.submissions ?? [];
    return linked.pick?.kind === 'day' ? all.filter((r) => dayOf(r) === linked.pick!.id) : all;
  }, [data, linked.pick]);
  useCheckedPick(linked, !!data, (p) => p.kind === 'day' && (data?.submissions ?? []).some((r) => dayOf(r) === p.id));
  const { sorted, sort, toggle } = useSort('etims-queue', rows, COLUMNS, { key: 'state', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());

  if (error) return <main className="page"><SalesTabs companyId={companyId} /><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton />;

  async function act(key: string, fn: () => Promise<string | null>) {
    setBusy(key);
    setProblem(null);
    setNotice(null);
    try {
      setNotice(await fn());
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
    } finally {
      setBusy(null);
    }
  }
  const sendAll = () => act('all', async () => {
    const r = await api<{ sent: number; failed: number }>(`/v1/companies/${companyId}/etims/send`, { method: 'POST', body: {} });
    return r.sent + r.failed === 0 ? 'Nothing was waiting.' : `${r.sent} sent to KRA${r.failed ? `, ${r.failed} still waiting: see why below` : ''}.`;
  });
  const retry = (r: Row) => act(r.id, async () => {
    const res = await api<{ ok: boolean; error?: string }>(`/v1/companies/${companyId}/etims/submissions/${r.id}/retry`, { method: 'POST', body: {} });
    if (!res.ok) throw new ApiError(422, 'ETIMS', res.error ?? 'KRA didn’t take it.');
    return `${r.document} is with KRA.`;
  });

  const max = Math.max(1, ...days.map((d) => d.sent + d.waiting));
  const focus = linked.hover ?? (linked.pick?.kind === 'day' ? linked.pick.id : null);
  const focusDay = days.find((d) => d.day === focus);
  const open = data.summary.waiting + data.summary.failed;
  const label = (day: string) => formatDate(day).replace(/ \d{4}$/, '');

  return (
    <main className="page">
      <SalesTabs companyId={companyId} />
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="title">eTIMS</h1>
          <p className="lead" style={{ marginTop: 6 }}>
            {data.mode === 'off'
              ? 'eTIMS is off: invoices are issued on KRA’s portal by hand, and their numbers recorded on each invoice.'
              : `Every invoice and credit note goes to KRA as it is issued (${MODE_LABEL[data.mode]}). What can’t go waits here with the reason.`}
          </p>
        </div>
        {data.canSend && data.mode !== 'off' && (
          <button className="btn btn-primary" disabled={busy !== null || open === 0} onClick={sendAll}><Send size={16} aria-hidden /> {busy === 'all' ? 'Sending…' : 'Send now'}</button>
        )}
      </div>
      <ErrorNote message={problem} />
      {notice && <div className="alert alert-success" role="status"><BadgeCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{notice}</span></div>}

      <VizFrame
        label="Documents queued for KRA over the last 14 days: those that reached it, over those still waiting"
        total={<><b className="figure">{open}</b> waiting{data.summary.failed ? <>, <span style={{ color: 'var(--critical)' }}>{data.summary.failed} stuck</span></> : ''} · <b className="figure">{data.summary.sentToday}</b> sent today</>}
        aside={<span className="small muted">{data.summary.sent} with KRA in all</span>}
        readout={focusDay
          ? { title: formatDate(focusDay.day), detail: `${focusDay.sent} reached KRA · ${focusDay.waiting} still waiting`, action: focusDay.sent + focusDay.waiting > 0 ? { label: linked.pick?.id === focusDay.day ? 'Show all days' : 'Show this day', onClick: () => linked.setPick({ kind: 'day', id: focusDay.day, label: formatDate(focusDay.day) }) } : null }
          : { title: 'The last 14 days', detail: 'Green reached KRA; amber is still waiting. Point at a day, or pick one to see its documents.' }}
      >
        <div className="etims-days" data-linked={focus ? 'true' : undefined} role="group" aria-label="Days">
          {days.map((d) => (
            <button key={d.day} type="button" className="etims-day" data-on={focus === d.day ? 'true' : undefined} aria-pressed={linked.pick?.id === d.day}
              aria-label={`${formatDate(d.day)}: ${d.sent} sent, ${d.waiting} waiting`}
              onMouseEnter={() => linked.setHover(d.day)} onMouseLeave={() => linked.setHover(null)} onFocus={() => linked.setHover(d.day)} onBlur={() => linked.setHover(null)}
              onClick={() => d.sent + d.waiting > 0 && linked.setPick({ kind: 'day', id: d.day, label: formatDate(d.day) })}>
              {d.sent + d.waiting === 0 ? <span className="none" /> : (
                <>
                  {d.waiting > 0 && <span className="waiting" style={{ height: `${(d.waiting / max) * 100}%` }} />}
                  {d.sent > 0 && <span className="sent" style={{ height: `${(d.sent / max) * 100}%` }} />}
                </>
              )}
            </button>
          ))}
        </div>
        <div className="etims-day-labels" aria-hidden>{days.map((d, i) => <span key={d.day}>{i % 2 === 1 || i === 13 ? label(d.day) : ''}</span>)}</div>
      </VizFrame>

      <PickChip pick={linked.pick} onClear={() => linked.setPick(null)} label={linked.pick ? formatDate(linked.pick.id) : null} />
      {data.submissions.length === 0 ? (
        <div className="card empty">
          <p className="heading">Nothing has gone through eTIMS yet</p>
          <p className="muted">{data.mode === 'off' ? 'The owner connects eTIMS in Settings › eTIMS (KRA). Until then, record each invoice’s eTIMS number on the invoice.' : 'Issue an invoice and it appears here on its way to KRA.'}</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <SortTh k="document" sort={sort} onSort={toggle}>Document</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="gross" sort={sort} onSort={toggle} num>Amount</SortTh>
                <SortTh k="state" sort={sort} onSort={toggle}>With KRA</SortTh>
                <SortTh k="when" sort={sort} onSort={toggle}>When</SortTh>
                <th />
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((r) => (
                <tr key={r.id} data-key={r.id} data-dim={linked.hover && dayOf(r) !== linked.hover ? 'true' : undefined}
                  onMouseEnter={() => linked.setHover(dayOf(r))} onMouseLeave={() => linked.setHover(null)}>
                  <td>
                    <Link className="mono" href={r.creditNoteId ? `${base}/credit-notes/${r.creditNoteId}` : `${base}/invoices/${r.invoice.id}`}>{r.document}</Link>
                    {r.kind === 'credit_note' && <span className="small muted" style={{ display: 'block' }}>Credit note for {r.invoice.number}</span>}
                  </td>
                  <td>{r.client}</td>
                  <td className="num figure">{formatMoney(r.gross)}</td>
                  <td style={{ maxWidth: 380 }}>
                    {r.status === 'sent'
                      ? <span className="chip tone-success"><BadgeCheck size={13} aria-hidden /> Receipt {r.control?.receiptNo}</span>
                      : r.lastError
                        ? <><span className="chip tone-critical"><TriangleAlert size={13} aria-hidden /> Stuck</span><span className="small" style={{ display: 'block', marginTop: 4 }}>{r.lastError}</span></>
                        : <span className="chip tone-warning"><Clock size={13} aria-hidden /> Waiting</span>}
                    {r.mode === 'sandbox' && <span className="small muted" style={{ display: 'block' }}>Sandbox (test)</span>}
                  </td>
                  <td className="small">
                    {r.sentAt ? kenyaDateTime(r.sentAt) : `Queued ${kenyaDateTime(r.queuedAt)}`}
                    {r.status === 'queued' && r.nextAttemptAt && <span className="muted" style={{ display: 'block' }}>Next try {kenyaDateTime(r.nextAttemptAt)}</span>}
                  </td>
                  <td className="num">
                    {r.status === 'queued' && data.canSend && r.mode === data.mode && (
                      <button className="btn btn-sm" disabled={busy !== null} onClick={() => retry(r)}><RefreshCw size={14} aria-hidden /> {busy === r.id ? 'Sending…' : r.lastError ? 'Retry' : 'Send'}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
