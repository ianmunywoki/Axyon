'use client';

import { useState } from 'react';
import type { Linked, Pick } from '@/lib/linked';
import { formatDate } from '@/lib/money';
import { stagger, useReveal } from '@/lib/motion';
import { hours as hoursText } from '@/lib/projects';
import { useWidth } from '@/lib/useWidth';
import { useEntrance } from '@/lib/viz/entrance';
import { fitText, markAt, plural, VizKeys } from '@/lib/viz/format';
import { type LdKind, type LdRow, type LdTask, loadLayout, loadRows, loadTotals } from '@/lib/viz/load';
import { NOBODY, type PcProject, projectMatches } from '@/lib/viz/pace';
import { keyOf, parseKey } from '@/lib/viz/pick';
import { dayNum } from '@/lib/viz/time';
import { CountTo } from './CountTo';
import { Readout } from './VizFrame';
import '@/app/viz-projects.css';

// Load: who is carrying the most open and late project work. A quieter second section under the
// projects table. Each block is an open task in a project; a block lights its project's row and
// bar, and picking a name shows the projects where that person has open tasks.

const NARROW = 720;
const KIND_CLASS: Record<LdKind, string> = { late: 'ld-late', soon: 'ld-soon', later: 'ld-later', none: 'ld-none' };

