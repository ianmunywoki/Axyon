/**
 * The picture behind sign-in: "Ink and Echo", drawn as "Layered Ink" (Ian's choice, 23 Dec 2026).
 *
 * The light lies underneath. Over it is dark ink, cut along the echoes of the A's fold: the ink
 * between two rings is a sheet of its own, so the sheets can drift and lean apart, deepest at the
 * mark. Everything here is plain markup from the server; app/auth.css draws it still,
 * app/auth-motion.css moves it, and lib/authMotion.ts adds the pointer and the ripple.
 *
 * The colours are written in the drawing, never read from a company's look. The mark here is the
 * redrawn one, for these pages only: everywhere else Axyon's logo is AxyonLogo.
 */

const INK = '#080d2b';

/** Deepest first in `k`, drawn from the outside in. `lean` is in px at the window's edge; `dip` is how far a ripple draws the sheet in. */
export const SHEETS = [
  { k: 4, dip: 0.003, lean: 2.8, box: '-249 445 1359 647', origin: '679.6px 577.0px', d: 'M-244.5 1092.0L122.0 603.4A385.7 385.7 0 0 1 739.2 603.4L1105.7 1092.0ZM-157.2 1092.0L177.9 645.2A315.9 315.9 0 0 1 683.3 645.2L1018.4 1092.0Z' },
  { k: 3, dip: 0.0055, lean: 7.0, box: '-148 526 1157 566', origin: '578.6px 496.0px', d: 'M-143.2 1092.0L186.8 652.0A304.7 304.7 0 0 1 674.4 652.0L1004.4 1092.0ZM-73.4 1092.0L231.5 685.5A248.9 248.9 0 0 1 629.7 685.5L934.6 1092.0Z' },
  { k: 2, dip: 0.0085, lean: 13.0, box: '-58 597 978 495', origin: '488.6px 425.0px', d: 'M-54.0 1092.0L243.9 694.8A233.4 233.4 0 0 1 617.3 694.8L915.2 1092.0ZM1.9 1092.0L279.7 721.6A188.7 188.7 0 0 1 581.5 721.6L859.3 1092.0Z' },
  { k: 1, dip: 0.012, lean: 21.0, box: '24 663 813 429', origin: '406.6px 359.0px', d: 'M28.8 1092.0L296.9 734.5A167.1 167.1 0 0 1 564.3 734.5L832.4 1092.0ZM73.5 1092.0L325.5 756.0A131.4 131.4 0 0 1 535.7 756.0L787.7 1092.0Z' },
  { k: 0, dip: 0.016, lean: 28.0, box: '106 729 649 363', origin: '324.6px 293.0px', d: 'M110.9 1092.0L349.5 774.0A101.4 101.4 0 0 1 511.7 774.0L750.2 1092.0Z' },
] as const;

/** The page of ink around the sheets, and the finer rings cut straight into it. */
const HOLE = 'M-202.0 1022.0L115.6 598.5A393.8 393.8 0 0 1 745.6 598.5L1063.2 1022.0Z';
const RINGS = [
  { d: 'M-344.8 1062.0L43.4 544.4A484.0 484.0 0 0 1 817.8 544.4L1206.0 1062.0', w: 5.8 },
  { d: 'M-487.4 1062.0L-47.8 476.0A598.1 598.1 0 0 1 909.0 476.0L1348.6 1062.0', w: 4.17 },
  { d: 'M-662.3 1062.0L-159.8 392.0A738.0 738.0 0 0 1 1021.0 392.0L1523.5 1062.0', w: 3.0 },
  { d: 'M-878.6 1062.0L-298.3 288.2A911.1 911.1 0 0 1 1159.5 288.2L1739.8 1062.0', w: 2.16 },
] as const;

/** The A of the mark, cut through the innermost sheet so the light shows through it. */
const FOLD = 'M120.25 92L81 39.67L41.75 92L8 92L65 16A20 20 0 0 1 97 16L107.5 30';
const MARK_AT = 'translate(220 762) scale(2.6)';
const HAZE = [[0, 0.3], [0.12, 0.255], [0.25, 0.2], [0.38, 0.15], [0.5, 0.105], [0.62, 0.068], [0.74, 0.038], [0.86, 0.015], [1, 0]] as const;

