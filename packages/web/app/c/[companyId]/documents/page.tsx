'use client';

import { Files, Info, Lock } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import '@/app/attachments.css';
import '@/app/documents.css';
import { FileIcon } from '@/components/Attachments';
import { DocumentTabs } from '@/components/DocumentTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { FileDetails } from '@/components/FileDetails';
import { FileViewer } from '@/components/FileViewer';
import { SortTh } from '@/components/SortTh';
import { Shelf, SHELF_PICKS } from '@/components/viz/Shelf';
import { PickChip } from '@/components/viz/VizFrame';
import { fileUrl, formatSize, formatWhen, fromHref, fromText, KIND_LABEL, viewable, type Attachment } from '@/lib/attachments';
import { GROUPS, type FileList } from '@/lib/documents';
import { useLinked } from '@/lib/linked';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';
import { weekOf, weekWords } from '@/lib/viz/shelf';

const COLUMNS: Record<'name' | 'kind' | 'from' | 'version' | 'size' | 'by' | 'when', Column<Attachment>> = {
  name: { value: (f) => f.name },
  kind: { value: (f) => KIND_LABEL[f.kind] },
  from: { value: (f) => fromText(f.from) },
  version: { value: (f) => f.version, first: 'desc' },
  size: { value: (f) => f.size, first: 'desc' },
  by: { value: (f) => f.addedBy.name },
  when: { value: (f) => f.addedAt, first: 'desc' },
};

/** Where files hang, as people think of it. */
const PLACES: { key: string; label: string; types: Attachment['from']['type'][] }[] = [
  { key: 'library', label: 'The library', types: ['library'] },
  { key: 'clients', label: 'Clients', types: ['client'] },
  { key: 'sales', label: 'Invoices and quotes', types: ['invoice', 'quote'] },
  { key: 'spend', label: 'Bills and suppliers', types: ['bill', 'supplier'] },
  { key: 'projects', label: 'Projects and tasks', types: ['project', 'task', 'comment'] },
  { key: 'pipeline', label: 'Leads and deals', types: ['lead', 'deal', 'activity'] },
  { key: 'desk', label: 'Help desk', types: ['ticket', 'ticket_message'] },
];