export function Load({ tasks, hoursBy, projects, today, linked, onPick, taskHref }: {
  /** Open tasks (GET /tasks?open=true); personal tasks are left out here. */
  tasks: LdTask[];
  /** Hours logged this week by person (GET /time/by-person); empty while loading or refused. */
  hoursBy: Map<string, number>;
  projects: PcProject[];
  today: string;
  linked: Linked;
  onPick: (p: Pick | null) => void;
  taskHref: (id: string) => string;
}) {
  const reveal = useReveal<HTMLElement>();
  const [box, measured] = useWidth<HTMLDivElement>(0);
  const W = measured;
  const narrow = W > 0 && W < NARROW;
  const { hover, setHover, pick } = linked;
  const [hotTask, setHotTask] = useState<string | null>(null);
  const rows = loadRows(tasks, today);
  const entrance = useEntrance('load', rows.flatMap((r) => r.tasks.map((t) => t.task.id)));
  if (!rows.length) return null;

  const hk = parseKey(hover);
  const ownPick = pick && ['project', 'state', 'person'].includes(pick.kind) ? pick : null;
  const key = hk && ['project', 'state', 'person'].includes(hk.kind) ? hk : ownPick ? { kind: ownPick.kind, id: ownPick.id } : null;
  const projectOf = (id: string | null) => (id ? projects.find((p) => p.id === id) : undefined);
  const blockLit = (r: LdRow, t: LdTask) => {
    if (!key) return false;
    if (key.kind === 'person') return r.key === key.id;
    const p = projectOf(t.projectId);
    return !!p && projectMatches(key, p);
  };
  const rowLit = (r: LdRow) => !!key && key.kind === 'person' && key.id === r.key;
  const dimming = !!key && rows.some((r) => rowLit(r) || r.tasks.some((t) => blockLit(r, t.task)));

  const pickPerson = (r: LdRow) => onPick({ kind: 'person', id: r.key, label: r.key === NOBODY ? 'Tasks nobody has yet' : `${r.name}’s projects` });
  const label = (r: LdRow) => {
    const h = r.key === NOBODY ? null : hoursBy.get(r.key) ?? 0;
    return [`${r.open} open`, r.late ? `${r.late} late` : '', h === null ? '' : `${hoursText(h)} h logged this week`].filter(Boolean).join(' · ');
  };

  // ------------------------------------------------------------ readout
  const task = hotTask ? rows.flatMap((r) => r.tasks).find((t) => t.task.id === hotTask)?.task : undefined;
  const hotRow = hk?.kind === 'person' ? rows.find((r) => r.key === hk.id) : undefined;
  const pickedRow = ownPick?.kind === 'person' ? rows.find((r) => r.key === ownPick.id) : undefined;
  const taskWords = (t: LdTask) => {
    const late = t.dueDate && t.dueDate < today ? dayNum(today) - dayNum(t.dueDate) : 0;
    const due = t.dueDate ? `due ${formatDate(t.dueDate).replace(/ \d{4}$/, '')}${late ? `, ${plural(late, 'day')} late` : ''}` : 'no due date';
    return { title: `${t.title} · ${t.projectName ?? ''}`, detail: [due, t.assigneeName ?? 'nobody yet'].join(' · '), action: { label: 'Open task', href: taskHref(t.id) } };
  };
  const rowWords = (r: LdRow) => ({
    title: r.key === NOBODY ? `Nobody has ${plural(r.open, 'task')} yet` : `${r.name}: ${label(r)}`,
    detail: r.tasks[0] ? `First: ${r.tasks[0].task.title}` : undefined,
    action: ownPick?.kind === 'person' && ownPick.id === r.key
      ? { label: 'Show every project', onClick: () => onPick(null) }
      : { label: 'Show their projects', onClick: () => pickPerson(r) },
  });
  const top = rows[0]!;
  const readout = task ? taskWords(task) : hotRow ? rowWords(hotRow) : pickedRow ? rowWords(pickedRow) : {
    title: top.late ? `${top.key === NOBODY ? 'Unassigned work' : top.name} has the most late work` : `${top.key === NOBODY ? 'Unassigned work' : top.name} has the most open work`,
    detail: label(top),
    action: { label: 'Show their projects', onClick: () => pickPerson(top) },
  };

  const t = loadTotals(rows);
  const keys = rows.map((r) => ({
    id: keyOf('person', r.key),
    text: `${r.key === NOBODY ? 'Nobody yet' : r.name}: ${r.open} open, ${r.late} late${r.key === NOBODY ? '' : `, ${hoursText(hoursBy.get(r.key) ?? 0)} hours this week`}`,
    pressed: ownPick?.kind === 'person' && ownPick.id === r.key,
  }));

  const events = {
    onPointerMove: (e: React.PointerEvent) => {
      const id = markAt(e);
      if (id !== hover) setHover(id);
      const tk = markAt(e, 'data-task');
      if (tk !== hotTask) setHotTask(tk);
    },
    onPointerLeave: () => {
      setHover(null);
      setHotTask(null);
    },
    onClick: (e: React.MouseEvent) => {
      const k = parseKey(markAt(e));
      if (!k) return;
      if (k.kind === 'person') {
        const r = rows.find((x) => x.key === k.id);
        if (r) pickPerson(r);
      } else if (k.kind === 'project') {
        const p = projectOf(k.id);
        if (p) onPick({ kind: 'project', id: p.id, label: p.name });
      }
    },
  };

  let chart: React.ReactNode = null;
  if (W > 0) {
    const L = loadLayout(rows, W, narrow);
    let n = 0;
    chart = (
      <svg className="viz-svg ld-svg" width={W} height={L.height} viewBox={`0 0 ${W} ${L.height}`} role="img"
        aria-label={`Open tasks in projects by who carries them, late first: ${t.open} open across ${plural(t.people, 'person', 'people')}, ${t.late} late. Personal tasks are not counted.`}
        data-hovering={dimming ? '' : undefined} {...events}>
        {L.rows.map((rl) => {
          const r = rl.row;
          const on = rowLit(r);
          const last = rl.blocks[rl.blocks.length - 1];
          return (
            <g key={r.key} className="ld-row">
              <g className="viz-mark ld-name" data-id={keyOf('person', r.key)} data-hot={on ? '' : undefined}>
                <rect className="ld-hit" x={0} y={rl.y} width={narrow ? W : 144} height={narrow ? 20 : rl.h} rx={6} />
                <text x={2} y={rl.nameY} className={r.key === NOBODY ? 'ld-nobody' : undefined}>{fitText(r.key === NOBODY ? 'Nobody yet' : r.name, narrow ? W - 4 : 138, 12, 500) ?? ''}</text>
              </g>
              {rl.blocks.map((b) => {
                const i = n++;
                const lit = blockLit(r, b.task) || on;
                return (
                  <rect key={b.task.id} className={`viz-mark ld-block ${KIND_CLASS[b.kind]}${entrance.enter(b.task.id) ? ' viz-enter-pop' : ''}`}
                    data-id={b.task.projectId ? keyOf('project', b.task.projectId) : undefined} data-task={b.task.id} data-hot={lit ? '' : undefined}
                    x={b.x + (b.kind === 'none' ? 0.75 : 0)} y={b.y + (b.kind === 'none' ? 0.75 : 0)}
                    width={L.size - (b.kind === 'none' ? 1.5 : 0)} height={L.size - (b.kind === 'none' ? 1.5 : 0)} rx={4}
                    style={{ '--d': stagger(i, 6, 100) } as React.CSSProperties} />
                );
              })}
              {rl.overflow > 0 && last && <text className="ld-over" x={last.x + L.size + 6} y={last.y + L.size - 2}>+{rl.overflow}</text>}
              <text className="ld-label" x={rl.labelX} y={rl.labelY}>
                <tspan>{r.open} open</tspan>
                {r.late > 0 && <tspan className="ld-late-text"> · {r.late} late</tspan>}
                {r.key !== NOBODY && <tspan> · {hoursText(hoursBy.get(r.key) ?? 0)} h logged this week</tspan>}
              </text>
            </g>
          );
        })}
      </svg>
    );
  }

  return (
    <section ref={reveal} className="card ld-card" aria-labelledby="ld-h">
      <div className="ld-head">
        <h2 id="ld-h" className="heading ld-title">Who is carrying what</h2>
        <div className="viz-total">
          <CountTo value={t.open} /> open {t.open === 1 ? 'task' : 'tasks'} across <CountTo value={t.people} /> {t.people === 1 ? 'person' : 'people'}
          {t.late > 0 && <> · <CountTo value={t.late} /> late</>}
        </div>
      </div>
      <div className="viz-key-row" aria-hidden>
        <span className="viz-key"><i className="ld-sw ld-late" />Late</span>
        <span className="viz-key"><i className="ld-sw ld-soon" />Due within 7 days</span>
        <span className="viz-key"><i className="ld-sw ld-later" />Due later</span>
        <span className="viz-key"><i className="ld-sw ld-none" />No due date</span>
      </div>
      <div ref={box} className="ld-box" style={W === 0 ? { minHeight: 80 } : undefined}>{chart}</div>
      <VizKeys label="Open project work by person" items={keys} onHover={setHover} onActivate={(id) => {
        const k = parseKey(id);
        const r = k ? rows.find((x) => x.key === k.id) : undefined;
        if (r) pickPerson(r);
      }} />
      <Readout {...readout} />
    </section>
  );
}
