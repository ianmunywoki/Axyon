'use client';

import { Download, Printer, TriangleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { ReportBars } from '@/components/viz/ReportBars';
import { VizFrame } from '@/components/viz/VizFrame';
import { api, ApiError, apiText, signInRedirect } from '@/lib/api';
import {
  barsOf, behindBody, cellText, figureText, labelOf, missing, nextSort, pathOf, periodChoice, PERIODS, periodText, rowLabel, sameChoices, settled, sortNow, startOf, startsFor,
  type BehindLine, type BuiltReport, type BuiltRow, type CatalogueInfo, type FilterChoice, type FilterOp, type OpenedReport, type ReportChoices, type SetInfo,
} from '@/lib/builtReports';
import { downloadBuiltReport } from '@/lib/csv';
import { todayIso } from '@/lib/money';
import { presetRange, shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';
import '@/app/built-reports.css';

const words = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong. Try again.');

/**
 * Build a report: one sentence to fill in, then its total, a picture and the table, all of the same lines.
 * Every line opens the documents behind it. A saved report is the same page, filled in.
 */
export function ReportBuilder({ saved, onSaved }: { saved?: OpenedReport; onSaved?: (r: OpenedReport) => void }) {
  const { companyId, companyName, can } = useCompany();
  const router = useRouter();
  const base = `/v1/companies/${companyId}/built-reports`;
  const { data: catalogue, error: noCatalogue } = useApi<CatalogueInfo>(`${base}/catalogue`);
  const [choices, setChoices] = useState<ReportChoices | null>(saved?.definition ?? null);
  const [report, setReport] = useState<BuiltReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doing, setDoing] = useState<string | null>(null);
  const [open, setOpen] = useState<BuiltRow | 'all' | null>(null);
  const [dialog, setDialog] = useState<'save' | 'copy' | 'away' | null>(null);

  const set = choices && catalogue?.sets.find((s) => s.key === choices.dataset);
  const wait = choices && set ? missing(choices, set) : null;
  const asked = choices && set && !wait ? JSON.stringify(choices) : null;
  const leave = useCallback((err: unknown) => { const to = signInRedirect(err); if (to) router.replace(to); return Boolean(to); }, [router]);

  // Each change runs the report again, a moment after the last one. An answer to an older question is dropped.
  useEffect(() => {
    if (!asked) return;
    let live = true;
    setBusy(true);
    const t = setTimeout(() => {
      api<BuiltReport>(`${base}/run`, { method: 'POST', body: JSON.parse(asked) })
        .then((r) => { if (live) { setReport(r); setError(null); } })
        .catch((err) => { if (live && !leave(err)) { setReport(null); setError(words(err)); } })
        .finally(() => { if (live) setBusy(false); });
    }, 300);
    return () => { live = false; clearTimeout(t); setBusy(false); };
  }, [asked, base, leave]);

  const change = (next: Partial<ReportChoices>) => setChoices((c) => (c ? settled({ ...c, ...next }) : c));
  const mine = saved?.mine ?? false;
  const changed = Boolean(saved && !sameChoices(choices, saved.definition));
  const shown = report && !wait ? report : null;

  async function act(what: string, fn: () => Promise<void>) {
    setDoing(what);
    setError(null);
    try { await fn(); } catch (err) { if (!leave(err)) setError(words(err)); } finally { setDoing(null); }
  }
  async function keep(name: string) {
    if (saved && dialog === 'save') onSaved?.(await api<OpenedReport>(`${base}/${saved.id}`, { method: 'PUT', body: { name, report: choices, revision: saved.revision } }));
    else router.push(`/c/${companyId}/reports/saved/${(await api<OpenedReport>(base, { method: 'POST', body: { name, report: choices } })).id}`);
    setDialog(null);
  }
  const download = () => act('file', async () => downloadBuiltReport(report?.today ?? todayIso(), await apiText(`${base}/export`, { report: choices, ...(saved ? { savedId: saved.id, name: saved.name } : {}) })));

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">{saved?.name ?? 'Build a report'}</h1>
        <p className="muted">
          {companyName}
          {saved && ` · ${saved.shared ? 'Shared with everyone who may see it' : 'Only you can see it'}`}
          {saved && saved.shared && ` · Changed by ${saved.mine ? 'you' : saved.by} on ${shortDate(saved.changedAt.slice(0, 10))}`}
        </p>
      </div>

      <ErrorNote message={noCatalogue ?? error} />

      {catalogue && !choices && (
        <section className="card stack no-print" style={{ gap: 14 }} aria-labelledby="rb-start">
          <h2 className="heading" id="rb-start">Start with one of these, then change any word</h2>
          <ul className="rb-starts">
            {startsFor(catalogue.sets).map((s) => (
              <li key={s.key}><button type="button" onClick={() => setChoices(s.choices)}><b>{s.words}</b><span>{s.about}</span></button></li>
            ))}
          </ul>
          <div className="rb-line">
            <label className="rb-word" htmlFor="rb-area">Or start from</label>
            <select id="rb-area" className="select" value="" onChange={(e) => { const s = catalogue.sets.find((x) => x.key === e.target.value); if (s) setChoices(startOf(s, null)); }}>
              <option value="">choose an area…</option>
              {catalogue.sets.map((s) => <option key={s.key} value={s.key}>{s.words}</option>)}
            </select>
          </div>
        </section>
      )}

      {catalogue && choices && set && <Sentence base={base} catalogue={catalogue} set={set} choices={choices} change={change} replace={setChoices} filterWords={shown && sameChoices(shown.definition, choices) ? shown.filters.map((f) => f.words) : null} />}

      {choices && set && (
        <div className="row no-print" style={{ flexWrap: 'wrap', gap: 8 }}>
          {!saved && <button className="btn btn-primary" disabled={Boolean(wait)} onClick={() => setDialog('save')}>Save this report</button>}
          {saved && mine && <button className={`btn ${changed ? 'btn-primary' : ''}`} disabled={Boolean(wait)} onClick={() => setDialog('save')}>{changed ? 'Save changes' : 'Rename'}</button>}
          {saved && <button className="btn" disabled={Boolean(wait)} onClick={() => setDialog('copy')}>Save a copy</button>}
          {saved && mine && (
            <button className="btn" disabled={doing !== null || changed} title={changed ? 'Save your changes first' : undefined} onClick={() => act('share', async () => onSaved?.(await api<OpenedReport>(`${base}/${saved.id}/${saved.shared ? 'unshare' : 'share'}`, { method: 'POST', body: {} })))}>
              {saved.shared ? 'Stop sharing' : 'Share with the company'}
            </button>
          )}
          {saved?.can.putAway && <button className="btn btn-ghost" onClick={() => setDialog('away')}>Put away</button>}
          <span style={{ flex: 1 }} />
          {can('reports:export') && <button className="btn btn-ghost" disabled={!shown || doing !== null} onClick={download}><Download size={16} aria-hidden /> {doing === 'file' ? 'Making the file…' : 'Excel (CSV)'}</button>}
          <button className="btn btn-ghost" disabled={!shown} onClick={() => window.print()}><Printer size={16} aria-hidden /> PDF or print</button>
        </div>
      )}
      {wait && <div className="alert alert-warning" role="status"><TriangleAlert size={16} aria-hidden /><span>{wait}</span></div>}

      {shown && <Results report={shown} busy={busy} onSort={(key) => change({ sort: nextSort(shown, key) })} onOpen={setOpen} />}
      {!shown && busy && <p className="muted" role="status">Adding it up…</p>}

      {open !== null && shown && <BehindDialog base={base} companyId={companyId} report={shown} row={open === 'all' ? null : open} onClose={() => setOpen(null)} />}
      {(dialog === 'save' || dialog === 'copy') && <NameDialog title={dialog === 'copy' ? 'Save a copy' : saved ? 'Save this report' : 'Give it a name'} first={dialog === 'copy' ? `${saved?.name ?? ''} (copy)`.slice(0, 120) : saved?.name ?? report?.title.slice(0, 120) ?? ''} onCancel={() => setDialog(null)} onSave={keep} />}
      {dialog === 'away' && saved && (
        <ConfirmDialog title={`Put “${saved.name}” away?`} confirm="Put it away" onCancel={() => setDialog(null)}
          body={`${saved.shared ? 'It goes from everyone’s list, and yours.' : 'It goes from your list.'} Your records stay as they are. To have it back, you would build it again.`}
          onConfirm={async () => { await act('away', async () => { await api(`${base}/${saved.id}/put-away`, { method: 'POST', body: {} }); router.push(`/c/${companyId}/reports`); }); setDialog(null); }} />
      )}
    </main>
  );
}

