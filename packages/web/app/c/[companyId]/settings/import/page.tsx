'use client';

import { CircleCheck, Download, FileUp, Lock } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type ImportKind, type ImportPreview, type ImportRow, type ImportStatus } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

/** The same limit the server keeps: checked here first so nobody waits to be told. */
const MAX_BYTES = 2 * 1024 * 1024;

interface Step {
  kind: ImportKind;
  path: string;
  title: string;
  lead: string;
  noun: [string, string];
  columns: { key: string; label: string; money?: boolean; mono?: boolean }[];
}

const STEPS: Step[] = [
  {
    kind: 'clients',
    path: 'clients',
    title: 'Clients',
    lead: 'Everyone you bill. Clients keep the CL numbers they already have (CL-17-0001: the year they joined, then a number). Clients without one get the next number for the year they joined. Kenyan clients need a KRA PIN; clients abroad need a country and their tax number.',
    noun: ['client', 'clients'],
    columns: [
      { key: 'cl_number', label: 'CL number', mono: true },
      { key: 'legal_name', label: 'Legal name' },
      { key: 'country', label: 'Country' },
      { key: 'kra_pin', label: 'KRA PIN', mono: true },
      { key: 'tax_number', label: 'Tax number', mono: true },
      { key: 'email', label: 'Email' },
    ],
  },
  {
    kind: 'invoices',
    path: 'invoices',
    title: 'Unpaid invoices',
    lead: 'What clients still owe you, in KES, by their CL number. Each one shows in Money owed by age and can be paid like any invoice. Bring these in before the opening balances.',
    noun: ['unpaid invoice', 'unpaid invoices'],
    columns: [
      { key: 'client_cl_number', label: 'Client', mono: true },
      { key: 'invoice_number', label: 'Invoice', mono: true },
      { key: 'issue_date', label: 'Issued' },
      { key: 'due_date', label: 'Due' },
      { key: 'amount_owed', label: 'Still owed', money: true },
      { key: 'vat', label: 'VAT in it', money: true },
    ],
  },
  {
    kind: 'opening_balances',
    path: 'opening-balances',
    title: 'Opening balances',
    lead: 'Your accountant’s balances on one date, one line per account, using Axyon’s four-digit account codes. Debits must equal credits. They are posted as one journal on that date.',
    noun: ['balance', 'balances'],
    columns: [
      { key: 'account_code', label: 'Account', mono: true },
      { key: 'account_name', label: 'Name in Axyon' },
      { key: 'debit', label: 'Debit', money: true },
      { key: 'credit', label: 'Credit', money: true },
    ],
  },
  {
    kind: 'numbering',
    path: 'numbering',
    title: 'Next numbers',
    lead: 'Carry on your invoice, quote and credit note numbers from where your old records stopped. Write the number the next document should take, like INV-2026-0042. Numbers only move forward.',
    noun: ['number', 'numbers'],
    columns: [
      { key: 'document', label: 'Document' },
      { key: 'next_number', label: 'Next number', mono: true },
      { key: 'now', label: 'Instead of', mono: true },
    ],
  },
];

const DOC_WORD: Record<string, string> = { invoice: 'Invoice', quote: 'Quote', credit_note: 'Credit note' };
const count = (n: number, [one, many]: [string, string]) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;

