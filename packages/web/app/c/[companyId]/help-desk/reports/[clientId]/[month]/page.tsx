'use client';

import { Lock, Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import '@/app/help-desk.css';
import '@/app/desk-reports.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { dayOfMoment, hoursWords, lateWords, monthName, ownWords, reportWords, type MonthFigures, type ServiceReport, targetWords, titleOf } from '@/lib/serviceReports';
import { useApi } from '@/lib/useApi';

export default function ServiceReportPage() {
  return <Suspense fallback={<PageSkeleton narrow />}><Report /></Suspense>;
}

/**
 * One client's month. The sheet is what the client gets, printed or saved as a PDF, and nothing outside it
 * prints. Once issued it is shown as it was issued, whatever has changed since.
 */
function Report() {
  const { companyId, clientId, month } = useParams<{ companyId: string; clientId: string; month: string }>();
  const { can } = useCompany();
  const router = useRouter();
  const version = useSearchParams().get('version');
  const sees = can('desk:view');
  const path = `/v1/companies/${companyId}/desk/reports/${clientId}/${month}`;
  const here = `/c/${companyId}/help-desk/reports/${clientId}/${month}`;
  const { data, error, setData, reload } = useApi<ServiceReport>(sees ? `${path}${version ? `?version=${encodeURIComponent(version)}` : ''}` : null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = { href: `/c/${companyId}/help-desk/reports?month=${month}`, label: 'Service reports' };

  async function issue() {
    setBusy(true);
    setProblem(null);
    try {
      const made = await api<ServiceReport>(path, { method: 'POST', body: { seal: data!.seal } });
      setData(made);
      if (version) router.replace(here);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The report could not be issued.');
      if (err instanceof ApiError && err.code === 'FIGURES_CHANGED') reload();
    } finally {
      setBusy(false);
    }
  }

  if (!sees || (error && !data)) {
    return (
      <main className="page page-narrow">
        <div className="stack" style={{ gap: 6 }}><BackLink fallback={list} /><h1 className="title">Service report</h1></div>
        {sees ? <ErrorNote message={error} /> : (
          <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
            <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
            <span>Your role doesn’t show clients’ service reports. Ask your company admin if you need to see them.</span>
          </p>
        )}
      </main>
    );
  }
  if (!data) return <PageSkeleton narrow />;
  const { figures: f, issued, versions } = data;
  const latest = versions[0];
  // What the Issue button would send is what is on the sheet: the figures as they stand.
  const canIssue = data.can.issue && !issued;

  return (
    <main className="page page-narrow sr-page">
      <div className="stack no-print" style={{ gap: 6 }}>
        <BackLink fallback={list} name={`${f.client}, ${monthName(month)}`} />
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
          <h1 className="title">{f.client}</h1>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save PDF</button>
            {canIssue && <button className="btn btn-primary" disabled={busy} onClick={issue}>{busy ? 'Issuing…' : latest ? 'Issue a corrected report' : 'Issue report'}</button>}
          </div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          {issued ? `Issued ${formatDate(dayOfMoment(issued.at))} by ${issued.by}, and kept as it was. Save it as a PDF and send it to the client yourself.`
            : !data.over ? 'The month isn’t over, so these figures still change. A report is issued once it ends.'
              : canIssue ? 'Not issued yet. Issuing keeps these figures as they are now, for good. Axyon doesn’t send the report: save it as a PDF and send it yourself.'
                : latest ? 'The figures as they stand now.' : 'Not issued yet. Someone who may publish to clients can issue it.'}
        </p>
        {versions.length > 1 && (
          <label className="row small" style={{ gap: 8 }}>Showing
            <select className="select select-sm" value={issued ? String(issued.version) : 'now'} onChange={(e) => router.replace(e.target.value === String(latest!.version) ? here : `${here}?version=${e.target.value}`)}>
              {versions.map((v) => <option key={v.version} value={v.version}>Report {v.version}, {formatDate(dayOfMoment(v.at))}</option>)}
              {data.changed && <option value="now">The figures now</option>}
            </select>
          </label>
        )}
      </div>
      <ErrorNote message={problem} />
      {issued && issued.version === latest?.version && data.changed && (
        <p className="note note-warning no-print" role="note" style={{ margin: 0 }}>
          <span>Something has changed since this was issued: time logged late, or a request corrected. <button type="button" className="link-btn" style={{ padding: 0, font: 'inherit' }} onClick={() => router.replace(`${here}?version=now`)}>See the figures now</button>{can('desk:approve') ? ', and issue a corrected report if the client should have it.' : '.'}</span>
        </p>
      )}
      {!issued && latest && (
        <p className="note note-info no-print" role="note" style={{ margin: 0 }}>
          <span>These are the figures now. <button type="button" className="link-btn" style={{ padding: 0, font: 'inherit' }} onClick={() => router.replace(here)}>Go back to the report that was issued</button></span>
        </p>
      )}
      {issued && !issued.intact && <p className="note note-warning no-print" role="alert" style={{ margin: 0 }}><span>These figures are not the ones that were sealed when the report was issued. Don’t send it, and tell whoever looks after Axyon.</span></p>}
      {data.askedAt.length > 0 && (
        <section className="card stack no-print" aria-labelledby="asked-h">
          <h2 id="asked-h" className="heading" style={{ fontSize: 16 }}>Who the ratings came from</h2>
          <p className="small muted" style={{ margin: 0 }}>For staff: the client’s copy doesn’t have this. The address each link was sent to.</p>
          <ul className="rt-list">{data.askedAt.map((a) => <li key={a.id}><span><Link href={`/c/${companyId}/help-desk/${a.id}`}>{a.number}</Link>, {a.score} of 5</span><span>{a.to}</span></li>)}</ul>
        </section>
      )}
      <Sheet f={f} month={month} over={data.over} foot={issued ? `Report ${issued.version}, issued ${formatDate(dayOfMoment(issued.at))}` : 'Not issued: these figures can still change'} />
    </main>
  );
}

/** What the client reads. Every figure is the database's, and nothing here names a person or a staff note. */
function Sheet({ f, month, over, foot }: { f: MonthFigures; month: string; over: boolean; foot: string }) {
  const facts: [string, React.ReactNode][] = [
    ['First replies', targetWords(f.firstReply) ? `${targetWords(f.firstReply)} within the time promised` : 'None was due'],
    ['Resolving requests', targetWords(f.resolution) ? `${targetWords(f.resolution)} within the time promised` : 'None was settled'],
  ];
  if (f.plan) facts.push(['Support plan', f.plan]);
  if (f.hours) facts.push(['Hours included', `${hoursWords(f.hours)} used${f.hours.used > f.hours.included ? `, ${Math.round((f.hours.used - f.hours.included) * 100) / 100} more than the plan includes` : ''}`]);
  if (f.ratings) facts.push(['How you rated us', `${f.ratings.average} of 5, from ${f.ratings.count} ${f.ratings.count === 1 ? 'answer' : 'answers'}`]);
  if (f.reopened) facts.push(['Reopened after being resolved', String(f.reopened)]);
  if (f.lowered) facts.push(['Given a lower priority', String(f.lowered)]);
  if (f.own) facts.push(['Raised by our team', ownWords(f)]);
  if (f.merged) facts.push(['Joined with another request', String(f.merged)]);
  return (
    <article className="card sr-sheet" aria-label={`Service report for ${f.client}, ${monthName(month)}`}>
      <header>
        <p className="sr-from">{f.company}</p>
        <h2 className="sr-title">Service report, {monthName(month)}</h2>
        <p className="muted" style={{ margin: 0 }}>For {f.client}</p>
      </header>
      <p className="sr-lead">{reportWords(f, over)}</p>
      <dl className="sr-facts">
        {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {f.requests.length > 0 && (
        <table className="table sr-requests">
          <caption className="sr-only">Requests open at any time in the month</caption>
          <thead><tr><th scope="col">Request</th><th scope="col">Raised</th><th scope="col">Closed</th><th scope="col">Past its target</th></tr></thead>
          <tbody>
            {f.requests.map((r) => (
              <tr key={r.number}>
                <td><span className="desk-subject">{r.title ? <bdi>{r.title}</bdi> : <span className="muted">{titleOf(r)}</span>}<span className="code small">{r.number}</span></span></td>
                <td className="desk-age">{formatDate(r.raisedOn)}</td>
                <td className="desk-age">{r.closedOn ? formatDate(r.closedOn) : <span className="muted">Open</span>}</td>
                <td>{lateWords(r) ? <span className="desk-late">{lateWords(r)}</span> : <span className="muted">No</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {f.notListed > 0 && <p className="small muted" style={{ margin: 0 }}>And {f.notListed} more, counted above.</p>}
      <p className="small muted sr-foot">{foot}. A target counts in the month it was met or missed. Times are working hours, by Nairobi’s clock.</p>
    </article>
  );
}
