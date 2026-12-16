'use client';

import { ChevronLeft, ChevronRight, Contact, Plus, Settings2, SquareKanban } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useRef, useState } from 'react';
import { CountUp } from '@/components/CountUp';
import { LostReasonDialog, NewDealDialog } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { BoardSkeleton, PageSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { Horizon } from '@/components/viz/Horizon';
import { PickChip } from '@/components/viz/VizFrame';
import { api, ApiError } from '@/lib/api';
import { goneCold, outcomeTone, type Deal, type Person, type Pipeline, type Stage } from '@/lib/crm';
import { type Pick, useLinked } from '@/lib/linked';
import { formatDate, formatMoney } from '@/lib/money';
import { useFlip } from '@/lib/motion';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { bucketOf, DEAL_PICKS, dealMatchesPick, dealPickLabel } from '@/lib/viz/horizon';
import { plural } from '@/lib/viz/format';
import { usePickFilter } from '@/lib/viz/pick';
import { ClientFilterChip } from '@/components/Connected';
import { useClientFilter } from '@/lib/clientFilter';

const COLUMNS: Record<'title' | 'with' | 'stage' | 'owner' | 'close' | 'value' | 'weighted', Column<Deal & { stagePos: number }>> = {
  title: { value: (d) => d.title },
  with: { value: (d) => d.with },
  stage: { value: (d) => d.stagePos },
  owner: { value: (d) => d.owner },
  close: { value: (d) => d.expectedClose, first: 'desc' },
  value: { value: (d) => d.value, first: 'desc' },
  weighted: { value: (d) => d.weighted, first: 'desc' },
};

export default function PipelinePage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <PipelineView />
    </Suspense>
  );
}

