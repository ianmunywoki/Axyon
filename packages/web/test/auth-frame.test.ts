import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthFrame } from '../components/AuthFrame';
import { BEAT, dipFrames, leanOf, mayShine, RIPPLE_GAP, START, setHeldStill, startAuthMotion } from '../lib/authMotion';

// The frame of sign-in, two-step sign-in, sign-up and invitations (Ink and Echo, Layered Ink).
// How it looks and moves was checked in Chrome (docs/DECISIONS.md, 23 Dec 2026); here, its promises.

const web = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(`${web}${path}`, 'utf8');
const bare = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const css = bare(read('app/auth.css'));
const motion = bare(read('app/auth-motion.css'));
const markup = renderToStaticMarkup(createElement(AuthFrame, null, createElement('form', { id: 'the-form' })));

const lum = ([r, g, b]: number[]) => {
  const [x, y, z] = [r!, g!, b!].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
};
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** A token of the frame as it lands on `under`: "#rrggbb", or "rgba(…)" laid over it. */
const token = (name: string, under: number[] = [0, 0, 0]) => {
  const value = css.match(new RegExp(`--${name}: ([^;]+);`))![1]!;
  if (value.startsWith('#')) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
  const [r, g, b, a] = value.match(/[\d.]+/g)!.map(Number);
  return [r!, g!, b!].map((v, i) => under[i]! + (v - under[i]!) * a!);
};

