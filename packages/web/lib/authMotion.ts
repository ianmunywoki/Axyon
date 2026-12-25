/**
 * The parts of the sign-in picture's motion that need a script: it leans a little with a mouse
 * pointer, one ripple runs out through it when a field takes focus or the main button is pressed, and
 * where the mark starts below the fold, its X waits to be seen before it draws itself.
 * Everything else is CSS (app/auth-motion.css), and the page is complete without this file.
 *
 * What it must never do: say anything about what is typed, or about how a sign-in went. So it hears
 * pointer moves, focus, clicks, and the page being hidden or brought back, and nothing else: no key or input events, no
 * field's value, no error, no request. Focus and a press of the button come before any answer.
 */

/** At most one ripple in this time (ms). */
export const RIPPLE_GAP = 1600;

/** The echo that leaves the mark by itself (auth-motion.css): the first after START, then one every BEAT (ms). */
export const START = 1300;
export const BEAT = 5000;
/** A ripple's band of light: when it leaves after the press, and how long it travels (ms). */
const LEAVES = 140;
const TRAVELS = 2100;
/** How long an echo already on its way takes to make room for it (ms). */
const FADES = 300;

/**
 * May a ripple send its own light, `now` ms into the echo's animation? Not while an echo is about to
 * leave or is still at the mark: the two would add up to a flash. The echo is then the light.
 */
export function mayShine(now: number): boolean {
  return now >= START && (now - START) % BEAT >= 1500;
}

/** The band of light a ripple sends out, by equal steps. */
const BAND: Keyframe[] = ([
  [0.2, 0], [0.2505, 0.667], [0.3137, 0.8], [0.393, 0.8], [0.4922, 0.8], [0.6164, 0.667],
  [0.7721, 0.533], [0.967, 0.4], [1.2112, 0.267], [1.517, 0.133], [1.9, 0],
] as const).map(([scale, opacity]) => ({ transform: `scale(${scale})`, opacity }));

/** One sheet gives by `dip`, comes back a touch too far, and rests. */
export function dipFrames(dip: number): Keyframe[] {
  return [
    { scale: 1, easing: 'cubic-bezier(0.3, 0, 0.4, 1)' },
    { scale: 1 - dip, offset: 0.32, easing: 'cubic-bezier(0.4, 0, 0.3, 1)' },
    { scale: 1 + dip * 0.18, offset: 0.72, easing: 'ease-in-out' },
    { scale: 1 },
  ];
}

/** Where the pointer is across the window, from -1 to 1 each way. */
export function leanOf(x: number, y: number, width: number, height: number): [string, string] {
  return [((x / width) * 2 - 1).toFixed(3), ((y / height) * 2 - 1).toFixed(3)];
}

/**
 * Until the X has been drawn once in view, hold it back whenever the mark is out of the window; the CSS
 * then draws it from the start. (Sign-up's form arrives after the page and pushes the mark down.)
 */
function drawWhenSeen(frame: HTMLElement): () => void {
  const mark = frame.querySelector('.auth-sheet-0');
  const x = frame.querySelector('.auth-mark-x');
  if (!mark || !x || !('IntersectionObserver' in window)) return () => undefined;
  const watch = new IntersectionObserver((seen) => frame.toggleAttribute('data-mark-waits', !seen.at(-1)!.isIntersecting), { threshold: 0.5 });
  const stop = () => watch.disconnect();
  watch.observe(mark);
  x.addEventListener('animationend', stop, { once: true });
  return stop;
}

/** Whether the visitor paused the picture. Kept on the page itself, so the next page of the visit knows. */
export function isHeldStill(): boolean {
  return document.documentElement.getAttribute('data-motion') === 'still';
}