export default function ImportPage() {
  const { companyId, can } = useCompany();
  const allowed = can('settings:edit');
  const { data: status, error, reload } = useApi<ImportStatus>(allowed ? `/v1/companies/${companyId}/imports` : null);
  const [kind, setKind] = useState<ImportKind>('clients');
  const step = STEPS.find((s) => s.kind === kind)!;

  return (
    <main className="page page-narrow" style={{ maxWidth: 1100 }}>
      <header>
        <div className="eyebrow">Settings · Company</div>
        <h1 className="title" style={{ marginTop: 8 }}>Bring in data</h1>
        <p className="lead" style={{ marginTop: 8 }}>Move your clients, unpaid invoices and opening balances from your earlier records into Axyon. Each file is checked first, row by row. Nothing is saved until you confirm, and bringing the same file in twice adds nothing.</p>
      </header>
      {!allowed ? (
        <div className="soft-box row" style={{ gap: 10 }}><Lock size={16} aria-hidden className="muted" /><span>Only the company owner, or someone who can change company settings, can bring in data.</span></div>
      ) : (
        <>
          <ErrorNote message={error} />
          <nav className="grid-2" aria-label="What to bring in" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
            {STEPS.map((s, i) => (
              <button key={s.kind} type="button" className="option" aria-pressed={kind === s.kind} onClick={() => setKind(s.kind)} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                <span className="small muted">Step {i + 1}</span>
                <span style={{ fontWeight: 600 }}>{s.title}</span>
              </button>
            ))}
          </nav>
          {/* A new key per step: switching steps starts clean, so a file checked for one is never confirmed as another. */}
          <ImportStep key={step.kind} step={step} status={status} onDone={reload} />
          {status && status.batches.length > 0 && <History status={status} />}
        </>
      )}
    </main>
  );
}

