// Keeping words and dots on a chart out of each other's way. Pure geometry, so it can be tested.

export interface Label { x: number; width: number; anchor?: 'start' | 'middle' | 'end' }
const span = (l: Label): [number, number] => {
  const left = l.anchor === 'start' ? l.x : l.anchor === 'end' ? l.x - l.width : l.x - l.width / 2;
  return [left, left + l.width];
};

/** Whether any two labels on one line come closer than `gap`. */
export function collide(labels: Label[], gap = 8): boolean {
  const s = labels.map(span).sort((a, b) => a[0] - b[0]);
  return s.some((b, i) => i > 0 && b[0] < s[i - 1]![1] + gap);
}

/** The labels that fit inside `max` without touching, taken in the order given: put the ones that matter most first. */
export function fitLabels<T extends Label>(labels: T[], max: number, gap = 8): T[] {
  const kept: T[] = [];
  for (const l of labels) {
    const [a, b] = span(l);
    if (a >= 0 && b <= max && !collide([...kept, l], gap)) kept.push(l);
  }
  return kept;
}

/**
 * Heights for dots whose place across is fixed (a date): each takes the free height nearest its own
 * starting one, or the least crowded where the band is full. Same answer every time.
 */
export function placeDots(dots: { x: number; r: number }[], top: number, bottom: number): number[] {
  const starts = [0.38, 0.72, 0.5, 0.82, 0.3, 0.64, 0.46, 0.88, 0.58, 0.34];
  const done: { x: number; y: number; r: number }[] = [];
  for (const [n, d] of dots.entries()) {
    const lo = top + d.r;
    const hi = Math.max(lo, bottom - d.r);
    const want = Math.min(hi, Math.max(lo, top + starts[n % starts.length]! * (bottom - top)));
    let best = { y: want, cost: Infinity };
    for (let y = lo; y <= hi; y += 3) {
      const over = done.reduce((t, o) => t + Math.max(0, o.r + d.r + 2 - Math.hypot(o.x - d.x, o.y - y)), 0);
      const cost = over * 1000 + Math.abs(y - want);
      if (cost < best.cost) best = { y, cost };
    }
    done.push({ ...d, y: best.y });
  }
  return done.map((o) => o.y);
}

/** Which dots have room for their own figure: nothing drawn later covers it, and no two figures touch. */
export function readableDots(dots: { x: number; y: number; r: number }[], width: number, height = 11): boolean[] {
  const ok: boolean[] = [];
  dots.forEach((d, i) => {
    const near = (o: { x: number; y: number }, w: number, h: number) => Math.abs(o.x - d.x) < w && Math.abs(o.y - d.y) < h;
    ok.push(d.r * 2 >= width && !dots.some((o, j) => (j > i && near(o, o.r + width / 2 - 2, o.r + height / 2 - 2)) || (j < i && ok[j] && near(o, width, height))));
  });
  return ok;
}
