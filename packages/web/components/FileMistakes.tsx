'use client';

import { useEffect, useRef, useState } from 'react';
import '@/app/documents.css';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { BACKUP_WORDS } from '@/lib/documents';
import { formatSize, formatWhen, type Attachment, type Erased } from '@/lib/attachments';

/**
 * Taking out a file that was added by mistake: back within 24 hours by whoever added it, or by the owner
 * at any time with a reason. The contents are deleted, so this says exactly what goes and what stays, and
 * that a tax record must not go this way.
 */
export function TakeOut({ companyId, file, how, onClose, onDone }: { companyId: string; file: Attachment; how: 'take-back' | 'mistake'; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [blankName, setBlankName] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const mistake = how === 'mistake';
  const tax = file.keep.kind === 'tax_record';

  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/attachments/${file.id}/${how}`, { method: 'POST', body: mistake ? { reason, blankName, confirmed } : {} });
      onClose();
      onDone();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The file couldn’t be taken out.');
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="to-t" onClose={(e) => { e.stopPropagation(); if (e.target === ref.current) onClose(); }}>
      <form className="dialog-body" onSubmit={(e) => void go(e)}>
        <h2 className="heading" id="to-t" style={{ overflowWrap: 'anywhere' }}>{mistake ? 'Take out this file?' : 'Take back this file?'}</h2>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>
          “{file.name}”{file.versions > 1 ? `, version ${file.version},` : ''} will be deleted, and can’t be brought back here. Its {mistake ? '' : 'name, '}size and fingerprint stay on record, with who added it, who took it out{mistake ? ', when and why' : ' and when'}. {BACKUP_WORDS}
        </p>
        {tax && <p className="note note-warning" style={{ margin: 0 }}><span><b>Tax records must be kept for at least five years.</b> Only go on if this file is not the record for this {file.from.type === 'bill' ? 'bill' : file.from.type === 'invoice' ? 'invoice' : 'transaction'}, and was added by mistake.</span></p>}
        {mistake && (
          <>
            <label className="field"><span className="label">Why it is taken out</span>
              <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Such as: someone’s ID card, added to the wrong invoice" />
              <span className="hint">This stays and can’t be changed, so leave out names and personal details.</span>
            </label>
            <label className="check"><input type="checkbox" checked={blankName} onChange={(e) => setBlankName(e.target.checked)} /><span>Remove the file’s name too, because the name itself is personal</span></label>
            <label className="check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /><span>This file was added by mistake. It is not a tax record, or any other record the company must keep.</span></label>
          </>
        )}
        <ErrorNote message={problem} />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-danger" disabled={busy || (mistake && (!reason.trim() || !confirmed))}>{busy ? 'Working…' : mistake ? 'Take out' : 'Take back'}</button>
        </div>
      </form>
    </dialog>
  );
}

/** What stays of files added by mistake: part of the record's history, and of a file's. */
export function ErasedFiles({ companyId, files, onChange }: { companyId: string; files: Erased[]; onChange: () => void }) {
  const { can } = useCompany();
  const [naming, setNaming] = useState<Erased | null>(null);
  // `roles:edit` is how the web knows the company's owner.
  const owner = can('roles:edit');
  if (!files.length) return null;
  return (
    <details className="erased">
      <summary className="small">{files.length === 1 ? '1 file added by mistake was taken out' : `${files.length} files added by mistake were taken out`}</summary>
      <ul className="detail-list">
        {files.map((f) => (
          <li key={f.id}>
            <span className="what">
              <b style={{ fontWeight: 500, unicodeBidi: 'isolate' }}>{f.name ?? 'Name removed'}</b>
              <span className="small muted">Version {f.version} · {formatSize(f.size)} · added by {f.addedBy}, {formatWhen(f.addedAt)}</span>
              <span className="small">{f.how === 'taken_back' ? `Taken back by ${f.removedBy}` : `Taken out by ${f.removedBy}: ${f.reason}`}</span>
              {f.nameRemoved && <span className="small">Name removed by {f.nameRemoved.by}, {formatWhen(f.nameRemoved.at)}: {f.nameRemoved.reason}</span>}
              {owner && f.name !== null && <button type="button" className="link-btn small" onClick={() => setNaming(f)}>Remove its name too</button>}
              <span className="code" style={{ overflowWrap: 'anywhere' }}>Fingerprint (SHA-256) {f.sha256}</span>
            </span>
            <span className="when">{formatWhen(f.removedAt)}</span>
          </li>
        ))}
      </ul>
      {naming && <RemoveName companyId={companyId} file={naming} onClose={() => setNaming(null)} onDone={onChange} />}
    </details>
  );
}

/** The owner has the name of a file already taken out removed, because the name itself is personal. */
function RemoveName({ companyId, file, onClose, onDone }: { companyId: string; file: Erased; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await api(`/v1/companies/${companyId}/attachments/${file.id}/remove-name`, { method: 'POST', body: { reason } });
      onClose();
      onDone();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The name couldn’t be removed.');
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="rn-t" onClose={(e) => { e.stopPropagation(); if (e.target === ref.current) onClose(); }}>
      <form className="dialog-body" onSubmit={(e) => void go(e)}>
        <h2 className="heading" id="rn-t">Remove this name?</h2>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>“{file.name}” will read “Name removed”. The rest of the record stays. {BACKUP_WORDS}</p>
        <label className="field"><span className="label">Why the name is removed</span>
          <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Such as: the name says who it is about" />
          <span className="hint">This stays and can’t be changed, so leave out names and personal details.</span>
        </label>
        <ErrorNote message={problem} />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-danger" disabled={busy || !reason.trim()}>{busy ? 'Working…' : 'Remove the name'}</button>
        </div>
      </form>
    </dialog>
  );
}
