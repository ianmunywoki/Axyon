'use client';

import { ChevronRight, Folder, FolderPlus, PenLine, X } from 'lucide-react';
import { useState } from 'react';
import '@/app/documents.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { api, ApiError } from '@/lib/api';
import type { Attachment, FileFolder, ParentType } from '@/lib/attachments';

/**
 * The folders of one record, or of the library: open one, go back up, make one here, and rename or
 * remove (when empty) the one that is open.
 */
export function FolderBar({ companyId, on, folders, files, open, onOpen, canAdd, onChange, onProblem }: {
  companyId: string;
  on: { on: ParentType; id: string };
  folders: FileFolder[];
  files: Attachment[];
  open: string | null;
  onOpen: (id: string | null) => void;
  canAdd: boolean;
  onChange: () => void;
  onProblem: (message: string | null) => void;
}) {
  const [naming, setNaming] = useState<'new' | 'rename' | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const here = folders.find((f) => f.id === open) ?? null;
  const trail: FileFolder[] = [];
  for (let at: FileFolder | undefined = here ?? undefined; at && trail.length < 6; at = folders.find((f) => f.id === at!.parentId)) trail.unshift(at);
  const inside = folders.filter((f) => f.parentId === open);
  // What is in a folder and in the folders under it.
  const count = (id: string): number => files.filter((f) => f.folderId === id).length + folders.filter((f) => f.parentId === id).reduce((n, f) => n + count(f.id), 0);
  const base = `/v1/companies/${companyId}/file-folders`;
  if (!folders.length && !canAdd) return null;

  async function run(work: () => Promise<unknown>, failed: string) {
    setBusy(true);
    onProblem(null);
    try {
      await work();
      setNaming(null);
      onChange();
      return true;
    } catch (err) {
      onProblem(err instanceof ApiError ? err.message : failed);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (naming === 'rename' && here) void run(() => api(`${base}/${here.id}`, { method: 'PUT', body: { name } }), 'The folder couldn’t be renamed.');
    else void run(() => api(base, { method: 'POST', body: { on: on.on, id: on.id || undefined, name, parentId: open ?? undefined } }), 'The folder couldn’t be made.');
  };

  return (
    <div className="folder-bar">
      {here && (
        <nav className="folder-trail" aria-label="Folders">
          <button type="button" className="link-btn" onClick={() => onOpen(null)}>All files</button>
          {trail.map((f) => (
            <span key={f.id} className="folder-trail">
              <ChevronRight size={14} aria-hidden className="muted" />
              {f.id === open ? <b aria-current="page">{f.name}</b> : <button type="button" className="link-btn" onClick={() => onOpen(f.id)}>{f.name}</button>}
            </span>
          ))}
          {here.canEdit && naming !== 'rename' && (
            <>
              <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => { setName(here.name); setNaming('rename'); }} aria-label={`Rename ${here.name}`} title="Rename"><PenLine size={14} aria-hidden /></button>
              {count(here.id) === 0 && inside.length === 0 && <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => setRemoving(true)} aria-label={`Remove ${here.name}`} title="Remove this empty folder"><X size={14} aria-hidden /></button>}
            </>
          )}
        </nav>
      )}
      {(inside.length > 0 || (canAdd && !naming)) && (
        <ul className="folder-list" aria-label={here ? `Folders in ${here.name}` : 'Folders'}>
          {inside.map((f) => (
            <li key={f.id}>
              <button type="button" className="folder-tile" onClick={() => onOpen(f.id)}>
                <Folder size={16} aria-hidden /> <span className="folder-tile-name">{f.name}</span> <span className="code" aria-label={`${count(f.id)} files`}>{count(f.id)}</span>
              </button>
            </li>
          ))}
          {/* Five deep at most. */}
          {canAdd && !naming && trail.length < 5 && (
            <li><button type="button" className="btn btn-sm btn-ghost" style={{ minHeight: 40 }} onClick={() => { setName(''); setNaming('new'); }}><FolderPlus size={15} aria-hidden /> New folder</button></li>
          )}
        </ul>
      )}
      {naming && (
        <form className="folder-form" onSubmit={save}>
          <input className="input" autoFocus maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Folder name" aria-label={naming === 'rename' ? 'New name for this folder' : 'Name of the new folder'} />
          <button className="btn btn-sm btn-primary" disabled={busy || !name.trim()}>{naming === 'rename' ? 'Rename' : 'Make folder'}</button>
          <button type="button" className="btn btn-sm" onClick={() => setNaming(null)}>Cancel</button>
        </form>
      )}
      {removing && here && (
        <ConfirmDialog title="Remove this folder?" body={<>“{here.name}” is empty. It will no longer show.</>} confirm="Remove folder" onCancel={() => setRemoving(false)}
          onConfirm={async () => {
            const up = here.parentId;
            if (await run(() => api(`${base}/${here.id}/archive`, { method: 'POST' }), 'The folder couldn’t be removed.')) onOpen(up);
            setRemoving(false);
          }} />
      )}
    </div>
  );
}
