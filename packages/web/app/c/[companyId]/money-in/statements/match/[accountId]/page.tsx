'use client';

import { RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
import { ClosedPage } from '@/components/ClosedPage';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { MatchDialog } from '@/components/MatchDialog';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { CardSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { OPEN_PICKS, OpenLines, openMatches } from '@/components/viz/OpenLines';
import { PickChip } from '@/components/viz/VizFrame';
import { canOpen } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import { useLinked } from '@/lib/linked';
import { type AccountMatching, type BookMove, lineSays, noteOn, type MadeMatch, type MatchLine, type OpenLine, type WaitingLine } from '@/lib/matching';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { amt } from '@/lib/periods';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { accountName } from '@/lib/statements';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import { usePickFilter } from '@/lib/viz/pick';
import '@/app/statements.css';
import '@/app/matching.css';

const COLUMNS: Record<'date' | 'details' | 'out' | 'in', Column<MatchLine>> = {
  date: { value: (l) => l.date, first: 'desc' },
  details: { value: (l) => l.description },
  out: { value: (l) => (l.amount < 0 ? -l.amount : null), first: 'desc' },
  in: { value: (l) => (l.amount > 0 ? l.amount : null), first: 'desc' },
};

/** One account's statement lines against the books: what is still to explain, what waits, and what was matched by hand. */
export default function MatchingPage() {
  const { can } = useCompany();
  return canOpen('statements', can) ? <Matching /> : <ClosedPage title="Statement lines" cannot="see bank and M-Pesa statements" />;
}

function Matching() {
  const { companyId, accountId } = useParams<{ companyId: string; accountId: string }>();
  const base = `/c/${companyId}`;
  const { data, error, reload } = useApi<AccountMatching>(`/v1/companies/${companyId}/money-accounts/${accountId}/matching`);
  const linked = useLinked();
  const [lineId, setLineId] = useState<string | null>(null);
  const [ending, setEnding] = useState<MadeMatch | null>(null);
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);

  if (!data) return <main className="page page-narrow"><SalesTabs companyId={companyId} /><ErrorNote message={error} />{!error && <CardSkeleton />}</main>;
  const { account, counts, open, waiting, matches, linked: byAxyon, canMatch } = data;
  const left = counts.openIn + counts.openOut;
  const openLine = (l: MatchLine) => { setSaid(null); setLineId(l.id); };

  async function lookAgain() {
    setProblem(null);
    setSaid(null);
    try {
      await api(`/v1/companies/${companyId}/money-accounts/${accountId}/look-again`, { method: 'POST', body: {} });
      setSaid('Axyon is looking over these lines again. Anything it finds shows here in a moment.');
      setTimeout(reload, 2500);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'Could not look again. Try again.');
    }
  }

  async function end() {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/statement-matches/${ending!.id}/end`, { method: 'POST', body: { reason: reason.trim() } });
      setSaid('Unmatched. The line is to explain again, and nothing in your books changed.');
      setReason('');
      setEnding(null);
      reload();
    } catch (err) {
      setEnding(null);
      setProblem(err instanceof ApiError ? err.message : 'Could not unmatch these. Nothing was changed.');
    }
  }

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="stack" style={{ gap: 6 }}>
        <BackLink fallback={{ href: `${base}/money-in/statements`, label: 'Statements' }} name={`${account.name} lines`} />
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
          <h1 className="title">{accountName(account)}</h1>
          {canMatch && left > 0 && <button className="btn" onClick={() => void lookAgain()}><RefreshCw size={16} aria-hidden /> Look again</button>}
        </div>
        <p className="lead">
          {left === 0 ? (counts.answered + counts.waiting === 0 ? 'No statement lines on this account yet.' : 'Every line on this account’s statements is accounted for.') : <><b style={{ color: 'var(--ink)' }}>{plural(left, 'line')}</b> still to explain.</>}
          {counts.waiting > 0 && ` ${plural(counts.waiting, 'payment')} ${counts.waiting === 1 ? 'waits' : 'wait'} to be confirmed.`}
        </p>
      </div>
      <ErrorNote message={problem ?? error} />
      {said && <div className="alert alert-success" role="status"><span>{said}</span></div>}
      {open.length > 0 && <OpenLines lines={open} asOf={data.asOf} linked={linked} onOpen={openLine} canMatch={canMatch} />}
      {open.length > 0 && <Open lines={open} total={left} linked={linked} canMatch={canMatch} onOpen={openLine} />}
      {waiting.length > 0 && <Waiting lines={waiting} total={counts.waiting} canMatch={canMatch} onOpen={openLine} href={data.seesPayments ? `${base}/invoices` : null} />}
      {byAxyon.length > 0 && <Made auto matches={byAxyon} total={data.linkedCount} base={base} canMatch={canMatch} onEnd={(m) => { setSaid(null); setEnding(m); }} />}
      {matches.length > 0 && <Made matches={matches} total={data.matchCount} base={base} canMatch={canMatch} onEnd={(m) => { setSaid(null); setEnding(m); }} />}

      {lineId && <MatchDialog key={lineId} companyId={companyId} lineId={lineId} onClose={() => setLineId(null)} onDone={(words) => { setLineId(null); setSaid(words); linked.setPick(null); reload(); }} />}
      {ending && (
        <ConfirmDialog
          title="Unmatch these?"
          confirm="Unmatch"
          body={
            <span className="stack" style={{ gap: 10 }}>
              <span>Its {ending.lines.length === 1 ? 'line is' : 'lines are'} to explain again. What it was matched to stays in the books.</span>
              <label className="field">
                <span className="label">Why</span>
                <input className="input" minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="That was the other payment of the same amount" />
              </label>
            </span>
          }
          onCancel={() => setEnding(null)}
          onConfirm={end}
        />
      )}
    </main>
  );
}

function Details({ l, note }: { l: MatchLine; note?: string | null }) {
  return (
    <>
      {l.description || <span className="muted">No details</span>}
      {lineSays(l) && <span className="small muted" style={{ display: 'block' }}>{lineSays(l)}</span>}
      {note && <span className="small" style={{ display: 'block' }}>{note}</span>}
    </>
  );
}
const name = (l: MatchLine) => `${kes(Math.abs(l.amount))} ${l.amount > 0 ? 'in' : 'out'} on ${formatDate(l.date)}`;

function Open({ lines, total, linked, canMatch, onOpen }: { lines: OpenLine[]; total: number; linked: ReturnType<typeof useLinked>; canMatch: boolean; onOpen: (l: OpenLine) => void }) {
  const picked = usePickFilter(linked, {
    kinds: OPEN_PICKS, rows: lines, matches: openMatches,
    label: (p) => { const l = lines.find((x) => x.id === p.id); return p.kind === 'side' ? (p.id === 'in' ? 'Money in' : 'Money out') : l ? name(l) : null; },
  });
  const { sorted, sort, toggle } = useSort('open-lines', picked.rows ?? [], COLUMNS, { key: 'date', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((l) => l.id).join());
  const sum = (sign: 1 | -1) => sorted.reduce((t, l) => (Math.sign(l.amount) === sign ? t + Math.abs(l.amount) : t), 0);
  return (
    <section className="stack" style={{ gap: 12 }} aria-labelledby="open-h">
      <div className="viz-tools">
        <h2 className="heading" id="open-h">Still to explain</h2>
        <PickChip pick={picked.pick} label={picked.chipLabel} onClear={() => linked.setPick(null)} />
      </div>
      {total > lines.length && <p className="small muted" role="note">Showing the newest {lines.length} of {total.toLocaleString('en-KE')} lines.</p>}
      <div className="table-wrap">
        <table className="table ml-table">
          <thead>
            <tr>
              <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
              <SortTh k="details" sort={sort} onSort={toggle}>Details</SortTh>
              <SortTh k="out" sort={sort} onSort={toggle} num>Money out</SortTh>
              <SortTh k="in" sort={sort} onSort={toggle} num>Money in</SortTh>
              {canMatch && <th><span className="sr-only">Match</span></th>}
            </tr>
          </thead>
          <tbody ref={body}>
            {sorted.map((l) => (
              <tr key={l.id} data-key={l.id} data-hot={linked.hover === l.id || undefined} onPointerEnter={(e) => { if (e.pointerType !== 'touch') linked.setHover(l.id); }} onPointerLeave={() => linked.setHover(null)}>
                <td className="st-date">{formatDate(l.date)}</td>
                <td className="st-details"><Details l={l} note={noteOn(l, formatDate)} /></td>
                <td className="num" data-way="Out" data-none={l.amount > 0 || undefined}><span className="figure">{l.amount < 0 ? amt(-l.amount) : ''}</span></td>
                <td className="num" data-way="In" data-none={l.amount < 0 || undefined}><span className="figure">{l.amount > 0 ? amt(l.amount) : ''}</span></td>
                {canMatch && <td className="ml-act">{l.held !== 'opening' && <button className="btn btn-sm" aria-label={`Match ${name(l)}`} onClick={() => onOpen(l)}>Match</button>}</td>}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2}>{plural(sorted.length, 'line')}</td>
              <td className="num figure" data-way="Out">{amt(sum(-1))}</td>
              <td className="num figure" data-way="In">{amt(sum(1))}</td>
              {canMatch && <td />}
            </tr>
          </tfoot>
        </table>
      </div>
      {!canMatch && <p className="small muted">Someone who can match statement lines, like the Accountant, says what each of these is.</p>}
    </section>
  );
}

function Waiting({ lines, total, canMatch, onOpen, href }: { lines: WaitingLine[]; total: number; canMatch: boolean; onOpen: (l: WaitingLine) => void; href: string | null }) {
  return (
    <section className="stack" style={{ gap: 12 }} aria-labelledby="wait-h">
      <h2 className="heading" id="wait-h">Waiting to be confirmed</h2>
      <p className="muted" style={{ margin: 0 }}>Money in that nothing in your books answered for. Somebody says what each was for{href ? <>, under <Link href={href}>Payments to check</Link></> : ', under Payments to check'}. If one is in your books after all, match it here.</p>
      {total > lines.length && <p className="small muted" role="note">Showing the newest {lines.length} of {total.toLocaleString('en-KE')} lines.</p>}
      <div className="table-wrap">
        <table className="table ml-table">
          <thead><tr><th>Date</th><th>Details</th><th className="num">Money in</th>{canMatch && <th><span className="sr-only">Match</span></th>}</tr></thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td className="st-date">{formatDate(l.date)}</td>
                <td className="st-details"><Details l={l} note={l.asked ? 'Waiting for a second person.' : null} /></td>
                <td className="num" data-way="In"><span className="figure">{amt(l.amount)}</span></td>
                {canMatch && <td className="ml-act">{!l.asked && <button className="btn btn-sm btn-ghost" aria-label={`Match ${name(l)}`} onClick={() => onOpen(l)}>Match</button>}</td>}
              </tr>
            ))}
          </tbody>
          <tfoot><tr><td colSpan={2}>{plural(lines.length, 'line')}</td><td className="num figure" data-way="In">{amt(lines.reduce((t, l) => t + l.amount, 0))}</td>{canMatch && <td />}</tr></tfoot>
        </table>
      </div>
    </section>
  );
}

function Made({ auto, matches, total, base, canMatch, onEnd }: { /** By Axyon itself. */ auto?: boolean; matches: MadeMatch[]; total: number; base: string; canMatch: boolean; onEnd: (m: MadeMatch) => void }) {
  const move = (m: BookMove) => (
    <div key={m.key} className="ml-pair">
      <span>{m.href ? <Link href={`${base}${m.href}`}>{m.detail ?? m.what}</Link> : m.detail ?? m.what}</span>
      <span className="small muted">{[m.detail ? m.what : null, formatDate(m.date), kes(Math.abs(m.amount))].filter(Boolean).join(' · ')}</span>
    </div>
  );
  return (
    <section className="stack" style={{ gap: 12 }} aria-labelledby={auto ? 'auto-h' : 'made-h'}>
      <h2 className="heading" id={auto ? 'auto-h' : 'made-h'}>{auto ? 'Matched for you' : 'Matched by hand'}</h2>
      {auto && <p className="muted" style={{ margin: 0 }}>The bank’s own reference, or a Paystack payout, said what these are. Check that the names agree, and unmatch any that are wrong.</p>}
      {total > matches.length && <p className="small muted" role="note">Showing the newest {matches.length} of {total.toLocaleString('en-KE')} matches.</p>}
      <div className="table-wrap">
        <table className="table ml-table">
          <thead><tr><th>On the statement</th><th>In your books</th>{!auto && <th>By</th>}{canMatch && <th><span className="sr-only">Unmatch</span></th>}</tr></thead>
          <tbody>
            {matches.map((m) => (
              <tr key={m.id}>
                <td className="st-details">{m.lines.map((l) => <div key={l.id} className="ml-pair"><span>{l.description || 'No details'}</span>{auto && lineSays(l) && <span className="small muted">{lineSays(l)}</span>}<span className="small muted">{formatDate(l.date)} · {kes(Math.abs(l.amount))} {l.amount > 0 ? 'in' : 'out'}</span></div>)}</td>
                <td className="st-details">{m.moves.map(move)}{m.note && <span className="small" style={{ display: 'block' }}>“{m.note}”</span>}</td>
                {!auto && <td>{m.by}<span className="small muted" style={{ display: 'block' }}>{new Date(m.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' })}</span></td>}
                {canMatch && <td className="ml-act"><button className="btn btn-sm btn-ghost" aria-label={`Unmatch ${m.lines[0] ? name(m.lines[0]) : 'these lines'}`} onClick={() => onEnd(m)}>Unmatch</button></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