function ImportStep({ step, status, onDone }: { step: Step; status: ImportStatus | undefined; onDone: () => void }) {
  const { companyId } = useCompany();
  const base = `/v1/companies/${companyId}/imports`;
  const fileRef = useRef<HTMLInputElement>(null);
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [openingDate, setOpeningDate] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [reversing, setReversing] = useState(false);
  const [reason, setReason] = useState('');
  const allowed = status?.can[step.kind] ?? true;

  const changed = () => {
    setPreview(null);
    setDone(null);
    setError(null);
  };

  async function readFile(f: File) {
    changed();
    if (f.size > MAX_BYTES) {
      setError('This file is larger than 2 MB. Split it into smaller files and bring them in one at a time.');
      return;
    }
    setFileName(f.name);
    setCsv(await f.text());
  }

  const body = () => ({ csv, ...(step.kind === 'opening_balances' ? { openingDate } : {}) });

  async function check() {
    setBusy(true);
    changed();
    try {
      setPreview(await api<ImportPreview>(`${base}/${step.path}/preview`, { method: 'POST', body: body() }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not check the file.');
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!preview) return;
    setError(null);
    try {
      const r = await api<{ added: number; skipped: number }>(`${base}/${step.path}/confirm`, {
        method: 'POST',
        body: { ...body(), fileHash: preview.fileHash, expected: { add: preview.counts.add, skip: preview.counts.skip } },
      });
      setPreview(null);
      setCsv('');
      setFileName(null);
      setDone(`Brought in ${count(r.added, step.noun)}.${r.skipped ? ` ${count(r.skipped, ['row was', 'rows were'])} already there or had nothing to add.` : ''}`);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not bring the file in. Nothing was saved.');
    } finally {
      setAsking(false);
    }
  }

  async function reverse() {
    setError(null);
    try {
      await api(`${base}/opening-balances/reverse`, { method: 'POST', body: { reason } });
      setReason('');
      setDone('The opening balances were reversed. You can bring in a corrected set.');
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reverse the opening balances.');
    } finally {
      setReversing(false);
    }
  }

  const rows = preview ? (onlyProblems ? preview.rows.filter((r) => r.status === 'error') : preview.rows) : [];
  const ready = Boolean(csv.trim()) && (step.kind !== 'opening_balances' || Boolean(openingDate));

  return (
    <section className="card stack" aria-labelledby="step-title" style={{ gap: 18 }}>
      <div className="row-between" style={{ alignItems: 'flex-start' }}>
        <div style={{ maxWidth: 680 }}>
          <h2 id="step-title" className="heading">{step.title}</h2>
          <p className="small muted" style={{ marginTop: 4, fontSize: 13, lineHeight: '19px' }}>{step.lead}</p>
        </div>
        <a className="btn btn-sm" href={`${base}/templates/${step.path}`} download><Download size={14} aria-hidden />Template</a>
      </div>

      {!allowed && <div className="soft-box row" style={{ gap: 10 }}><Lock size={16} aria-hidden className="muted" /><span>Your role can’t make what this step brings in. Ask the company owner.</span></div>}

      {step.kind === 'opening_balances' && status?.opening && (
        <div className="soft-box row-between">
          <span>Opening balances as at <b>{formatDate(status.opening.openingDate)}</b> are in, brought in by {status.opening.by}. To replace them, reverse them first.</span>
          <button type="button" className="btn btn-sm" onClick={() => setReversing(true)} disabled={!allowed}>Reverse them</button>
        </div>
      )}
      {step.kind === 'numbering' && status && (
        <p className="small">Next today: {status.numbers.map((n, i) => <span key={n.document}>{i ? ' · ' : ''}{DOC_WORD[n.document]} <span className="mono">{n.next}</span></span>)}</p>
      )}

      <div className="stack" style={{ gap: 12 }}>
        {step.kind === 'opening_balances' && (
          <label className="field" style={{ maxWidth: 260 }}>
            <span className="label">Balances as at</span>
            <input className="input" type="date" value={openingDate} onChange={(e) => { setOpeningDate(e.target.value); changed(); }} />
            <span className="hint">The day your accountant struck them.</span>
          </label>
        )}
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <button type="button" className="btn" onClick={() => fileRef.current?.click()} disabled={!allowed}><FileUp size={16} aria-hidden />Choose a CSV file</button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void readFile(f); }} />
          <span className="small muted">{fileName ? fileName : 'Or paste it below. Dates as 2026-11-15, amounts in KES like 116000.50, up to 2 MB and 5,000 rows.'}</span>
        </div>
        <label className="field">
          <span className="sr-only">CSV contents</span>
          <textarea className="input textarea mono" rows={5} spellCheck={false} value={csv} disabled={!allowed}
            onChange={(e) => { setCsv(e.target.value); setFileName(null); changed(); }}
            placeholder={`Paste the contents of the CSV here, starting with the line of column names.`} style={{ fontSize: 12 }} />
        </label>
        <div><button type="button" className="btn btn-primary" onClick={check} disabled={busy || !ready || !allowed}>{busy ? 'Checking…' : 'Check the file'}</button></div>
      </div>

      <ErrorNote message={error} />
      {done && <div className="alert alert-success" role="status"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>{done}</span></div>}

      {preview && (
        <div className="stack" style={{ gap: 14 }} aria-live="polite">
          <div className="row-between">
            <p style={{ fontWeight: 600 }}>
              {count(preview.counts.add, ['row to add', 'rows to add'])}
              {preview.counts.skip ? <span className="muted"> · {count(preview.counts.skip, ['row', 'rows'])} already there or with nothing to add</span> : null}
              {preview.counts.error ? <span className="tone-critical"> · {count(preview.counts.error, ['row', 'rows'])} to fix</span> : null}
            </p>
            {preview.counts.error > 0 && (
              <label className="check"><input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />Only rows to fix</label>
            )}
          </div>
          {preview.problems.map((p) => <ErrorNote key={p} message={p} />)}
          {preview.notes.map((n) => <p key={n} className="soft-box small">{n}</p>)}
          <Totals step={step} preview={preview} />
          <PreviewTable step={step} rows={rows} />
          {preview.canConfirm ? (
            <div><button type="button" className="btn btn-primary" onClick={() => setAsking(true)}>Bring in {count(preview.counts.add, step.noun)}</button></div>
          ) : (
            <p className="small muted">
              {preview.counts.error || preview.problems.length
                ? 'Fix what is marked in your file, then check it again. Nothing has been saved.'
                : 'Everything in this file is already in Axyon. There is nothing to add.'}
            </p>
          )}
        </div>
      )}

      {asking && preview && (
        <ConfirmDialog
          title={`Bring in ${count(preview.counts.add, step.noun)}?`}
          body={step.kind === 'opening_balances'
            ? `This posts one journal on ${formatDate(openingDate)} with these balances. To change them later, reverse them and bring in a new set.`
            : step.kind === 'invoices'
              ? 'They will show in Money owed by age and can be paid like any invoice. They are not counted as sales: those were in your earlier books.'
              : step.kind === 'numbering'
                ? 'The next documents will take these numbers. Numbers only move forward, so this can’t be taken back.'
                : 'They are added to your clients. Bringing the same file in again later adds nothing.'}
          confirm="Bring them in"
          onCancel={() => setAsking(false)}
          onConfirm={confirm}
        />
      )}
      {reversing && status?.opening && (
        <ConfirmDialog
          title="Reverse the opening balances?"
          body={
            <span className="stack" style={{ gap: 10 }}>
              <span>A reversing journal on {formatDate(status.opening.openingDate)} cancels them. Both stay in the books. Then you can bring in a corrected set.</span>
              <label className="field">
                <span className="label">Why</span>
                <input className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="The accountant sent corrected figures" />
              </label>
            </span>
          }
          confirm="Reverse them"
          danger
          onCancel={() => setReversing(false)}
          onConfirm={reverse}
        />
      )}
    </section>
  );
}

