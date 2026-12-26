'use client';

import { AlertTriangle, Check, FileText, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { describeRepeat } from '@/components/RepeatFields';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type RecurringDraft, type RecurringSchedule } from '@/lib/api';
import { comesTo } from '@/lib/dollars';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { repeatingSummary } from '@/lib/viz/closeRail';
import { shortDate } from '@/lib/viz/time';
import { ClientFilterChip } from '@/components/Connected';
import { rowsForClient, useClientFilter } from '@/lib/clientFilter';
import '../../../recurring-month-end.css';

const STATUS = { active: 'Running', paused: 'Paused', ended: 'Ended' } as const;

/** Repeating invoices: the drafts waiting to be checked, then every schedule. */
export default function RecurringPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const drafts = useApi<RecurringDraft[]>(`/v1/companies/${companyId}/recurring-drafts`);
  const schedules = useApi<RecurringSchedule[]>(`/v1/companies/${companyId}/recurring-invoices`);
  const [problem, setProblem] = useState<string | null>(null);
  // From a client's page: only that client's schedules and drafts (?client=).
  const clientFilter = useClientFilter(schedules.data, (s) => s.clientId, (s) => s.client);
  const list = clientFilter.rows;

  async function skip(d: RecurringDraft) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/recurring-drafts/${d.id}/skip`, { method: 'POST', body: {} });
      drafts.reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not skip the draft.');
    }
  }

  const ready = rowsForClient(drafts.data ?? [], clientFilter.clientId, (d) => d.clientId);
  // What the running schedules bill in a month, worked out here: monthly × 1, quarterly ÷ 3, yearly ÷ 12.
  // From a client's page, that client's schedules only.
  const sum = repeatingSummary(list ?? []);
  // Schedules and drafts that charge VAT, while Company details say the company isn't registered.
  const vatWaits = (list ?? []).filter((s) => s.waitsForVat).length + ready.filter((d) => d.waitsForVat).length;
  const whole = (c: number) => formatMoney(c).replace(/\.00$/, '');
  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Repeating invoices</h1>
        {can('invoices:create') && (
          <Link className="btn btn-primary" href={`${base}/invoices/new?repeat=1`}><Plus size={18} aria-hidden /> New repeating invoice</Link>
        )}
      </div>
      <ClientFilterChip filter={clientFilter} />
      {sum.count > 0 ? (
        <>
          <p className="lead">
            {sum.count} schedule{sum.count === 1 ? '' : 's'} bill about <b className="figure" style={{ color: 'var(--ink)' }}>{whole(sum.monthly)}{sum.monthlyDollars && <> and {formatMoney(sum.monthlyDollars, 'USD').replace(/\.00$/, '')}</>}</b> a month.
            {sum.next && <> Next: {sum.next.client} on {shortDate(sum.next.nextDate!)}, <span className="figure">{comesTo(sum.next).replace(/\.00$/, '')}</span>.</>}
          </p>
          <p className="small muted" style={{ marginTop: -8 }}>On each date Axyon prepares a draft. You check it and issue it: nothing goes to a client, or to KRA, by itself.</p>
        </>
      ) : (
        <p className="lead">On each date Axyon prepares a draft. You check it and issue it: nothing goes to a client, or to KRA, by itself.</p>
      )}
      <ErrorNote message={drafts.error ?? schedules.error ?? problem} />
      {vatWaits > 0 && (
        <div className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>
          Marked “Waiting” below: these charge VAT, and Company details say you aren’t registered for it. Nothing is lost: their dates are kept, and once you are registered the drafts for those dates are made too, with VAT, so check each one.
          {can('settings:edit') ? <> If you are registered, <Link href={`${base}/settings/company`}>say so in Company details</Link>.</> : ' If you are registered, ask your company admin to say so.'}{' '}
          If not, end each one and set it up again without VAT, and take the VAT off a draft or skip it.
        </span></div>
      )}

      <section className="stack" style={{ gap: 10 }} aria-labelledby="ready-h">
        <h2 className="heading" id="ready-h">Ready to check</h2>
        {drafts.data && ready.length === 0 && <p className="muted">Nothing waiting.</p>}
        {ready.length > 0 && (
          <ul className="plain-list">
            {ready.map((d) => (
              <li key={d.id} className="with-actions">
                <span className="mark" data-state="waiting" aria-hidden><FileText size={12} /></span>
                <div className="grow">
                  <b>{d.client}</b>
                  <div className="small muted">Dated {formatDate(d.date)} · {d.lines.length} line{d.lines.length === 1 ? '' : 's'}{d.waitsForVat && ' · Waiting: it charges VAT'}</div>
                </div>
                <div className="side">
                  <div className="figure">{comesTo(d)}</div>
                  <div className="row" style={{ gap: 6, marginTop: 6, justifyContent: 'flex-end' }}>
                    {can('invoices:edit') && <button className="btn btn-sm btn-ghost" onClick={() => skip(d)}>Skip this one</button>}
                    {can('invoices:create') && <Link className="btn btn-sm btn-primary" href={`${base}/invoices/new?draft=${d.id}`}><Check size={14} aria-hidden /> Check and issue</Link>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="stack" style={{ gap: 10 }} aria-labelledby="all-h">
        <h2 className="heading" id="all-h">Schedules</h2>
        {list && list.length === 0 && <p className="muted">No repeating invoices yet. Open any invoice and choose Repeat, or start a new one.</p>}
        {list && list.length > 0 && (
          <ul className="plain-list">
            {list.map((s) => (
              <li key={s.id}>
                <span className="mark" data-state={s.status === 'active' ? 'done' : s.status === 'paused' ? 'waiting' : undefined} aria-hidden />
                <div className="grow">
                  <Link href={`${base}/recurring/${s.id}`}><b>{s.client}</b></Link>
                  <div className="small muted">{describeRepeat(s.frequency, s.dayOfMonth, s.lastDay)}{s.waitsForVat && ' · Waiting: it charges VAT'}{s.waitsForDollars && ' · Waiting: US dollars are off'}</div>
                </div>
                <div className="side">
                  <div className="figure">{comesTo(s)}</div>
                  <div className="small muted">{s.status === 'active' && s.nextDate ? `Next ${formatDate(s.nextDate)}` : STATUS[s.status]}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
