/**
 * The outline of a page while it loads, instead of a blank screen or a lone "Loading…". It fades in
 * only after a moment (motion.css), so a quick load shows nothing at all. Screen readers hear "Loading".
 * Tables that are still loading draw their own outline rows (motion.css, `aria-busy` on the table).
 */
export function PageSkeleton({ narrow = false, rows = 6 }: { narrow?: boolean; rows?: number }) {
  return (
    <main className={`page${narrow ? ' page-narrow' : ''} sk-page`} aria-busy="true">
      <span className="sr-only" role="status">Loading…</span>
      <div className="sk-head" aria-hidden>
        <span className="sk sk-title" />
        <span className="sk sk-line" />
      </div>
      <SkeletonRows rows={rows} />
    </main>
  );
}

/** A card of outline rows, for a part of a page that is still loading. */
export function CardSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="sk-solo" aria-busy="true">
      <span className="sr-only" role="status">Loading…</span>
      <SkeletonRows rows={rows} />
    </div>
  );
}

function SkeletonRows({ rows }: { rows: number }) {
  return (
    <div className="card sk-card" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="sk-row">
          <span className="sk" style={{ width: `${[38, 52, 30, 46, 34, 42][i % 6]}%` }} />
          <span className="sk sk-end" />
        </span>
      ))}
    </div>
  );
}

/** The pipeline board's columns in outline while the deals load. */
export function BoardSkeleton({ columns = 5 }: { columns?: number }) {
  return (
    <div className="crm-board" aria-hidden>
      {Array.from({ length: columns }, (_, i) => (
        <div key={i} className="crm-col sk-col">
          <span className="sk sk-line" style={{ width: '60%' }} />
          {Array.from({ length: 3 - (i % 2) }, (_, j) => <span key={j} className="sk sk-block" />)}
        </div>
      ))}
    </div>
  );
}