function PipelineView() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const { can, me } = useCompany();
  const { data, error, loading, reload, setData } = useApi<Pipeline>(`/v1/companies/${companyId}/crm/pipeline`);
  const { data: people } = useApi<Person[]>(`/v1/companies/${companyId}/crm/people`);
  const [view, setView] = useState<'board' | 'table'>('board');
  const [adding, setAdding] = useState(params.get('new') === '1');
  const [losing, setLosing] = useState<{ deal: Deal; stage: Stage } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const canEdit = can('crm:edit');
  const base = `/c/${companyId}/pipeline`;

  // One pick joins Horizon, the board and the table: a deal, a close month, a stage, or gone cold.
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  const today = data?.today ?? '';
  const stuckDays = data?.stuckDays ?? 30;
  const stages = useMemo(() => data?.stages ?? [], [data]);
  // From a client's page: only that client's deals (?client=), on Horizon, the board and the table.
  // The pick then works within them.
  const clientFilter = useClientFilter(data?.deals, (d) => d.client?.id, (d) => d.client?.name);
  const clientDeals = useMemo(() => clientFilter.rows ?? [], [clientFilter.rows]);
  const picked = usePickFilter(linked, {
    kinds: DEAL_PICKS,
    rows: clientFilter.rows,
    matches: (p, d) => dealMatchesPick(p, d, today, stuckDays),
    label: (p) => dealPickLabel(p, { deal: (id) => data?.deals.find((d) => d.id === id)?.title ?? null, stage: (id) => stages.find((s) => s.id === id)?.name ?? null }, today),
    ready: clientFilter.ready,
    depends: `${today}|${stuckDays}`,
  });
  const pick = picked.pick;
  const deals = useMemo(() => picked.rows ?? [], [picked.rows]);
  const rows = useMemo(() => deals.map((d) => ({ ...d, stagePos: stages.find((s) => s.id === d.stage.id)?.position ?? 0 })), [deals, stages]);
  /** Whether a deal is in focus: hovered itself (a card, a row, a block), or in a hovered Horizon column. */
  const hot = (d: Deal) => !!hover && (hover === d.id || (hover.startsWith('month:') && d.stage.outcome === 'open' && bucketOf(d.expectedClose, today) === hover.slice(6)));
  const { sorted, sort, toggle } = useSort('deals', rows, COLUMNS, { key: 'close', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((x) => x.id).join());

  async function move(deal: Deal, stage: Stage, lostReason?: string) {
    if (stage.id === deal.stage.id) return;
    if (stage.outcome === 'lost' && !lostReason) return setLosing({ deal, stage });
    setMoveError(null);
    // Show the move at once; the server's answer replaces it.
    setData((p) => p && { ...p, deals: p.deals.map((d) => (d.id === deal.id ? { ...d, stage: { id: stage.id, name: stage.name, probability: stage.probability, outcome: stage.outcome } } : d)) });
    try {
      await api(`/v1/companies/${companyId}/crm/deals/${deal.id}/move`, { method: 'POST', body: { stageId: stage.id, ...(lostReason ? { lostReason } : {}) } });
      setAnnounce(`${deal.title} moved to ${stage.name}.`);
    } catch (err) {
      setMoveError(err instanceof ApiError ? err.message : 'The deal could not be moved.');
    }
    reload();
  }

  // The totals count every deal in the company, unless the page shows one client's.
  const open = clientFilter.clientId
    ? (() => {
        const o = clientDeals.filter((d) => d.stage.outcome === 'open');
        return { count: o.length, value: o.reduce((t, d) => t + d.value, 0), weighted: o.reduce((t, d) => t + d.weighted, 0) };
      })()
    : data?.open;

  return (
    <main className="page">
      <div className="row-between">
        <h1 className="title">Pipeline</h1>
        <div className="row">
          <Link className="btn" href={`${base}/leads`}><Contact size={18} aria-hidden /> Leads</Link>
          {can('crm:admin') && <Link className="btn btn-ghost" href={`${base}/stages`}><Settings2 size={18} aria-hidden /> Edit stages</Link>}
          {can('crm:create') && <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={18} aria-hidden /> New deal</button>}
        </div>
      </div>

      <p className="lead">
        {open && open.count > 0 ? (
          <>
            {open.count} open deal{open.count === 1 ? '' : 's'} worth <b className="figure" style={{ color: 'var(--ink)' }}><CountUp value={open.value} format={formatMoney} /></b>.
            {' '}Weighted by each stage’s chance of winning, that is <b className="figure" style={{ color: 'var(--ink)' }}><CountUp value={open.weighted} format={formatMoney} /></b>.
          </>
        ) : data ? 'No open deals yet.' : ' '}
      </p>

      {data?.cut && <p className="small muted" role="note" style={{ marginTop: -8 }}>The board and the table show the first 2,000 deals by expected close; the totals above and on each stage count every deal.</p>}
      <ClientFilterChip filter={clientFilter} />
      {data && open && (
        <Horizon deals={clientDeals} stages={stages} open={open} today={today} stuckDays={stuckDays} linked={linked} onPick={setPick} dealHref={(id) => `${base}/deals/${id}`} />
      )}

      <div className="row-between">
        <div className="viz-tools">
          <div className="segmented" role="group" aria-label="Show the pipeline as">
            <button aria-pressed={view === 'board'} onClick={() => setView('board')}>Board</button>
            <button aria-pressed={view === 'table'} onClick={() => setView('table')}>Table</button>
          </div>
          <PickChip pick={pick} label={picked.chipLabel} onClear={() => setPick(null)} />
        </div>
      </div>

      <ErrorNote message={error ?? moveError} />
      <p className="sr-only" aria-live="polite">{announce}</p>

      {!data && loading ? (
        view === 'board' ? <BoardSkeleton /> : <div className="table-wrap"><table className="table" aria-busy="true"><tbody /></table></div>
      ) : data && data.deals.length === 0 && !loading ? (
        <div className="card empty">
          <SquareKanban size={24} aria-hidden className="muted" />
          <p className="heading">No deals yet</p>
          <p className="muted">Add a deal for a client or a lead, then move it through the stages as it progresses.</p>
          {can('crm:create') && <button className="btn btn-primary" onClick={() => setAdding(true)}>New deal</button>}
        </div>
      ) : view === 'board' ? (
        <Board stages={stages} deals={deals} totals={pick || clientFilter.clientId ? null : data?.totals ?? null} canEdit={canEdit} base={base} onMove={move} onAnnounce={setAnnounce}
          stuckDays={stuckDays} hot={hot} onHover={setHover} pick={pick} onPickStage={(s) => setPick({ kind: 'stage', id: s.id, label: `Deals in ${s.name}` })} />
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="title" sort={sort} onSort={toggle}>Deal</SortTh>
                <SortTh k="with" sort={sort} onSort={toggle}>With</SortTh>
                <SortTh k="stage" sort={sort} onSort={toggle}>Stage</SortTh>
                <SortTh k="owner" sort={sort} onSort={toggle}>Looked after by</SortTh>
                <SortTh k="close" sort={sort} onSort={toggle}>Expected close</SortTh>
                <SortTh k="value" sort={sort} onSort={toggle} num>Value</SortTh>
                <SortTh k="weighted" sort={sort} onSort={toggle} num>Weighted</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((d) => (
                <tr key={d.id} data-key={d.id} className="link" data-hot={hot(d) || undefined} onClick={() => router.push(`${base}/deals/${d.id}`)}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(d.id); }} onPointerLeave={() => setHover(null)}>
                  <td><Link href={`${base}/deals/${d.id}`}>{d.title}</Link></td>
                  <td>{d.with}{d.client?.code && <span className="code" style={{ display: 'block' }}>{d.client.code}</span>}</td>
                  <td>
                    <span className={`chip tone-${outcomeTone(d.stage.outcome)}`}><span className="dot" aria-hidden />{d.stage.name}</span>
                    {d.stage.outcome === 'open' && <span className="code" style={{ marginLeft: 6 }}>{d.stage.probability}%</span>}
                  </td>
                  <td>{d.owner}</td>
                  <td>{d.expectedClose ? formatDate(d.expectedClose) : <span className="muted">Not set</span>}</td>
                  <td className="num figure">{formatMoney(d.value)}</td>
                  <td className="num figure">{formatMoney(d.weighted)}</td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 1 && (
              <tfoot>
                <tr>
                  <td colSpan={5}>Total of these {sorted.length} deals</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, d) => t + d.value, 0))}</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, d) => t + d.weighted, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {adding && data && people && (
        <NewDealDialog
          companyId={companyId}
          stages={stages}
          people={people}
          meId={me.id}
          onClose={() => setAdding(false)}
          onCreated={(d) => {
            setAdding(false);
            setAnnounce(`${d.title} added to ${d.stage.name}.`);
            reload();
          }}
        />
      )}
      {losing && (
        <LostReasonDialog
          deal={losing.deal}
          onCancel={() => setLosing(null)}
          onConfirm={async (reason) => {
            const l = losing;
            setLosing(null);
            await move(l.deal, l.stage, reason);
          }}
        />
      )}
    </main>
  );
}

