'use client';

import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import '@/app/rules.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { RulesNote } from '@/components/RuleForm';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { ago } from '@/lib/notices';
import { type Rule, type RuleList, sentence, STATUS_CHIP, stoppedWords } from '@/lib/rules';
import { useApi } from '@/lib/useApi';

/**
 * Settings › Rules: "when this happens, tell these people". Each rule is one sentence, with whose it is,
 * whether it is on and how it last went. A rule runs as the person who wrote it (services/rules.ts).
 */
export default function RulesPage() {
  const { companyId } = useCompany();
  const path = `/v1/companies/${companyId}/rules`;
  const { data, error, reload, setData } = useApi<RuleList>(path);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <main className="page page-narrow"><h1 className="title">Rules</h1><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;

  async function turn(r: Rule, on: boolean) {
    setBusy(r.id);
    setProblem(null);
    try {
      await api(`${path}/${r.id}/${on ? 'on' : 'off'}`, { method: 'POST', body: {} });
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setBusy(null);
    }
  }
  async function pause(all: boolean) {
    setProblem(null);
    try {
      setData(await api<RuleList>(`${path}/${all ? 'pause' : 'resume'}`, { method: 'POST', body: {} }));
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setAsking(false);
    }
  }
  const now = Date.now();

  return (
    <main className="page page-narrow">
      <header>
        <div className="eyebrow">Settings · Company</div>
        <div className="row-between" style={{ marginTop: 8, flexWrap: 'wrap' }}>
          <h1 className="title">Rules</h1>
          <div className="row" style={{ gap: 8 }}>
            {data.canPause && (data.paused ? <button className="btn" onClick={() => pause(false)}>Run rules again</button> : data.rules.length > 0 && <button className="btn" onClick={() => setAsking(true)}>Pause every rule</button>)}
            {data.canMake && <Link className="btn btn-primary" href={`/c/${companyId}/settings/rules/new`}><Plus size={16} aria-hidden /> New rule</Link>}
          </div>
        </div>
        <p className="lead" style={{ marginTop: 8 }}>Be told when something happens, without looking for it. A rule can only tell colleagues, and only what they may see.</p>
      </header>
      <RulesNote running={data.running} paused={data.paused} />
      <ErrorNote message={problem} />
      {data.rules.length === 0 ? (
        <section className="card stack" style={{ gap: 6 }}>
          <h2 className="heading" style={{ fontSize: 15 }}>No rules yet</h2>
          <p className="small muted" style={{ margin: 0 }}>{data.canMake ? 'For example: when an invoice is 7 days late, tell everyone with the role Accountant.' : data.everyones ? 'Rules appear here once someone makes one.' : 'Rules you make appear here.'}</p>
        </section>
      ) : (
        <section className="card" style={{ padding: 0 }} aria-label="Rules">
          <ul className="rule-list">
            {data.rules.map((r) => (
              <li key={r.id}>
                <div style={{ minWidth: 0 }}>
                  <div className="rule-name"><Link href={`/c/${companyId}/settings/rules/${r.id}`}>{r.name}</Link><Chip {...STATUS_CHIP[r.status]} /></div>
                  <p className="rule-says">{sentence(r)}</p>
                  {r.status === 'stopped' && <p className="rule-meta is-stopped">{stoppedWords(r.stoppedReason)}</p>}
                  <p className="rule-meta">{[r.mine ? 'Yours' : r.author.name, r.lastRun ? `last ran ${ago(r.lastRun.at, now)}` : 'hasn’t run yet', r.outsider ? 'can be set off from outside your company' : null].filter(Boolean).join(' · ')}</p>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {r.status === 'on' ? r.canSwitchOff && <button className="btn btn-sm" disabled={busy === r.id} onClick={() => turn(r, false)} aria-label={`Switch off ${r.name}`}>Switch off</button>
                    : r.canSwitchOn && !data.paused && <button className="btn btn-sm" disabled={busy === r.id} onClick={() => turn(r, true)} aria-label={`Switch on ${r.name}`}>Switch on</button>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {asking && (
        <ConfirmDialog title="Pause every rule?" confirm="Pause every rule" onCancel={() => setAsking(false)} onConfirm={() => pause(true)}
          body="Everyone’s rules stop telling people at once. What happens while they are paused isn’t told later. You can run them again from here." />
      )}
    </main>
  );
}
