'use client';

import { useEffect, useRef, useState } from 'react';

/** Ask before something that can't be undone, saying exactly what it will do. */
export function ConfirmDialog({ title, body, confirm, onCancel, onConfirm, danger }: { title: string; body: React.ReactNode; confirm: string; onCancel: () => void; onConfirm: () => Promise<void>; danger?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog className="dialog" ref={ref} onClose={onCancel} aria-labelledby="cf-t">
      <div className="dialog-body">
        <h2 className="heading" id="cf-t">{title}</h2>
        <p style={{ fontSize: 14, color: 'var(--ink-soft)' }}>{body}</p>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy} onClick={async () => { setBusy(true); await onConfirm(); setBusy(false); }}>{busy ? 'Working…' : confirm}</button>
        </div>
      </div>
    </dialog>
  );
}
