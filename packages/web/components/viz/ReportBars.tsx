'use client';

import { useWidth } from '@/lib/useWidth';
import { type Bars, type BuiltReport, type BuiltRow, figureText, scaleOf } from '@/lib/builtReports';
import { stagger } from '@/lib/motion';
import { useEntrance } from '@/lib/viz/entrance';
import { compactKes, fitText, markAt, VizKeys } from '@/lib/viz/format';

// A built report's lines as plain bars: across, or standing by month. A bar opens the documents behind it.
// One colour: the company's. A bar below zero goes the other way from the line at zero, with its minus sign.

const ROW = 36;
const NARROW = 560;

export function ReportBars({ report, bars, hover, onHover, onOpen, subject }: {
  report: BuiltReport;
  bars: Bars;
  hover: string | null;
  onHover: (id: string | null) => void;
  onOpen: (row: BuiltRow) => void;
  /** What the picture is of: another report fades in, and doesn't grow again. */
  subject: string;
}) {
  const [box, W] = useWidth<HTMLDivElement>(0);
  const unit = report.measures[bars.measure]!.unit;
  const words = report.measures[bars.measure]!.words;
  const entrance = useEntrance(subject, bars.bars.map((b) => b.id));
  const compared = bars.bars.some((b) => b.before !== null);
  const say = (v: number) => (unit === 'money' ? compactKes(v).replace('-', '−') : figureText(v, unit).replace(/ hours?$/, ''));
  const hot = (id: string) => (hover === id ? '' : undefined);
  const enter = (id: string, cls: string) => (entrance.enter(id) ? ` ${cls}` : '');
  const label = `${words}, ${bars.way === 'up' ? 'month by month' : 'one bar for each line'}. The figures are in the table below.`;

  let chart: React.ReactNode = null;
  if (W > 0 && bars.way === 'across') {
    const narrow = W < NARROW;
    const row = narrow ? ROW + 14 : ROW;
    const left = narrow ? 0 : Math.min(240, Math.round(W * 0.3));
    const right = 104;
    const { zero, at } = scaleOf(bars.bars, Math.max(40, W - left - right));
    chart = (
      <svg className="viz-svg rb-svg" width={W} height={row * bars.bars.length + 4} viewBox={`0 0 ${W} ${row * bars.bars.length + 4}`} role="img" aria-label={label} data-hovering={hover ? '' : undefined}>
        {!narrow && <line className="rb-zero" x1={left + zero} x2={left + zero} y1={0} y2={row * bars.bars.length + 4} />}
        {bars.bars.map((b, i) => {
          const y = i * row + 4;
          const top = narrow ? y + 18 : y + 6;
          const [a, z] = [Math.min(zero, at(b.value)), Math.max(zero, at(b.value))];
          return (
            <g key={b.id} className="viz-mark" data-id={b.id} data-hot={hot(b.id)}>
              <rect className="rb-hit" x={0} y={y - 2} width={W} height={row} />
              {/* The names stand above the bars here: the line is drawn beside each bar, not through them. */}
              {narrow && <line className="rb-zero" x1={zero} x2={zero} y1={top - 3} y2={top + 21} />}
              <text className="rb-name" x={0} y={narrow ? y + 12 : y + 20}>{fitText(b.label, narrow ? W : left - 14, 13, 500) ?? ''}</text>
              <rect className={`rb-bar${enter(b.id, 'viz-enter-x')}`} x={left + a} y={top} width={Math.max(b.value ? 2 : 0, z - a)} height={18} rx={4} style={{ '--d': stagger(i, 12, 100) } as React.CSSProperties} />
              {b.before !== null && <line className="rb-before" x1={left + at(b.before)} x2={left + at(b.before)} y1={top - 3} y2={top + 21} />}
              <text className="rb-value" x={W} y={top + 14} textAnchor="end">{say(b.value)}</text>
            </g>
          );
        })}
      </svg>
    );
  } else if (W > 0) {
    const [H, foot, head] = [220, 22, 18];
    const pitch = W / bars.bars.length;
    const width = Math.min(44, Math.max(3, pitch * 0.62));
    const { zero, at } = scaleOf(bars.bars, H - foot - head);
    const yOf = (v: number) => H - foot - at(v);
    const every = Math.ceil(66 / pitch);
    chart = (
      <svg className="viz-svg rb-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} data-hovering={hover ? '' : undefined}>
        <line className="rb-zero" x1={0} x2={W} y1={H - foot - zero} y2={H - foot - zero} />
        {bars.bars.map((b, i) => {
          const x = i * pitch + pitch / 2;
          const [t, u] = [Math.min(yOf(b.value), yOf(0)), Math.max(yOf(b.value), yOf(0))];
          return (
            <g key={b.id} className={b.row ? 'viz-mark' : undefined} data-id={b.row ? b.id : undefined} data-hot={hot(b.id)}>
              <rect className="rb-hit" x={i * pitch} y={0} width={pitch} height={H} />
              <rect className={`rb-bar${enter(b.id, 'viz-enter-y')}`} x={x - width / 2} y={t} width={width} height={Math.max(b.value ? 2 : 0, u - t)} rx={Math.min(4, width / 3)} style={{ '--d': stagger(i, 12, 100) } as React.CSSProperties} />
              {b.before !== null && <line className="rb-before" x1={x - width / 2 - 3} x2={x + width / 2 + 3} y1={yOf(b.before)} y2={yOf(b.before)} />}
              {pitch >= 52 && b.value !== 0 && <text className="rb-value" x={x} y={b.value < 0 ? Math.min(u + 13, H - foot - 2) : t - 5} textAnchor="middle">{say(b.value)}</text>}
              {i % every === 0 && <text className="rb-tick" x={x} y={H - 5} textAnchor={i === 0 && pitch < 60 ? 'start' : 'middle'}>{b.short}</text>}
            </g>
          );
        })}
      </svg>
    );
  }

  const drawn = bars.bars.filter((b) => b.row);
  const open = (id: string | null) => { const b = drawn.find((x) => x.id === id); if (b?.row) onOpen(b.row); };
  return (
    <>
      {compared && (
        <div className="viz-key-row" aria-hidden>
          <span className="viz-key"><i className="rb-sw" />Now</span>
          <span className="viz-key"><i className="rb-sw-before" />Before</span>
        </div>
      )}
      <div ref={box} className="rb-box" onPointerMove={(e) => { const id = markAt(e); if (id !== hover) onHover(id); }} onPointerLeave={() => onHover(null)} onClick={(e) => open(markAt(e))} style={W === 0 ? { minHeight: 80 } : undefined}>
        {entrance.swapped ? <div key={subject} className="viz-swap">{chart}</div> : chart}
      </div>
      <VizKeys label="The bars. Enter opens what is behind one" items={drawn.map((b) => ({ id: b.id, text: `${b.label}: ${figureText(b.value, unit)}` }))} onHover={onHover} onActivate={open} />
      {bars.rest && <p className="small muted">{bars.rest.groups === 1 ? 'One more line is' : `${bars.rest.groups.toLocaleString('en-KE')} more lines are`} not drawn. {bars.rest.groups === 1 ? 'It comes' : 'They come'} to {figureText(bars.rest.value, unit)}.</p>}
    </>
  );
}