// ------------------------------------------------------------------ the sentence

function Sentence({ base, catalogue, set, choices, change, replace, filterWords }: {
  base: string; catalogue: CatalogueInfo; set: SetInfo; choices: ReportChoices; change: (c: Partial<ReportChoices>) => void; replace: (c: ReportChoices) => void; filterWords: string[] | null;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const range = 'preset' in choices.period ? null : choices.period;
  const swap = (list: string[], i: number, v: string) => list.map((x, j) => (j === i ? v : x));
  const field = (key: string) => set.fields.find((f) => f.key === key)?.words ?? key;
  /** Until the report has said it: the column, without the name of what is looked for. */
  const plainWords = (f: FilterChoice) => `${field(f.field)}${f.op === 'is_empty' ? ': none given' : '…'}`;

  return (
    <section className="card rb-say no-print" aria-label="What the report shows">
      <div className="rb-line">
        <label className="rb-word" htmlFor="rb-set">From</label>
        <select id="rb-set" className="select" value={set.key} onChange={(e) => replace(startOf(catalogue.sets.find((s) => s.key === e.target.value)!, choices))}>
          {catalogue.sets.map((s) => <option key={s.key} value={s.key}>{s.words}</option>)}
        </select>
        <span className="rb-word">show</span>
        {choices.measures.map((m, i) => (
          <span key={m} className="rb-pair" style={{ gap: 0 }}>
            <Pick label={i ? 'And show' : 'Show'} value={m} options={set.measures} taken={choices.measures} onChange={(v) => change({ measures: swap(choices.measures, i, v) })} alone={choices.measures.length === 1} />
            {choices.measures.length > 1 && <Take what={set.measures.find((x) => x.key === m)?.words ?? m} onClick={() => change({ measures: choices.measures.filter((x) => x !== m) })} />}
          </span>
        ))}
        {choices.measures.length < Math.min(catalogue.caps.measures, set.measures.length) && <More label="Show another figure too" words="and…" options={set.measures.filter((m) => !choices.measures.includes(m.key))} onAdd={(v) => change({ measures: [...choices.measures, v] })} />}
      </div>
      <div className="rb-line">
        <span className="rb-word">{choices.groupBy.length ? 'by' : 'as one figure, or'}</span>
        {choices.groupBy.map((g, i) => (
          <span key={g} className="rb-pair">
            <Pick label={i ? 'And by' : 'By'} value={g} options={set.fields} taken={choices.groupBy} onChange={(v) => change({ groupBy: swap(choices.groupBy, i, v) })} />
            <Take what={field(g)} onClick={() => change({ groupBy: choices.groupBy.filter((x) => x !== g) })} />
          </span>
        ))}
        {choices.groupBy.length < Math.min(catalogue.caps.groupBy, set.fields.length) && <More label="Group it by something else too" words={choices.groupBy.length ? 'and by…' : 'by…'} options={set.fields.filter((f) => !choices.groupBy.includes(f.key))} onAdd={(v) => change({ groupBy: [...choices.groupBy, v] })} />}
      </div>
      <div className="rb-line">
        <label className="rb-word" htmlFor="rb-period">for</label>
        <select id="rb-period" className="select" value={periodChoice(choices.period)} onChange={(e) => change({ period: e.target.value === 'custom' ? presetRange('this_year') : { preset: e.target.value } })}>
          {PERIODS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
        {range && (
          <>
            <input type="date" className="input" aria-label="First day" value={range.from} onChange={(e) => change({ period: { ...range, from: e.target.value } })} />
            <span className="rb-word">to</span>
            <input type="date" className="input" aria-label="Last day" value={range.to} onChange={(e) => change({ period: { ...range, to: e.target.value } })} />
          </>
        )}
        {periodChoice(choices.period) !== 'all' && (
          <span className="rb-with">
            <label className="rb-word" htmlFor="rb-compare">beside</label>
            <select id="rb-compare" className="select" value={choices.compare} onChange={(e) => change({ compare: e.target.value as ReportChoices['compare'] })}>
              <option value="none">nothing</option>
              <option value="previous">the period before</option>
              <option value="last_year">the same days last year</option>
            </select>
          </span>
        )}
        {choices.groupBy.length > 0 && (
          <span className="rb-with">
            <label className="rb-word" htmlFor="rb-top">with</label>
            <select id="rb-top" className="select" value={choices.top ?? ''} onChange={(e) => change({ top: e.target.value ? Number(e.target.value) : null })}>
              <option value="">every line</option>
              {[...new Set([5, 10, 20, 50, ...(choices.top ? [choices.top] : [])])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>the first {n} lines</option>)}
            </select>
          </span>
        )}
      </div>
      <div className="rb-line">
        <span className="rb-word">only where</span>
        {choices.filters.map((f, i) => (
          <span key={i} className="rb-filter">
            <button type="button" onClick={() => setEditing(i)}>{filterWords?.[i] ?? plainWords(f)}</button>
            <button type="button" aria-label={`Take out: ${filterWords?.[i] ?? field(f.field)}`} onClick={() => change({ filters: choices.filters.filter((_, j) => j !== i) })}><X size={16} aria-hidden /></button>
          </span>
        ))}
        {choices.filters.length < catalogue.caps.filters && <button type="button" className="btn btn-ghost" onClick={() => setEditing(choices.filters.length)}>{choices.filters.length ? 'and…' : 'Choose something to look for'}</button>}
      </div>
      <p className="rb-about">{choices.measures.map((m) => { const x = set.measures.find((y) => y.key === m); return x && <span key={m}><b>{x.words}:</b> {x.about}</span>; })}</p>
      {editing !== null && (
        <FilterDialog base={base} set={set} most={catalogue.caps.oneOf} first={choices.filters[editing] ?? null} onCancel={() => setEditing(null)}
          onDone={(f) => { change({ filters: editing < choices.filters.length ? choices.filters.map((x, i) => (i === editing ? f : x)) : [...choices.filters, f] }); setEditing(null); }} />
      )}
    </section>
  );
}

function Pick({ label, value, options, taken, onChange, alone = false }: { label: string; value: string; options: { key: string; words: string }[]; taken: string[]; onChange: (v: string) => void; alone?: boolean }) {
  return (
    <select className="select" aria-label={label} value={value} style={alone ? { borderRadius: 'var(--radius-md)' } : undefined} onChange={(e) => onChange(e.target.value)}>
      {options.filter((o) => o.key === value || !taken.includes(o.key)).map((o) => <option key={o.key} value={o.key}>{o.words}</option>)}
    </select>
  );
}
function More({ label, words: said, options, onAdd }: { label: string; words: string; options: { key: string; words: string }[]; onAdd: (v: string) => void }) {
  return (
    <select className="select rb-more" aria-label={label} value="" onChange={(e) => e.target.value && onAdd(e.target.value)}>
      <option value="">{said}</option>
      {options.map((o) => <option key={o.key} value={o.key}>{o.words}</option>)}
    </select>
  );
}
const Take = ({ what, onClick }: { what: string; onClick: () => void }) => <button type="button" className="rb-take" aria-label={`Take out ${what}`} onClick={onClick}><X size={16} aria-hidden /></button>;

function useDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return ref;
}

/** Choose a column and what to look for in it. Names come from the company's own records, 50 at a time. */
function FilterDialog({ base, set, most, first, onCancel, onDone }: { base: string; set: SetInfo; most: number; first: FilterChoice | null; onCancel: () => void; onDone: (f: FilterChoice) => void }) {
  const ref = useDialog();
  const id = useId();
  const fields = set.fields.filter((f) => !f.month);
  const [key, setKey] = useState(first?.field ?? fields[0]!.key);
  const [way, setWay] = useState<'is' | 'is_not' | 'is_empty'>(first?.op === 'one_of' || !first ? 'is' : first.op);
  const [chosen, setChosen] = useState<string[]>(first?.value === undefined ? [] : [first.value].flat());
  const [q, setQ] = useState('');
  const [list, setList] = useState<{ items: { value: string; label: string }[]; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setList(null);
    const t = setTimeout(() => {
      api<{ items: { value: string; label: string }[]; more: boolean }>(`${base}/choices?${new URLSearchParams({ dataset: set.key, field: key, q })}`)
        .then((r) => { if (live) { setList(r); setError(null); } }).catch((err) => { if (live) setError(words(err)); });
    }, q ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [base, set.key, key, q]);

  const one = way === 'is_not';
  const ready = way === 'is_empty' || (chosen.length > 0 && chosen.length <= most);
  const done = () => {
    const op: FilterOp = way === 'is' && chosen.length > 1 ? 'one_of' : way;
    onDone({ field: key, op, ...(op === 'is_empty' ? {} : { value: op === 'one_of' ? chosen : chosen[0]! }) });
  };
  return (
    <dialog className="dialog" ref={ref} onClose={onCancel} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={(e) => { e.preventDefault(); if (ready) done(); }}>
        <h2 className="heading" id={`${id}-t`}>Only where</h2>
        <div className="field">
          <label htmlFor={`${id}-f`}>Look at</label>
          <select id={`${id}-f`} className="select" value={key} onChange={(e) => { setKey(e.target.value); setChosen([]); setQ(''); }}>
            {fields.map((f) => <option key={f.key} value={f.key}>{f.words}</option>)}
          </select>
          <span className="hint">{fields.find((f) => f.key === key)?.about}</span>
        </div>
        <div className="segmented" role="group" aria-label="How to look">
          {([['is', 'Is'], ['is_not', 'Is not'], ['is_empty', 'None given']] as const).map(([v, w]) => (
            <button key={v} type="button" aria-pressed={way === v} onClick={() => { setWay(v); if (v === 'is_not') setChosen((c) => c.slice(0, 1)); }}>{w}</button>
          ))}
        </div>
        {way !== 'is_empty' && (
          <div className="stack" style={{ gap: 8 }}>
            <input className="input" type="search" aria-label="Find one" placeholder="Find one" value={q} onChange={(e) => setQ(e.target.value)} maxLength={60} />
            <ErrorNote message={error} />
            <ul className="rb-choices" aria-label="What to look for" aria-busy={!list}>
              {list?.items.map((c) => (
                <li key={c.value}>
                  <label className="check">
                    <input type={one ? 'radio' : 'checkbox'} name={`${id}-v`} checked={chosen.includes(c.value)} onChange={(e) => setChosen((x) => (one ? [c.value] : e.target.checked ? [...x, c.value] : x.filter((v) => v !== c.value)))} />
                    <span>{c.label}</span>
                  </label>
                </li>
              ))}
            </ul>
            <p className="small muted" role="status">
              {!list ? (error ? '' : 'Looking…') : !list.items.length ? 'Nothing by that name.' : list.more ? 'These are the first 50. Type part of a name to find another.' : ''}
              {chosen.length > most ? ` Choose at most ${most}.` : chosen.length > 1 ? ` ${chosen.length} chosen.` : ''}
            </p>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!ready}>Done</button>
        </div>
      </form>
    </dialog>
  );
}

// ------------------------------------------------------------------ the answer

/** What the figure is, after it: "KES 190,000.00 sales", "2.5 hours billed" (its unit is already said). */
const inTotal = (said: string, unit: string) => { const w = `${said[0]!.toLowerCase()}${said.slice(1)}`; const rest = unit === 'hours' ? w.replace(/^hours ?/, '') : /^[A-Z]{2}/.test(said) ? said : w; return rest ? `${rest} ` : ''; };

export function Results({ report: r, busy, onSort, onOpen }: { report: BuiltReport; busy: boolean; onSort: (key: string) => void; onOpen: (row: BuiltRow | 'all') => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const bars = barsOf(r);
  const m = bars?.measure ?? 0;
  const unit = r.measures[m]!.unit;
  const now = sortNow(r);
  const sort = { key: now?.by ?? '', dir: now?.direction === 'up' ? ('asc' as const) : ('desc' as const) };
  const hot = hover === null ? null : bars?.bars.find((b) => b.id === hover) ?? null;
  const first = bars?.bars.find((b) => b.row) ?? null;
  const beside = (v: number | null, before: number | null) => (before === null ? null : `Before: ${figureText(before, unit)}${v !== null && v !== before ? ` · ${v > before ? 'up' : 'down'} ${figureText(Math.round(Math.abs(v - before) * 1000) / 1000, unit)}` : ''}`);
  const at = hot ?? null;
  const readout = at
    ? { title: `${at.label}: ${figureText(at.value, unit)}`, detail: beside(at.value, at.before) ?? undefined, action: at.row ? { label: 'See what is behind it', onClick: () => onOpen(at.row!) } : null }
    : { title: bars?.way === 'across' && first ? `${first.label} comes first, with ${figureText(first.value, unit)}` : 'Every bar opens the documents behind it', detail: bars?.way === 'across' ? 'Every bar opens the documents behind it' : undefined, action: null };
  const total = (
    <>
      <b className="figure">{figureText(r.total.values[m]!, unit)}</b> {inTotal(r.measures[m]!.words, unit)}· {periodText(r)}
      {r.total.before && r.total.before[m] !== null && <span className="muted"> · {beside(r.total.values[m]!, r.total.before[m]!)}</span>}
    </>
  );
  const span = Math.max(1, r.columns.length);

  return (
    <div className="rb-results" aria-busy={busy}>
      <h2 className="heading">{r.title}</h2>
      {r.filters.length > 0 && <p className="rb-only">Only where: {r.filters.map((f, i) => <span key={i}>{i ? ' and ' : ''}<b>{f.words}</b></span>)}.</p>}
      {bars ? (
        <VizFrame label={r.title} total={total} readout={readout}>
          <ReportBars report={r} bars={bars} hover={hover} onHover={setHover} onOpen={onOpen} subject={`${r.definition.dataset} ${r.columns.map((c) => c.key).join()} ${r.measures[m]!.key} ${r.dates.from} ${r.dates.to}`} />
        </VizFrame>
      ) : !r.columns.length ? (
        <section className="card stack" style={{ gap: 14 }} aria-live="polite">
          {r.measures.map((x, i) => (
            <div key={x.key}>
              <div className="small muted">{x.words} · {periodText(r)}</div>
              <div className="heading figure">{figureText(r.total.values[i]!, x.unit)}</div>
              {r.total.before && r.total.before[i] !== null && <div className="small muted">Before: {figureText(r.total.before[i]!, x.unit)}</div>}
            </div>
          ))}
          <button type="button" className="btn no-print" style={{ justifySelf: 'start' }} onClick={() => onOpen('all')}>See what is behind it</button>
        </section>
      ) : null}
      {r.columns.length > 0 && (r.rows.length === 0 ? (
        <div className="card empty"><p className="heading">Nothing to show</p><p className="muted">There is nothing like this in {periodText(r) === 'Everything' ? 'your records' : periodText(r)}. Try another period, or take out a filter.</p></div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">{r.title}, {periodText(r)}</caption>
              <thead>
                <tr>
                  {r.columns.map((c) => <SortTh key={c.key} k={c.key} sort={sort} onSort={onSort}>{c.words}</SortTh>)}
                  {r.measures.flatMap((x) => [
                    <SortTh key={x.key} k={x.key} sort={sort} onSort={onSort} num>{x.words}</SortTh>,
                    ...(r.dates.compare ? [<th key={`${x.key}-b`} className="num">Before<span className="sr-only">: {x.words}</span></th>] : []),
                  ])}
                </tr>
              </thead>
              <tbody>
                {r.rows.map((row, i) => (
                  <tr key={row.keys.map((k) => k ?? '\u0000').join('\u0001')} data-hot={hover === String(i) ? '' : undefined} onPointerEnter={() => setHover(String(i))} onPointerLeave={() => setHover(null)}>
                    {row.labels.map((_, j) => <td key={j}>{j === 0 ? <button type="button" className="rb-open" aria-label={`${rowLabel(r, row)}: see what is behind it`} onClick={() => onOpen(row)}>{labelOf(r, row, 0)}</button> : labelOf(r, row, j)}</td>)}
                    {r.measures.flatMap((x, j) => [
                      <td key={x.key} className="num figure">{cellText(row.values[j]!, x.unit)}</td>,
                      ...(row.before ? [<td key={`${x.key}-b`} className="num figure muted">{cellText(row.before[j]!, x.unit)}</td>] : []),
                    ])}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {r.others && <Foot words={r.others.groups === 1 ? 'One other line' : `${r.others.groups.toLocaleString('en-KE')} other lines`} span={span} r={r} values={r.others.values} before={r.others.before} />}
                <Foot words="Total" span={span} r={r} values={r.total.values} before={r.total.before} />
              </tfoot>
            </table>
          </div>
          <p className="small muted">
            By {r.set.day}. {r.measures.some((x) => x.unit === 'money') ? 'Amounts are in Kenyan shillings. ' : ''}
            {r.dates.compare ? `Before is ${shortDate(r.dates.compare.from)} to ${shortDate(r.dates.compare.to)}. ` : ''}
            {r.total.values.some((v) => v === null) ? 'A quantity has no total, because different goods don’t add up. ' : ''}
            {r.others && r.definition.top === null ? `The first ${r.rows.length} lines are here. The total is of all ${r.groups.toLocaleString('en-KE')}.` : ''}
          </p>
        </>
      ))}
    </div>
  );
}
function Foot({ words: said, span, r, values, before }: { words: string; span: number; r: BuiltReport; values: (number | null)[]; before: (number | null)[] | null }) {
  return (
    <tr>
      <td colSpan={span}>{said}</td>
      {r.measures.flatMap((x, i) => [
        <td key={x.key} className="num figure">{cellText(values[i]!, x.unit)}</td>,
        ...(before ? [<td key={`${x.key}-b`} className="num figure muted">{cellText(before[i]!, x.unit)}</td>] : []),
      ])}
    </tr>
  );
}

function BehindDialog({ base, companyId, report, row, onClose }: { base: string; companyId: string; report: BuiltReport; row: BuiltRow | null; onClose: () => void }) {
  const ref = useDialog();
  const id = useId();
  const [data, setData] = useState<BehindLine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const measure = barsOf(report)?.measure ?? 0;
  const [asked] = useState(() => behindBody(report, row, measure));
  useEffect(() => {
    let live = true;
    api<BehindLine>(`${base}/behind`, { method: 'POST', body: asked }).then((d) => live && setData(d)).catch((err) => live && setError(words(err)));
    return () => { live = false; };
  }, [base, asked]);
  return (
    <dialog className="dialog rb-wide" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <div className="dialog-body">
        <div>
          <h2 className="heading" id={`${id}-t`}>{row ? rowLabel(report, row) : report.set.words}</h2>
          <p className="muted small" role="status">{data ? `${data.measure.words}: ${figureText(data.total, data.measure.unit)}, from ${data.count.toLocaleString('en-KE')} ${data.count === 1 ? 'record' : 'records'}${data.count > data.items.length ? `. The latest ${data.items.length} are here` : ''}` : error ? '' : 'Looking…'}</p>
        </div>
        <ErrorNote message={error} />
        {data && data.items.length > 0 && (
          <div className="rb-behind" tabIndex={0} role="region" aria-label="What is behind it">
            <table className="table table-tight">
              <thead><tr><th>Date</th><th>Which</th><th>About</th><th className="num">{data.measure.words}</th></tr></thead>
              <tbody>
                {data.items.map((x, i) => {
                  const to = pathOf(companyId, x.link);
                  const name = x.number ?? 'Open';
                  return <tr key={i}><td style={{ whiteSpace: 'nowrap' }}>{shortDate(x.day)}</td><td>{to ? <Link href={to}>{name}</Link> : x.number ?? ''}</td><td>{x.words ?? ''}</td><td className="num figure">{cellText(x.amount, data.measure.unit)}</td></tr>;
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={onClose}>Close</button></div>
      </div>
    </dialog>
  );
}

function NameDialog({ title, first, onCancel, onSave }: { title: string; first: string; onCancel: () => void; onSave: (name: string) => Promise<void> }) {
  const ref = useDialog();
  const id = useId();
  const [name, setName] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <dialog className="dialog" ref={ref} onClose={onCancel} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={async (e) => { e.preventDefault(); setBusy(true); setError(null); try { await onSave(name); } catch (err) { setError(words(err)); setBusy(false); } }}>
        <h2 className="heading" id={`${id}-t`}>{title}</h2>
        <div className="field">
          <label htmlFor={`${id}-n`}>Name</label>
          <input id={`${id}-n`} className="input" value={name} maxLength={120} required onChange={(e) => setName(e.target.value)} />
          <span className="hint">What to show is saved, never the figures: they are added up afresh each time it is opened.</span>
        </div>
        <ErrorNote message={error} />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </dialog>
  );
}
