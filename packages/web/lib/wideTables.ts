/**
 * Tables wider than their card scroll sideways rather than being cut off (see `.table-wrap` in
 * globals.css). On wide screens the card clips so that its headers can stick to the top of the
 * window; this marks each card whose table no longer fits (`data-wide`), and the card then
 * scrolls sideways instead. Checked again whenever a card or its table changes size, and for
 * every table that appears later.
 */

/** A table is wider than its card when it would spill past it by more than rounding. */
export function tableIsWide(tableWidth: number, boxWidth: number): boolean {
  return boxWidth > 0 && tableWidth - boxWidth > 1;
}

export function watchWideTables(root: HTMLElement): () => void {
  if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return () => undefined;
  const check = (wrap: HTMLElement) => {
    const table = wrap.querySelector<HTMLElement>(':scope > table');
    if (!table) return;
    const wide = tableIsWide(table.offsetWidth, wrap.clientWidth);
    if (wide !== wrap.hasAttribute('data-wide')) wrap.toggleAttribute('data-wide', wide);
  };
  // Held only while on the page: whatever has left it is let go at the next scan (Fable PR 19, N4).
  const watched = new Set<Element>();
  const sizes = new ResizeObserver((entries) => {
    for (const e of entries) {
      const wrap = e.target.classList.contains('table-wrap') ? e.target : e.target.parentElement;
      if (wrap instanceof HTMLElement && wrap.classList.contains('table-wrap')) check(wrap);
    }
  });
  const scan = () => {
    for (const el of watched) {
      if (!el.isConnected) {
        sizes.unobserve(el);
        watched.delete(el);
      }
    }
    for (const wrap of root.querySelectorAll<HTMLElement>('.table-wrap')) {
      const table = wrap.querySelector(':scope > table');
      if (!watched.has(wrap)) {
        watched.add(wrap);
        sizes.observe(wrap);
      }
      if (table && !watched.has(table)) {
        watched.add(table);
        sizes.observe(table);
      }
      check(wrap);
    }
  };
  let queued = false;
  const changes = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      scan();
    });
  });
  changes.observe(root, { childList: true, subtree: true });
  scan();
  return () => {
    changes.disconnect();
    sizes.disconnect();
    watched.clear();
  };
}
