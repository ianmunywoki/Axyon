import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { Session, SHOTS, WEB } from './env.mjs';
import { faint, fit, read, settle } from './look.mjs';
import { allows, canOf, companyPages, GOODS_PAGES, moduleOf, PUBLIC, railOf, tabsOf } from './pages.mjs';

export const DESKTOP = { width: 1440, height: 900 };
export const PHONE = { width: 390, height: 844 };

export const launch = () => chromium.launch({ executablePath: process.env.AXYON_E2E_CHROME ?? '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

/** A browser for one signed-in person. Only this machine's Axyon can be reached from it. */
export async function browserFor(browser, session, { theme = 'light', calm = true, viewport = DESKTOP } = {}) {
  const ctx = await browser.newContext({ viewport, reducedMotion: calm ? 'reduce' : 'no-preference', colorScheme: theme, locale: 'en-GB', timezoneId: 'Africa/Nairobi' });
  await ctx.addCookies([...(session ? session.browserCookies() : []), { name: 'axyon_theme', value: theme, url: WEB }]);
  await ctx.addInitScript(() => { window.print = () => {}; });
  await ctx.route((u) => !['data:', 'blob:'].includes(u.protocol) && u.origin !== WEB, (r) => r.abort());
  return ctx;
}

/** A tab that notes every answer, console error and crash until `take()` is called. */
export async function watched(ctx) {
  const page = await ctx.newPage();
  let log;
  const fresh = () => { log = { api: [], errors: [], outside: [] }; };
  fresh();
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (u.origin === WEB && (u.pathname.startsWith('/v1/') || r.status() >= 400)) log.api.push({ method: r.request().method(), path: u.pathname.replace(/^\/v1\/companies\/[^/]+/, '') + u.search, status: r.status() });
  });
  page.on('request', (r) => { if (/^https?:/.test(r.url()) && !r.url().startsWith(WEB)) log.outside.push(r.url()); });
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) log.errors.push(m.text().slice(0, 400)); });
  page.on('pageerror', (e) => log.errors.push(`Unhandled: ${String(e.message).slice(0, 400)}`));
  return { page, take: () => { const l = log; fresh(); return l; } };
}

export const shotName = (...parts) => `${parts.join('_').replace(/[^\w-]+/g, '-').replace(/-+/g, '-')}.png`;
const REFUSAL = /does not allow|doesn’t allow|not allowed|isn’t (available|linked|here)|can’t (see|open)|only (the|your|people)|owner|was not found|but not|ask /i;

