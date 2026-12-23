// What makes an opened page a failure, whatever the theme: one list for the main pass and dark mode.

/**
 * `opened` is what came back: the page's status, whether it settled, what it shows (look.mjs `read`),
 * its log of answers and errors, and `now`, the address it ended on inside the company.
 * `page` says where it was sent (`path`), its name in lib/access.ts and whether this role may open it.
 */
export function faults({ status, settled, seen, log, now }, { path, name, allowed }) {
  const out = [];
  const broken = (what) => out.push({ kind: 'Broken', what });
  if (status >= 500) broken(`The page answered ${status}`);
  if (seen.crashed) broken(`The page crashed: “${seen.text.slice(0, 120)}”`);
  for (const a of log.api) if (a.status >= 500) broken(`${a.method} ${a.path} answered ${a.status}`);
  for (const e of new Set(log.errors)) broken(`Console error: ${e}`);
  if (!settled) broken('The page never finished loading');
  for (const o of new Set(log.outside)) broken(`The page asked for an outside address: ${o}`);
  for (const i of seen.images) out.push({ kind: 'Looks wrong', what: `A picture does not load: ${i}` });
  if (seen.odd.length) out.push({ kind: 'Looks wrong', what: `The page shows “${seen.odd.join('”, “')}”` });
  if (allowed) {
    for (const a of log.api) if (a.status >= 400 && a.status < 500) out.push({ kind: a.status === 403 ? 'Access' : 'Broken', what: `${a.method} ${a.path} answered ${a.status} on a page this role may open` });
    if (now !== path && name !== '/settings') broken(`Opening it leads to ${now || '/'}`);
    if (seen.text.length < 25) broken(`The page is empty (“${seen.text}”)`);
  }
  return out;
}
