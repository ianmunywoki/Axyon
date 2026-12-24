'use client';

import { Info, LockKeyhole, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import '@/app/attachments.css';
import '@/app/documents.css';
import { AttachButton, AttachZone, FileIcon, UploadList, useFileUploads } from '@/components/Attachments';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { ErasedFiles, TakeOut } from '@/components/FileMistakes';
import { FileDetails } from '@/components/FileDetails';
import { FileViewer } from '@/components/FileViewer';
import { FolderBar } from '@/components/FolderBar';
import { SortTh } from '@/components/SortTh';
import { api, ApiError } from '@/lib/api';
import {
  fileUrl, formatSize, formatWhen, fromHref, fromText, KIND_LABEL, viewable,
  type Attachment, type AttachmentList, type ParentType,
} from '@/lib/attachments';
import { GROUPS, keepShort, yearsWord } from '@/lib/documents';
import { type Column, useSort } from '@/lib/sort';

type Key = 'name' | 'kind' | 'size' | 'by' | 'when' | 'from' | 'kept';
const COLUMNS: Record<Key, Column<Attachment>> = {
  name: { value: (f) => f.name },
  kind: { value: (f) => KIND_LABEL[f.kind] },
  size: { value: (f) => f.size, first: 'desc' },
  by: { value: (f) => f.addedBy.name },
  when: { value: (f) => f.addedAt, first: 'desc' },
  from: { value: (f) => fromText(f.from) },
  kept: { value: (f) => (f.keep.hold ? '9999' : f.keep.kept ? f.keep.until ?? '9998' : null), first: 'desc' },
};

/**
 * Every file on a record and on what hangs under it (a project's tasks and their comments, a deal's
 * notes, a lead's deals): name, type, size, who added it, when, and where it came from. Sorts by any
 * column, filters by type. Files can be dropped onto it or added with the button. Files on the record itself
 * can be put in folders and have versions; "Details" shows those, how long a file is kept and who opened it.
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
  const [takingBack, setTakingBack] = useState<Attachment | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const folders = useMemo(() => list?.folders ?? [], [list]);
  // The open folder, while it is still there.
  const inFolder = folders.some((f) => f.id === folder) ? folder : null;
  const uploads = useFileUploads(companyId, { ...on, folderId: inFolder }, { draft: false, onUploaded: () => onChange() });
  const files = useMemo(() => list?.files ?? [], [list]);
  // In a folder, its files. Outside, those in none of this record's folders (a task's own folders are on its page).
  const placed = useMemo(() => files.filter((f) => (folders.some((x) => x.id === f.folderId) ? f.folderId : null) === inFolder), [files, folders, inFolder]);
  const present = GROUPS.filter((g) => placed.some((f) => g.kinds.includes(f.kind)));
  const shown = useMemo(() => {
    const g = GROUPS.find((x) => x.key === group && placed.some((f) => x.kinds.includes(f.kind)));
    return g ? placed.filter((f) => g.kinds.includes(f.kind)) : placed;
  }, [placed, group]);
  const anyKept = placed.some((f) => f.keep.kept);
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
          Files {files.length > 0 && <span className="code" style={{ fontSize: 13 }}>{inFolder ? placed.length : files.length}</span>}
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
      {canAdd && list?.keptYears && (
        <p className="small muted" style={{ margin: 0 }}>Files here are tax records. Axyon keeps each one for {yearsWord(list.keptYears)}, so check it is the right one first. You can take back what you add for 24 hours. After that, only the company’s owner can take out a file added by mistake.</p>
      )}
      <UploadList uploads={uploads} hideDone />
      {list && <FolderBar companyId={companyId} on={on} folders={folders} files={files} open={inFolder} onOpen={setFolder} canAdd={list.canAddFolder} onChange={onChange} onProblem={setProblem} />}

      {!list ? loadError ? null : (
        <p className="small muted" style={{ margin: 0 }}>Loading files…</p>
      ) : placed.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>
          {inFolder ? 'This folder is empty.' : files.length ? 'Every file is in a folder.' : 'No files yet.'}{canAdd ? ` Drop screenshots, documents or emails here to add them to ${inFolder ? 'this folder' : here}${direct || inFolder ? '' : `, or add them to a ${on.on === 'ticket' ? 'reply' : 'comment'} or note`}.` : ''}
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
                {anyKept && <SortTh k="kept" sort={sort} onSort={toggle}>Kept</SortTh>}
                <th aria-label="Details and remove" />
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
                      {f.versions > 1 && <button type="button" className="tag" style={{ border: 0, cursor: 'pointer', font: 'inherit', fontSize: 11.5 }} onClick={() => setDetails(f.id)}>{f.versions} versions</button>}
                    </td>
                    <td className="muted">{KIND_LABEL[f.kind]}</td>
                    <td className="num figure">{formatSize(f.size)}</td>
                    <td>{f.addedBy.name}</td>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>{formatWhen(f.addedAt)}</td>
                    {!direct && <td className="file-from">{href ? <Link href={href}>{fromText(f.from)}</Link> : fromText(f.from)}</td>}
                    {anyKept && <td><Kept file={f} /></td>}
                    <td className="num file-actions">
                      <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => setDetails(f.id)} aria-label={`Details of ${f.name}`} title="Details">
                        <Info size={15} aria-hidden />
                      </button>
                      {(f.canRemove || f.canTakeBack) && (
                        <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => (f.canRemove ? setRemoving(f) : setTakingBack(f))} aria-label={`${f.canRemove ? 'Remove' : 'Take back'} ${f.name}`} title={f.canRemove ? 'Remove' : 'Take back'}>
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
                <td colSpan={(direct ? 3 : 4) + (anyKept ? 1 : 0)} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <ErasedFiles companyId={companyId} files={list?.erased ?? []} onChange={onChange} />

      {viewing && <FileViewer companyId={companyId} files={viewing.files} index={viewing.index} onIndex={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />}
      {details && <FileDetails companyId={companyId} id={details} onClose={() => setDetails(null)} onChange={onChange} />}
      {takingBack && <TakeOut companyId={companyId} file={takingBack} how="take-back" onClose={() => setTakingBack(null)} onDone={onChange} />}
      {removing && (
        <ConfirmDialog
          title="Remove this file?"
          body={<>“{removing.name}”{removing.versions > 1 ? ` and its other ${removing.versions === 2 ? 'version' : `${removing.versions - 1} versions`}` : ''} will no longer show for anyone. Axyon keeps a record of who added it and who removed it.</>}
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

/** "Until 24 Dec 2033", with a lock: why there is no way to remove it. */
export function Kept({ file }: { file: Pick<Attachment, 'keep'> }) {
  const words = keepShort(file.keep);
  return words ? <span className="file-kept"><LockKeyhole size={13} aria-hidden /> {words}</span> : <span className="muted">–</span>;
}
