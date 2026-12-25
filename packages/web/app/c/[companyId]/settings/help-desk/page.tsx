'use client';

import { Check, Lock, Plus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import '@/app/help-desk.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError, type ClientSummary } from '@/lib/api';
import { PRIORITIES, PRIORITY_WORDS } from '@/lib/desk';
import { clockMinutes, clockText, DAY_NAMES, type DayHours, type DeskSetup, hoursMinutes, hoursText, type Plan, type Repeats, type Targets, weekWords } from '@/lib/deskSetup';
import { formatDate, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

/**
 * Settings › Help desk: when people work, how soon a request is answered and resolved, and what each
 * client is promised of its own. A change counts for requests raised from then on (services/desk-plans.ts).
 */
export default function HelpDeskSettingsPage() {
  const { companyId, can } = useCompany();
  const mayChange = can('desk:admin');
  const path = `/v1/companies/${companyId}/desk`;
  const { data, error, setData } = useApi<DeskSetup>(mayChange ? `${path}/setup` : null);
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const [ending, setEnding] = useState<Plan | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const head = (
    <header>
      <div className="eyebrow">Settings · Company</div>
      <h1 className="title" style={{ marginTop: 8 }}>Help desk</h1>
      <p className="lead" style={{ marginTop: 8 }}>When your people work, how soon a client hears back, and what you have promised each client. Changes count for requests raised from now on.</p>
    </header>
  );
  if (!mayChange) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Help desk</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
          <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
          <span>Your role can’t set up the help desk. Ask your company admin if you need to.</span>
        </p>
      </main>
    );
  }
  if (error) return <main className="page page-narrow">{head}<ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const live = data.plans.filter((p) => p.state !== 'ended');
  const ended = data.plans.filter((p) => p.state === 'ended');

  return (
    <main className="page page-narrow">
      {head}
      <HoursCard key={`h${JSON.stringify([data.hours, data.autoCloseDays, data.ratingOn])}`} setup={data} save={async (body) => setData(await api<DeskSetup>(`${path}/settings`, { method: 'PUT', body }))} />
      <TargetsCard key={`t${JSON.stringify(data.targets)}`} targets={data.targets} save={async (targets) => setData(await api<DeskSetup>(`${path}/targets`, { method: 'PUT', body: { targets } }))} />

      <section className="card stack" aria-labelledby="plans-h">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 className="heading" id="plans-h" style={{ fontSize: 15 }}>Support plans</h2>
          {!adding && <button className="btn btn-sm" onClick={() => { setChanging(null); setAdding(true); }}><Plus size={15} aria-hidden /> Add a plan</button>}
        </div>
        <p className="small muted" style={{ margin: 0 }}>What a client pays you to look after. A plan can point at the invoice that repeats for it, and promise that client its own targets.</p>
        <ErrorNote message={problem} />
        {adding && <PlanForm companyId={companyId} own={data.targets} onCancel={() => setAdding(false)} onSave={async (body) => { setData(await api<DeskSetup>(`${path}/plans`, { method: 'POST', body })); setAdding(false); }} />}
        {live.length === 0 && !adding && <p className="small muted" style={{ margin: 0 }}>No plans yet. Every client gets the targets above.</p>}
        <ul className="desk-plans">
          {live.map((p) => (
            <li key={p.id}>
              {changing === p.id ? (
                <PlanForm companyId={companyId} own={data.targets} plan={p} onCancel={() => setChanging(null)}
                  onSave={async (body) => { setData(await api<DeskSetup>(`${path}/plans/${p.id}`, { method: 'PUT', body })); setChanging(null); }} />
              ) : (
                <>
                  <div style={{ minWidth: 0 }}>
                    <b>{p.name}</b> for <Link href={`/c/${companyId}/clients/${p.client.id}`}>{p.client.name}</Link>
                    <p className="small muted" style={{ margin: '2px 0 0' }}>{planWords(p)}</p>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn-sm btn-ghost" onClick={() => { setAdding(false); setChanging(p.id); }} aria-label={`Change ${p.name} for ${p.client.name}`}>Change</button>
                    <button className="btn btn-sm btn-ghost" onClick={() => setEnding(p)} aria-label={`End ${p.name} for ${p.client.name}`}>End</button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
        {ended.length > 0 && (
          <details>
            <summary className="small">{ended.length === 1 ? 'One plan has ended' : `${ended.length} plans have ended`}</summary>
            <ul className="desk-plans">
              {ended.map((p) => <li key={p.id}><div style={{ minWidth: 0 }}><b>{p.name}</b> for {p.client.name}<p className="small muted" style={{ margin: '2px 0 0' }}>Ended {p.endedOn ? formatDate(p.endedOn) : ''}</p></div></li>)}
            </ul>
          </details>
        )}
      </section>
      {ending && (
        <ConfirmDialog title={`End ${ending.name}?`} body={`${ending.client.name} goes back to your company’s own targets for new requests. An ended plan is kept, and can’t be started again.`} confirm="End plan"
          onCancel={() => setEnding(null)}
          onConfirm={async () => {
            setProblem(null);
            try {
              setData(await api<DeskSetup>(`${path}/plans/${ending.id}/end`, { method: 'POST', body: {} }));
            } catch (err) {
              setProblem(err instanceof ApiError ? err.message : 'The plan could not be ended.');
            }
            setEnding(null);
          }} />
      )}
    </main>
  );
}

function planWords(p: Plan): string {
  return [
    p.state === 'coming' ? `Starts ${formatDate(p.startsOn)}` : `Since ${formatDate(p.startsOn)}`,
    p.endsOn ? `until ${formatDate(p.endsOn)}` : null,
    p.invoice ? `invoice repeats ${p.invoice.repeats}` : null,
    p.hoursIncluded ? `${p.hoursIncluded} hours a month included` : null,
    p.project ? `time goes to ${p.project.name}` : null,
    p.targets ? 'its own targets' : 'your company’s targets',
  ].filter(Boolean).join(' · ');
}

/** A form's own saving state: what went wrong, whether it is busy, and "Saved" until something changes. */
function useSaving(otherwise: string) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return {
    busy, problem, saved, setProblem, touched: () => { setSaved(false); setProblem(null); },
    run: async (fn: () => Promise<void>) => {
      setBusy(true);
      setProblem(null);
      try {
        await fn();
        setSaved(true);
      } catch (err) {
        setProblem(err instanceof ApiError ? err.message : otherwise);
      } finally {
        setBusy(false);
      }
    },
  };
}

function HoursCard({ setup, save }: { setup: DeskSetup; save: (body: object) => Promise<void> }) {
  const [days, setDays] = useState(() => setup.hours.map((d) => ({ on: d !== null, opens: clockText(d?.opens ?? 480), closes: clockText(d?.closes ?? 1020) })));
  const [close, setClose] = useState(String(setup.autoCloseDays));
  const [rating, setRating] = useState(setup.ratingOn);
  const s = useSaving('The hours could not be saved.');
  const set = (i: number, p: Partial<(typeof days)[number]>) => { s.touched(); setDays((cur) => cur.map((d, n) => (n === i ? { ...d, ...p } : d))); };
  const read = (): DayHours[] | null => {
    const out = days.map((d) => (d.on ? { opens: clockMinutes(d.opens), closes: clockMinutes(d.closes, true) } : null));
    return out.every((d) => d === null || (d.opens !== null && d.closes !== null && d.opens < d.closes)) ? (out as DayHours[]) : null;
  };
  const hours = read();
  return (
    <form className="card stack" aria-labelledby="hours-h" onSubmit={(e) => {
      e.preventDefault();
      if (!hours) return s.setProblem('On each working day, work must end after it starts.');
      void s.run(() => save({ hours, autoCloseDays: Number(close), ratingOn: rating }));
    }}>
      <h2 className="heading" id="hours-h" style={{ fontSize: 15 }}>Working hours</h2>
      <p className="small muted" style={{ margin: 0 }}>Targets count only these hours, Nairobi time. Kenyan public holidays never count. Axyon knows them up to the end of {setup.holidays.through}.</p>
      {setup.holidays.runningOut && <p className="note note-warning" role="note" style={{ margin: 0 }}>Axyon has no list of public holidays after {setup.holidays.through}. Until it has one, a holiday counts as a working day, so a request can look late when it isn’t. Ask whoever looks after Axyon for the update.</p>}
      <ul className="desk-days">
        {days.map((d, i) => (
          <li key={DAY_NAMES[i]}>
            <label className="check"><input type="checkbox" checked={d.on} onChange={(e) => set(i, { on: e.target.checked })} /> {DAY_NAMES[i]}</label>
            {d.on ? (
              <span className="desk-times">
                <input className="input" type="time" required value={d.opens} onChange={(e) => set(i, { opens: e.target.value })} aria-label={`${DAY_NAMES[i]}, work starts`} />
                <span className="muted">to</span>
                <input className="input" type="time" required value={d.closes} onChange={(e) => set(i, { closes: e.target.value })} aria-label={`${DAY_NAMES[i]}, work ends`} />
              </span>
            ) : <span className="small muted">Closed</span>}
          </li>
        ))}
      </ul>
      {hours && <p className="small muted" style={{ margin: 0 }}>{weekWords(hours)}</p>}
      <label className="field" style={{ maxWidth: 320 }}><span className="label">Close a resolved request after</span>
        <span className="row" style={{ gap: 8 }}><input className="input figure" style={{ width: 84 }} type="number" min={1} max={90} step={1} required value={close} onChange={(e) => { s.touched(); setClose(e.target.value); }} /> days</span>
        <span className="hint">Until then the client can still answer and it can be reopened.</span>
      </label>
      <div className="field">
        <label className="check"><input type="checkbox" checked={rating} onChange={(e) => { s.touched(); setRating(e.target.checked); }} /> Ask clients how it went</label>
        <span className="hint">When a request is closed, whoever asked gets one email with a link to rate it from 1 to 5, at the address they had when the request was raised. It needs your company’s email to be on, and nobody is asked more than once a day.</span>
      </div>
      <ErrorNote message={s.problem} />
      <SaveRow busy={s.busy} saved={s.saved} label="Save hours" />
    </form>
  );
}

const SaveRow = ({ busy, saved, label }: { busy: boolean; saved: boolean; label: string }) => (
  <div className="row" style={{ justifyContent: 'flex-end', gap: 12 }}>
    {saved && <span className="small muted" role="status"><Check size={14} aria-hidden style={{ verticalAlign: -2 }} /> Saved</span>}
    <button className="btn btn-primary btn-sm" disabled={busy}>{busy ? 'Saving…' : label}</button>
  </div>
);

type TargetText = Record<keyof Targets, { firstReply: string; resolve: string }>;
const asText = (t: Targets) => Object.fromEntries(PRIORITIES.map((p) => [p, { firstReply: hoursText(t[p].firstReply), resolve: hoursText(t[p].resolve) }])) as TargetText;
/** What was typed, in minutes, or what is wrong with it. An untouched box keeps its exact minutes. */
function readTargets(text: TargetText, was: Targets): Targets | string {
  const out = {} as Targets;
  for (const p of PRIORITIES) {
    const one = (k: 'firstReply' | 'resolve') => (text[p][k] === hoursText(was[p][k]) ? was[p][k] : hoursMinutes(text[p][k]));
    const [firstReply, resolve] = [one('firstReply'), one('resolve')];
    if (firstReply === null || resolve === null) return `Give the ${p} targets in hours, like 4 or 1.5.`;
    if (resolve < firstReply) return `A request can’t be due to be resolved before its first reply is due (${p}).`;
    out[p] = { firstReply, resolve };
  }
  return out;
}

function TargetFields({ text, onChange, name }: { text: TargetText; onChange: (t: TargetText) => void; name: string }) {
  return (
    <table className="desk-targets">
      <caption className="sr-only">{name}, in working hours</caption>
      <thead><tr><th scope="col">Priority</th><th scope="col">First reply within</th><th scope="col">Resolved within</th></tr></thead>
      <tbody>
        {PRIORITIES.map((p) => (
          <tr key={p}>
            <th scope="row">{PRIORITY_WORDS[p]}</th>
            {(['firstReply', 'resolve'] as const).map((k) => (
              <td key={k}><span className="desk-hours"><input className="input figure" inputMode="decimal" required value={text[p][k]} onChange={(e) => onChange({ ...text, [p]: { ...text[p], [k]: e.target.value } })}
                aria-label={`${PRIORITY_WORDS[p]}: ${k === 'firstReply' ? 'first reply' : 'resolved'} within, in working hours`} /> hours</span></td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TargetsCard({ targets, save }: { targets: Targets; save: (t: Targets) => Promise<void> }) {
  const [text, setText] = useState(() => asText(targets));
  const s = useSaving('The targets could not be saved.');
  return (
    <form className="card stack" aria-labelledby="targets-h" onSubmit={(e) => {
      e.preventDefault();
      const t = readTargets(text, targets);
      if (typeof t === 'string') return s.setProblem(t);
      void s.run(() => save(t));
    }}>
      <h2 className="heading" id="targets-h" style={{ fontSize: 15 }}>Targets</h2>
      <p className="small muted" style={{ margin: 0 }}>In working hours, from when a request is raised. Time spent waiting for the client doesn’t count toward resolving it. Whoever has the request is told when three quarters of a target is used, and the help desk when one is missed.</p>
      <TargetFields text={text} onChange={(t) => { s.touched(); setText(t); }} name="Your company’s targets" />
      <ErrorNote message={s.problem} />
      <SaveRow busy={s.busy} saved={s.saved} label="Save targets" />
    </form>
  );
}

function PlanForm({ companyId, own, plan, onSave, onCancel }: { companyId: string; own: Targets; plan?: Plan; onSave: (body: object) => Promise<void>; onCancel: () => void }) {
  const { can } = useCompany();
  const [f, setF] = useState({
    clientId: plan?.client.id ?? '', name: plan?.name ?? '', recurringInvoiceId: plan?.invoice?.id ?? '', projectId: plan?.project?.id ?? '',
    hours: plan?.hoursIncluded ? String(plan.hoursIncluded) : '', startsOn: plan?.startsOn ?? todayIso(), endsOn: plan?.endsOn ?? '',
  });
  const start = plan?.targets ?? own;
  const [ownTargets, setOwnTargets] = useState(Boolean(plan?.targets));
  const [text, setText] = useState(() => asText(start));
  const s = useSaving('The plan could not be saved.');
  const { data: clients } = useApi<ClientSummary[]>(!plan && can('clients:view') ? `/v1/companies/${companyId}/clients?limit=500` : null);
  const { data: choices } = useApi<{ invoices: { id: string; repeats: Repeats; next: string | null }[]; projects: { id: string; name: string }[] }>(
    f.clientId && can('clients:view') ? `/v1/companies/${companyId}/desk/plans/choices?client=${f.clientId}` : null);
  const set = (p: Partial<typeof f>) => { s.touched(); setF((cur) => ({ ...cur, ...p })); };
  const listed = (id: string, list: { id: string }[] | undefined) => !id || Boolean(list?.some((x) => x.id === id));

  return (
    <form className="desk-plan-form stack" aria-label={plan ? `Change ${plan.name}` : 'Add a support plan'} onSubmit={(e) => {
      e.preventDefault();
      const targets = ownTargets ? readTargets(text, start) : null;
      if (typeof targets === 'string') return s.setProblem(targets);
      const hoursIncluded = f.hours.trim() ? Number(f.hours.replace(',', '.')) : null;
      if (hoursIncluded !== null && !Number.isFinite(hoursIncluded)) return s.setProblem('Give the hours included as a number, like 10.');
      void s.run(() => onSave({ ...(plan ? {} : { clientId: f.clientId }), name: f.name, recurringInvoiceId: f.recurringInvoiceId || null, projectId: f.projectId || null, hoursIncluded, startsOn: f.startsOn, endsOn: f.endsOn || null, targets }));
    }}>
      <div className="grid-2">
        {!plan && (
          <label className="field"><span className="label">Client</span>
            <select className="select" required value={f.clientId} onChange={(e) => set({ clientId: e.target.value, recurringInvoiceId: '', projectId: '' })}>
              <option value="">Choose a client</option>
              {clients?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        <label className="field"><span className="label">Plan name</span><input className="input" required maxLength={120} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Managed IT" /></label>
        <label className="field"><span className="label">First day</span><input className="input" type="date" required value={f.startsOn} onChange={(e) => set({ startsOn: e.target.value })} /></label>
        <label className="field"><span className="label">Last day (optional)</span><input className="input" type="date" min={f.startsOn} value={f.endsOn} onChange={(e) => set({ endsOn: e.target.value })} /></label>
        <label className="field"><span className="label">Paid for by (optional)</span>
          <select className="select" disabled={!f.clientId} value={f.recurringInvoiceId} onChange={(e) => set({ recurringInvoiceId: e.target.value })}>
            <option value="">{f.clientId && choices && choices.invoices.length === 0 ? 'No repeating invoice' : 'Not said'}</option>
            {!listed(f.recurringInvoiceId, choices?.invoices) && <option value={f.recurringInvoiceId}>The invoice it has now</option>}
            {choices?.invoices.map((i) => <option key={i.id} value={i.id}>Repeats {i.repeats}{i.next ? `, next ${formatDate(i.next)}` : ''}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Time goes to (optional)</span>
          <select className="select" disabled={!f.clientId} value={f.projectId} onChange={(e) => set({ projectId: e.target.value })}>
            <option value="">{f.clientId && choices && choices.projects.length === 0 ? 'No project' : 'Not said'}</option>
            {!listed(f.projectId, choices?.projects) && <option value={f.projectId}>{plan?.project?.name ?? 'The project it has now'}</option>}
            {choices?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Hours included a month (optional)</span><input className="input figure" inputMode="decimal" value={f.hours} onChange={(e) => set({ hours: e.target.value })} placeholder="10" /></label>
      </div>
      <label className="check"><input type="checkbox" checked={ownTargets} onChange={(e) => { s.touched(); setOwnTargets(e.target.checked); }} /> This client has its own targets</label>
      {ownTargets && <TargetFields text={text} onChange={(t) => { s.touched(); setText(t); }} name="This plan’s targets" />}
      <ErrorNote message={s.problem} />
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-sm" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary btn-sm" disabled={s.busy}>{s.busy ? 'Saving…' : plan ? 'Save plan' : 'Add plan'}</button>
      </div>
    </form>
  );
}