/** Pause the picture (it becomes the whole still, whatever it was in the middle of) or let it move again. */
export function setHeldStill(frame: HTMLElement, held: boolean): void {
  if (held) {
    for (const a of frame.getAnimations({ subtree: true })) a.cancel();
    document.documentElement.setAttribute('data-motion', 'still');
  } else {
    // It is already there: it goes on, and doesn't arrive again.
    frame.setAttribute('data-arrived', '');
    document.documentElement.removeAttribute('data-motion');
  }
  try {
    // A convenience for this device and nothing more: no person, no company.
    document.cookie = `axyon_motion=${held ? 'still' : 'moving'}; path=/; max-age=${held ? 31536000 : 0}; samesite=lax`;
  } catch {
    // Not remembered; it still holds for this visit.
  }
}

/** Start listening on one frame; the function returned stops it all. */
export function startAuthMotion(frame: HTMLElement): () => void {
  const less = window.matchMedia('(prefers-reduced-motion: reduce)');
  const still = () => less.matches || isHeldStill();
  const mouse = window.matchMedia('(hover: hover) and (pointer: fine)');
  // The mark first, then outwards.
  const sheets = [...frame.querySelectorAll<HTMLElement>('.auth-sheet')].reverse();
  const echo = frame.querySelector<HTMLElement>('.auth-echo-beat');
  const breath = frame.querySelector<HTMLElement>('.auth-breath');
  const band = frame.querySelector<HTMLElement>('.auth-echo-ripple');
  const stage = frame.querySelector<HTMLElement>('.auth-stage');
  let last = -Infinity;
  let waiting = 0;

  function ripple() {
    const now = performance.now();
    if (still() || document.hidden || !band?.animate || now - last < RIPPLE_GAP) return;
    last = now;
    sheets.forEach((sheet, i) => sheet.animate(dipFrames(Number(sheet.dataset.dip)), { duration: 1200, delay: i * 95 }));
    // One band of light at a time: an echo far from the mark fades, and the next one waits for this.
    const beats = [echo, breath].flatMap((e) => e?.getAnimations() ?? []);
    if (!echo || !mayShine(Number(beats[0]?.currentTime ?? 0))) return;
    const fade = echo.animate({ opacity: [Number(getComputedStyle(echo).opacity), 0] }, { duration: FADES, fill: 'forwards' });
    fade.onfinish = () => {
      for (const beat of beats) beat.currentTime = START - (LEAVES + TRAVELS - FADES);
      fade.cancel();
    };
    band.animate(BAND, { duration: TRAVELS, delay: LEAVES, easing: 'linear' });
  }

  function onPointerMove(e: PointerEvent) {
    if (waiting || still() || !mouse.matches) return;
    // One style change for each frame drawn, however fast the pointer moves.
    waiting = requestAnimationFrame(() => {
      waiting = 0;
      const [px, py] = leanOf(e.clientX, e.clientY, window.innerWidth, window.innerHeight);
      stage?.style.setProperty('--px', px);
      stage?.style.setProperty('--py', py);
    });
  }
  function onFocusIn(e: FocusEvent) {
    if ((e.target as Element).matches('.input, .select')) ripple();
  }
  function onClick(e: MouseEvent) {
    if ((e.target as Element).closest('.btn-primary')) ripple();
  }
  function onVisibility() {
    frame.toggleAttribute('data-paused', document.hidden);
  }

  // The browser kept the page and brings it back as it was left (Back from another site): draw the X again.
  function onPageShow(e: PageTransitionEvent) {
    if (!e.persisted || frame.hasAttribute('data-mark-waits')) return;
    frame.setAttribute('data-mark-waits', '');
    requestAnimationFrame(() => requestAnimationFrame(() => frame.removeAttribute('data-mark-waits')));
  }

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pageshow', onPageShow);
  frame.addEventListener('focusin', onFocusIn);
  frame.addEventListener('click', onClick);
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  const stopWaiting = drawWhenSeen(frame);
  return () => {
    stopWaiting();
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pageshow', onPageShow);
    frame.removeEventListener('focusin', onFocusIn);
    frame.removeEventListener('click', onClick);
    document.removeEventListener('visibilitychange', onVisibility);
    cancelAnimationFrame(waiting);
  };
}
