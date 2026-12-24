'use client';

import { findHeadings, guessMapping, headingSignature } from '@axyon/ledger';
import { FileUp } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { ClosedPage } from '@/components/ClosedPage';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { CardSkeleton, PageSkeleton } from '@/components/Skeleton';
import { StatementColumns } from '@/components/StatementColumns';
import { canOpen } from '@/lib/access';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { amt } from '@/lib/periods';
import { readStatementFile, type StatementFileRows } from '@/lib/readStatementFile';
import { type Separator, SEPARATORS, StatementFileProblem } from '@/lib/statementCsv';
import { accountName, choicesFrom, type ColumnChoices, emptyChoices, headingsWidth, mappingFrom, type StatementPreview, type StatementProfile, type StatementsList } from '@/lib/statements';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import '@/app/statements.css';

export default function ImportStatementPage() {
  const { can } = useCompany();
  if (!canOpen('importStatement', can)) return <ClosedPage title="Import a statement" cannot="import statements" />;
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ImportStatement />
    </Suspense>
  );
}

const HOW_TO: Record<string, string> = {
  bank: 'In your bank’s internet banking, open the account’s statement, choose the dates and download it as CSV. Some banks call it “Excel version”.',
  mpesa: 'In the M-Pesa business portal: Browse Organization, Review Transaction, choose the account and dates, Search, then Export as CSV.',
  wise: 'On Wise’s website, open the KES balance’s statements, choose the dates and download as CSV.',
};
/** Lines drawn in the check at first. */
const FIRST = 100;

/**
 * Bring in a statement: choose the account and the file, say which column is which the first time,
 * see every line and everything wrong before anything is kept. The file is read here, in the
 * browser, and never leaves it: only its rows of text are sent.
 */
