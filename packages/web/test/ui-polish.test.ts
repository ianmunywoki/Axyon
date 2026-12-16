import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AxyonMark } from '../components/AxyonMark';
import { DOCK_PEAK, DOCK_PITCH, DOCK_RANGE, dockScale, dockTargets, fitPeak, labelOpacity, restHeight, restOffsets } from '../lib/dock';
import { dialogKey, trapTab } from '../lib/focusTrap';
import { easeOut, leftKeys, tween } from '../lib/motion';
import { regroupMine, type MyTasks, type Task } from '../lib/projects';

// UI round 2: the rail, surfaces over the page background, and motion. What a browser does with
// these was checked in Chromium (docs/DECISIONS.md, 17 Dec 2026); here, the rules themselves.

describe('the rail: Dock magnification', () => {
  it('the main menu grows from its centre: resting centres sit evenly either side of it', () => {
    expect(restOffsets(5, 'centre')).toEqual([-2, -1, 0, 1, 2].map((k) => k * DOCK_PITCH));
    expect(restOffsets(4, 'centre')).toEqual([-1.5, -0.5, 0.5, 1.5].map((k) => k * DOCK_PITCH));
  });

  it('the group at the foot grows upwards from its bottom edge, which the Axyon mark sits under', () => {
    // Four icons (search, appearance, settings, account): the last one's centre is half a slot above the edge.
    expect(restOffsets(4, 'end')).toEqual([-180, -128, -76, -24]);
    expect(restOffsets(4, 'end').every((o) => o < 0)).toBe(true);
  });

  it('an icon right under the pointer grows to 1.45, its neighbour to about 1.27, and nothing past 120px', () => {
    expect(dockScale(0)).toBeCloseTo(1 + DOCK_PEAK, 10);
    expect(dockScale(DOCK_PITCH)).toBeCloseTo(1.27, 2);
    expect(dockScale(-DOCK_PITCH)).toBeCloseTo(dockScale(DOCK_PITCH), 10);
    expect(dockScale(DOCK_RANGE)).toBeCloseTo(1, 10);
    expect(dockScale(400)).toBe(1);
  });

  it('names the nearest icon and rests everything when the pointer leaves', () => {
    const offsets = restOffsets(4, 'end');
    const over = dockTargets(-24, offsets);
    expect(over.near).toBe(3);
    expect(over.scales[3]).toBeCloseTo(1.45, 5);
    expect(over.scales[0]).toBe(1); // 156px away: out of range
    expect(dockTargets(null, offsets)).toEqual({ scales: [1, 1, 1, 1], near: -1 });
  });

  it('grows less on a short screen, and not at all when the mark at the foot would be pushed off', () => {
    expect(restHeight(4)).toBe(204);
    expect(restHeight(0)).toBe(0);
    expect(fitPeak(200)).toBe(DOCK_PEAK);
    expect(fitPeak(76)).toBe(DOCK_PEAK);
    const tight = fitPeak(56);
    expect(tight).toBeGreaterThan(0.18);
    expect(tight).toBeLessThan(DOCK_PEAK);
    // What it may grow by (about 2.3 icon heights × peak, plus the name) fits the room it has.
    expect(48 * 2.3 * tight + 16).toBeLessThanOrEqual(56);
    expect(fitPeak(36)).toBe(0);
    expect(fitPeak(-10)).toBe(0);
  });

  it("an icon's name shows only once it has grown", () => {
    expect(labelOpacity(1)).toBe(0);
    expect(labelOpacity(1.15)).toBe(0);
    expect(labelOpacity(1.45)).toBe(1);
    expect(labelOpacity(1.225)).toBeCloseTo(0.5, 5);
  });
});