describe('the sign-in frame: fixed colours', () => {
  it('never reads a company’s colours', () => {
    const drawn = read('components/AuthInk.tsx') + read('components/AuthFrame.tsx');
    for (const text of [css, motion, drawn]) expect(text).not.toMatch(/--(action|brand|dots|neutral|warmth-pct)\b/);
  });

  it('sets again every colour token that globals.css takes from a company or from light and dark', () => {
    const dark = bare(read('app/globals.css')).match(/:root\[data-theme='dark'\] \{([^}]+)\}/)![1]!;
    const names = [...dark.matchAll(/--([\w-]+):/g)].map((m) => m[1]!).filter((n) => n !== 'pop-shadow');
    expect(names).toContain('axis');
    const frame = css.match(/\.auth \{([^}]+)\}/)![1]!;
    for (const name of [...names, 'focus']) expect(frame, name).toMatch(new RegExp(`--${name}: `));
    expect(css + motion).not.toMatch(/data-theme|prefers-color-scheme/);
  });

  it('words are at 4.5 to 1 or better, field edges and focus rings at 3 to 1, on the card and on the ink', () => {
    for (const under of [token('surface-raised'), token('canvas')]) {
      for (const name of ['ink', 'ink-soft', 'ink-muted', 'link', 'success', 'warning', 'critical']) {
        expect(contrast(token(name), under), name).toBeGreaterThanOrEqual(4.5);
      }
      for (const name of ['line-strong', 'focus', 'axis']) expect(contrast(token(name, under), under), name).toBeGreaterThanOrEqual(3);
      expect(contrast(token('critical'), token('critical-soft', under))).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(token('on-axis'), token('axis'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('the sign-in frame: complete without a script', () => {
  it('the server sends the whole picture and the form, and nothing that waits to be shown', () => {
    expect(markup).toContain('<form id="the-form">');
    expect(markup.match(/class="auth-sheet /g)).toHaveLength(5);
    expect(markup).not.toMatch(/data-arrived|data-paused|visibility|opacity:0/);
    expect(markup).toMatch(/class="auth-stage" aria-hidden="true"/);
  });

  it('asks nothing of anyone else: no outside address, and only Axyon’s own logo files', () => {
    expect([...markup.matchAll(/src="([^"]+)"/g)].map((m) => m[1])).toEqual(['/brand/axyon-wordmark-dark.svg', '/brand/axyon-logo-horizontal-dark.svg']);
    expect(css + motion + markup).not.toMatch(/https?:|@import|url\((?!#)/);
  });

  it('is the frame of every page before the app', () => {
    const pages = ['sign-in/page.tsx', 'sign-in/verify/page.tsx', 'sign-in/setup/page.tsx', 'signup/page.tsx', 'join/[token]/page.tsx'];
    for (const page of pages) expect(read(`app/${page}`), page).toContain('<AuthFrame>');
    // The redrawn mark belongs to these pages only.
    const others = ['app', 'components'].flatMap((dir) => readdirSync(`${web}${dir}`, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.tsx')).map((f) => `${dir}/${f}`)).filter((f) => /\bAuthInk\b/.test(read(f)));
    expect(others.sort()).toEqual(['components/AuthFrame.tsx', 'components/AuthInk.tsx']);
  });
});

describe('the sign-in frame: less motion', () => {
  it('every animation and transform that moves is inside “no-preference”, and the still needs none', () => {
    expect(motion.trim()).toMatch(/^@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*\}$/);
    // Nothing after the block closes: its last brace is the file's.
    let depth = 0;
    const closes = [...motion.trim()].findIndex((c) => (c === '{' && ++depth < 0) || (c === '}' && --depth === 0));
    expect(closes).toBe(motion.trim().length - 1);
    expect(css).not.toMatch(/animation|@keyframes|will-change|--p[xy]\b/);
  });
});

/** Just enough of a browser to hear what the script listens to. */
function fakeBrowser({ reduce = false, mouse = true, echoAt = START + 3000, held = false } = {}) {
  const beat = { currentTime: echoAt };
  const breath = { currentTime: echoAt };
  let fade: { onfinish: (() => void) | null; cancel: () => void } | undefined;
  const heard: Record<string, (e: unknown) => void> = {};
  const on = (type: string, fn: (e: unknown) => void) => { heard[type] = fn; };
  const off = (type: string) => { delete heard[type]; };
  const played: string[] = [];
  const style = new Map<string, string>();
  const attrs = new Set<string>();
  const set: string[] = [];
  const sheets = [4, 3, 2, 1, 0].map((k) => ({ dataset: { dip: '0.01' }, animate: () => played.push(`sheet ${k}`) }));
  let watching = true;
  let drawn = () => undefined as void;
  const seen: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  class Watch { constructor(fn: (typeof seen)[number]) { seen.push(fn); } observe() {} disconnect() { watching = false; } }
  vi.stubGlobal('IntersectionObserver', Watch);
  const parts: Record<string, unknown> = { '.auth-sheet-0': {}, '.auth-mark-x': { addEventListener: (type: string, fn: () => void) => { if (type === 'animationend') drawn = fn; } }, '.auth-echo-ripple': { animate: () => played.push('band') },
    '.auth-echo-beat': { getAnimations: () => [beat], animate: () => { played.push('echo fades'); return (fade = { onfinish: null, cancel: () => undefined }); } },
    '.auth-breath': { getAnimations: () => [breath] }, '.auth-stage': { style: { setProperty: (k: string, v: string) => style.set(k, v) } } };
  const html = new Map<string, string>(held ? [['data-motion', 'still']] : []);
  const doc = {
    hidden: false, cookie: '',
    documentElement: { getAttribute: (k: string) => html.get(k) ?? null, setAttribute: (k: string, v: string) => html.set(k, v), removeAttribute: (k: string) => html.delete(k) },
    addEventListener: on, removeEventListener: off };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { IntersectionObserver: Watch, innerWidth: 1000, innerHeight: 500, addEventListener: on, removeEventListener: off, matchMedia: (q: string) => ({ matches: q.includes('reduce') ? reduce : mouse }) });
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { fn(); return 0; });
  vi.stubGlobal('getComputedStyle', () => ({ opacity: '0.4' }));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const frame = {
    hasAttribute: (name: string) => attrs.has(name), setAttribute: (name: string) => { attrs.add(name); set.push(name); }, removeAttribute: (name: string) => attrs.delete(name),
    addEventListener: on, removeEventListener: off, querySelectorAll: () => sheets, querySelector: (s: string) => parts[s],
    toggleAttribute: (name: string, on: boolean) => (on ? attrs.add(name) : attrs.delete(name)),
  };
  return { heard, played, style, attrs, set, doc, seen, watching: () => watching, drawn: () => drawn(), beat, breath, endFade: () => fade?.onfinish?.(), stop: startAuthMotion(frame as unknown as HTMLElement) };
}
const field = { target: { matches: () => true, closest: () => null } };
const button = { target: { matches: () => false, closest: (s: string) => (s === '.btn-primary' ? {} : null) } };

describe('the sign-in frame: motion says nothing about what is typed or how it went', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance'] }); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('listens to the pointer, focus, clicks and the page being hidden or brought back, and to nothing else', () => {
    const b = fakeBrowser();
    expect(Object.keys(b.heard).sort()).toEqual(['click', 'focusin', 'pageshow', 'pointermove', 'visibilitychange']);
    b.stop();
    expect(b.heard).toEqual({});
  });

  it('no key, input, value, error or request is anywhere in the code that moves the picture', () => {
    for (const file of ['lib/authMotion.ts', 'components/AuthFrame.tsx', 'components/AuthInk.tsx']) {
      const code = bare(read(file)).replace(/\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/keydown|keyup|keypress|beforeinput|onKey|onInput|onChange|'(input|change|submit|invalid)'|\.value\b|\.length\b|aria-invalid|\.alert|\bapi\b|fetch|MutationObserver/);
    }
    // Nor may a style move it because a field is empty, filled or refused, or a message is showing.
    expect(motion).not.toMatch(/:(valid|invalid|user-|placeholder-shown|focus|has|disabled|autofill)|aria-|\.alert|\.input/);
  });

  it('one ripple for a field or the main button, mark first, and no more than one at a time', () => {
    const b = fakeBrowser();
    b.heard.focusin!(field);
    expect(b.played).toEqual(['sheet 0', 'sheet 1', 'sheet 2', 'sheet 3', 'sheet 4', 'echo fades', 'band']);
    b.heard.click!(button);
    expect(b.played).toHaveLength(7);
    vi.advanceTimersByTime(RIPPLE_GAP);
    b.heard.click!(button);
    expect(b.played).toHaveLength(14);
    vi.advanceTimersByTime(RIPPLE_GAP);
    b.heard.click!(field); // a click that isn't on the button
    expect(b.played).toHaveLength(14);
  });

  it('a ripple and the echo are never both at the mark', () => {
    expect([0, START - 1, START, START + 1499, START + BEAT, START + 2 * BEAT + 1000].map(mayShine)).toEqual(Array(6).fill(false));
    expect([START + 1500, START + BEAT - 1, START + 2 * BEAT + 3000].map(mayShine)).toEqual([true, true, true]);
    // The echo has only just left: it is the light, and only the sheets give.
    const early = fakeBrowser({ echoAt: START + 200 });
    early.heard.focusin!(field);
    expect(early.played).toEqual(['sheet 0', 'sheet 1', 'sheet 2', 'sheet 3', 'sheet 4']);
    // Later: the old echo fades, and the next leaves as the ripple ends (2,240 ms after the press, 300 of them gone).
    const late = fakeBrowser();
    late.heard.focusin!(field);
    late.endFade();
    expect([late.beat.currentTime, late.breath.currentTime]).toEqual([START - 1940, START - 1940]);
    expect(mayShine(late.beat.currentTime)).toBe(false);
  });

  it('the echo leaves the mark when the X and the dot are done, every five seconds, with its breath, short of the form', () => {
    expect(motion).toContain(`.auth-echo-beat { animation: auth-echo ${BEAT / 1000}s linear ${START}ms infinite; }`);
    expect(motion).toContain(`animation: auth-breath ${BEAT / 1000}s linear ${START}ms infinite; }`);
    expect(motion).toMatch(/\.auth-bands \{[^}]*overflow: hidden;[^}]*mask: linear-gradient/);
    expect(motion).not.toMatch(/data-arrived\][^{]*(echo|breath)/);
    expect(css).toMatch(/\.auth-bands \{ display: none; \}/);
  });

  it('leans with a mouse only', () => {
    expect(leanOf(0, 250, 1000, 500)).toEqual(['-1.000', '0.000']);
    const b = fakeBrowser();
    b.heard.pointermove!({ clientX: 1000, clientY: 0 });
    expect([...b.style]).toEqual([['--px', '1.000'], ['--py', '-1.000']]);
    const touch = fakeBrowser({ mouse: false });
    touch.heard.pointermove!({ clientX: 1000, clientY: 0 });
    expect(touch.style.size).toBe(0);
  });

  it('with less motion asked for: no lean and no ripple', () => {
    const b = fakeBrowser({ reduce: true });
    b.heard.focusin!(field);
    b.heard.click!(button);
    b.heard.pointermove!({ clientX: 1000, clientY: 0 });
    expect(b.played).toEqual([]);
    expect(b.style.size).toBe(0);
  });

  it('paused by the visitor: no lean and no ripple, and nothing half done is left', () => {
    const b = fakeBrowser({ held: true });
    b.heard.focusin!(field);
    b.heard.click!(button);
    b.heard.pointermove!({ clientX: 1000, clientY: 0 });
    expect(b.played).toEqual([]);
    expect(b.style.size).toBe(0);
    let cancelled = 0;
    const running = { getAnimations: () => [{ cancel: () => cancelled++ }, { cancel: () => cancelled++ }], setAttribute: () => undefined } as unknown as HTMLElement;
    setHeldStill(running, false);
    b.heard.focusin!(field);
    expect(b.played).not.toEqual([]);
    expect(b.doc.cookie).toMatch(/^axyon_motion=moving;.*max-age=0/);
    setHeldStill(running, true);
    expect(cancelled).toBe(2);
    expect(b.doc.cookie).toMatch(/^axyon_motion=still; path=\/; max-age=31536000; samesite=lax$/);
    // A browser that refuses to remember still pauses.
    Object.defineProperty(b.doc, 'cookie', { set: () => { throw new Error('blocked'); } });
    expect(() => setHeldStill(running, false)).not.toThrow();
    expect(b.doc.documentElement.getAttribute('data-motion')).toBeNull();
  });

  it('paused is the same still as less motion: every moving part is stopped and put back', () => {
    const rules = motion.split('\n').filter((l) => l.includes("[data-motion='still']")).join('\n');
    const moving = new Set([...motion.matchAll(/^ {2}(\.auth-[\w-]+)[^{]*\{[^}]*(?:animation|translate|transform): /gm)].map((m) => m[1]!.replace(/-\d$/, '')));
    for (const part of moving) if (!part.startsWith('.auth-echo')) expect(rules, part).toContain(part);
    for (const n of ['1', '2']) {
      const at = css.match(new RegExp(`\\.auth-light-${n} \\{.*(transform: translate\\([^)]*\\))`))![1]!;
      expect(rules).toContain(at);
    }
    expect(rules).toContain(`opacity: ${css.match(/\.auth-breath \{ [^}]*opacity: ([\d.]+)/)?.[1] ?? '0.3'}`);
  });

  it('the pause button waits for a script, comes after the form, and is large enough', () => {
    expect(markup).not.toContain('auth-motion-toggle');
    const frame = read('components/AuthFrame.tsx');
    expect(frame.indexOf('<MotionToggle />')).toBeGreaterThan(frame.indexOf('{children}'));
    const sizes = [...css.matchAll(/\.auth-motion-toggle \{[^}]*width: (\d+)px; height: (\d+)px/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(sizes).toEqual([[28, 28], [44, 44], [44, 44]]);
    const toggle = read('components/MotionToggle.tsx');
    expect(toggle).toContain("'Pause the animation' : 'Play the animation'");
  });

  it('pauses while the tab is hidden', () => {
    const b = fakeBrowser();
    expect(b.attrs.size).toBe(0);
    b.doc.hidden = true;
    b.heard.visibilitychange!({});
    expect([...b.attrs]).toEqual(['data-paused']);
    b.heard.focusin!(field);
    expect(b.played).toEqual([]);
    b.doc.hidden = false;
    b.heard.visibilitychange!({});
    expect(b.attrs.size).toBe(0);
    expect(motion).toMatch(/\.auth\[data-paused\] \* \{ animation-play-state: paused; \}/);
  });

  it('the X draws itself on every page, and waits only while the mark is out of view', () => {
    expect(motion).toMatch(/\.auth-mark-x \{ stroke-dasharray: 1\.2 2; animation: auth-mark-x 800ms cubic-bezier\(0\.3, 0, 0\.2, 1\) 250ms backwards; \}/);
    expect(motion).toMatch(/\.auth-mark-dot \{ animation: auth-mark-in 500ms cubic-bezier\(0\.2, 0, 0, 1\) 800ms backwards; \}/);
    expect(motion).not.toMatch(/data-arrived\][^{]*auth-mark/);
    const b = fakeBrowser();
    b.seen[0]!([{ isIntersecting: true }]);
    expect(b.attrs.size).toBe(0);
    b.seen[0]!([{ isIntersecting: false }]); // the form arrived and pushed the mark down before the X was done
    expect([...b.attrs]).toEqual(['data-mark-waits']);
    b.seen[0]!([{ isIntersecting: true }]);
    expect(b.attrs.size).toBe(0);
    expect(b.watching()).toBe(true);
    b.drawn(); // once drawn in view, scrolling away and back changes nothing
    expect(b.watching()).toBe(false);
    const back = fakeBrowser();
    back.heard.pageshow!({ persisted: false });
    expect(back.set).toEqual([]);
    back.heard.pageshow!({ persisted: true }); // Back to a page the browser kept: held, then let go, which starts it again
    expect(back.set).toEqual(['data-mark-waits']);
    expect(back.attrs.size).toBe(0);
  });

  it('what redraws while the X is drawn is never the ink over the light', () => {
    const ink = markup.match(/<svg class="auth-sheet-ink"[\s\S]*?<\/svg>/g)!;
    expect(ink).toHaveLength(5);
    expect(ink.join()).not.toMatch(/auth-mark/);
    expect(markup.match(/<svg class="auth-mark"[\s\S]*?<\/svg>/g)).toHaveLength(1);
    expect(motion).toMatch(/\.auth-sheet-ink, \.auth-mark \{ will-change: transform; \}/);
  });

  it('a sheet comes back to where it was', () => {
    const f = dipFrames(0.016);
    expect([f[0]!.scale, f.at(-1)!.scale]).toEqual([1, 1]);
    expect(f[1]!.scale).toBeCloseTo(0.984, 6);
  });
});