function ImportStatement() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const v1 = `/v1/companies/${companyId}`;
  const base = `/c/${companyId}/money-in/statements`;
  const { data: list, error: listError } = useApi<StatementsList>(`${v1}/statements`);
  const accounts = useMemo(() => (list?.accounts ?? []).filter((a) => !a.archived), [list]);
  const [accountId, setAccountId] = useState('');
  const { data: saved, error: savedError, setData: setSaved } = useApi<StatementProfile>(accountId ? `${v1}/money-accounts/${accountId}/statement-profile` : null);
  const profile = saved?.account.id === accountId ? saved : undefined;

  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File | null>(null);
  const [file, setFile] = useState<StatementFileRows | null>(null);
  const [reading, setReading] = useState(false);
  const [over, setOver] = useState(false);
  const [mapping, setMapping] = useState(false);
  const [headings, setHeadings] = useState(0);
  const [choices, setChoices] = useState<ColumnChoices>(emptyChoices(0));
  const [preview, setPreview] = useState<StatementPreview | null>(null);
  const [looked, setLooked] = useState(false);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (accountId || !accounts.length) return;
    const asked = params.get('account');
    setAccountId(accounts.find((a) => a.id === asked)?.id ?? (accounts.length === 1 ? accounts[0]!.id : ''));
  }, [accounts, accountId, params]);

  const body = (f: StatementFileRows) => ({ file: { name: f.name, size: f.size, sha256: f.sha256 }, rows: f.rows });
  const say = (err: unknown, otherwise: string) => setError(err instanceof ApiError || err instanceof StatementFileProblem ? err.message : otherwise);

  const check = useCallback(async (f: StatementFileRows, id: string) => {
    setBusy(true);
    setError(null);
    setPreview(null);
    setLooked(false);
    setAll(false);
    try {
      setPreview(await api<StatementPreview>(`${v1}/money-accounts/${id}/statements/preview`, { method: 'POST', body: body(f) }));
    } catch (err) {
      say(err, 'Could not check the statement.');
    } finally {
      setBusy(false);
    }
  }, [v1]);

  /** Start saying which column is which: from what was saved, if this file has those headings; otherwise from what its headings suggest. */
  const startMapping = useCallback((f: StatementFileRows, p: StatementProfile['profile'], row?: number) => {
    const at = p && row === undefined ? findHeadings(f.rows, headingSignature(p.headings)) : -1;
    if (p && at >= 0) {
      setHeadings(at);
      setChoices(choicesFrom(p.mapping, headingsWidth(f.rows, at)));
    } else {
      const guess = guessMapping(f.rows, row);
      const first = guess?.headings ?? row ?? Math.max(0, f.rows.findIndex((r) => r.length > 1));
      setHeadings(first);
      setChoices(guess ? choicesFrom(guess.mapping, headingsWidth(f.rows, first)) : emptyChoices(headingsWidth(f.rows, first)));
    }
    setPreview(null);
    setMapping(true);
  }, []);

  // With the file read and the account's saved columns here: check at once if they fit, or ask.
  const settled = useRef<string>('');
  useEffect(() => {
    if (!file || !profile) return;
    const key = `${accountId}|${file.sha256}|${file.separator}`;
    if (settled.current === key) return;
    settled.current = key;
    const p = profile.profile;
    if (p && findHeadings(file.rows, headingSignature(p.headings)) >= 0) {
      setMapping(false);
      void check(file, accountId);
    } else if (profile.canMap) startMapping(file, p);
    else {
      setPreview(null);
      setMapping(false);
    }
  }, [file, profile, accountId, check, startMapping]);

  async function read(f: File, separator?: Separator) {
    setReading(true);
    setError(null);
    setPreview(null);
    setMapping(false);
    setFile(null);
    settled.current = '';
    setPicked(f);
    try {
      setFile(await readStatementFile(f, separator));
    } catch (err) {
      say(err, 'This file could not be read here. Reload the page and try again.');
    } finally {
      setReading(false);
    }
  }

  async function saveAndCheck() {
    const m = mappingFrom(choices);
    if (!file || !profile || !m.ok) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api<{ account: StatementProfile['account']; profile: StatementProfile['profile'] }>(`${v1}/money-accounts/${accountId}/statement-profile`, {
        method: 'PUT', body: { headings: file.rows[headings], mapping: m.value, version: profile.profile?.version ?? 0 },
      });
      setSaved({ ...profile, ...next });
      setMapping(false);
      await check(file, accountId);
    } catch (err) {
      say(err, 'Could not save which column is which.');
    } finally {
      setBusy(false);
    }
  }

  async function bring() {
    if (!file || !preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ import: { id: string } }>(`${v1}/money-accounts/${accountId}/statements`, { method: 'POST', body: { ...body(file), digest: preview.digest, repeatsChecked: looked } });
      router.push(`${base}/${r.import.id}`);
    } catch (err) {
      say(err, 'Could not import the statement. Nothing was saved.');
      setBusy(false);
    }
  }

  const account = accounts.find((a) => a.id === accountId);
  const m = useMemo(() => mappingFrom(choices), [choices]);
  const needsHelp = !!file && !!profile && !profile.canMap && !mapping && !preview && !busy && !error;

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="stack" style={{ gap: 6 }}>
        <BackLink fallback={{ href: base, label: 'Statements' }} name="Import a statement" />
        <h1 className="title">Import a statement</h1>
        <p className="lead">Choose the file your bank or M-Pesa gave you. You see every line before anything is kept, and nothing goes into the books.</p>
      </div>
      <ErrorNote message={listError ?? savedError} />
      {!list && !listError && <CardSkeleton />}
      {list?.canImport && (
        <section className="card stack" style={{ gap: 18 }} aria-labelledby="file-h">
          <h2 className="heading" id="file-h">The account and the file</h2>
          <label className="field" style={{ maxWidth: 380 }}>
            <span className="label">Which account is it for?</span>
            <select className="input" value={accountId} onChange={(e) => { settled.current = ''; setAccountId(e.target.value); setPreview(null); setMapping(false); setError(null); }}>
              <option value="">Choose the account</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
            </select>
            {account && <span className="hint">{HOW_TO[account.kind]}</span>}
          </label>
          <input ref={input} type="file" accept=".csv,.txt,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f); }} />
          {!picked || (!file && !reading) ? (
            <div className="st-drop" data-over={over || undefined}
              onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f && accountId) void read(f); }}>
              <button type="button" className="btn btn-primary" disabled={!accountId} onClick={() => input.current?.click()}><FileUp size={16} aria-hidden /> Choose the CSV file</button>
              <p className="small muted">{accountId ? 'Or drop it here. CSV only, up to 10 MB and 5,000 rows. The file stays on this computer: only its rows are sent.' : 'Choose the account first.'}</p>
            </div>
          ) : (
            <div className="st-file">
              <span className="st-name">{picked.name}</span>
              <span className="small muted" role="status">{reading ? 'Reading…' : file ? plural(file.rows.length, 'row') : ''}</span>
              <button type="button" className="btn btn-sm" disabled={reading || busy} onClick={() => input.current?.click()}>Choose another</button>
              {file && (
                <label className="row small" style={{ gap: 8 }}>
                  <span className="muted">Columns split by</span>
                  <select className="input" style={{ width: 'auto' }} value={file.separator} disabled={busy} onChange={(e) => void read(picked, e.target.value as Separator)}>
                    {SEPARATORS.map((s) => <option key={s.label} value={s.value}>{s.label.toLowerCase()}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
          <ErrorNote message={error} />
          {needsHelp && (
            <div className="soft-box" role="note">
              {profile.profile ? 'This file’s headings are not the ones saved for this account.' : 'Nobody has said yet which column is which in this account’s file.'} Someone who can change how files are read, like the Accountant, does it once. After that you can import.
            </div>
          )}
        </section>
      )}

      {file && mapping && profile?.canMap && (
        <section className="card stack" style={{ gap: 18 }} aria-labelledby="map-h">
          <div className="stack" style={{ gap: 4 }}>
            <h2 className="heading" id="map-h">Which column is which?</h2>
            <p className="small muted">
              {profile.profile && findHeadings(file.rows, headingSignature(profile.profile.headings)) < 0
                ? 'The headings are not the ones saved for this account, so the bank may have changed its file. Say it again for the new one.'
                : 'Axyon has filled in what the headings suggest. Check it once: it is remembered for this account.'}
            </p>
          </div>
          <StatementColumns rows={file.rows} headings={headings} onHeadings={(row) => startMapping(file, profile.profile, row)} choices={choices} onChange={setChoices} mpesa={account?.kind === 'mpesa'} />
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" disabled={!m.ok || busy} onClick={() => void saveAndCheck()}>{busy ? 'Checking…' : 'Save and check the lines'}</button>
          </div>
        </section>
      )}

      {busy && !mapping && !preview && <CardSkeleton />}
      {preview && file && (
        <Check preview={preview} base={base} busy={busy} looked={looked} onLooked={setLooked} all={all} onAll={() => setAll(true)} onBring={() => void bring()}
          {...(profile?.canMap ? { onMap: () => startMapping(file, profile.profile) } : {})} />
      )}
    </main>
  );
}

const LEFT_OUT = { word: 'Not a payment', status: 'Did not go through', headings: 'The headings again' } as const;

/** What was found: problems first, row by row, then the lines, then the one button. */
function Check({ preview: p, base, busy, looked, onLooked, all, onAll, onBring, onMap }: {
  preview: StatementPreview; base: string; busy: boolean; looked: boolean; onLooked: (v: boolean) => void; all: boolean; onAll: () => void; onBring: () => void; onMap?: () => void;
}) {
  const repeats = new Set(p.repeats);
  const shown = all ? p.lines : p.lines.slice(0, FIRST);
  return (
    <section className="card stack" style={{ gap: 18 }} aria-labelledby="check-h" aria-live="polite">
      <div className="row-between" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
        <div className="stack" style={{ gap: 6 }}>
          <h2 className="heading" id="check-h">{p.already ? 'You already have this one' : p.canImport ? 'Ready to import' : 'Not ready yet'}</h2>
          {p.already ? (
            <p>These same rows were imported by {p.already.by} on {new Date(p.already.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' })}. <Link href={`${base}/${p.already.id}`}>Open that statement</Link>.</p>
          ) : (
            <p className="st-sum">
              {p.from && p.to && <span><b>{formatDate(p.from)}</b>{p.to !== p.from && <> to <b>{formatDate(p.to)}</b></>}</span>}
              <span><b>{p.counts.added.toLocaleString('en-KE')}</b> new {p.counts.added === 1 ? 'line' : 'lines'}{p.counts.seen > 0 && <>, {p.counts.seen.toLocaleString('en-KE')} already here</>}</span>
              {p.opening !== null && p.closing !== null && p.counts.problems === 0 && <span>opens with <b>{formatMoney(p.opening)}</b>, closes with <b>{formatMoney(p.closing)}</b></span>}
            </p>
          )}
        </div>
        {onMap && <button type="button" className="btn btn-sm" onClick={onMap} disabled={busy}>Change the columns</button>}
      </div>

      {p.stops.map((s) => <ErrorNote key={s} message={s} />)}
      {p.problems.length > 0 && (
        <div className="stack" style={{ gap: 10 }}>
          <p className="tone-critical" style={{ fontWeight: 600 }}>{p.problems.length === 1 ? 'One row can’t be read' : `${p.problems.length.toLocaleString('en-KE')} rows can’t be read`}, so nothing can be imported yet.</p>
          <ul className="st-list">{p.problems.slice(0, 50).map((x) => <li key={x.row}><span>Row {x.row}</span><span>{x.message}</span></li>)}</ul>
          {p.problems.length > 50 && <p className="small muted">And {(p.problems.length - 50).toLocaleString('en-KE')} more.</p>}
          <p className="small muted">{onMap ? 'If many rows say the same, a column is probably chosen wrongly: change the columns.' : 'Ask someone who can change how this file is read.'} If only the file is wrong, download it again rather than editing it.</p>
        </div>
      )}
      {!p.already && p.notes.map((n) => <p key={n} className="soft-box small">{n}</p>)}
      {p.leftOut.length > 0 && (
        <details>
          <summary className="small" style={{ cursor: 'pointer' }}>{plural(p.leftOut.length, 'row')} left out: check that none is a payment</summary>
          <ul className="st-list" style={{ marginTop: 10 }}>{p.leftOut.slice(0, 200).map((x) => <li key={x.row}><span>Row {x.row}</span><span>{LEFT_OUT[x.why]}: {x.text}</span></li>)}</ul>
          {p.leftOut.length > 200 && <p className="small muted">And {p.leftOut.length - 200} more.</p>}
        </details>
      )}

      {p.lines.length > 0 && !p.already && (
        <div className="stack" style={{ gap: 10 }}>
          <div className="table-wrap" style={{ maxHeight: 520, overflowY: 'auto' }}>
            <table className="table">
              <thead><tr><th className="num">Row</th><th>Date</th><th>Details</th><th className="num">Money out</th><th className="num">Money in</th>{p.hasBalance && <th className="num">Balance</th>}<th>What happens</th></tr></thead>
              <tbody>
                {shown.map((l) => (
                  <tr key={l.row}>
                    <td className="num figure muted">{l.row}</td>
                    <td className="st-date">{formatDate(l.date)}</td>
                    <td className="st-details">{l.description || <span className="muted">No details</span>}{(l.bankId || l.reference) && <span className="small muted" style={{ display: 'block' }}>{[l.bankId, l.reference].filter(Boolean).join(' · ')}</span>}</td>
                    <td className="num"><span className="figure">{l.amount < 0 ? amt(-l.amount) : ''}</span></td>
                    <td className="num"><span className="figure">{l.amount > 0 ? amt(l.amount) : ''}</span></td>
                    {p.hasBalance && <td className="num"><span className="figure">{l.balance === null ? '–' : amt(l.balance)}</span></td>}
                    <td className="small">{l.state === 'new' ? 'New' : repeats.has(l.row) ? <span className="chip tone-warning"><span className="dot" aria-hidden />Looks like one already here</span> : <span className="muted">Already here</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!all && p.lines.length > FIRST && <div><button type="button" className="btn btn-sm" onClick={onAll}>Show all {p.lines.length.toLocaleString('en-KE')} lines</button></div>}
        </div>
      )}

      {p.repeats.length > 0 && p.canImport && (
        <label className="check">
          <input type="checkbox" checked={looked} onChange={(e) => onLooked(e.target.checked)} />
          <span>I looked at the {plural(p.repeats.length, 'line')} on the first and last day that {p.repeats.length === 1 ? 'looks' : 'look'} like {p.repeats.length === 1 ? 'one' : 'ones'} already here, and {p.repeats.length === 1 ? 'it is the same payment' : 'they are the same payments'}. If one is a second payment, import a statement that covers the whole day instead: Axyon then counts both.</span>
        </label>
      )}
      {p.canImport && (
        <div><button type="button" className="btn btn-primary" disabled={busy || (p.repeats.length > 0 && !looked)} onClick={onBring}>{busy ? 'Importing…' : `Import ${plural(p.counts.added, 'new line')}`}</button></div>
      )}
    </section>
  );
}