function Sheet({ sheet }: { sheet: (typeof SHEETS)[number] }) {
  const [x, y, w, h] = sheet.box.split(' ').map(Number) as [number, number, number, number];
  const ink = (
    <>
      <path d={sheet.d} fillRule="evenodd" fill={INK} />
      <path d={sheet.d} fillRule="evenodd" fill="url(#auth-haze)" />
    </>
  );
  return (
    <div
      className={`auth-sheet auth-sheet-${sheet.k}`}
      data-dip={sheet.dip}
      style={{ left: x, top: y, width: w, height: h, transformOrigin: sheet.origin, '--lean': sheet.lean } as React.CSSProperties}
    >
      <svg className="auth-sheet-ink" viewBox={sheet.box} width={w} height={h} focusable="false">
        {sheet.k !== 0 ? ink : (
          <>
            <defs>
              <mask id="auth-fold" maskUnits="userSpaceOnUse" x={x} y={y} width={w} height={h}>
                <path d={sheet.d} fill="#fff" />
                <path d={FOLD} transform={MARK_AT} fill="none" stroke="#000" strokeWidth={16} strokeLinecap="round" strokeLinejoin="round" />
              </mask>
            </defs>
            <g mask="url(#auth-fold)">{ink}</g>
          </>
        )}
      </svg>
      {sheet.k === 0 && <Mark left={220 - x} top={762 - y} />}
    </div>
  );
}

/**
 * The X, the dot and the slash, lying on the innermost sheet. A layer of its own: drawing the X paints
 * it again on every frame, and the ink under it must never be repainted, or it can arrive a moment
 * late and leave the light bare.
 */
function Mark({ left, top }: { left: number; top: number }) {
  return (
    <svg className="auth-mark" viewBox="0 0 163 100" width={423.8} height={260} focusable="false" fill="#f2f3f5" style={{ left, top }}>
      <path className="auth-mark-x" d="M148 8L119.5 46L154 92" pathLength={1} fill="none" stroke="#f2f3f5" strokeWidth={16} strokeLinecap="round" strokeLinejoin="round" />
      <circle className="auth-mark-dot" cx={81} cy={69} r={6.6} />
      <path className="auth-mark-dot" d="M71.2 98.6L88.2 98.6Q89.2 98.6 89.8 97.8L98.9 85.7Q99.8 84.5 98.9 83.3L92 74.1Q90.6 72.3 89.2 74.1L71.2 98.6Z" />
    </svg>
  );
}

function Band({ className }: { className: string }) {
  return <div className={`auth-echo ${className}`}><i className="arc" /><i className="leg leg-l" /><i className="leg leg-r" /></div>;
}

export function AuthInk() {
  return (
    <>
      <div className="auth-stage" aria-hidden="true">
        <div className="auth-under">
          <div className="auth-base" />
          <div className="auth-light auth-light-1" />
          <div className="auth-light auth-light-2" />
          <div className="auth-breath" />
          <div className="auth-lamp" />
          <div className="auth-bands">
            <Band className="auth-echo-beat" />
            <Band className="auth-echo-ripple" />
          </div>
        </div>
        <div className="auth-sheets">
          <svg width={0} height={0} focusable="false" style={{ position: 'absolute' }}>
            <defs>
              <radialGradient id="auth-haze" gradientUnits="userSpaceOnUse" cx={431} cy={895} r={760}>
                {HAZE.map(([at, a]) => <stop key={at} offset={at} stopColor="#2d4bd8" stopOpacity={a} />)}
              </radialGradient>
            </defs>
          </svg>
          {SHEETS.map((s) => <Sheet key={s.k} sheet={s} />)}
          <svg className="auth-page" viewBox="0 0 2880 1800" width={2880} height={1800} focusable="false">
            <defs>
              <clipPath id="auth-above"><rect width={2880} height={1022} /></clipPath>
              <mask id="auth-hole" maskUnits="userSpaceOnUse" x={0} y={0} width={2880} height={1800}>
                <rect width={2880} height={1800} fill="#fff" />
                <path d={HOLE} fill="#000" />
                <g fill="none" stroke="#000" clipPath="url(#auth-above)">
                  {RINGS.map((r) => <path key={r.w} d={r.d} strokeWidth={r.w} />)}
                </g>
              </mask>
            </defs>
            <g mask="url(#auth-hole)">
              <rect width={2880} height={1800} fill={INK} />
              <rect width={2880} height={1800} fill="url(#auth-haze)" />
            </g>
          </svg>
        </div>
        <div className="auth-horizon" />
      </div>
      <div className="auth-fog" aria-hidden="true" />
    </>
  );
}
