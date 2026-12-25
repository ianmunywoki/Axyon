'use client';

import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { type AgentDetail, areaPick, byState, seesWords } from '@/lib/agents';
import { api, ApiError } from '@/lib/api';
import { ago } from '@/lib/notices';

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });
const STATE = { live: { label: 'Works', tone: 'success' }, ended: { label: 'Ended', tone: 'neutral' }, revoked: { label: 'Revoked', tone: 'neutral' } } as const;

/**
 * An agent's tokens. A new one is shown once, here, and kept nowhere: not in the address, not in the browser's
 * storage. Closing the box, or leaving the page, is the last of it.
 */
export function AgentTokens({ agent, path, onChange }: { agent: AgentDetail; path: string; onChange: (a: AgentDetail) => void }) {
  const [making, setMaking] = useState(false);
  const [name, setName] = useState('');
  const [sees, setSees] = useState<string[]>(agent.sees);
  const [days, setDays] = useState(String(agent.tokenDays.usual));
  const [code, setCode] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const live = agent.tokens.filter((t) => t.state === 'live').length;

  function close() {
    setMaking(false);
    setFresh(null);
    setCopied(false);
    setCode('');
    setName('');
    setProblem(null);
  }
  async function make(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setProblem('Say where this token will be used.');
    if (!sees.length) return setProblem('Choose what it opens.');
    setBusy(true);
    setProblem(null);
    try {
      const r = await api<{ token: string; agent: AgentDetail }>(`${path}/tokens`, { method: 'POST', body: { name: name.trim(), sees, days: Number(days), code } });
      setFresh(r.token);
      onChange(r.agent);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setCode('');
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    setBusy(true);
    setProblem(null);
    try {
      onChange(await api<AgentDetail>(`${path}/tokens/${id}/revoke`, { method: 'POST', body: {} }));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setBusy(false);
    }
  }
  const mayMake = agent.canOwn && agent.running && !agent.allStopped && agent.status !== 'stopped' && live < agent.tokensMost;

  return (
    <section className="card stack" style={{ gap: 12 }} aria-labelledby="tokens-h">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <h2 className="heading" id="tokens-h" style={{ fontSize: 15 }}>Tokens</h2>
        {mayMake && !making && !fresh && <button className="btn btn-sm" onClick={() => { setSees(agent.sees); setMaking(true); }}>New token</button>}
      </div>
      <p className="small muted" style={{ margin: 0 }}>A token is how the agent signs in. Anyone who has it can read what it opens, so keep it as you would a password.</p>

      {fresh && (
        <div className="soft-box stack" style={{ gap: 12, padding: 16 }} role="status">
          <strong>This is the only time you’ll see it</strong>
          <div className="agent-token">
            <code>{fresh}</code>
            <button className="btn btn-sm" onClick={async () => { try { await navigator.clipboard.writeText(fresh); setCopied(true); } catch { setProblem('Copying didn’t work. Select it and copy it by hand.'); } }}>
              {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />} {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="small muted" style={{ margin: 0 }}>Put it where the agent runs. If you lose it, revoke it and make another.</p>
          <ErrorNote message={problem} />
          <button className="btn btn-sm btn-primary" style={{ justifySelf: 'start' }} onClick={close}>I have it</button>
        </div>
      )}

      {making && !fresh && (
        <form className="soft-box agent-form" style={{ padding: 16, gap: 14 }} onSubmit={make} noValidate>
          <div className="field">
            <label className="label" htmlFor="token-name">Where will it be used?</label>
            <input id="token-name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Office computer" autoComplete="off" autoFocus />
          </div>
          <fieldset>
            <legend style={{ fontSize: 14 }}>What does it open?</legend>
            <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
              {agent.sees.map((a) => (
                <label key={a} className="row" style={{ gap: 6, fontSize: 14 }}>
                  <input type="checkbox" checked={sees.includes(a)} onChange={(e) => setSees(e.target.checked ? [...sees, a] : sees.filter((x) => x !== a))} /> {areaPick(a)}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="field" style={{ maxWidth: 200 }}>
            <label className="label" htmlFor="token-days">Days it lasts</label>
            <input id="token-days" className="input" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, '').slice(0, 2))} />
            <span className="small muted">{agent.tokenDays.most} at most.</span>
          </div>
          <div className="field" style={{ maxWidth: 240 }}>
            <label className="label" htmlFor="token-code">Your authenticator code</label>
            <input id="token-code" className="input code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} aria-invalid={Boolean(problem)} />
            <span className="small muted">The 6 digits your phone shows now. A recovery code doesn’t work here.</span>
          </div>
          <ErrorNote message={problem} />
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || code.length !== 6}>{busy ? 'Making…' : 'Make token'}</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={close} disabled={busy}>Cancel</button>
          </div>
        </form>
      )}
      {!making && !fresh && <ErrorNote message={problem} />}

      {agent.tokens.length === 0 ? <p className="small muted" style={{ margin: 0 }}>None yet. The agent can’t read anything without one.</p> : (
        <ul className="agent-list" style={{ padding: 0 }}>
          {byState(agent.tokens).map((t) => (
            <li key={t.id} style={{ padding: '12px 0' }}>
              <div style={{ minWidth: 0 }}>
                <div className="agent-name" style={{ fontSize: 14 }}>{t.name}<Chip {...STATE[t.state]} /></div>
                <p className="agent-meta">
                  {[`${t.prefix}…`, `opens ${seesWords(t.sees)}`, t.state === 'live' ? `ends ${day(t.endsAt)}` : t.state === 'revoked' ? `revoked ${day(t.revokedAt!)}` : `ended ${day(t.endsAt)}`,
                    t.lastUsedAt ? `last used ${ago(t.lastUsedAt, Date.now())}${t.lastAddress ? ` from ${t.lastAddress}` : ''}` : 'never used'].join(' · ')}
                </p>
              </div>
              {t.state === 'live' && agent.canRun && <button className="btn btn-sm" disabled={busy} onClick={() => revoke(t.id)} aria-label={`Revoke ${t.name}`}>Revoke</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
