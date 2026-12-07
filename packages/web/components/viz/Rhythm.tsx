'use client';

import { useMemo, useRef } from 'react';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { ClientSummary, InvoiceSummary } from '@/lib/api';
import type { Linked, Pick } from '@/lib/linked';
import { formatMoney } from '@/lib/money';
import { useRoving } from '@/lib/roving';
import { useWidth } from '@/lib/useWidth';

// Small multiples: one row per client (the eight largest over twelve months), one square per
// month, darker where more was invoiced. Retainers read as solid rows, one-off projects as single
// squares, and a client who has gone silent shows as a row that stops.

/** The invoices list stops at this many rows (newest first); months older than the oldest row may be missing. */
export const RHYTHM_LIMIT = 500;

export interface RhythmCell { amount: number; count: number }
export interface RhythmClient { key: string; clientId: string | null; name: string; total: number; count: number; months: Record<string, RhythmCell>; last: string }
export interface RhythmData {
  /** YYYY-MM, oldest first, ending with this month. */
  months: string[];
  /** True when the 500-row limit cut into the window. */
  cut: boolean;
  clients: RhythmClient[];
  byKey: Map<string, RhythmClient>;
  perMonth: Record<string, RhythmCell & { clients: number }>;
  total: number;
}

const money = (c: number) => formatMoney(c).replace(/\.00$/, '');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shift = (m: string, n: number) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
const monthFmt = (m: string, o: Intl.DateTimeFormatOptions) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// Fixed abbreviations: the browser's en-GB gives "Sept", wider than a 22px month column.
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const mon = (m: string) => MON[Number(m.slice(5, 7)) - 1] ?? '';
const monthYear = (m: string) => `${mon(m)} ${m.slice(0, 4)}`;

/**
 * Invoiced per client per month over the last 12 months (this month included), from the invoices
 * list. Void invoices never counted and fully credited ones were cancelled, so both are left out;
 * a part-credited invoice counts at its full amount, as on the client's own page.
 */