function Totals({ step, preview }: { step: Step; preview: ImportPreview }) {
  const t = preview.totals;
  if (step.kind === 'invoices' && t.owed) return <p className="small">Still owed on the invoices to add: <span className="figure">{formatMoney(t.owed)}</span></p>;
  if (step.kind === 'opening_balances' && (t.debits || t.credits)) {
    return (
      <p className="small">
        Debits <span className="figure">{formatMoney(t.debits ?? 0)}</span> · Credits <span className="figure">{formatMoney(t.credits ?? 0)}</span>
        {t.receivablesFromInvoices ? <> · From unpaid invoices brought in <span className="figure">{formatMoney(t.receivablesFromInvoices)}</span></> : null}
      </p>
    );
  }
  return null;
}

const STATUS_CHIP: Record<ImportRow['status'], { label: string; tone: string }> = {
  add: { label: 'Add', tone: '' },
  skip: { label: 'Already there', tone: '' },
  error: { label: 'To fix', tone: 'tone-critical' },
};

function PreviewTable({ step, rows }: { step: Step; rows: ImportRow[] }) {
  const show = (v: string | number | null | undefined, money?: boolean) =>
    v === null || v === undefined || v === '' ? <span className="muted">–</span> : money && typeof v === 'number' ? formatMoney(v) : String(v);
  return (
    <div className="table-wrap" style={{ maxHeight: 520, overflowY: 'auto' }}>
      <table className="table">
        <thead>
          <tr>
            <th className="num">Line</th>
            <th>What happens</th>
            {step.columns.map((c) => <th key={c.key} className={c.money ? 'num' : undefined}>{c.label}</th>)}
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.line}>
              <td className="num figure muted">{r.line}</td>
              <td><span className={`chip ${STATUS_CHIP[r.status].tone}`}><span className="dot" />{STATUS_CHIP[r.status].label}</span></td>
              {step.columns.map((c) => (
                <td key={c.key} className={[c.money ? 'num figure' : '', c.mono ? 'mono' : ''].join(' ').trim() || undefined}>{show(r.values[c.key], c.money)}</td>
              ))}
              <td className={r.status === 'error' ? 'tone-critical small' : 'small muted'} style={{ minWidth: 220, whiteSpace: 'normal', padding: '8px 16px' }}>{r.message ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const KIND_WORD: Record<ImportKind, string> = { clients: 'Clients', invoices: 'Unpaid invoices', opening_balances: 'Opening balances', numbering: 'Next numbers' };

function History({ status }: { status: ImportStatus }) {
  return (
    <section className="stack" style={{ gap: 10 }} aria-labelledby="history">
      <h2 id="history" className="heading" style={{ fontSize: 15 }}>Brought in so far</h2>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>When</th><th>What</th><th className="num">Added</th><th className="num">Already there</th><th>By</th></tr></thead>
          <tbody>
            {status.batches.map((b) => (
              <tr key={b.id}>
                <td>{new Date(b.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' })}</td>
                <td>
                  {KIND_WORD[b.kind]}
                  {b.openingDate ? <span className="muted"> as at {formatDate(b.openingDate)}</span> : null}
                  {b.reversedAt ? <span className="muted"> · reversed</span> : null}
                </td>
                <td className="num figure">{b.added.toLocaleString('en-GB')}</td>
                <td className="num figure">{b.skipped.toLocaleString('en-GB')}</td>
                <td>{b.by}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
