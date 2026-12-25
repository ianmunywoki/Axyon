'use client';

import { useMemo } from 'react';
import { CountTo } from '@/components/viz/CountTo';
import { DayBand } from '@/components/viz/DayBand';
import { type ReadoutAction, VizFrame } from '@/components/viz/VizFrame';
import type { Linked, Pick } from '@/lib/linked';
import { stagger } from '@/lib/motion';
import { amt } from '@/lib/periods';
import { accountName, coverageWords, type StatementImport, type StatementsList } from '@/lib/statements';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { type KeyItem, markAt, plural, VizKeys } from '@/lib/viz/format';
import { BAR, layoutChain } from '@/lib/viz/statementChain';
import { dateSpan, daysIn } from '@/lib/viz/time';
import '@/app/statements.css';

// Dates covered: which days each account's statements show, one lane an account. A bar is a
// statement; where two overlap, one sits above the other. Where a statement doesn't start from the
// balance the last one ended on, the days between are outlined: lines are missing there.

export const CHAIN_PICKS = ['statement', 'account'] as const;

const TOP = 18;

export function StatementChain({ list, linked, onPick, href, importHref }: {
  list: StatementsList;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  href: (id: string) => string;
  /** Where to import a statement for an account, for people who can. */
  importHref?: (accountId: string) => string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(760);
  const narrow = W < 720;
  const left = 132;
  const right = 84;
  const { hover, setHover, pick } = linked;
  const l = useMemo(() => layoutChain(list, left, Math.max(left + 200, W - right), TOP), [list, W]);
  const byId = useMemo(() => new Map(list.imports.map((i) => [i.id, i])), [list.imports]);
  const { enter } = useEntrance('chain', l ? l.bars.map((b) => b.id) : null);
  const accounts = list.accounts.filter((a) => a.coverage.runs.length);
  const live = list.imports.filter((i) => i.status === 'live');
  const lines = live.reduce((t, i) => t + i.own, 0);
  const gaps = accounts.reduce((t, a) => t + a.coverage.gaps.length, 0);
  const nameOf = (id: string) => list.accounts.find((a) => a.id === id)?.name ?? '';
  const isPicked = (kind: string, id: string) => pick?.kind === kind && pick.id === id;
  const pickStatement = (i: StatementImport) => onPick({ kind: 'statement', id: i.id, label: `${nameOf(i.accountId)}, ${dateSpan(i.from, i.to)}` });
  const lit = (id: string, accountId: string) => (hover ? hover === id || hover === `account:${accountId}` : pick ? isPicked('statement', id) || isPicked('account', accountId) : false);

  const read = (id: string): { title: string; detail?: string; action?: ReadoutAction } | null => {
    const i = byId.get(id);
    if (!i) return null;
    return {
      title: `${nameOf(i.accountId)} · ${dateSpan(i.from, i.to)} · ${plural(i.lines, 'line')}`,
      detail: i.opening !== null && i.closing !== null ? `Opens with KES\u00a0${amt(i.opening)}, closes with KES\u00a0${amt(i.closing)}${i.seen ? ` · ${plural(i.seen, 'line')} also on an earlier statement` : ''}` : 'No balances on this statement',
      action: { label: 'Open statement', href: href(i.id) },
    };
  };
  const readAccount = (id: string) => {
    const a = list.accounts.find((x) => x.id === id);
    if (!a) return null;
    return { title: accountName(a), detail: coverageWords(a.coverage, a.hasBalance), action: importHref && !a.archived ? { label: 'Import a statement', href: importHref(a.id) } : null };
  };
  const focus = hover ?? (pick ? (pick.kind === 'account' ? `account:${pick.id}` : pick.id) : null);
  const readout = (focus && (focus.startsWith('account:') ? readAccount(focus.slice(8)) : read(focus)))
    || (gaps ? { title: `${plural(gaps, 'gap')} to fill`, detail: 'Lines are missing where one statement doesn’t start from the balance the last one ended on.', action: null }
      : { title: accounts.length === 1 ? 'No gaps' : 'No gaps on any account', detail: accounts.every((a) => a.hasBalance) ? 'Every balance follows from the one before it.' : 'Accounts whose statements have no balances can’t be checked for missing lines.', action: null });

  const items: KeyItem[] = l ? l.bars.map((b) => {
    const i = byId.get(b.id)!;
    return { id: b.id, text: `${nameOf(b.accountId)}, ${dateSpan(i.from, i.to)}, ${plural(i.lines, 'line')}`, pressed: isPicked('statement', b.id) };
  }) : [];
  const sentence = `Dates covered by the statements of ${plural(accounts.length, 'account')}. ${accounts.map((a) => `${a.name}: ${coverageWords(a.coverage, a.hasBalance)}`).join(' ')}`;

  return (
    <VizFrame
      label="Dates covered by each account’s statements"
      total={<><b><CountTo value={lines} format={(n) => n.toLocaleString('en-KE')} /></b> {lines === 1 ? 'line' : 'lines'} from {plural(live.length, 'statement')}</>}
      aside={gaps ? <span className="viz-key"><svg width="18" height="10" aria-hidden><rect className="sc-gap" x={1} y={1} width={16} height={8} rx={4} /></svg> Lines missing</span> : null}
      readout={readout}
    >
      <div ref={box} className="sc">
        {!narrow && l && (
          <svg className="viz-svg sc-svg" width={W} height={TOP + l.height + 24} viewBox={`0 0 ${W} ${TOP + l.height + 24}`} role="img" aria-label={sentence} data-hovering={hover || pick ? '' : undefined}
            onPointerMove={(e) => {
              if (e.pointerType === 'touch') return;
              const id = markAt(e);
              if (id !== hover) setHover(id);
            }}
            onPointerLeave={() => setHover(null)}>
            <DayBand from={l.from} to={l.to} today={list.asOf} x0={left} x1={Math.max(left + 200, W - right)} y0={TOP} y1={TOP + l.height} labels={daysIn(l.from, l.to).length > 100 ? 'months' : 'weeks'} />
            {l.lanes.some((lane) => lane.closing !== null) && <text x={W} y={TOP - 7} textAnchor="end">Closes with</text>}
            {l.lanes.map((lane, n) => (
              <g key={lane.accountId}>
                {n > 0 && <line className="sc-rule" x1={0} x2={W} y1={lane.top + 0.5} y2={lane.top + 0.5} />}
                <text className="sc-name" x={0} y={lane.top + lane.height / 2 + 4}>{lane.name.length > 18 ? `${lane.name.slice(0, 17)}…` : lane.name}<title>{lane.name}</title></text>
                {lane.closing !== null && <text className="sc-close" x={W} y={lane.closingY + BAR - 2} textAnchor="end">{Math.round(lane.closing / 100).toLocaleString('en-KE')}</text>}
              </g>
            ))}
            {l.gaps.map((g) => <rect key={`${g.accountId}${g.after}`} className="sc-gap" data-soft={g.shows ? undefined : ''} x={g.x + 0.75} y={g.y + 0.75} width={Math.max(3, g.w - 1.5)} height={g.h - 1.5} rx={Math.min(5, g.w / 2)} />)}
            {l.bars.map((b, n) => (
              <g key={b.id} className={enter(b.id) ? 'viz-enter-x' : undefined} style={{ '--d': stagger(n) } as React.CSSProperties}>
                <rect className="viz-mark sc-bar" data-id={b.id} data-hot={lit(b.id, b.accountId) || undefined} data-picked={isPicked('statement', b.id) || undefined}
                  x={b.x + 0.75} y={b.y} width={Math.max(3, b.w - 1.5)} height={BAR} rx={Math.min(6, b.w / 2)} onClick={() => pickStatement(byId.get(b.id)!)} />
              </g>
            ))}
          </svg>
        )}
        <ul className="sc-says">
          {accounts.map((a) => (
            <li key={a.id}>
              <button type="button" aria-pressed={isPicked('account', a.id)} onClick={() => onPick({ kind: 'account', id: a.id, label: a.name })}
                onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(`account:${a.id}`); }} onPointerLeave={() => setHover(null)} onFocus={() => setHover(`account:${a.id}`)} onBlur={() => setHover(null)}>
                <b>{accountName(a)}</b> · {coverageWords(a.coverage, a.hasBalance)}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <VizKeys label="Statements, by account" items={items} onHover={setHover} onActivate={(id) => pickStatement(byId.get(id)!)} />
    </VizFrame>
  );
}