describe('the rail: the Axyon mark and its note', () => {
  const html = (open: boolean) => renderToStaticMarkup(createElement(AxyonMark, { shortcutsHref: '/c/x/settings/keyboard', defaultOpen: open }));

  it('the mark is a button of its own, never one of the icons that grow', () => {
    const closed = html(false);
    expect(closed).toMatch(/<button[^>]*class="rail-axyon"/);
    expect(closed).not.toContain('dock-item');
    expect(closed).not.toContain('rail-dock');
    expect(closed).toContain('aria-haspopup="dialog"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain('aria-label="About Axyon"');
    expect(closed).not.toContain('role="dialog"');
  });

  it('open, it is a labelled dialog with the logo, the line, who built it, the version and two links', () => {
    const open = html(true);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toMatch(/role="dialog"[^>]*aria-modal="true"/);
    expect(open).toContain('One platform. Complete operational control.');
    expect(open).toContain('Built by RADD in Nairobi');
    expect(open).toContain('Version development'); // outside a Next.js build; next.config.ts sets it there
    expect(open).toContain('href="https://radd.co.ke"');
    expect(open).toContain('rel="noopener noreferrer"');
    expect(open).toContain('href="/c/x/settings/keyboard"');
    expect(open).toContain('axyon-logo');
  });

  it('Escape closes it and Tab is kept inside it', () => {
    expect(dialogKey('Escape')).toBe('close');
    expect(dialogKey('Esc')).toBe('close');
    expect(dialogKey('Tab')).toBe('tab');
    expect(dialogKey('Enter')).toBeNull();
    // Two links: Tab from the last goes to the first; Shift+Tab from the first (or the note itself) to the last.
    expect(trapTab(2, 1, false)).toBe(0);
    expect(trapTab(2, 0, false)).toBeNull();
    expect(trapTab(2, -1, false)).toBeNull();
    expect(trapTab(2, 0, true)).toBe(1);
    expect(trapTab(2, -1, true)).toBe(1);
    expect(trapTab(2, 1, true)).toBeNull();
    expect(trapTab(0, -1, false)).toBe(-1);
  });
});

describe('motion helpers', () => {
  it('a figure counts in whole cents, eased out, and lands exactly on the new value', () => {
    expect(tween(10_000, 57_000, 0)).toBe(10_000);
    expect(tween(10_000, 57_000, 1)).toBe(57_000);
    expect(tween(10_000, 57_000, 1.4)).toBe(57_000);
    const steps = [0.1, 0.25, 0.5, 0.75, 0.9].map((t) => tween(10_000, 57_000, t));
    expect(steps.every(Number.isInteger)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(tween(57_000, 10_000, 0.5)).toBeLessThan(57_000);
    expect(easeOut(0.5)).toBeGreaterThan(0.5); // ease-out: most of the way in the first half
  });

  it('finds the rows that left a list, in their old order', () => {
    expect(leftKeys(['a', 'b', 'c', 'd'], ['d', 'b'])).toEqual(['a', 'c']);
    expect(leftKeys(['a'], ['a', 'b'])).toEqual([]);
    expect(leftKeys([], [])).toEqual([]);
  });
});

describe('My tasks: a change shows at once', () => {
  const task = (id: string, dueDate: string | null, status: Task['status'] = 'todo'): Task => ({
    id, title: id, description: null, projectId: null, projectCode: null, projectName: null, assigneeId: 'u', assigneeName: 'U',
    dueDate, priority: 'normal', status, checklist: [], createdBy: 'u', comments: 0,
  });
  const mine: MyTasks = {
    today: '2026-12-17',
    overdue: [task('late', '2026-12-10')],
    dueToday: [task('today', '2026-12-17'), task('today2', '2026-12-17')],
    later: [task('soon', '2027-01-08'), task('nodate', null)],
    recentlyDone: [task('done', '2026-12-12', 'done')],
  };

  it('a task ticked done goes first in "Done this week"', () => {
    const next = regroupMine(mine, 'today', 'done');
    expect(next.dueToday.map((t) => t.id)).toEqual(['today2']);
    expect(next.recentlyDone.map((t) => t.id)).toEqual(['today', 'done']);
    expect(next.recentlyDone[0]!.status).toBe('done');
  });

  it('a task unticked goes back by its due date, as the server groups it', () => {
    expect(regroupMine(mine, 'done', 'todo').overdue.map((t) => t.id)).toEqual(['done', 'late']);
    const back = regroupMine(regroupMine(mine, 'nodate', 'done'), 'nodate', 'in_progress');
    expect(back.later.map((t) => t.id)).toEqual(['nodate', 'soon']);
    expect(regroupMine(mine, 'today2', 'waiting').dueToday.map((t) => t.id)).toEqual(['today2', 'today']);
  });

  it('changes nothing for a task it does not know, and never changes the list it was given', () => {
    expect(regroupMine(mine, 'nope', 'done')).toBe(mine);
    const before = JSON.stringify(mine);
    regroupMine(mine, 'late', 'done');
    expect(JSON.stringify(mine)).toBe(before);
  });
});

describe('surfaces over the page background', () => {
  const css = readFileSync(new URL('../app/surfaces.css', import.meta.url), 'utf8');
  const layout = readFileSync(new URL('../app/layout.tsx', import.meta.url), 'utf8');
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`) >= 0 ? css.indexOf(`${selector} {`) : css.indexOf(`${selector},`);
    return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
  };

  it('loads after the plain styles, so it wins over them', () => {
    expect(layout.indexOf("'./surfaces.css'")).toBeGreaterThan(layout.indexOf("'./globals.css'"));
    expect(layout.indexOf("'./surfaces.css'")).toBeGreaterThan(layout.indexOf("'./command.css'"));
  });

  it('gives every control that can sit on the page a fill and a blur of its own', () => {
    for (const sel of ['.btn-ghost', '.segmented', '.chip', '.kpis', '.settings-nav']) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background: var\(--(ctl|bare)-(fill|well)\)/);
      expect(r, sel).toMatch(/backdrop-filter: var\(--(ctl|bare)-blur\)/);
    }
  });

  it('keeps the same controls quiet on cards, tables, dialogs and menus', () => {
    const quiet = css.slice(css.indexOf(':where('), css.indexOf('}', css.indexOf(':where(')));
    for (const surface of ['.card', '.table-wrap', 'dialog', '.menu', '.ax-about']) expect(quiet).toContain(surface);
    expect(quiet).toContain('--ctl-fill: transparent');
    expect(quiet).toContain('--ctl-blur: none');
  });

  it('is opaque where the browser cannot blur', () => {
    expect(css).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{\s*:root \{\s*--bare-fill: var\(--surface-raised\);/);
  });
});
