'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { CONDITION, type Condition, CONDITIONS } from '@/lib/assets';
import { todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';

export type CustodyTarget =
  | { mode: 'assign'; assetId?: string; itemId?: string; name: string; condition: Condition }
  | { mode: 'return'; custodyId: string; name: string; holder: string; since: string; condition: Condition };

/**
 * Hand a piece of equipment to an employee, or take it back. Both record the date and the state it
 * was in; the history is kept. Only names are loaded here, never anyone's employee record.
 */
export function CustodyDialog({ companyId, target, onClose, onDone }: { companyId: string; target: CustodyTarget | null; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const assigning = target?.mode === 'assign';
  const { data: people } = useApi<{ id: string; name: string }[]>(assigning ? `/v1/companies/${companyId}/custody/people` : null);
  const [employeeId, setEmployeeId] = useState('');
  const [date, setDate] = useState(todayIso());
  const [condition, setCondition] = useState<Condition>('good');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (target && !d.open) {
      setEmployeeId('');
      setDate(todayIso());
      setCondition(target.condition);
      setNote('');
      setError(null);
      d.showModal();
    }
    if (!target && d.open) d.close();
  }, [target]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    if (target.mode === 'assign' && !employeeId) return setError('Choose who is taking it.');
    setBusy(true);
    setError(null);
    try {
      if (target.mode === 'assign') {
        await api(`/v1/companies/${companyId}/custody`, { method: 'POST', body: { assetId: target.assetId, itemId: target.itemId, employeeId, date, condition, note: note.trim() || undefined } });
      } else {
        await api(`/v1/companies/${companyId}/custody/${target.custodyId}/return`, { method: 'POST', body: { date, condition, note: note.trim() || undefined } });
      }
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} aria-labelledby="custody-title" onClose={onClose}>
      {target && (
        <form className="dialog-body" onSubmit={submit}>
          <div>
            <h2 className="heading" id="custody-title">{target.mode === 'assign' ? `Hand out ${target.name}` : `Take back ${target.name}`}</h2>
            <p className="small muted" style={{ marginTop: 4 }}>
              {target.mode === 'assign' ? 'They will see it on their own record. One person holds it at a time.' : `${target.holder} has held it since ${target.since}.`}
            </p>
          </div>
          <ErrorNote message={error} />
          {target.mode === 'assign' && (
            <label className="field">
              <span className="label">Who is taking it</span>
              <select className="select" required value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
                <option value="">{people ? 'Choose an employee' : 'Loading…'}</option>
                {people?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              {people && people.length === 0 && <span className="hint">Nobody is on the team yet. Add employees under People first.</span>}
            </label>
          )}
          <div className="grid-2">
            <label className="field">
              <span className="label">{target.mode === 'assign' ? 'Handed out on' : 'Returned on'}</span>
              <input className="input" type="date" required max={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="label">Condition</span>
              <select className="select" value={condition} onChange={(e) => setCondition(e.target.value as Condition)}>
                {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION[c].label}</option>)}
              </select>
            </label>
          </div>
          <label className="field">
            <span className="label">Note (optional)</span>
            <input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder={target.mode === 'assign' ? 'With charger and bag' : 'Screen scratched'} />
          </label>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : target.mode === 'assign' ? 'Hand out' : 'Take back'}</button>
          </div>
        </form>
      )}
    </dialog>
  );
}
