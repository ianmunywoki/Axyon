'use client';

import { LockKeyhole, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import '@/app/documents.css';
import { AttachButton } from '@/components/Attachments';
import { ErrorNote } from '@/components/ErrorNote';
import { ErasedFiles, TakeOut } from '@/components/FileMistakes';
import { FileViewer } from '@/components/FileViewer';
import { useCompany } from '@/components/Shell';
import { api } from '@/lib/api';
import { fileUrl, formatSize, formatWhen, KIND_LABEL, prepareFile, problemText, uploadFile, viewable, type Attachment, type KeepKind } from '@/lib/attachments';
import { folderPath, KEEP_CHOICE, keepSentence, type FileDetails as Details } from '@/lib/documents';
import { formatDate, todayIso } from '@/lib/money';
import { NOT_REVIEWED } from '@/lib/templates';
import { useApi } from '@/lib/useApi';

/**
 * One file: its versions, with a button for a new one; the folder it is in; how long it is kept; and, for
 * whoever edits its record, who opened it. Each part shows only what this person may do.
 */
export function FileDetails({ companyId, id, onClose, onChange }: { companyId: string; id: string; onClose: () => void; onChange: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const base = `/v1/companies/${companyId}/attachments/${id}`;
  const { data, error, reload } = useApi<Details>(base);
  const [problem, setProblem] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [viewing, setViewing] = useState<Attachment | null>(null);
  const [out, setOut] = useState<{ file: Attachment; how: 'take-back' | 'mistake' } | null>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const file = data?.file;

  async function act(work: () => Promise<unknown>) {
    setProblem(null);
    try {
      await work();
      reload();
      onChange();
      return true;
    } catch (err) {
      setProblem(problemText(err));
      return false;
    }
  }
  async function addVersion(files: File[]) {
    if (!file || !files[0]) return;
    setProgress(0);
    await act(async () => {
      const ready = await prepareFile(files[0]!);
      await uploadFile(companyId, { on: file.from.type as 'client', id: file.from.id ?? '', versionOf: file.id }, ready, setProgress).done;
    });
    setProgress(null);
  }

  return (
    <dialog ref={ref} className="dialog dialog-wide" aria-labelledby="fd-t" onClose={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="dialog-body file-details">
        <div className="row-between" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <h2 className="heading" id="fd-t">{file?.name ?? 'File'}</h2>
            {file && <p className="small muted" style={{ margin: '4px 0 0' }}>{KIND_LABEL[file.kind]} · {formatSize(file.size)} · added by {file.addedBy.name}, {formatWhen(file.addedAt)}</p>}
          </div>
          <button type="button" className="btn btn-sm btn-icon" onClick={() => ref.current?.close()} aria-label="Close"><X size={16} aria-hidden /></button>
        </div>
        <ErrorNote message={problem ?? error} />
        {!data && !error && <p className="small muted" style={{ margin: 0 }}>Loading…</p>}
        {data && file && (
          <>
            {(file.direct || data.versions.length > 1) && (
              <section aria-labelledby="fd-v">
                <div className="row-between">
                  <h3 id="fd-v">{data.versions.length === 1 ? 'Versions' : `${data.versions.length} versions`}</h3>
                  {data.canVersion && <AttachButton label={progress === null ? 'Add a new version' : `Adding… ${Math.round(progress * 100)}%`} disabled={progress !== null} onFiles={(f) => void addVersion(f)} />}
                </div>
                <ul className="detail-list">
                  {data.versions.map((v, i) => (
                    <li key={v.id}>
                      <span className="what">
                        {viewable(v) ? <button type="button" className="link-btn" onClick={() => setViewing(v)}>{v.name}</button> : <a href={fileUrl(companyId, v.id)} download={v.name}>{v.name}</a>}
                        <span className="small muted">Version {v.version}{i === 0 && data.versions.length > 1 ? ', the one shown' : ''} · {formatSize(v.size)} · {v.addedBy.name}</span>
                      </span>
                      <span className="when">{formatWhen(v.addedAt)}</span>
                    </li>
                  ))}
                </ul>
                {data.canVersion && data.versions.length === 1 && <p className="small muted" style={{ margin: 0 }}>A new version takes this one’s place in the list. This one stays here.</p>}
              </section>
            )}

            {file.canMove && data.folders.length > 0 && (
              <section aria-labelledby="fd-f">
                <h3 id="fd-f">Folder</h3>
                <select className="select" aria-labelledby="fd-f" value={file.folderId ?? ''} onChange={(e) => void act(() => api(`${base}/folder`, { method: 'PUT', body: { folderId: e.target.value || null } }))}>
                  <option value="">Not in a folder</option>
                  {data.folders.map((f) => ({ id: f.id, path: folderPath(data.folders, f.id) })).sort((a, b) => a.path.localeCompare(b.path)).map((f) => <option key={f.id} value={f.id}>{f.path}</option>)}
                </select>
              </section>
            )}

            {data.madeFrom && (
              <section aria-labelledby="fd-from">
                <h3 id="fd-from">Made from a template</h3>
                <p className="small" style={{ margin: 0 }}>{data.madeFrom.addedBy ? `This is a later version, added by ${data.madeFrom.addedBy}. Axyon did not make it and does not know what it says. The first version was made from ${data.madeFrom.template.name}, version ${data.madeFrom.template.version}${data.madeFrom.firstUnreviewed ? ', which no advocate had read' : ''}.` : `${data.madeFrom.template.name}, version ${data.madeFrom.template.version}.`} Only people who may see every record it was filled from can open it.</p>
                {data.madeFrom.unreviewed && <span className="tag tag-warning" style={{ justifySelf: 'start' }}>{NOT_REVIEWED}</span>}
              </section>
            )}

            <Keeping file={file} pastEnds={data.pastEnds} canKeep={data.canKeep} act={act} base={base} />

            <TakeOutChoice versions={data.versions} onChoose={(f, how) => setOut({ file: f, how })} />
            <ErasedFiles companyId={companyId} files={data.erased} onChange={() => { reload(); onChange(); }} />

            {data.opens && (
              <section aria-labelledby="fd-o">
                <h3 id="fd-o">Opened by</h3>
                {data.opens.length === 0 ? <p className="small muted" style={{ margin: 0 }}>{file.kind === 'image' ? 'Nobody has downloaded it yet. Looking at a picture isn’t counted.' : 'Nobody has opened it yet.'}</p> : (
                  <ul className="detail-list">
                    {data.opens.map((o) => (
                      <li key={o.id}>
                        <span className="what"><b style={{ fontWeight: 500 }}>{o.name}</b><span className="small muted">{o.days === 1 ? 'On one day' : `On ${o.days} days`}{data.versions.length > 1 ? `, last version ${o.version}` : ''}</span></span>
                        <span className="when">{formatWhen(o.lastAt)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </div>
      {out && <TakeOut companyId={companyId} file={out.file} how={out.how} onClose={() => setOut(null)} onDone={() => {
        onChange();
        // The last version gone: there is no file to show any more.
        if (data?.versions.length === 1) ref.current?.close(); else if (out.file.id === id) { onClose(); } else reload();
      }} />}
      {viewing && <FileViewer companyId={companyId} files={[viewing]} index={0} onIndex={() => undefined} onClose={() => { setViewing(null); reload(); }} />}
    </dialog>
  );
}

/** Taking out a version added by mistake: back within 24 hours, or by the owner at any time. */
function TakeOutChoice({ versions, onChoose }: { versions: Attachment[]; onChoose: (f: Attachment, how: 'take-back' | 'mistake') => void }) {
  const can = versions.filter((v) => v.canTakeBack || v.canErase);
  if (!can.length) return null;
  const owner = can.some((v) => v.canErase);
  return (
    <section aria-labelledby="fd-m">
      <h3 id="fd-m">Added by mistake?</h3>
      <p className="small muted" style={{ margin: 0 }}>{owner ? 'Take out a file that should not be here, such as someone’s personal papers. Its contents are deleted, and a record of it stays.' : 'You can take back what you added for 24 hours. Its contents are deleted, and a record of it stays.'}</p>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {can.map((v) => {
          const which = versions.length > 1 ? ` version ${v.version}` : '';
          return (
            <span key={v.id} className="row" style={{ gap: 8 }}>
              {v.canTakeBack && <button type="button" className="btn btn-sm" onClick={() => onChoose(v, 'take-back')}>Take back{which}</button>}
              {v.canErase && <button type="button" className="btn btn-sm" onClick={() => onChoose(v, 'mistake')}>Take out{which}…</button>}
            </span>
          );
        })}
      </div>
    </section>
  );
}

/** How long the file is kept, for everyone; and for documents:admin, what kind of file it is, and holds. */
function Keeping({ file, pastEnds, canKeep, act, base }: { file: Attachment; pastEnds: Details['pastEnds']; canKeep: boolean; act: (work: () => Promise<unknown>) => Promise<boolean>; base: string }) {
  const taxed = file.from.type === 'invoice' || file.from.type === 'bill';
  const [form, setForm] = useState<'kind' | 'hold' | null>(null);
  const [kind, setKind] = useState<KeepKind>(file.keep.kind);
  const [endsOn, setEndsOn] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const byEnd = kind === 'contract' || kind === 'hr';
  const { can } = useCompany();
  // A day already past can let the file go: the owner alone (`roles:edit`), and it stays on record.
  const past = byEnd && endsOn !== '' && endsOn < todayIso();
  const owner = can('roles:edit');
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const ok = await act(() => (form === 'hold'
      ? api(`${base}/hold`, { method: 'PUT', body: { on: !file.keep.hold, reason } })
      : api(`${base}/keeping`, { method: 'PUT', body: { kind, ...(byEnd && endsOn ? { endsOn } : {}), ...(past ? { reason } : {}) } })));
    setBusy(false);
    if (ok) { setForm(null); setReason(''); setEndsOn(''); }
  };
  return (
    <section aria-labelledby="fd-k">
      <h3 id="fd-k">How long it is kept</h3>
      <p className="small" style={{ margin: 0, display: 'flex', gap: 8 }}>
        {file.keep.kept && <LockKeyhole size={15} aria-hidden style={{ flex: 'none', marginTop: 2 }} />}<span>{keepSentence(file.keep)}</span>
      </p>
      {pastEnds.map((e) => <p key={e.at} className="small muted" style={{ margin: 0, overflowWrap: 'anywhere' }}>{e.by} said on {formatWhen(e.at)} that it ended on {formatDate(e.endsOn)}: {e.reason}</p>)}
      {canKeep && !form && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {!taxed && <button type="button" className="btn btn-sm" onClick={() => { setKind(file.keep.kind); setReason(''); setForm('kind'); }}>{file.keep.kind === 'contract' || file.keep.kind === 'hr' ? 'Say when it ends' : 'Say what it is'}</button>}
          <button type="button" className="btn btn-sm" onClick={() => { setReason(''); setForm('hold'); }}>{file.keep.hold ? 'Lift the hold' : 'Put on hold'}</button>
        </div>
      )}
      {form && (
        <form className="stack" style={{ gap: 10 }} onSubmit={(e) => void save(e)}>
          {form === 'kind' ? (
            <>
              <div className="detail-row">
                <label className="field"><span className="label">What it is</span>
                  <select className="select" value={kind} onChange={(e) => setKind(e.target.value as KeepKind)}>
                    {(Object.keys(KEEP_CHOICE) as KeepKind[]).map((k) => <option key={k} value={k}>{KEEP_CHOICE[k]}</option>)}
                  </select>
                </label>
                {byEnd && <label className="field"><span className="label">{kind === 'hr' ? 'The day they leave' : 'The day it ends'}</span><input className="input" type="date" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} /></label>}
              </div>
              <p className="small muted" style={{ margin: 0 }}>{byEnd ? 'Leave the date empty if you don’t know it yet: the file is kept until you do. ' : ''}A date can be made later afterwards, never earlier.</p>
              {past && (owner ? (
                <label className="field"><span className="label">Why it ended then</span>
                  <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Such as: the contract’s own end date" />
                  <span className="hint">That day has passed, so this can let the file go. Who said so and why stays on record.</span>
                </label>
              ) : <p className="note note-info" style={{ margin: 0 }}>Only the company owner can say that it ended before today, because that can let the file go.</p>)}
            </>
          ) : (
            <label className="field"><span className="label">{file.keep.hold ? 'Why the hold can be lifted' : 'Why it must stay'}</span>
              <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={file.keep.hold ? 'Such as: the dispute is settled' : 'Such as: a dispute, or an audit'} />
              <span className="hint">Kept in the record of who did what.</span>
            </label>
          )}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-sm btn-primary" disabled={busy || (form === 'hold' && !reason.trim()) || (form === 'kind' && past && (!owner || !reason.trim()))}>{form === 'kind' ? 'Save' : file.keep.hold ? 'Lift the hold' : 'Put on hold'}</button>
            <button type="button" className="btn btn-sm" onClick={() => setForm(null)}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}