/** Every page for every role. `report` collects findings: add(kind, { set, role, path, what, shot }). */
export async function clickThrough({ set, goods, people, idsByRole, sessions, companyId, report, roles, workers = 2, all = false }) {
  mkdirSync(SHOTS, { recursive: true });
  const pages = companyPages().filter((p) => all || !goods || GOODS_PAGES.test(p.path));
  const browser = await launch();
  const queue = [...roles];
  try {
    await Promise.all(Array.from({ length: workers }, async () => {
      for (let role = queue.shift(); role; role = queue.shift()) await oneRole(role);
    }));
  } finally {
    await browser.close();
  }

  async function oneRole(role) {
    const ids = idsByRole[role];
    const can = canOf(role, { goods, linked: ids.linked });
    const ctx = await browserFor(browser, sessions[role], { calm: role !== 'Owner' });
    let tab = await watched(ctx);
    for (const p of pages) {
      const path = p.url(ids);
      const label = p.note ? `${p.path} (${p.note})` : p.path || '/ (Home)';
      const where = { set, role, path: label, module: moduleOf(p.path) };
      if (!path && path !== '') {
        report.skip(where, 'no such record for this person');
        continue;
      }
      for (let go = 1; go <= 2; go++) {
        try {
          await onePage(tab.page, tab.take, p, path, where, can, role);
          break;
        } catch (err) {
          const why = String(err.message).split('\n')[0];
          // A tab dies when the machine runs out of memory. A new one tries the page again; a page that kills two tabs is a finding.
          if (/crash|closed/i.test(why)) {
            await tab.page.close().catch(() => {});
            tab = await watched(ctx);
            if (go === 1) continue;
          }
          report.add('Broken', { ...where, what: `The check itself could not finish: ${why}` });
          break;
        }
      }
    }
    await ctx.close();
    if (role === 'Owner') await darkPass(ids);
  }

  async function onePage(page, take, p, path, where, can, role) {
    const allowed = allows(p.rule, can);
    // One picture for each width, taken the first time something needs it.
    let phone = false;
    const taken = new Set();
    const save = async () => {
      const shot = phone ? shotName(set, role, where.path, 'phone') : shotName(set, role, where.path);
      if (!taken.has(shot)) await page.screenshot({ path: join(SHOTS, shot), fullPage: true });
      taken.add(shot);
      return shot;
    };
    const open = async () => {
      take();
      const res = await page.goto(`${WEB}/c/${companyId}${path}`, { waitUntil: 'domcontentloaded' });
      const settled = await settle(page);
      return { status: res?.status() ?? 0, settled, seen: await read(page), log: take() };
    };
    await page.setViewportSize(DESKTOP);
    let r = await open();
    if (r.log.api.some((a) => a.status === 429)) {
      // Sixty reports a minute is the app's own limit for one person, and this person is quicker.
      await page.waitForTimeout(61_000);
      r = await open();
    }
    const { status, settled, seen, log } = r;
    report.checked(where, allowed);
    const bad = async (kind, what) => report.add(kind, { ...where, what, shot: await save() });

    if (status >= 500) await bad('Broken', `The page answered ${status}`);
    if (seen.crashed) await bad('Broken', `The page crashed: “${seen.text.slice(0, 120)}”`);
    for (const a of log.api) if (a.status >= 500) await bad('Broken', `${a.method} ${a.path} answered ${a.status}`);
    for (const e of new Set(log.errors)) await bad('Broken', `Console error: ${e}`);
    if (!settled) await bad('Broken', 'The page never finished loading');
    for (const o of new Set(log.outside)) await bad('Broken', `The page asked for an outside address: ${o}`);
    for (const i of seen.images) await bad('Looks wrong', `A picture does not load: ${i}`);
    if (seen.odd.length) await bad('Looks wrong', `The page shows “${seen.odd.join('”, “')}”`);

    const now = new URL(page.url()).pathname.replace(`/c/${companyId}`, '');
    if (allowed) {
      for (const a of log.api) if (a.status >= 400 && a.status < 500) await bad(a.status === 403 ? 'Access' : 'Broken', `${a.method} ${a.path} answered ${a.status} on a page this role may open`);
      if (seen.alerts.length && !log.api.some((a) => a.status >= 400)) report.note(where, `Shows a notice: “${seen.alerts[0].slice(0, 160)}”`);
      if (now !== path && p.path !== '/settings') await bad('Broken', `Opening it leads to ${now || '/'}`);
      if (seen.text.length < 25) await bad('Broken', `The page is empty (“${seen.text}”)`);
      // Links on the page that this person may not follow.
      const closed = [...new Set(seen.links.map((l) => l.split(/[?#]/)[0]))].filter((l) => {
        const to = pages.find((q) => new RegExp(`^${q.path.replace(/\[\w+\]/g, '[0-9a-f-]{36}')}$`).test(l));
        return to && !allows(to.rule, can) && !(to.path === '/tasks/[taskId]');
      });
      if (closed.length) await bad('Access', `Links to pages this role can’t open: ${closed.map((c) => c.replace(/[0-9a-f-]{36}/g, '[id]')).filter((v, i, l) => l.indexOf(v) === i).join(', ')}`);
    } else {
      const refused = now !== path || REFUSAL.test(seen.alerts.join(' ')) || (seen.fields === 0 && seen.rows === 0 && REFUSAL.test(seen.text));
      const said = seen.alerts.some((a) => REFUSAL.test(a));
      const apiSaidNo = log.api.some((a) => a.status === 403);
      if (now !== path) report.refusal(where, `Sent to ${now || 'Home'}`);
      else if (seen.fields > 3) await bad('Access', `The whole form opens though this role can’t save it (“${seen.h1}”, ${seen.fields} fields)${said ? ', under a refusal' : ', and nothing says so'}`);
      else if (seen.rows > 0) await bad('Access', `The page opens with ${seen.rows} rows though lib/access.ts keeps it from this role (“${seen.h1}”)`);
      else if (!refused && !said) await bad('Access', `The page opens though lib/access.ts keeps it from this role, and nothing says so (“${seen.h1 || seen.text.slice(0, 80)}”)${apiSaidNo ? '; the API refused the data' : ''}`);
      else if (seen.fields > 0) await bad('Access', `The empty page opens around a refusal (“${seen.h1}”): its controls show, the API refused the data`);
      else report.refusal(where, seen.alerts[0] ?? seen.text.slice(0, 160));
    }

    const rail = railOf(can);
    if (JSON.stringify(seen.rail) !== JSON.stringify(rail) && !/\/print$/.test(p.path)) await bad('Access', `The menu shows ${seen.rail.map((i) => i.label).join(', ') || 'nothing'}; lib/access.ts gives ${rail.map((i) => i.label).join(', ')}`);
    for (const t of seen.tabs) {
      const want = tabsOf(t.name, can);
      if (want && JSON.stringify([...t.paths].sort()) !== JSON.stringify([...want].sort())) await bad('Access', `The ${t.name} tabs show ${t.paths.join(', ')}; lib/access.ts gives ${want.join(', ')}`);
    }

    const looks = async (size, f) => {
      if (f.lost.length) await bad('Broken', `${size}: off the left edge, where no scrolling reaches: ${f.lost.join('; ')}`);
      if (f.scrolls) await bad('Looks wrong', `${size}: the page scrolls sideways by ${f.scrolls}px`);
      if (f.past.length) await bad('Looks wrong', `${size}: past the edge: ${f.past.join('; ')}`);
      if (f.cut.length) await bad('Looks wrong', `${size}: text does not fit: ${f.cut.join('; ')}`);
      if (f.low.length) await bad('Looks wrong', `${size}: text cut off or spilling out of its row: ${f.low.join('; ')}`);
      if (f.split.length) await bad('Looks wrong', `${size}: “KES” and its figure on separate lines: ${f.split.join('; ')}`);
      if (f.over.length) await bad('Looks wrong', `${size}: text over text: ${f.over.join('; ')}`);
    };
    if (role === 'Owner' || p.path === '') await save();
    await looks('1440 wide', await fit(page));
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(250);
    phone = true;
    if (role === 'Owner' || p.path === '') await save();
    await looks('390 wide', await fit(page));
  }

  /** Dark mode, once per page, as the Owner. */
  async function darkPass(ids) {
    const ctx = await browserFor(browser, sessions.Owner, { theme: 'dark' });
    const { page, take } = await watched(ctx);
    for (const p of pages) {
      const path = p.url(ids);
      if ((!path && path !== '') || p.note) continue;
      const where = { set, role: 'Owner, dark', path: p.path || '/ (Home)', module: moduleOf(p.path) };
      const shot = shotName(set, 'dark', where.path);
      take();
      await page.goto(`${WEB}/c/${companyId}${path}`, { waitUntil: 'domcontentloaded' });
      await settle(page);
      if (take().api.some((a) => a.status === 429)) {
        await page.waitForTimeout(61_000);
        await page.reload();
        await settle(page);
      }
      report.checked(where, true);
      await page.screenshot({ path: join(SHOTS, shot), fullPage: true });
      const low = await faint(page);
      if (low.length) report.add('Looks wrong', { ...where, what: `Dark mode, hard to read: ${low.join('; ')}`, shot });
    }
    await ctx.close();
  }
}

/** What each kind of news on Home may be seen with. A kind not listed here is reported until it is. */
const NEWS = { invoice: 'invoices:view', payment: 'payments:view', asset: 'assets:view' };

/** Home sends each person the latest news: only of areas they may see, whatever the page then draws. */
export async function homeNews({ set, goods, idsByRole, sessions, base, report, roles }) {
  for (const role of roles) {
    const can = canOf(role, { goods, linked: idsByRole[role].linked });
    const { recent } = await sessions[role].ok('GET', `${base}/home`);
    const where = { set, role, path: '/ (Home)', module: 'Home' };
    const kinds = new Map(recent.map((e) => [e.type, e]));
    for (const [type, e] of kinds) {
      const rule = NEWS[type.split('.')[0]];
      if (rule && can(rule)) continue;
      const { type: _t, at: _a, subjectId: _s, ...rest } = e;
      report.add('Access', { ...where, what: `Home sends “${type}” news to a role ${rule ? `without ${rule}` : 'with no rule for it in this test'}, with ${Object.keys(rest).join(', ')}` });
    }
  }
}

/** The pages outside a company, signed out: sign-in, sign-up, a client's document, an invitation, and dead links. */
export async function publicPages({ set, owner, ids, base, report }) {
  const link = async (type, id) => (await owner.ok('POST', `${base}/documents/${type}/${id}/link`, {})).token;
  const { roles } = await owner.ok('GET', `${base}/team`);
  const invited = await owner.ok('POST', `${base}/team/invitations`, { email: `new.person.${Date.now()}@clicks.example`, roleId: roles.find((r) => r.name === 'Viewer').id });
  const dead = 'A'.repeat(43);
  const visits = [
    ['/', '/'], ['/sign-in', '/sign-in'], ['/signup', '/signup'], ['/sign-in/verify', '/sign-in/verify'], ['/sign-in/setup', '/sign-in/setup'],
    ['/d/[token] (invoice)', `/d/${await link('invoice', ids.invoice)}`], ['/d/[token] (quote)', `/d/${await link('quote', ids.quote)}`],
    ['/d/[token] (credit note)', `/d/${await link('credit_note', ids.creditNote)}`], ['/d/[token] (dead link)', `/d/${dead}`],
    ['/join/[token]', `/join/${invited.token}`], ['/join/[token] (dead link)', `/join/${dead}`], ['/pay/return', '/pay/return'], ['/pay/demo', '/pay/demo'],
    ['a page that does not exist', '/no-such-page'],
  ];
  const missed = PUBLIC.filter((p) => !visits.some(([v]) => v.startsWith(p)));
  if (missed.length) throw new Error(`Public pages not visited: ${missed.join(', ')}`);
  mkdirSync(SHOTS, { recursive: true });
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark']) {
      const ctx = await browserFor(browser, null, { theme });
      const { page, take } = await watched(ctx);
      for (const [label, path] of visits) {
        const where = { set, role: theme === 'dark' ? 'Signed out, dark' : 'Signed out', path: label, module: 'Public pages' };
        const shot = shotName(set, 'public', theme, label);
        take();
        await page.setViewportSize(DESKTOP);
        const res = await page.goto(WEB + path, { waitUntil: 'domcontentloaded' });
        const settled = await settle(page);
        const seen = await read(page);
        const log = take();
        report.checked(where, true);
        await page.screenshot({ path: join(SHOTS, shot), fullPage: true });
        const bad = (kind, what) => report.add(kind, { ...where, what, shot });
        if ((res?.status() ?? 0) >= 500) bad('Broken', `The page answered ${res.status()}`);
        if (/client-side exception/.test(seen.text)) bad('Broken', 'The page crashed');
        for (const a of log.api) if (a.status >= 500) bad('Broken', `${a.method} ${a.path.replace(/[\w-]{40,}/, '[token]')} answered ${a.status}`);
        for (const e of new Set(log.errors)) bad('Broken', `Console error: ${e.replace(/[\w-]{40,}/g, '[token]')}`);
        if (!settled) bad('Broken', 'The page never finished loading');
        if (!label.includes('dead') && !label.includes('not exist') && seen.alerts.length) report.note(where, `Shows a notice: “${seen.alerts[0].slice(0, 160)}”`);
        report.note(where, `Reads: “${seen.text.slice(0, 140)}”`);
        if (theme === 'dark') {
          const low = await faint(page);
          if (low.length) bad('Looks wrong', `Dark mode, hard to read: ${low.join('; ')}`);
          continue;
        }
        const check = async (size) => {
          const f = await fit(page);
          if (f.scrolls) bad('Looks wrong', `${size}: the page scrolls sideways by ${f.scrolls}px`);
          for (const k of ['past', 'cut', 'over']) if (f[k].length) bad('Looks wrong', `${size}: ${{ past: 'past the edge', cut: 'text does not fit', over: 'text over text' }[k]}: ${f[k].join('; ')}`);
        };
        await check('1440 wide');
        await page.setViewportSize(PHONE);
        await page.waitForTimeout(200);
        await page.screenshot({ path: join(SHOTS, shotName(set, 'public', 'phone', label)), fullPage: true });
        await check('390 wide');
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
}
