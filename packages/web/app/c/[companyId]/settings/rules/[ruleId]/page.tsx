'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/rules.css';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { Chip } from '@/components/ProjectTabs';
import { RuleForm, RulesNote } from '@/components/RuleForm';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { conditionWords, draftOf, recordPath, type RuleChoices, type RuleDetail, type RuleRun, runWords, STATUS_CHIP, stoppedWords, tellWords, triggerWhen } from '@/lib/rules';
import { useApi } from '@/lib/useApi';

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One rule: when, if, then; whose it is; and its last fifty runs. Someone who may not see it gets "not found" from the API. */
export default function RulePage() {
  const { companyId, ruleId } = useParams<{ companyId: string; ruleId: string }>();
  const path = `/v1/companies/${companyId}/rules/${ruleId}`;
  const { data: r, error, setData } = useApi<RuleDetail>(path);
  const { data: log, reload: reloadLog } = useApi<{ runs: RuleRun[] }>(`${path}/runs`);
  const [changing, setChanging] = useState(false);
  const { data: choices, error: choicesError } = useApi<RuleChoices>(changing ? `/v1/companies/${companyId}/rules/choices` : null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const back = <BackLink fallback={{ href: `/c/${companyId}/settings/rules`, label: 'Rules' }} />;

  if (error) return <main className="page page-narrow"><div className="stack" style={{ gap: 4 }}>{back}<h1 className="title">Rule</h1></div><ErrorNote message={error} /></main>;
  if (!r) return <PageSkeleton narrow />;

  async function turn(on: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<RuleDetail>(`${path}/${on ? 'on' : 'off'}`, { method: 'POST', body: {} }));
      reloadLog();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be done.');
    } finally {
      setBusy(false);
    }
  }
  if (changing) {
    return (
      <main className="page page-narrow">
        <div className="stack" style={{ gap: 4 }}>{back}<h1 className="title">Change “{r.name}”</h1></div>
        {r.mine ? <p className="lead">Saving switches it off, so you can read it through before it runs again.</p>
          : <p className="note note-warning" role="status" style={{ margin: 0 }}><span>Saving makes this your rule. It will run as you, not as {r.author.name}, and is switched off until you switch it on.</span></p>}
        <ErrorNote message={choicesError} />
        {choices && (
          <RuleForm choices={choices} initial={draftOf(r)} submit="Save rule" onCancel={() => setChanging(false)}
            onSave={async (body) => { setData(await api<RuleDetail>(path, { method: 'PUT', body: { ...body, version: r.version } })); setChanging(false); }} />
        )}
      </main>
    );
  }

  return (
    <main className="page page-narrow">
      <header className="stack" style={{ gap: 4 }}>
        {back}
        <div className="row-between" style={{ flexWrap: 'wrap' }}>
          <div className="row" style={{ flexWrap: 'wrap', minWidth: 0 }}><h1 className="title" style={{ overflowWrap: 'anywhere' }}>{r.name}</h1><Chip {...STATUS_CHIP[r.status]} /></div>
          <div className="row" style={{ gap: 8 }}>
            {r.canChange && <button className="btn" onClick={() => setChanging(true)}>Change</button>}
            {r.status === 'on' ? r.canSwitchOff && <button className="btn" disabled={busy} onClick={() => turn(false)}>Switch off</button>
              : r.canSwitchOn && !r.paused && <button className="btn btn-primary" disabled={busy} onClick={() => turn(true)}>Switch on</button>}
          </div>
        </div>
      </header>
      <RulesNote running={r.running} paused={r.paused} />
      <ErrorNote message={problem} />
      {r.status === 'stopped' && <p className="note note-critical" role="status" style={{ margin: 0 }}><span>Axyon stopped this rule. {stoppedWords(r.stoppedReason)}</span></p>}

      <section className="card stack" aria-label="What it does">
        <dl className="rule-parts">
          <div><dt>When</dt><dd>{capital(triggerWhen(r.trigger, r.days))}</dd></div>
          <div>
            <dt>If</dt>
            <dd>
              {r.conditions.length === 0 ? 'Every time' : (
                <ul>
                  {r.conditions.length > 1 && <li className="small muted">{r.match === 'all' ? 'All of these are true' : 'Any of these is true'}</li>}
                  {r.conditions.map((c, i) => <li key={i}>{capital(conditionWords(c))}</li>)}
                </ul>
              )}
            </dd>
          </div>
          <div><dt>Then</dt><dd>Tell {tellWords(r.tell)}</dd></div>
        </dl>
        <p className="small muted" style={{ margin: 0 }}>
          Runs as {r.mine ? 'you' : r.author.name}. It can only tell colleagues, and only what they may see.
          {r.outsider && ' Someone outside your company can set it off.'}
          {!r.mine && r.status !== 'on' && ' Only they can switch it on.'}
        </p>
      </section>

      <section className="card stack" style={{ gap: 8 }} aria-labelledby="runs-h">
        <h2 className="heading" id="runs-h" style={{ fontSize: 15 }}>Last runs</h2>
        {log?.runs.length === 0 && <p className="small muted" style={{ margin: 0 }}>It hasn’t run yet.</p>}
        {log && log.runs.length > 0 && (
          <ul className="rule-runs">
            {log.runs.map((x) => {
              const to = x.about && x.about.label ? recordPath(x.about.type, x.about.id) : null;
              return (
                <li key={x.id}>
                  <time dateTime={x.at}>{when(x.at)}</time>
                  <div className="rule-end">{to ? <Link href={`/c/${companyId}${to}`}>{x.about!.label}</Link> : 'A record you can’t open'}<div className="small muted">{runWords(x)}</div></div>
                </li>
              );
            })}
          </ul>
        )}
        {log && log.runs.length >= 50 && <p className="small muted" style={{ margin: 0 }}>The newest 50.</p>}
      </section>
    </main>
  );
}
