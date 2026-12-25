// Looking at one open page: what it shows, and whether anything is off. Runs inside the browser.

/** Wait until nothing is loading: no requests for half a second, no skeleton, no waiting mark. */
export async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  const done = await page.waitForFunction(() => ![...document.querySelectorAll('[class*="skeleton"], [aria-busy="true"]')].some((e) => e.checkVisibility()), null, { timeout: 8_000 }).then(() => true, () => false);
  // Charts grow and the menu's marker slides: a picture taken half-way shows bars that are not there yet.
  await page.waitForFunction(() => !document.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime)), null, { timeout: 4_000 }).catch(() => {});
  const calm = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  await page.waitForTimeout(calm ? 150 : 1_200);
  return done;
}

/** What the page shows: its text, the rail, the tabs, refusals, forms, broken pictures. */
export const read = (page) => page.evaluate(() => {
  const main = document.querySelector('.shell-main') ?? document.body;
  const text = (e) => (e?.innerText ?? '').replace(/\s+/g, ' ').trim();
  const at = (a) => new URL(a.href).pathname.replace(/^\/c\/[^/]+/, '');
  return {
    title: document.title,
    h1: text(document.querySelector('.shell-main h1') ?? document.querySelector('h1')),
    text: text(main),
    alerts: [...document.querySelectorAll('[role="alert"], .alert-critical')].filter((e) => e.offsetParent).map(text).filter(Boolean),
    fields: [...main.querySelectorAll('input, select, textarea')].filter((e) => e.offsetParent && !e.disabled && !e.readOnly).length,
    rows: main.querySelectorAll('tbody tr').length,
    rail: [...document.querySelectorAll('.rail-dock-centre a')].map((a) => ({ label: a.getAttribute('aria-label'), path: at(a) })),
    tabs: [...document.querySelectorAll('nav.sales-tabs, nav.settings-nav')].map((n) => ({ name: n.getAttribute('aria-label'), paths: [...n.querySelectorAll('a')].map(at) })),
    links: [...main.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).filter((h) => h.startsWith('/c/')).map((h) => h.replace(/^\/c\/[^/]+/, '')),
    images: [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && i.getAttribute('src')).map((i) => i.getAttribute('src').slice(0, 120)),
    crashed: Boolean(document.querySelector('.next-error-h1, #__next_error__')) || /Application error: a client-side exception|This page could not be found|This page couldn’t load/i.test(document.body.innerText),
    odd: [...new Set((main.innerText.match(/\b(undefined|NaN|Invalid Date|\[object Object\]|null)\b/g) ?? []))],
  };
});