/**
 * The board: one column per stage, with its count, total and weighted total. A card moves by
 * dragging, by its arrow buttons, or from the keyboard: Space picks it up, the arrows choose a
 * stage, Space or Enter puts it down, Escape cancels. Enter on a card that isn't picked up opens it.
 */
function Board({ stages, deals, totals, canEdit, base, onMove, onAnnounce, stuckDays, hot, onHover, pick, onPickStage }: {
  stages: Stage[];
  deals: Deal[];
  /** Every deal's totals from the server; null when the board shows a pick, whose totals are its own. */
  totals: Pipeline['totals'] | null;
  canEdit: boolean;
  base: string;
  onMove: (deal: Deal, stage: Stage) => void;
  onAnnounce: (s: string) => void;
  stuckDays: number;
  /** Whether a card is in focus (hovered here, in Horizon or in the table). */
  hot: (d: Deal) => boolean;
  onHover: (id: string | null) => void;
  pick: Pick | null;
  /** Show only one open stage's deals, in Horizon and the table too. */
  onPickStage: (s: Stage) => void;
}) {
  const router = useRouter();
  const [lifted, setLifted] = useState<{ id: string; target: number } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const dragging = useRef<string | null>(null);
  // Cards slide to their new stage (moved by the buttons, the keyboard or the server's answer); one
  // dropped with the mouse settles where it landed instead.
  const board = useRef<HTMLDivElement>(null);
  const landed = useRef<string | null>(null);
  useFlip(board, deals.map((d) => `${d.id}:${d.stage.id}`).join(), { land: landed });

  const key = (e: React.KeyboardEvent, d: Deal, at: number) => {
    if (e.target !== e.currentTarget) return; // a key on the card's own buttons
    if (!canEdit) {
      if (e.key === 'Enter') router.push(`${base}/deals/${d.id}`);
      return;
    }
    if (!lifted || lifted.id !== d.id) {
      if (e.key === ' ') {
        e.preventDefault();
        setLifted({ id: d.id, target: at });
        onAnnounce(`Picked up ${d.title}, in ${stages[at]!.name}. Use the left and right arrows to choose a stage, Space to put it down, Escape to cancel.`);
      } else if (e.key === 'Enter') router.push(`${base}/deals/${d.id}`);
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const target = Math.max(0, Math.min(stages.length - 1, lifted.target + (e.key === 'ArrowRight' ? 1 : -1)));
      setLifted({ id: d.id, target });
      onAnnounce(`${stages[target]!.name}${stages[target]!.outcome === 'open' ? `, ${stages[target]!.probability}%` : ''}.`);
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      setLifted(null);
      if (lifted.target !== at) onMove(d, stages[lifted.target]!);
      else onAnnounce(`${d.title} stays in ${stages[at]!.name}.`);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setLifted(null);
      onAnnounce(`Cancelled. ${d.title} stays in ${stages[at]!.name}.`);
    }
  };

  // Each stage's value and weighted value, for the bars under the names: on one scale, the largest stage's value.
  const figures = stages.map((s) => {
    const inStage = deals.filter((d) => d.stage.id === s.id);
    const t = totals?.find((x) => x.stageId === s.id);
    return {
      count: t ? t.count : inStage.length,
      value: t ? t.value : inStage.reduce((sum, d) => sum + d.value, 0),
      weighted: t ? t.weighted : inStage.reduce((sum, d) => sum + d.weighted, 0),
    };
  });
  const largest = Math.max(1, ...figures.map((f) => f.value));

  return (
    <div ref={board} className={`crm-board${dragId ? ' is-dragging' : ''}`} role="list" aria-label="Deals by stage">
      {stages.map((s, i) => {
        const inStage = deals.filter((d) => d.stage.id === s.id);
        const { count, value, weighted } = figures[i]!;
        const target = lifted && lifted.target === i;
        const stagePicked = pick?.kind === 'stage' && pick.id === s.id;
        // The card on the move (dragged, or picked up with the keyboard) and whether it would land here.
        const moving = deals.find((d) => d.id === (dragId ?? lifted?.id));
        const slot = !!moving && moving.stage.id !== s.id && (over === s.id || !!target);
        return (
          <section
            key={s.id}
            role="listitem"
            aria-labelledby={`st-${s.id}`}
            className={`crm-col${over === s.id || target ? ' crm-col-over' : ''}${slot ? ' crm-col-slot' : ''}`}
            onDragOver={(e) => {
              if (!canEdit || !dragging.current) return;
              e.preventDefault();
              setOver(s.id);
            }}
            onDragLeave={(e) => {
              // Moving over a card inside the column is not leaving it.
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setOver((o) => (o === s.id ? null : o));
            }}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const d = deals.find((x) => x.id === dragging.current);
              dragging.current = null;
              setDragId(null);
              if (d && d.stage.id !== s.id) landed.current = d.id;
              if (d) onMove(d, s);
            }}
          >
            <header className="crm-col-head">
              <h2 id={`st-${s.id}`} className="crm-col-name">
                {s.outcome !== 'open' && <span className={`dot crm-dot tone-${outcomeTone(s.outcome)}`} aria-hidden />}
                {s.outcome === 'open' ? (
                  <button type="button" className="crm-col-pick" aria-pressed={stagePicked} title={stagePicked ? 'Show every stage again' : `Show only ${s.name} in Horizon and the table`} onClick={() => onPickStage(s)}>
                    {s.name}<span className="code"> · {s.probability}%</span>
                  </button>
                ) : s.name}
              </h2>
              <span className={`crm-stagebar crm-stagebar-${s.outcome}`} aria-hidden>
                <span className="crm-stagebar-value viz-move" style={{ transform: `scaleX(${value / largest})` }}>
                  <span className="crm-stagebar-weighted viz-move" style={{ transform: `scaleX(${value ? weighted / value : 0})` }} />
                </span>
              </span>
              <p className="small muted">
                <CountUp value={count} format={String} /> · <CountUp className="figure" value={value} format={formatMoney} />
                {s.outcome === 'open' && value > 0 && <> · weighted <CountUp className="figure" value={weighted} format={formatMoney} /></>}
              </p>
            </header>
            <ul className="crm-cards">
              {inStage.map((d) => {
                const up = lifted?.id === d.id;
                const prev = stages[i - 1];
                const next = stages[i + 1];
                return (
                  <li key={d.id} data-key={d.id}>
                    <article
                      className={`crm-card${up ? ' crm-card-up' : ''}${dragId === d.id ? ' crm-card-dragging' : ''}`}
                      data-hot={hot(d) || undefined}
                      onPointerEnter={(e) => { if (e.pointerType !== 'touch') onHover(d.id); }}
                      onPointerLeave={() => onHover(null)}
                      tabIndex={0}
                      aria-roledescription="deal"
                      aria-label={`${d.title}, ${d.with}, ${formatMoney(d.value)}${d.expectedClose ? `, closing ${formatDate(d.expectedClose)}` : ''}${d.stage.outcome === 'open' ? `, ${plural(d.daysInStage, 'day')} in this stage${d.nextDue === null ? ', no next step' : ''}${goneCold(d, stuckDays) ? ', gone cold' : ''}` : ''}`}
                      aria-describedby={canEdit ? 'crm-board-help' : undefined}
                      draggable={canEdit}
                      onDragStart={(e) => {
                        dragging.current = d.id;
                        setDragId(d.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', d.title);
                      }}
                      onDragEnd={() => {
                        dragging.current = null;
                        setDragId(null);
                        setOver(null);
                      }}
                      onKeyDown={(e) => key(e, d, i)}
                      onBlur={() => up && setLifted(null)}
                    >
                      <Link className="crm-card-title" href={`${base}/deals/${d.id}`} tabIndex={-1}>{d.title}</Link>
                      <span className="small muted">{d.with}</span>
                      <span className="crm-card-foot">
                        <span className="figure">{formatMoney(d.value)}</span>
                        <span className="small muted">{d.expectedClose ? formatDate(d.expectedClose) : 'No date'}</span>
                      </span>
                      {d.stage.outcome === 'open' && (
                        <span className={`crm-card-age${goneCold(d, stuckDays) ? ' crm-card-cold' : ''}`}>
                          {d.daysInStage ? `${plural(d.daysInStage, 'day')} here` : 'Here since today'}{d.nextDue === null && ' · No next step'}
                        </span>
                      )}
                      {d.stage.outcome === 'lost' && d.lostReason && <span className="small muted">{d.lostReason}</span>}
                      {d.quote && <span className="small muted">Quote {d.quote.number}</span>}
                      {canEdit && (
                        <span className="crm-card-moves">
                          {prev ? (
                            <button type="button" className="btn btn-ghost btn-sm btn-icon" aria-label={`Move ${d.title} back to ${prev.name}`} title={`Back to ${prev.name}`} onClick={() => onMove(d, prev)}>
                              <ChevronLeft size={16} aria-hidden />
                            </button>
                          ) : <span />}
                          {next && (
                            <button type="button" className="btn btn-ghost btn-sm btn-icon" aria-label={`Move ${d.title} on to ${next.name}`} title={`On to ${next.name}`} onClick={() => onMove(d, next)}>
                              <ChevronRight size={16} aria-hidden />
                            </button>
                          )}
                        </span>
                      )}
                    </article>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      <p id="crm-board-help" className="sr-only">Space picks the deal up; the left and right arrows choose a stage; Space puts it down; Escape cancels. Enter opens the deal. Each deal also has buttons to move it back or on, and its page can move it to any stage.</p>
    </div>
  );
}
