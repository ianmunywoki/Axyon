'use client';

import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { ApiError } from '@/lib/api';
import { agentBody, areaDetail, areaPick } from '@/lib/agents';

/** An AI agent's name, what it may read, and how much in a day. The same form makes one and changes one. */
export function AgentForm({ areas, initial, submit, onSave, onCancel }: {
  areas: string[]; initial?: { name: string; sees: string[]; rowsPerDay: number }; submit: string; onSave: (body: Record<string, unknown>) => Promise<void>; onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [sees, setSees] = useState<string[]>(initial?.sees ?? []);
  const [rows, setRows] = useState(String(initial?.rowsPerDay ?? 2000));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const r = agentBody({ name, sees, rows });
    if ('problem' in r) return setProblem(r.problem);
    setBusy(true);
    setProblem(null);
    try {
      await onSave(r.body);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be saved.');
      setBusy(false);
    }
  }
  return (
    <form className="card agent-form" onSubmit={save} noValidate>
      <div className="field">
        <label className="label" htmlFor="agent-name">Name</label>
        <input id="agent-name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Collections" autoComplete="off" />
        <span className="small muted">What it is for. Nobody’s name: wherever it shows, “AI agent” stands beside it.</span>
      </div>
      <fieldset>
        <legend>What may it read?</legend>
        {areas.map((a) => (
          <label key={a} className="agent-area">
            <input type="checkbox" checked={sees.includes(a)} onChange={(e) => setSees(e.target.checked ? [...sees, a] : sees.filter((x) => x !== a))} />
            <span>{areaPick(a)}</span>
            <small>{areaDetail(a)}</small>
          </label>
        ))}
      </fieldset>
      <div className="field" style={{ maxWidth: 260 }}>
        <label className="label" htmlFor="agent-rows">Records it may read in a day</label>
        <input id="agent-rows" className="input" inputMode="numeric" value={rows} onChange={(e) => setRows(e.target.value)} />
        <span className="small muted">From 100 to 20,000. Fewer means less to lose if a token is stolen.</span>
      </div>
      <p className="note note-info" style={{ margin: 0 }}>
        <span>An agent can read what you tick, and nothing else. It can’t record, change, approve, pay or send. What it reads goes to whatever AI it runs on, outside Axyon.</span>
      </p>
      <ErrorNote message={problem} />
      <div className="row" style={{ gap: 8 }}>
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : submit}</button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

/** Why nothing reads anything just now, if so. */
export function AgentsNote({ running, allStopped }: { running: boolean; allStopped: boolean }) {
  if (running && !allStopped) return null;
  return (
    <p className={`note ${allStopped ? 'note-warning' : 'note-info'}`} role="status" style={{ margin: 0 }}>
      <span>{allStopped ? 'Every agent is stopped. None can read anything, and their tokens are gone.' : 'AI agents are switched off on this server. You can set them up; they can’t read anything until it is switched on.'}</span>
    </p>
  );
}
