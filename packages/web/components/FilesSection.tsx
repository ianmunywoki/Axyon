'use client';

import { Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import '@/app/attachments.css';
import { AttachButton, AttachZone, FileIcon, UploadList, useFileUploads } from '@/components/Attachments';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { FileViewer } from '@/components/FileViewer';
import { SortTh } from '@/components/SortTh';
import { api, ApiError } from '@/lib/api';
import {
  fileUrl, formatSize, formatWhen, fromHref, fromText, KIND_LABEL, viewable,
  type Attachment, type AttachmentList, type FileKind, type ParentType,
} from '@/lib/attachments';
import { type Column, useSort } from '@/lib/sort';

type Key = 'name' | 'kind' | 'size' | 'by' | 'when' | 'from';
const COLUMNS: Record<Key, Column<Attachment>> = {
  name: { value: (f) => f.name },
  kind: { value: (f) => KIND_LABEL[f.kind] },
  size: { value: (f) => f.size, first: 'desc' },
  by: { value: (f) => f.addedBy.name },
  when: { value: (f) => f.addedAt, first: 'desc' },
  from: { value: (f) => fromText(f.from) },
};

/** Kinds as people group them in the filter. */
const GROUPS: { key: string; label: string; kinds: FileKind[] }[] = [
  { key: 'image', label: 'Pictures', kinds: ['image'] },
  { key: 'pdf', label: 'PDFs', kinds: ['pdf'] },
  { key: 'doc', label: 'Documents', kinds: ['word', 'text'] },
  { key: 'sheet', label: 'Spreadsheets', kinds: ['excel', 'csv'] },
  { key: 'slides', label: 'Slides', kinds: ['powerpoint'] },
  { key: 'email', label: 'Emails', kinds: ['email'] },
];

/**
 * Every file on a record and on what hangs under it (a project's tasks and their comments, a deal's
 * notes, a lead's deals): name, type, size, who added it, when, and where it came from. Sorts by any
 * column, filters by type. Files can be dropped onto it or added with the button.
 */
export function FilesSection({ companyId, on, list, loadError, onChange, here, direct }: {
  companyId: string;
  on: { on: ParentType; id: string };
  list: AttachmentList | undefined;
  onChange: () => void;
  /** Where files added here hang, in words ("this project"). */
  here: string;
  /** Why the list couldn't be loaded, if it couldn't. */
  loadError?: string | null;
  /** The record takes files itself and nothing hangs under it, so "From" would say the same on every row. */
  direct?: boolean;
}) {
  const [group, setGroup] = useState('all');
  const [viewing, setViewing] = useState<{ files: Attachment[]; index: number } | null>(null);
  const [removing, setRemoving] = useState<Attachment | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const uploads = useFileUploads(companyId, on, { draft: false, onUploaded: () => onChange() });
  const files = useMemo(() => list?.files ?? [], [list]);
  const present = GROUPS.filter((g) => files.some((f) => g.kinds.includes(f.kind)));
  const shown = useMemo(() => {
    const g = GROUPS.find((x) => x.key === group);
    return g ? files.filter((f) => g.kinds.includes(f.kind)) : files;
  }, [files, group]);
  const { sorted, sort, toggle } = useSort(`files-${on.on}`, shown, COLUMNS, { key: 'when', dir: 'desc' });
  const total = shown.reduce((s, f) => s + f.size, 0);
  const canAdd = Boolean(list?.canAdd);

  function open(f: Attachment) {
    const view = sorted.filter(viewable);
    setViewing({ files: view, index: Math.max(0, view.findIndex((x) => x.id === f.id)) });
  }

  async function remove(f: Attachment) {
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/attachments/${f.id}`, { method: 'DELETE' });
      setRemoving(null);
      onChange();
    } catch (err) {
      setRemoving(null);
      setProblem(err instanceof ApiError ? err.message : 'The file couldn’t be removed.');
    }
  }

  const body = (
    <section className="card stack files-section" aria-labelledby={`files-${on.id}`}>
      <div className="row-between">
        <h2 id={`files-${on.id}`} className="heading" style={{ fontSize: 16 }}>
          Files {files.length > 0 && <span className="code" style={{ fontSize: 13 }}>{files.length}</span>}
        </h2>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {present.length > 1 && (
            <div className="segmented" role="group" aria-label="Show files of one type">
              <button type="button" aria-pressed={group === 'all'} onClick={() => setGroup('all')}>All</button>
              {present.map((g) => <button key={g.key} type="button" aria-pressed={group === g.key} onClick={() => setGroup(g.key)}>{g.label}</button>)}
            </div>
          )}
          {canAdd && <AttachButton onFiles={(f) => { uploads.settle(); uploads.add(f); }} />}
        </div>
      </div>
      <ErrorNote message={problem ?? loadError} />
      <UploadList uploads={uploads} hideDone />

      {!list ? loadError ? null : (
        <p className="small muted" style={{ margin: 0 }}>Loading files…</p>
      ) : files.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>
          No files yet.{canAdd ? ` Drop screenshots, documents or emails here to add them to ${here}${direct ? '' : `, or add them to a ${on.on === 'ticket' ? 'reply' : 'comment'} or note`}.` : ''}
        </p>
      ) : (
        <div className="table-wrap files-table" style={{ boxShadow: 'none' }}>
          <table className="table">
            <thead>
              <tr>
                <SortTh k="name" sort={sort} onSort={toggle}>Name</SortTh>
                <SortTh k="kind" sort={sort} onSort={toggle}>Type</SortTh>
                <SortTh k="size" sort={sort} onSort={toggle} num>Size</SortTh>
                <SortTh k="by" sort={sort} onSort={toggle}>Added by</SortTh>
                <SortTh k="when" sort={sort} onSort={toggle}>When</SortTh>
                {!direct && <SortTh k="from" sort={sort} onSort={toggle}>From</SortTh>}
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {sorted.map((f) => {
                const href = fromHref(companyId, f.from);
                return (
                  <tr key={f.id}>
                    <td className="file-name-cell">
                      <FileIcon kind={f.kind} size={16} />
                      {viewable(f) ? (
                        <button type="button" className="link-btn file-name" onClick={() => open(f)} title={`Open ${f.name}`}>{f.name}</button>
                      ) : (
                        <a className="file-name" href={fileUrl(companyId, f.id)} download={f.name} title={`Download ${f.name}`}>{f.name}</a>
                      )}
                    </td>
                    <td className="muted">{KIND_LABEL[f.kind]}</td>
                    <td className="num figure">{formatSize(f.size)}</td>
                    <td>{f.addedBy.name}</td>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>{formatWhen(f.addedAt)}</td>
                    {!direct && <td className="file-from">{href ? <Link href={href}>{fromText(f.from)}</Link> : fromText(f.from)}</td>}
                    <td className="num">
                      {f.canRemove && (
                        <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => setRemoving(f)} aria-label={`Remove ${f.name}`} title="Remove">
                          <Trash2 size={15} aria-hidden />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}>{shown.length === 1 ? '1 file' : `${shown.length} files`}</td>
                <td className="num figure">{formatSize(total)}</td>
                <td colSpan={direct ? 3 : 4} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {viewing && <FileViewer companyId={companyId} files={viewing.files} index={viewing.index} onIndex={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />}
      {removing && (
        <ConfirmDialog
          title="Remove this file?"
          body={<>“{removing.name}” will no longer show for anyone. Axyon keeps a record of who added it and who removed it.</>}
          confirm="Remove file"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => remove(removing)}
        />
      )}
    </section>
  );

  return canAdd ? <AttachZone onFiles={(f) => { uploads.settle(); uploads.add(f); }} label={`Drop files to add them to ${here}`}>{body}</AttachZone> : body;
}
