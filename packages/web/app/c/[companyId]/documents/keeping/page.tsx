'use client';

import { Check, Lock, LockKeyhole } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/documents.css';
import { DocumentTabs } from '@/components/DocumentTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { FileDetails } from '@/components/FileDetails';
import { api, ApiError } from '@/lib/api';
import { fromHref, fromText } from '@/lib/attachments';
import { KEEP_WORDS, type FileList, type KeepRule, type KeepRules, yearsWord } from '@/lib/documents';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';

/** How long each kind of file is kept, and the files on hold. For whoever looks after that (documents:admin). */
export default function KeepingPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, setData } = useApi<KeepRules>(`/v1/companies/${companyId}/retention-rules`);
  const files = useApi<FileList>(data ? `/v1/companies/${companyId}/files` : null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const held = files.data?.files.filter((f) => f.keep.hold) ?? [];

  if (error && !data) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Keeping files</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /><span>{error}</span></p>
      </main>
    );
  }
  async function save(r: KeepRule, years: number | null) {
    setProblem(null);
    setDone(null);
    try {
      setData(await api<KeepRules>(`/v1/companies/${companyId}/retention-rules/${r.kind}`, { method: 'PUT', body: { years } }));
      setDone(`${KEEP_WORDS[r.kind].title}: ${years === null ? 'no set time' : yearsWord(years)}, for files added or marked from now on.`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That couldn’t be saved.');
    }
  }
  return (
    <main className="page page-narrow">
      <DocumentTabs companyId={companyId} />
      <h1 className="title">Keeping files</h1>
      <p className="lead">While a file is being kept, it can’t be removed. Only a file added by mistake can be taken out: by whoever added it for 24 hours, then by the company’s owner, with a reason. A change here is for files added or marked from now on: a date already set never moves earlier.</p>
      <ErrorNote message={problem} />
      {done && <div className="alert alert-success" role="status"><Check size={16} aria-hidden /><span>{done}</span></div>}
      {data && (
        <div className="table-wrap">
          <table className="table keep-table">
            <caption className="sr-only">How long each kind of file is kept</caption>
            <thead><tr><th>Kind of file</th><th>Kept for</th><th className="num">Files now</th></tr></thead>
            <tbody>{data.rules.map((r) => <Rule key={`${r.kind}:${r.years}`} rule={r} most={data.most} onSave={save} />)}</tbody>
          </table>
        </div>
      )}
      <section className="card stack" style={{ gap: 8 }} aria-labelledby="k-law">
        <h2 id="k-law" className="heading" style={{ fontSize: 15 }}>Where the figures come from</h2>
        <p className="small" style={{ margin: 0 }}>Kenya’s Tax Procedures Act (section 23) asks for tax documents for 5 years after the period they belong to. The Companies Act, 2015 (section 630) asks a company for its accounting records for 7 years. The Employment Act (section 10) asks for an employee’s particulars for 5 years after they leave. Axyon starts at 7 years for tax records and 5 for staff files, and goes no lower than 5 for either. The 7 years for contracts and signed documents are Axyon’s own suggestion.</p>
        <p className="small muted" style={{ margin: 0 }}>Your accountant or advocate should confirm what your company needs. Some work, such as a claim in court, can need longer: put those files on hold.</p>
      </section>
      <section className="card stack" style={{ gap: 8 }} aria-labelledby="k-hold">
        <h2 id="k-hold" className="heading" style={{ fontSize: 15 }}>On hold {held.length > 0 && <span className="code" style={{ fontSize: 13 }}>{held.length}</span>}</h2>
        {held.length === 0 ? <p className="small muted" style={{ margin: 0 }}>{files.data ? 'No file is on hold. To hold one, open its details and choose “Put on hold”.' : 'Loading…'}</p> : (
          <ul className="detail-list">
            {held.map((f) => {
              const href = fromHref(companyId, f.from);
              return (
                <li key={f.id}>
                  <span className="what"><button type="button" className="link-btn" onClick={() => setDetails(f.id)}>{f.name}</button><span className="small muted">{href ? <Link href={href}>{fromText(f.from)}</Link> : fromText(f.from)}</span></span>
                  <span className="file-kept"><LockKeyhole size={13} aria-hidden /> On hold</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {details && <FileDetails companyId={companyId} id={details} onClose={() => setDetails(null)} onChange={files.reload} />}
    </main>
  );
}

function Rule({ rule: r, most, onSave }: { rule: KeepRule; most: number; onSave: (r: KeepRule, years: number | null) => Promise<void> }) {
  const w = KEEP_WORDS[r.kind];
  const [text, setText] = useState(r.years === null ? '' : String(r.years));
  const [busy, setBusy] = useState(false);
  const years = text.trim() === '' ? null : Number(text);
  const valid = years === null ? r.kind === 'general' : Number.isInteger(years) && years >= r.least && years <= most;
  return (
    <tr>
      <td><span className="keep-what"><b>{w.title}</b><span className="small muted">{w.what}</span></span></td>
      <td>
        <form className="keep-years" onSubmit={async (e) => { e.preventDefault(); if (!valid) return; setBusy(true); await onSave(r, years); setBusy(false); }}>
          <input className="input" inputMode="numeric" value={text} aria-label={`Years to keep ${w.title.toLowerCase()}`} aria-invalid={!valid} placeholder={r.kind === 'general' ? 'None' : undefined} onChange={(e) => setText(e.target.value)} />
          {text.trim() !== '' && <span className="small">{years === 1 ? 'year' : 'years'}</span>}
          {years !== r.years && <button className="btn btn-sm btn-primary" disabled={busy || !valid}>Save</button>}
        </form>
        <span className="small muted">{!valid ? `Between ${r.least} and ${most} years${r.kind === 'general' ? ', or empty for no set time' : ''}` : years === null ? 'No set time' : w.from}{valid && r.years !== r.start && ` · Axyon’s figure is ${r.start === null ? 'none' : r.start}`}</span>
      </td>
      <td className="num figure">{plural(r.files, 'file')}</td>
    </tr>
  );
}
