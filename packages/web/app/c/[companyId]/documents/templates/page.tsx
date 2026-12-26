'use client';

import { FilePen, LayoutTemplate, Lock, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import '@/app/attachments.css';
import '@/app/documents.css';
import '@/app/templates.css';
import { DocumentTabs } from '@/components/DocumentTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { FileViewer } from '@/components/FileViewer';
import { SortTh } from '@/components/SortTh';
import { TemplateState } from '@/components/TemplateState';
import { api, ApiError } from '@/lib/api';
import { formatWhen, fromHref, fromText, type Attachment } from '@/lib/attachments';
import { type Column, useSort } from '@/lib/sort';
import { fromWords, KIND_WORDS, type MadeList, NOT_REVIEWED, type Template, type TemplateDetail, type TemplateKind, type TemplateList } from '@/lib/templates';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'name' | 'kind' | 'version' | 'when', Column<Template>> = {
  name: { value: (t) => t.name },
  kind: { value: (t) => KIND_WORDS[t.kind] },
  version: { value: (t) => t.version, first: 'desc' },
  when: { value: (t) => t.savedAt, first: 'desc' },
};
type Made = MadeList['documents'][number];
const MADE_COLUMNS: Record<'name' | 'template' | 'by' | 'when', Column<Made>> = {
  name: { value: (d) => d.file.name },
  template: { value: (d) => d.template.name },
  by: { value: (d) => d.file.addedBy.name },
  when: { value: (d) => d.file.addedAt, first: 'desc' },
};

/** The company's templates, and the documents made from them. */
export default function TemplatesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error } = useApi<TemplateList>(`/v1/companies/${companyId}/doc-templates`);
  const made = useApi<MadeList>(data ? `/v1/companies/${companyId}/made-documents` : null);
  const [away, setAway] = useState(false);
  const [adding, setAdding] = useState(false);
  const [viewing, setViewing] = useState<Attachment | null>(null);
  const base = `/c/${companyId}/documents`;
  const { sorted, sort, toggle } = useSort('doc-templates', data?.templates.filter((t) => t.archived === away), COLUMNS, { key: 'name', dir: 'asc' });
  const madeSort = useSort('made-documents', made.data?.documents, MADE_COLUMNS, { key: 'when', dir: 'desc' });

  if (error && !data) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Templates</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /><span>{error}</span></p>
      </main>
    );
  }
  const anyAway = data?.templates.some((t) => t.archived);
  return (
    <main className="page">
      <DocumentTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Templates</h1>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {data?.canEdit && <button type="button" className="btn" onClick={() => setAdding(true)}><Plus size={16} aria-hidden /> New template</button>}
          {data?.canMake && data.templates.some((t) => !t.archived) && <Link className="btn btn-primary" href={`${base}/new`}><FilePen size={16} aria-hidden /> Make a document</Link>}
        </div>
      </div>
      <p className="lead">Write a proposal, a contract or a letter once. Axyon fills in the client, the quote and the dates, and makes the PDF.</p>
      <ErrorNote message={error} />

      {anyAway && (
        <div className="segmented" role="group" aria-label="Which templates" style={{ justifySelf: 'start' }}>
          <button type="button" aria-pressed={!away} onClick={() => setAway(false)}>In use</button>
          <button type="button" aria-pressed={away} onClick={() => setAway(true)}>Put away</button>
        </div>
      )}
      {!data ? <p className="muted">Loading…</p> : sorted.length === 0 ? (
        <div className="card empty">
          <LayoutTemplate size={24} aria-hidden className="muted" />
          <p className="heading">{away ? 'None put away' : 'No templates yet'}</p>
          <p className="muted">{data.canEdit ? 'Start from one of Axyon’s, or from an empty page.' : 'Someone who can write templates adds them here.'}</p>
          {data.canEdit && !away && <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={16} aria-hidden /> New template</button>}
        </div>
      ) : (
        <div className="table-wrap tpl-table">
          <table className="table">
            <caption className="sr-only">Templates. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Name</SortTh>
                <SortTh k="kind" sort={sort} onSort={toggle}>Kind</SortTh>
                <th>State</th>
                <th>Filled from</th>
                <SortTh k="version" sort={sort} onSort={toggle} num>Version</SortTh>
                <SortTh k="when" sort={sort} onSort={toggle}>Last changed</SortTh>
                <th aria-label="Use it" />
              </tr>
            </thead>
            <tbody>
              {sorted.map((t) => (
                <tr key={t.id}>
                  <td><Link className="tpl-name" href={`${base}/templates/${t.id}`}>{t.name}</Link></td>
                  <td className="muted">{KIND_WORDS[t.kind]}</td>
                  <td><TemplateState template={t} /></td>
                  <td className="muted">{fromWords(t.from)}</td>
                  <td className="num figure">{t.version}</td>
                  <td className="muted" style={{ whiteSpace: 'nowrap' }}>{formatWhen(t.savedAt)}</td>
                  <td>
                    <div className="tpl-actions">
                      {data.canMake && !t.archived && t.gaps === 0 && t.cannotSee.length === 0 && <Link className="btn btn-sm" href={`${base}/new?template=${t.id}`} aria-label={`Make a document from ${t.name}`}>Use</Link>}
                      {data.canMake && t.cannotSee.length > 0 && <span className="small muted">Your role can’t see {t.cannotSee.join(' or ')}</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {made.data && made.data.documents.length > 0 && (
        <section className="stack" style={{ gap: 12 }} aria-labelledby="made-t">
          <h2 className="heading" id="made-t">Made from templates <span className="code" style={{ fontSize: 13 }}>{made.data.more ? '200 newest' : made.data.documents.length}</span></h2>
          <div className="table-wrap files-table">
            <table className="table">
              <thead>
                <tr>
                  <SortTh k="name" sort={madeSort.sort} onSort={madeSort.toggle}>Document</SortTh>
                  <SortTh k="template" sort={madeSort.sort} onSort={madeSort.toggle}>Template</SortTh>
                  <th>Filed on</th>
                  <SortTh k="by" sort={madeSort.sort} onSort={madeSort.toggle}>Made by</SortTh>
                  <SortTh k="when" sort={madeSort.sort} onSort={madeSort.toggle}>When</SortTh>
                </tr>
              </thead>
              <tbody>
                {madeSort.sorted.map((d) => {
                  const href = fromHref(companyId, d.file.from);
                  return (
                    <tr key={d.id}>
                      <td><span className="row" style={{ gap: 8, flexWrap: 'wrap' }}><button type="button" className="link-btn file-name" onClick={() => setViewing(d.file)}>{d.file.name}</button>{d.unreviewed && <span className="tag tag-warning">{NOT_REVIEWED}</span>}</span></td>
                      <td className="muted">{d.template.name}, version {d.template.version}</td>
                      <td>{href ? <Link href={href}>{fromText(d.file.from)}</Link> : fromText(d.file.from)}</td>
                      <td>{d.file.addedBy.name}</td>
                      <td className="muted" style={{ whiteSpace: 'nowrap' }}>{formatWhen(d.file.addedAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {adding && data && <NewTemplate companyId={companyId} starters={data.starters} onClose={() => setAdding(false)} />}
      {viewing && <FileViewer companyId={companyId} files={[viewing]} index={0} onIndex={() => undefined} onClose={() => setViewing(null)} />}
    </main>
  );
}

const EMPTY = 'empty';

/** Start a template: from one of Axyon's, or an empty page of a kind. */
function NewTemplate({ companyId, starters, onClose }: { companyId: string; starters: TemplateList['starters']; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const [pick, setPick] = useState(starters[0]!.key);
  const [kind, setKind] = useState<TemplateKind>('letter');
  const [name, setName] = useState(starters[0]!.name);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const legal = pick === EMPTY ? kind === 'contract' || kind === 'nda' : ['contract', 'nda'].includes(starters.find((s) => s.key === pick)!.kind);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const body = pick === EMPTY ? { kind, name, blocks: [{ type: 'gap', text: 'Write this template. Add the parts it needs, then take this one out.' }] } : { starter: pick, name };
      const t = await api<TemplateDetail>(`/v1/companies/${companyId}/doc-templates`, { method: 'POST', body });
      router.push(`/c/${companyId}/documents/templates/${t.id}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The template couldn’t be made.');
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="dialog dialog-wide" aria-labelledby="nt-t" onClose={onClose}>
      <form className="dialog-body" onSubmit={start}>
        <h2 className="heading" id="nt-t">New template</h2>
        <ul className="starter-list">
          {starters.map((s) => (
            <li key={s.key}><button type="button" className="starter" aria-pressed={pick === s.key} onClick={() => { setPick(s.key); setName(s.name); }}><b>{s.name}</b><span>{s.about}</span></button></li>
          ))}
          <li><button type="button" className="starter" aria-pressed={pick === EMPTY} onClick={() => { setPick(EMPTY); setName(''); }}><b>An empty page</b><span>Write it from the beginning.</span></button></li>
        </ul>
        {pick === EMPTY && (
          <label className="field"><span className="label">Kind</span>
            <select className="select" value={kind} onChange={(e) => setKind(e.target.value as TemplateKind)}>
              {(Object.keys(KIND_WORDS) as TemplateKind[]).map((k) => <option key={k} value={k}>{KIND_WORDS[k]}</option>)}
            </select>
          </label>
        )}
        <label className="field"><span className="label">Name</span><input className="input" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /><span className="hint">Your team sees this name. It also starts the document’s title.</span></label>
        {legal && <p className="note note-info" style={{ margin: 0 }}>Axyon gives the headings, not the legal wording. Have an advocate write or read the terms. Until the owner says one has, the template is marked “{NOT_REVIEWED}”.</p>}
        <ErrorNote message={problem} />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? 'Starting…' : 'Start'}</button>
        </div>
      </form>
    </dialog>
  );
}