export function buildRhythm(invoices: InvoiceSummary[], today: string): RhythmData {
  const now = today.slice(0, 7);
  let first = shift(now, -11);
  const live = invoices.filter((i) => i.status !== 'void' && i.status !== 'credited');
  let cut = false;
  if (invoices.length >= RHYTHM_LIMIT) {
    const oldest = invoices.reduce((m, i) => (i.issueDate < m ? i.issueDate : m), today).slice(0, 7);
    if (oldest >= first) {
      first = shift(oldest, 1);
      cut = true;
    }
  } else if (live.length) {
    // A young company shows only the months it has been invoicing, not a year of empty squares.
    const earliest = live.reduce((m, i) => (i.issueDate < m ? i.issueDate : m), today).slice(0, 7);
    if (earliest > first) first = earliest;
  }
  if (first > now) first = now;
  const months: string[] = [];
  for (let m = first; m <= now; m = shift(m, 1)) months.push(m);
  const inWindow = new Set(months);

  const byKey = new Map<string, RhythmClient>();
  const perMonth: RhythmData['perMonth'] = {};
  const who: Record<string, Set<string>> = {};
  let total = 0;
  for (const i of live) {
    const m = i.issueDate.slice(0, 7);
    if (!inWindow.has(m)) continue;
    const key = i.clientId ?? `name:${i.client}`;
    let c = byKey.get(key);
    if (!c) {
      c = { key, clientId: i.clientId, name: i.client, total: 0, count: 0, months: {}, last: m };
      byKey.set(key, c);
    }
    const cell = (c.months[m] ??= { amount: 0, count: 0 });
    cell.amount += i.gross;
    cell.count += 1;
    c.total += i.gross;
    c.count += 1;
    if (m > c.last) c.last = m;
    const pm = (perMonth[m] ??= { amount: 0, count: 0, clients: 0 });
    pm.amount += i.gross;
    pm.count += 1;
    (who[m] ??= new Set()).add(key);
    total += i.gross;
  }
  for (const [m, set] of Object.entries(who)) perMonth[m]!.clients = set.size;
  const clients = [...byKey.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return { months, cut, clients, byKey, perMonth, total };
}

/** Whether a client is lit by what is hovered in Rhythm (its row, one of its months, or a month column it invoiced in). */
export function clientInFocus(hover: string | null, clientId: string, data: RhythmData | null | undefined) {
  if (!hover) return false;
  if (hover === clientId || hover.startsWith(`${clientId}|`)) return true;
  return hover.startsWith('m:') && !!data?.byKey.get(clientId)?.months[hover.slice(2)];
}

/** The kinds of pick Rhythm makes. */
export const CLIENT_PICKS = ['client', 'month'] as const;

/** Whether a client belongs to a pick made in Rhythm: the client itself, or a month they were invoiced in. */
export function clientMatchesPick(pick: Pick, clientId: string, data: RhythmData | null | undefined) {
  if (pick.kind === 'client') return pick.id === clientId;
  if (pick.kind === 'month') return !data || !!data.byKey.get(clientId)?.months[pick.id];
  return false;
}

/**
 * The Clients table's heading for what each client was invoiced: "Last 12 months", or, when the
 * invoices list was cut short and fewer months were counted, the month the count starts.
 */
export function rhythmColumnLabel(data: RhythmData | undefined): string {
  return data?.cut && data.months[0] ? `Since ${monthYear(data.months[0])}` : 'Last 12 months';
}

/**
 * What the visual's total includes that the Clients table (active clients) doesn't show: invoices
 * to archived clients, and invoices with no client record. So the two totals can be told apart.
 */
export function rhythmBeyondTable(data: RhythmData | undefined, clients: ClientSummary[] | undefined) {
  const out = { archived: 0, archivedTotal: 0, unlinkedTotal: 0 };
  if (!data || !clients) return out;
  const info = new Map(clients.map((c) => [c.id, c]));
  for (const c of data.clients) {
    const s = c.clientId ? info.get(c.clientId) : undefined;
    if (s?.archived) {
      out.archived += 1;
      out.archivedTotal += c.total;
    } else if (!s) out.unlinkedTotal += c.total;
  }
  return out;
}

/** The chip's words for the current pick, from the clients themselves (never from the address). */
export function clientPickLabel(pick: Pick | null, clients: ClientSummary[] | undefined): string | null {
  if (!pick) return null;
  if (pick.kind === 'client') return clients?.find((c) => c.id === pick.id)?.name ?? null;
  return pick.kind === 'month' && MONTH.test(pick.id) ? `Invoiced in ${monthYear(pick.id)}` : null;
}

interface Row { c: RhythmClient; name: string; owed: number; overdue: number; quiet: boolean; archived: boolean; active: number }

export function Rhythm({ data, clients, today, linked, onPick, base, canCreate }: {
  /** Undefined while loading. */
  data: RhythmData | undefined;
  clients: ClientSummary[] | undefined;
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  /** The company's base path, /c/<id>. */
  base: string;
  /** May create quotes and invoices. */
  canCreate: boolean;
}) {
  const [box, W] = useWidth<HTMLDivElement>(980);
  const narrow = W < 720;
  const { hover, setHover, pick } = linked;
  const keys = useRef<HTMLDivElement>(null);
  const roving = useRoving(keys);
  const info = useMemo(() => new Map((clients ?? []).map((c) => [c.id, c])), [clients]);
  const beyond = useMemo(() => rhythmBeyondTable(data, clients), [data, clients]);
  const now = today.slice(0, 7);
  // Quiet: nothing invoiced this month or last.
  const quietBefore = shift(now, -1);

  const all = data?.months ?? [];
  const months = narrow ? all.slice(-6) : all;
  const gap = narrow ? 4 : 5;
  // Squares grow to use the card's width when there are fewer than 12 months to show
  // (a young company), between 22 and 36px; the name, totals and pills keep ~660px.
  const cell = narrow ? 16 : Math.max(22, Math.min(36, Math.floor((W - 660 - gap * (months.length - 1)) / Math.max(1, months.length))));
  const toRow = (c: RhythmClient): Row => {
    const s = c.clientId ? info.get(c.clientId) : undefined;
    return { c, name: s?.name ?? c.name, owed: s?.owed ?? 0, overdue: s?.overdue ?? 0, quiet: c.last < quietBefore, archived: s?.archived ?? false, active: Object.keys(c.months).length };
  };
  const rows = (data?.clients.slice(0, 8) ?? []).map(toRow);
  const rest = data?.clients.slice(8) ?? [];
  const restTotal = rest.reduce((t, c) => t + c.total, 0);
  // One scale for every row: four steps of the largest month any shown client had.
  const max = Math.max(1, ...rows.flatMap((r) => all.map((m) => r.c.months[m]?.amount ?? 0)));
  const level = (v: number) => (v > 0 ? Math.min(4, Math.max(1, Math.ceil((v / max) * 4))) : 0);
  const share = (v: number) => {
    const p = (100 * v) / (data?.total || 1);
    return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
  };
  const fullYear = all.length === 12 && !data?.cut;
  const period = fullYear ? 'over 12 months' : all[0] ? `since ${monthYear(all[0])}` : '';

  const hoverKey = hover?.includes('|') ? hover.slice(0, hover.indexOf('|')) : hover;
  const hoverMonth = hover?.startsWith('m:') ? hover.slice(2) : null;
  const hoverHere = !!hover && (hoverMonth !== null || rows.some((r) => r.c.key === hoverKey));
  const pickedMonth = pick?.kind === 'month' && MONTH.test(pick.id) ? pick.id : null;
  const pickHere = !!pick && (pick.kind === 'client' || !!pickedMonth);
  const rowHot = (r: Row) => hoverHere
    ? hoverMonth ? !!r.c.months[hoverMonth] : hoverKey === r.c.key
    : pickHere ? clientMatchesPick(pick!, r.c.clientId ?? r.c.key, data) : false;
  const colFocus = hoverMonth ?? pickedMonth;

  const pickClient = (r: Row) => { if (r.c.clientId) onPick({ kind: 'client', id: r.c.clientId, label: r.name }); };
  const pickMonth = (m: string) => onPick({ kind: 'month', id: m, label: `Invoiced in ${monthYear(m)}` });

  // ------------------------------------------------------------- readout

  function actionFor(r: Row): ReadoutAction | null {
    if (!r.c.clientId) return null;
    if (r.overdue > 0) return { label: 'See what’s owed', href: `${base}/clients/${r.c.clientId}` };
    if (r.quiet && canCreate && !r.archived) return { label: 'Send a quote', href: `${base}/quotes/new?client=${r.c.clientId}` };
    return { label: 'Open client', href: `${base}/clients/${r.c.clientId}` };
  }
  const owedNote = (r: Row) => (r.overdue ? `${money(r.overdue)} late` : r.owed ? `owes ${money(r.owed)}` : null);
  const quietNote = (r: Row) => `quiet since ${monthFmt(r.c.last, { month: 'long', ...(r.c.last.slice(0, 4) !== now.slice(0, 4) ? { year: 'numeric' } : {}) })}`;
  const rowRead = (r: Row) => ({
    title: r.name,
    detail: [`${money(r.c.total)} ${period}`, `${share(r.c.total)} of invoicing`, `invoiced in ${r.active} of ${all.length} months`, r.quiet ? quietNote(r) : null, owedNote(r)].filter(Boolean).join(' · '),
    action: actionFor(r),
  });
  const cellRead = (r: Row, m: string) => {
    const cell = r.c.months[m];
    return {
      title: `${r.name} · ${monthYear(m)}`,
      detail: [cell ? `${money(cell.amount)} · ${plural(cell.count, 'invoice')}` : 'Nothing invoiced', r.quiet ? quietNote(r) : null, owedNote(r)].filter(Boolean).join(' · '),
      action: actionFor(r),
    };
  };
  const monthRead = (m: string) => {
    const pm = data?.perMonth[m];
    return {
      title: `${monthYear(m)} · ${pm ? money(pm.amount) : 'nothing'} invoiced`,
      detail: pm ? `${plural(pm.count, 'invoice')} to ${plural(pm.clients, 'client')}` : 'No invoices that month',
      action: pickedMonth === m ? null : { label: 'Show these clients', onClick: () => pickMonth(m) },
    };
  };
  function defaultRead() {
    if (!data) return { title: ' ' };
    if (!rows.length) return { title: 'No invoices in the last 12 months', detail: 'Each client gets a row and each month a square, darker where you invoiced more.', action: canCreate ? { label: 'New invoice', href: `${base}/invoices/new` } : null };
    const late = [...rows].filter((r) => r.overdue > 0).sort((a, b) => b.overdue - a.overdue)[0];
    if (late) return { title: `${late.name} owes ${money(late.overdue)} that is late`, detail: `${share(late.c.total)} of your invoicing ${period}${late.owed > late.overdue ? ` · ${money(late.owed)} owed in all` : ''}`, action: actionFor(late) };
    const quiet = rows.find((r) => r.quiet);
    if (quiet) return { title: `${quiet.name} has gone ${quietNote(quiet).replace(/^quiet/, 'quiet')}`, detail: `${money(quiet.c.total)} ${period}, ${share(quiet.c.total)} of your invoicing`, action: actionFor(quiet) };
    const top = rows[0]!;
    return { title: `${top.name} is ${share(top.c.total)} of your invoicing`, detail: `Invoiced in ${top.active} of ${all.length} months · ${money(top.c.total)}`, action: actionFor(top) };
  }

  const hoverRow = hoverKey ? rows.find((r) => r.c.key === hoverKey) : undefined;
  const pickRow = pick?.kind === 'client' ? (() => { const c = data?.byKey.get(pick.id); return c ? toRow(c) : undefined; })() : undefined;
  const readout = hoverMonth
    ? monthRead(hoverMonth)
    : hoverRow
      ? hover!.includes('|') ? cellRead(hoverRow, hover!.slice(hover!.indexOf('|') + 1)) : rowRead(hoverRow)
      : pickRow
        ? rowRead(pickRow)
        : pickedMonth
          ? monthRead(pickedMonth)
          : defaultRead();

  const setHoverTo = (next: string | null) => { if (next !== hover) setHover(next); };

  const sentence = !data
    ? 'Invoicing by client and month. Loading.'
    : !rows.length
      ? 'No invoices in the last 12 months.'
      : `Invoicing by client and month ${period}, darker where more was invoiced. ${rows.map((r) => `${r.name}: ${share(r.c.total)}, invoiced in ${r.active} of ${all.length} months${r.quiet ? `, ${quietNote(r)}` : ''}`).join('; ')}.`;

  const pill = (r: Row) => r.overdue > 0
    ? <span className="chip tone-critical rh-pill"><span className="dot" />{money(r.overdue)} late</span>
    : r.owed > 0 ? <span className="chip rh-pill"><span className="dot" />Owes {money(r.owed)}</span> : null;
  // Beside an owed pill the month is shortened, so the pair always fits without clipping.
  const quietTag = (r: Row) => (r.quiet ? (
    <span className="rh-quiet">Quiet since {monthFmt(r.c.last, { month: 'long' })}{r.c.last.slice(0, 4) !== now.slice(0, 4) ? ` ${r.c.last.slice(0, 4)}` : ''}</span>
  ) : null);
  const head = fullYear ? '12 months' : all[0] ? `Since ${mon(all[0])}` : '';

  return (
    <VizFrame
      label="Rhythm: invoicing by client and month"
      total={!data ? ' ' : data.total ? (
        <>
          <b className="figure">{money(data.total)}</b> invoiced to {plural(data.clients.length, 'client')} {fullYear ? 'in the last 12 months' : period}
          {/* The table below lists active clients: say what this total has that it doesn't. */}
          {beyond.archivedTotal > 0 && <>, including <span className="figure">{money(beyond.archivedTotal)}</span> to {plural(beyond.archived, 'archived client')}</>}
          {beyond.unlinkedTotal > 0 && <>{beyond.archivedTotal > 0 ? ' and' : ', including'} <span className="figure">{money(beyond.unlinkedTotal)}</span> on invoices with no client record</>}
        </>
      ) : 'Nothing invoiced in the last 12 months'}
      aside={rows.length ? (
        <>
          <span className="viz-key rh-scale" aria-hidden>Less<span className="rh-cell rh-l1" /><span className="rh-cell rh-l2" /><span className="rh-cell rh-l3" /><span className="rh-cell rh-l4" />More</span>
          <span>Each square is a month, up to <span className="figure">{money(max)}</span></span>
          {data?.cut && <span>Older months weren’t loaded</span>}
        </>
      ) : null}
      readout={readout}
    >
      <div ref={box} className={narrow ? 'rh rh-narrow' : 'rh'}
        style={{ '--rh-cell': `${cell}px`, '--rh-gap': `${gap}px`, '--rh-cw': `${months.length * cell + Math.max(0, months.length - 1) * gap}px` } as React.CSSProperties}
        data-hovering={hoverHere || pickHere ? true : undefined} data-loading={!data || undefined} onPointerLeave={() => setHoverTo(null)}>
        <div className="rh-row rh-head">
          <span />
          <span className="rh-cells">
            {months.map((m) => (
              <button key={m} type="button" className="rh-month" data-now={m === now || undefined} aria-pressed={pickedMonth === m}
                aria-label={`${monthYear(m)}: ${data?.perMonth[m] ? `${money(data.perMonth[m].amount)} invoiced` : 'nothing invoiced'}. Show the clients invoiced that month.`}
                onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHoverTo(`m:${m}`); }}
                onFocus={() => setHover(`m:${m}`)} onBlur={() => setHover(null)} onClick={() => pickMonth(m)}>
                {narrow ? mon(m).charAt(0) : mon(m)}
              </button>
            ))}
          </span>
          {!narrow && <><span className="rh-colhead">{rows.length ? head : ''}</span><span className="rh-colhead">{rows.length ? 'Share' : ''}</span><span /></>}
        </div>

        <div className="rh-body" role="img" aria-label={sentence}>
        {rows.map((r, i) => (
          <div key={r.c.key} className="rh-row" data-hot={rowHot(r) || undefined} data-picked={(pick?.kind === 'client' && pick.id === r.c.clientId) || undefined}
            onPointerOver={(e) => {
              if (e.pointerType === 'touch') return;
              const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-cell]');
              setHoverTo(cell?.dataset.cell ?? r.c.key);
            }}
            onClick={() => pickClient(r)}>
            <span className="rh-name">
              <span className="rh-name-text">{r.name}</span>
              {narrow && <span className="rh-meta">{money(r.c.total)} · {share(r.c.total)}{r.overdue > 0 ? ' · late' : r.quiet ? ' · quiet' : ''}</span>}
            </span>
            <span className="rh-cells">
              {months.map((m) => {
                const lvl = level(r.c.months[m]?.amount ?? 0);
                const j = all.indexOf(m);
                return (
                  <span key={m} data-cell={`${r.c.key}|${m}`} className={`rh-cell rh-l${lvl}${lvl ? ' viz-enter-pop' : ''}`}
                    data-hot={hover === `${r.c.key}|${m}` || undefined} data-col={colFocus === m || undefined}
                    style={lvl ? ({ '--d': `${i * 30 + j * 12}ms` } as React.CSSProperties) : undefined} />
                );
              })}
            </span>
            {!narrow && (
              <>
                <span className="rh-total">{money(r.c.total)}</span>
                <span className="rh-share">{share(r.c.total)}</span>
                <span className="rh-status">{pill(r)}{quietTag(r)}</span>
              </>
            )}
          </div>
        ))}

        {rest.length > 0 && (
          <div className="rh-row rh-more">
            <span className="rh-name">
              <span className="rh-name-text">+ {plural(rest.length, 'more client')}</span>
              {narrow && <span className="rh-meta">{money(restTotal)} · {share(restTotal)}</span>}
            </span>
            <span className="rh-cells" />
            {!narrow && <><span className="rh-total">{money(restTotal)}</span><span className="rh-share">{share(restTotal)}</span><span /></>}
          </div>
        )}

        {data && rows.length === 0 && (
          <div className="rh-row rh-ghost">
            <span className="rh-name"><span className="rh-ghost-bar" /></span>
            <span className="rh-cells">{months.map((m) => <span key={m} className="rh-cell rh-l0" />)}</span>
            <span className="rh-ghost-text">Your first client’s year will build here.</span>
          </div>
        )}
        </div>
      </div>
      <div className="viz-keys" ref={keys} role="group" aria-label="Clients by invoicing over the year" {...roving}>
        {rows.map((r) => (
          <button key={r.c.key} type="button" aria-pressed={pick?.kind === 'client' && pick.id === r.c.clientId}
            onFocus={() => setHover(r.c.key)} onBlur={() => setHover(null)} onClick={() => pickClient(r)}>
            {r.name}: {money(r.c.total)} {period}, {share(r.c.total)}, invoiced in {r.active} of {all.length} months{r.quiet ? `, ${quietNote(r)}` : ''}{owedNote(r) ? `, ${owedNote(r)}` : ''}
          </button>
        ))}
      </div>
    </VizFrame>
  );
}