/** Every file this person can see, on any record or in the library: the shelf, and the table under it. */
export default function FilesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { data, error, loading, reload } = useApi<FileList>(`/v1/companies/${companyId}/files`);
  const [group, setGroup] = useState('all');
  const [place, setPlace] = useState('');
  const [viewing, setViewing] = useState<{ files: Attachment[]; index: number } | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const linked = useLinked();
  const now = useMemo(() => Date.now(), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const all = data?.files;
  const groups = GROUPS.filter((g) => all?.some((f) => g.kinds.includes(f.kind)));
  const places = PLACES.filter((p) => all?.some((f) => p.types.includes(f.from.type)));
  const filtered = useMemo(() => {
    const g = GROUPS.find((x) => x.key === group);
    const p = PLACES.find((x) => x.key === place);
    return all?.filter((f) => (!g || g.kinds.includes(f.kind)) && (!p || p.types.includes(f.from.type)));
  }, [all, group, place]);
  const { rows, chipLabel, pick } = usePickFilter(linked, {
    kinds: SHELF_PICKS, rows: filtered, matches: (p, f) => weekOf(f.addedAt) === p.id, label: (p) => (/^\d{4}-\d{2}-\d{2}$/.test(p.id) ? weekWords(p.id, now) : null),
  });
  const { sorted, sort, toggle } = useSort('all-files', rows, COLUMNS, { key: 'when', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((f) => f.id).join());
  const narrowed = group !== 'all' || Boolean(place) || Boolean(pick);

  if (error && !data) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Documents</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /><span>{error}</span></p>
      </main>
    );
  }
  const open = (f: Attachment) => {
    const files = sorted.filter(viewable);
    setViewing({ files, index: Math.max(0, files.findIndex((x) => x.id === f.id)) });
  };
  return (
    <main className="page">
      <DocumentTabs companyId={companyId} />
      <h1 className="title">Files</h1>
      <p className="lead">Every file you can see, wherever it was added. Files are added on the client, invoice, project or other record they belong to, or to the <Link href={`/c/${companyId}/documents/library`}>library</Link>.</p>
      <ErrorNote message={error} />

      {all && all.length > 0 && (
        <div className="doc-filters">
          {groups.length > 1 && (
            <div className="segmented" role="group" aria-label="Show files of one type">
              <button type="button" aria-pressed={group === 'all'} onClick={() => setGroup('all')}>All</button>
              {groups.map((g) => <button key={g.key} type="button" aria-pressed={group === g.key} onClick={() => setGroup(g.key)}>{g.label}</button>)}
            </div>
          )}
          {places.length > 1 && (
            <select className="select select-sm" value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Show files from one place">
              <option value="">Everywhere</option>
              {places.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          )}
        </div>
      )}
      {filtered && <Shelf files={filtered} now={now} linked={linked} onPick={linked.setPick} />}
      <PickChip pick={pick} label={chipLabel} onClear={() => linked.setPick(null)} />

      {data && sorted.length === 0 ? (
        <div className="card empty">
          <Files size={24} aria-hidden className="muted" />
          <p className="heading">{narrowed ? 'Nothing matches' : 'No files yet'}</p>
          <p className="muted">{narrowed ? 'Choose every type and everywhere to see the rest.' : 'Add a file to a client, an invoice or a project and it shows here too.'}</p>
        </div>
      ) : data && (
        <div className="table-wrap files-table">
          <table className="table" aria-busy={loading}>
            <caption className="sr-only">Files. Column headers with buttons can be sorted.</caption>
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Name</SortTh>
                <SortTh k="kind" sort={sort} onSort={toggle}>Type</SortTh>
                <SortTh k="from" sort={sort} onSort={toggle}>Where</SortTh>
                <SortTh k="version" sort={sort} onSort={toggle} num>Version</SortTh>
                <SortTh k="size" sort={sort} onSort={toggle} num>Size</SortTh>
                <SortTh k="by" sort={sort} onSort={toggle}>Added by</SortTh>
                <SortTh k="when" sort={sort} onSort={toggle}>When</SortTh>
                <th aria-label="Details" />
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((f) => {
                const href = fromHref(companyId, f.from);
                return (
                  <tr key={f.id} data-key={f.id} data-hot={linked.hover === f.id || undefined} onPointerEnter={(e) => { if (e.pointerType !== 'touch') linked.setHover(f.id); }} onPointerLeave={() => linked.setHover(null)}>
                    <td className="file-name-cell">
                      <FileIcon kind={f.kind} size={16} />
                      {viewable(f) ? <button type="button" className="link-btn file-name" onClick={() => open(f)} title={`Open ${f.name}`}>{f.name}</button>
                        : <a className="file-name" href={fileUrl(companyId, f.id)} download={f.name} title={`Download ${f.name}`}>{f.name}</a>}
                    </td>
                    <td className="muted">{KIND_LABEL[f.kind]}</td>
                    <td className="file-from">{href ? <Link href={href}>{fromText(f.from)}</Link> : fromText(f.from)}</td>
                    <td className="num figure">{f.version}</td>
                    <td className="num figure">{formatSize(f.size)}</td>
                    <td>{f.addedBy.name}</td>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>{formatWhen(f.addedAt)}</td>
                    <td className="num"><button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => setDetails(f.id)} aria-label={`Details of ${f.name}`} title="Details"><Info size={15} aria-hidden /></button></td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>{sorted.length === 1 ? '1 file' : `${sorted.length} files`}</td>
                <td className="num figure">{formatSize(sorted.reduce((n, f) => n + f.size, 0))}</td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {data?.more && <p className="small muted">Showing the newest 1,000. Search by name from the command bar to find another.</p>}
      {viewing && <FileViewer companyId={companyId} files={viewing.files} index={viewing.index} onIndex={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />}
      {details && <FileDetails companyId={companyId} id={details} onClose={() => setDetails(null)} onChange={reload} />}
    </main>
  );
}
