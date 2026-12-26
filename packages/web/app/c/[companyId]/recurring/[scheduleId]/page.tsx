'use client';

import { AlertTriangle, CircleCheck, Pause, Play, Square } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { describeRepeat } from '@/components/RepeatFields';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type RecurringSchedule } from '@/lib/api';
import { comesTo, own } from '@/lib/dollars';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '../../../../recurring-month-end.css';
import { PageSkeleton } from '@/components/Skeleton';

const STATUS = { active: 'Running', paused: 'Paused', ended: 'Ended' } as const;
const DRAFT = { ready: 'Ready to check', issued: 'Issued', skipped: 'Skipped' } as const;

export default function SchedulePage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Schedule />
    </Suspense>
  );
}

function Schedule() {
  const { companyId, scheduleId } = useParams<{ companyId: string; scheduleId: string }>();
  const params = useSearchParams();
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const { data: s, error, setData } = useApi<RecurringSchedule>(`/v1/companies/${companyId}/recurring-invoices/${scheduleId}`);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(what: 'pause' | 'resume' | 'end') {
    if (what === 'end' && !window.confirm('End this repeating invoice? No more drafts will be made. Drafts already made stay.')) return;
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<RecurringSchedule>(`/v1/companies/${companyId}/recurring-invoices/${scheduleId}/${what}`, { method: 'POST', body: {} }));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not change the schedule.');
    } finally {
      setBusy(false);
    }
  }

  const ends = s ? (s.endDate ? `Ends ${formatDate(s.endDate)}` : s.times ? `${s.times} time${s.times === 1 ? '' : 's'} (${s.made} made)` : 'Until you end it') : '';
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `${base}/recurring`, label: 'Repeating invoices' }} name={s ? `Repeating · ${s.client}` : null} />
        <div className="row-between">
          <h1 className="title">{s?.client ?? ' '}</h1>
          {s && can('invoices:edit') && s.status !== 'ended' && (
            <div className="row" style={{ gap: 8 }}>
              {s.status === 'active' && <button className="btn" disabled={busy} onClick={() => act('pause')}><Pause size={15} aria-hidden /> Pause</button>}
              {s.status === 'paused' && <button className="btn" disabled={busy} onClick={() => act('resume')}><Play size={15} aria-hidden /> Resume</button>}
              <button className="btn btn-ghost" disabled={busy} onClick={() => act('end')}><Square size={14} aria-hidden /> End</button>
            </div>
          )}
        </div>
      </div>
      {params.get('saved') && (
        <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>Saved. On each date a draft waits on Home for you to check and issue.</span></div>
      )}
      <ErrorNote message={error ?? problem} />
      {s?.waitsForDollars && (
        <div className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>This repeating invoice waits: it is in US dollars, and they are switched off. No draft is made. Its dates are kept, and once dollars are on again the drafts for them are made.</span></div>
      )}
      {s?.waitsForVat && (
        <div className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>
          This repeating invoice waits: it charges VAT, and Company details say you aren’t registered for it. No draft is made. Its dates are kept, and once you are registered the drafts for those dates are made too, with VAT, so check each one.
          {can('settings:edit') ? <> If you are registered, <Link href={`${base}/settings/company`}>say so in Company details</Link>.</> : ' If you are registered, ask your company admin to say so.'}{' '}
          If not, end it and set it up again without VAT.
        </span></div>
      )}
      {s && (
        <>
          <section className="card stack" style={{ gap: 8 }}>
            <div className="row-between">
              <span><span className={`tag ${s.status === 'active' ? 'tag-success' : s.status === 'paused' ? 'tag-warning' : ''}`}>{STATUS[s.status]}</span> <span className="muted">{describeRepeat(s.frequency, s.dayOfMonth, s.lastDay)}</span></span>
              <span className="figure" style={{ fontWeight: 600 }}>{comesTo(s)}</span>
            </div>
            <div className="small muted">
              Started {formatDate(s.startDate)} · {ends}{s.status === 'active' && s.nextDate ? ` · next draft ${formatDate(s.nextDate)}` : ''} · payment terms {s.termsDays} days
              {s.fromInvoiceId && <> · <Link href={`${base}/invoices/${s.fromInvoiceId}`}>from an invoice</Link></>}
            </div>
            <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
              {s.lines.map((l, i) => <li key={i}>{l.description.split('\n')[0]} · {own(l.net, l.fx?.net)} before VAT</li>)}
            </ul>
          </section>

          <section className="stack" style={{ gap: 10 }} aria-labelledby="hist-h">
            <h2 className="heading" id="hist-h">Drafts it has made</h2>
            {(s.history ?? []).length === 0 && <p className="muted">None yet.</p>}
            {(s.history ?? []).length > 0 && (
              <ul className="plain-list">
                {s.history!.map((h) => (
                  <li key={h.id}>
                    <span className="mark" data-state={h.status === 'issued' ? 'done' : h.status === 'skipped' ? 'skipped' : 'waiting'} aria-hidden />
                    <div className="grow">
                      <b>{formatDate(h.date)}</b>
                      <div className="small muted">{DRAFT[h.status]}{h.decidedBy ? ` by ${h.decidedBy}` : ''}</div>
                    </div>
                    <div className="side">
                      {h.invoiceId && <Link className="mono" href={`${base}/invoices/${h.invoiceId}`}>{h.invoiceNumber}</Link>}
                      {h.status === 'ready' && can('invoices:create') && <Link className="btn btn-sm btn-primary" href={`${base}/invoices/new?draft=${h.id}`}>Check and issue</Link>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}