/** What doesn't fit at this width: the page scrolling sideways, things past the edge, cut or colliding text. */
export const fit = (page) => page.evaluate(() => {
  const w = document.documentElement.clientWidth;
  const name = (e) => `${e.tagName.toLowerCase()}${typeof e.className === 'string' && e.className.trim() ? `.${e.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''} "${(e.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`;
  const seen = (e) => {
    if (e.checkVisibility && !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  // Inside something that scrolls or cuts on purpose: not past the page's edge.
  const held = (e) => {
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return true;
    return false;
  };
  const all = [...document.body.querySelectorAll('*')].filter((e) => !e.closest('svg, .tip, .menu, script, style') && seen(e));
  const past = all.filter((e) => {
    const r = e.getBoundingClientRect();
    return (r.right > w + 1 || r.left < -1) && getComputedStyle(e).position !== 'fixed' && !held(e);
  });
  // Text wider than its own box: cut without an ellipsis, or running out of a box that doesn't scroll.
  const cut = all.filter((e) => {
    if (e.matches('input, select, textarea, option') || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) return false;
    const s = getComputedStyle(e);
    if (s.display === 'inline' || e.scrollWidth <= e.clientWidth + 2) return false;
    if (s.overflowX === 'auto' || s.overflowX === 'scroll' || s.textOverflow === 'ellipsis') return false;
    return e.clientWidth > 1;
  });
  // Lines of text drawn over one another.
  const leaves = all.filter((e) => e.childElementCount === 0 && e.innerText?.trim() && !e.closest('.rail, option')).slice(0, 900).map((e) => {
    const g = document.createRange();
    g.selectNodeContents(e);
    return [...g.getClientRects()].map((r) => ({ e, r })); // one box a line, so wrapped text is not taken as a block
  }).flat().filter((x) => {
    const s = getComputedStyle(x.e);
    return x.r.width > 3 && s.color !== 'rgba(0, 0, 0, 0)';
  });
  const floats = (e) => {
    for (let p = e; p && p !== document.body; p = p.parentElement) if (['fixed', 'sticky'].includes(getComputedStyle(p).position)) return true;
    return false;
  };
  const over = [];
  for (let i = 0; i < leaves.length && over.length < 8; i++) {
    for (let j = i + 1; j < leaves.length; j++) {
      const a = leaves[i].r;
      const b = leaves[j].r;
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (x > 4 && y > 5 && leaves[i].e !== leaves[j].e && !floats(leaves[i].e) && !floats(leaves[j].e) && !held(leaves[i].e) && !held(leaves[j].e)) {
        over.push(`${name(leaves[i].e)} over ${name(leaves[j].e)}`);
        break;
      }
    }
  }
  // Words on a chart: the same question, asked of each drawing's own labels.
  for (const svg of document.querySelectorAll('.shell-main svg, main svg')) {
    const words = [...svg.querySelectorAll('text')].filter((t) => t.textContent.trim() && t.checkVisibility({ opacityProperty: true, visibilityProperty: true })).map((t) => ({ t: t.textContent.trim().slice(0, 30), r: t.getBoundingClientRect() }));
    for (let i = 0; i < words.length && over.length < 8; i++) {
      for (let j = i + 1; j < words.length; j++) {
        const a = words[i].r;
        const b = words[j].r;
        if (words[i].t !== words[j].t && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4) {
          over.push(`on the chart, “${words[i].t}” over “${words[j].t}”`);
          break;
        }
      }
    }
  }
  // Text hanging out of its own row or box: cut across the middle, or spilling below it.
  const low = all.filter((e) => {
    const s = getComputedStyle(e);
    if (s.display === 'inline' || s.overflowY === 'auto' || s.overflowY === 'scroll' || e.matches('input, select, textarea, option')) return false;
    if (!e.innerText?.trim() || e.scrollHeight <= e.clientHeight + 6 || e.clientHeight < 8) return false;
    const r = e.getBoundingClientRect();
    return [...e.children].some((c) => c.childElementCount === 0 && c.innerText?.trim() && !/^(absolute|fixed)$/.test(getComputedStyle(c).position) && c.getBoundingClientRect().bottom > r.bottom + 4);
  });
  // An amount split over two lines, "KES" on one and the figure on the next (\s also matches the unbreakable space the app writes).
  const split = [];
  const walk = document.createTreeWalker(document.querySelector('.shell-main') ?? document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    for (const m of n.data.matchAll(/KES\s[\d,.]+/g)) {
      const g = document.createRange();
      g.setStart(n, m.index);
      g.setEnd(n, m.index + m[0].length);
      const r = [...g.getClientRects()].filter((x) => x.width > 1);
      if (r.length > 1 && Math.abs(r[0].top - r.at(-1).top) > 5) split.push(m[0]);
    }
  }
  // Off the left edge there is nothing to scroll to: a button there can't be pressed.
  const lost = all.filter((e) => e.matches('a, button, input, select, textarea') && e.getBoundingClientRect().left < -4 && getComputedStyle(e).position !== 'fixed' && !held(e));
  return {
    lost: lost.slice(0, 5).map((e) => name(e)),
    low: low.slice(0, 5).map((e) => name(e)),
    split: split.length ? [`${split.length} amount${split.length === 1 ? '' : 's'}, such as ${split[0]}`] : [],
    scrolls: document.documentElement.scrollWidth > w + 1 ? document.documentElement.scrollWidth - w : 0,
    past: past.filter((e) => !past.includes(e.parentElement)).slice(0, 5).map((e) => `${name(e)} ends at ${Math.round(e.getBoundingClientRect().right)} of ${w}`),
    cut: cut.slice(0, 5).map((e) => `${name(e)} needs ${e.scrollWidth} in ${e.clientWidth}`),
    over,
  };
});

/** Text whose contrast with what is behind it is under 3 to 1 (a plain check for dark mode; pictures and see-through layers are skipped). */
export const faint = (page) => page.evaluate(() => {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (s) => {
    c.clearRect(0, 0, 1, 1);
    c.fillStyle = s;
    c.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = c.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const lum = ([r, g, b]) => [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0);
  const behind = (e) => {
    for (let p = e; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.backgroundImage !== 'none') return null;
      const b = rgba(s.backgroundColor);
      if (b[3] > 0.95) return b;
      if (b[3] > 0.6) return b;
    }
    return rgba(getComputedStyle(document.body).backgroundColor);
  };
  const out = [];
  for (const e of document.querySelectorAll('.shell-main *, .auth-form *')) {
    if (e.closest('svg, [aria-hidden="true"], :disabled, .doc, .print') || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || !e.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) continue;
    const bg = behind(e);
    if (!bg) continue;
    const a = lum(rgba(getComputedStyle(e).color));
    const b = lum(bg);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 3) out.push(`"${e.innerText.trim().slice(0, 40)}" ${ratio.toFixed(1)} to 1`);
    if (out.length > 5) break;
  }
  return out;
});
