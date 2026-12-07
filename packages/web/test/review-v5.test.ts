import { afterEach, describe, expect, it, vi } from 'vitest';
import { billMatchesPick } from '../components/viz/PayCalendar';
import { buildRhythm, clientMatchesPick, rhythmBeyondTable, rhythmColumnLabel, RHYTHM_LIMIT } from '../components/viz/Rhythm';
import { hundred, supplierMatchesPick } from '../components/viz/TheHundred';
import { invoiceInPick } from '../components/viz/Lifelines';
import type { BillSummary, ClientSummary, InvoiceSummary, SupplierSummary } from '../lib/api';
import { pickMatches } from '../lib/linked';
import { addRecent, liveRecents, mergeById, parseRecents, RECENT_KEPT, serializeRecents } from '../lib/recents';
import { rovingTarget } from '../lib/roving';
import { endsSession, keysToClear } from '../lib/session';
import { restoreSort, sortRows } from '../lib/sort';
import { tableIsWide } from '../lib/wideTables';

// Fixes from the review of Version 5 (34d7183), as far as they can be tested without a browser.

const pick = (kind: string, id: string) => ({ kind, id, label: '' });

describe('command bar recents keep nothing readable (L1)', () => {
  const old = JSON.stringify({
    by: 'u1',
    items: [
      { kind: 'client', id: 'c1', label: 'Kilima Logistics', detail: 'CL-26-0001 · P051400001A · KES 120,000.00 owed', href: '/x' },
      { kind: 'invoice', id: 'i1', label: 'INV-2026-0014', detail: 'Kilima · KES 58,000.00 · 3 days late' },
      { kind: 'invoice', id: 'i1', label: 'again' },
      { kind: 'nonsense', id: 'n1' },
      { kind: 'bill', id: '../../etc' },
    ],
  });

  it('reads only kind and id, for the person who wrote them, and drops anything else', () => {
    expect(parseRecents(old, 'u1')).toEqual([{ kind: 'client', id: 'c1' }, { kind: 'invoice', id: 'i1' }]);
    expect(parseRecents(old, 'someone-else')).toEqual([]);
    expect(parseRecents('not json', 'u1')).toEqual([]);
    expect(parseRecents(null, 'u1')).toEqual([]);
  });

  it('writes only kind and id: no names, numbers, amounts or KRA PINs', () => {
    const raw = serializeRecents('u1', parseRecents(old, 'u1'));
    expect(JSON.parse(raw)).toEqual({ by: 'u1', items: [{ kind: 'client', id: 'c1' }, { kind: 'invoice', id: 'i1' }] });
    for (const word of ['Kilima', 'P051400001A', 'KES', 'INV-', 'label', 'detail']) expect(raw).not.toContain(word);
  });

  it('keeps the newest first, once each, up to the limit', () => {
    let items = parseRecents(old, 'u1');
    items = addRecent(items, { kind: 'invoice', id: 'i1' });
    expect(items[0]).toEqual({ kind: 'invoice', id: 'i1' });
    expect(items).toHaveLength(2);
    for (let n = 0; n < 20; n++) items = addRecent(items, { kind: 'quote', id: `q${n}` });
    expect(items).toHaveLength(RECENT_KEPT);
  });

  it('shows a recent only once its live list has loaded and still holds it', () => {
    const items = [{ kind: 'invoice' as const, id: 'i1' }, { kind: 'client' as const, id: 'gone' }, { kind: 'bill' as const, id: 'b1' }];
    const invoices = [{ id: 'i1', title: 'INV-2026-0014' }];
    // Bills not loaded yet (or not allowed): nothing from storage stands in for them.
    expect(liveRecents(items, { invoice: invoices, client: [] }, 5)).toEqual([{ id: 'i1', title: 'INV-2026-0014' }]);
    expect(liveRecents(items, {}, 5)).toEqual([]);
  });

  it('merges older invoices found on the server without repeats', () => {
    expect(mergeById([{ id: 'a', n: 1 }, { id: 'b', n: 1 }], [{ id: 'b', n: 2 }, { id: 'c', n: 2 }])).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 1 }, { id: 'c', n: 2 }]);
  });
});

describe('the end of a session (L1, L2)', () => {
  it('counts only a missing or half-finished session as an end, not a wrong password or code', () => {
    expect(endsSession(401, 'UNAUTHENTICATED')).toBe(true);
    expect(endsSession(401, 'MFA_REQUIRED')).toBe(true);
    expect(endsSession(401, 'SIGNED_OUT')).toBe(true);
    expect(endsSession(401, 'INVALID_CREDENTIALS')).toBe(false);
    expect(endsSession(401, 'INVALID_CODE')).toBe(false);
    expect(endsSession(403, 'FORBIDDEN')).toBe(false);
  });

  it('clears recents whenever a session ends, and drafts only at sign-out', () => {
    const keys = ['axyon.recent.c1', 'axyon.draft.invoice.c1', 'axyon.sort.invoices', 'axyon.shortcuts', 'other'];
    expect(keysToClear(keys, 'ended')).toEqual(['axyon.recent.c1']);
    expect(keysToClear(keys, 'signed-out')).toEqual(['axyon.recent.c1', 'axyon.draft.invoice.c1']);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('empties storage and tells this tab and the others', async () => {
    // Stored items are the object's own keys, as in a browser's localStorage.
    const storage: Record<string, string> = { 'axyon.recent.c1': '{}', 'axyon.draft.invoice.c1': '{}', 'axyon.shortcuts': 'off' };
    const written: string[] = [];
    Object.defineProperties(storage, {
      getItem: { value: (k: string) => (Object.hasOwn(storage, k) ? storage[k] : null) },
      setItem: { value: (k: string, v: string) => { written.push(k); storage[k] = v; } },
      removeItem: { value: (k: string) => { delete storage[k]; } },
    });
    vi.stubGlobal('window', { addEventListener: () => undefined });
    vi.stubGlobal('localStorage', storage);
    const { endSession, onSessionEnd } = await import('../lib/session');
    const heard: [string, boolean][] = [];
    onSessionEnd((why, elsewhere) => heard.push([why, elsewhere]));
    endSession('ended');
    expect(Object.keys(storage)).toEqual(['axyon.draft.invoice.c1', 'axyon.shortcuts']);
    endSession('signed-out');
    expect(Object.keys(storage)).toEqual(['axyon.shortcuts']);
    expect(heard).toEqual([['ended', false], ['signed-out', false]]);
    // The signal to other tabs is written and taken away at once.
    expect(written).toEqual(['axyon.session.signal', 'axyon.session.signal']);
  });
});

describe('sorting (L13, L17)', () => {
  const cols = { number: {}, amount: {} };
  it('restores only a column the table has', () => {
    expect(restoreSort('{"key":"amount","dir":"desc"}', cols)).toEqual({ key: 'amount', dir: 'desc' });
    for (const raw of ['{"key":"constructor","dir":"asc"}', '{"key":"toString","dir":"asc"}', '{"key":"__proto__","dir":"asc"}', '{"key":"amount","dir":"up"}', '{"key":5}', 'null', 'oops', null]) {
      expect(restoreSort(raw, cols)).toBeNull();
    }
  });

  it('still sorts blanks last and codes in reading order', () => {
    const rows = [{ n: 'INV-2026-0010' }, { n: '' }, { n: 'INV-2026-0009' }];
    expect(sortRows(rows, { value: (r) => r.n }, 'asc').map((r) => r.n)).toEqual(['INV-2026-0009', 'INV-2026-0010', '']);
    expect(sortRows(rows, { value: (r) => r.n }, 'desc').map((r) => r.n)).toEqual(['INV-2026-0010', 'INV-2026-0009', '']);
  });
});

describe('one Tab stop for a visual’s keyboard list (L11)', () => {
  it('moves with the arrows, Home and End, and stops at the ends', () => {
    expect(rovingTarget('ArrowDown', 0, 3)).toBe(1);
    expect(rovingTarget('ArrowRight', 2, 3)).toBe(2);
    expect(rovingTarget('ArrowUp', 0, 3)).toBe(0);
    expect(rovingTarget('ArrowLeft', 2, 3)).toBe(1);
    expect(rovingTarget('Home', 2, 3)).toBe(0);
    expect(rovingTarget('End', 0, 3)).toBe(2);
    expect(rovingTarget('Tab', 1, 3)).toBeNull();
    expect(rovingTarget('ArrowDown', 0, 0)).toBeNull();
  });
});

describe('wide tables scroll instead of being cut off (M5)', () => {
  it('counts a table as wide only when it spills past its card', () => {
    expect(tableIsWide(1040, 840)).toBe(true);
    expect(tableIsWide(840, 840)).toBe(false);
    expect(tableIsWide(840.6, 840)).toBe(false);
    expect(tableIsWide(900, 0)).toBe(false);
  });
});

describe('picks from the address (L4)', () => {
  const bill = (id: string, status: 'paid' | 'unpaid', dueDate = '2026-12-10') => ({ id, status, dueDate }) as BillSummary;

  it('match nothing on a page that doesn’t know their kind', () => {
    expect(billMatchesPick(pick('invoice', 'x'), bill('x', 'unpaid'))).toBe(false);
    expect(supplierMatchesPick(pick('client', 's1'), 's1', [])).toBe(false);
    expect(clientMatchesPick(pick('zone', 'won'), 'c1', undefined)).toBe(false);
    expect(invoiceInPick({ id: 'i1' } as InvoiceSummary, pick('bill', 'i1'), '2026-12-08')).toBe(false);
  });

  it('are kept only when the page knows the kind and something matches', () => {
    const bills = [bill('b1', 'unpaid'), bill('b2', 'paid')];
    const kinds = ['bill', 'due'];
    expect(pickMatches(pick('bill', 'b1'), kinds, bills, billMatchesPick)).toBe(true);
    expect(pickMatches(pick('bill', 'deleted'), kinds, bills, billMatchesPick)).toBe(false);
    expect(pickMatches(pick('due', '..2026-12-11'), kinds, bills, billMatchesPick)).toBe(true);
    expect(pickMatches(pick('due', '2027-01-01..'), kinds, bills, billMatchesPick)).toBe(false);
    expect(pickMatches(pick('due', 'zone:foo'), kinds, bills, billMatchesPick)).toBe(false);
    expect(pickMatches(pick('invoice', 'b1'), kinds, bills, billMatchesPick)).toBe(false);
  });
});

describe('suppliers: what you owe is after withholding tax (M3)', () => {
  const supplier = (id: string, billedThisYear: number, owed: number, owedGross: number) => ({ id, name: id, billedThisYear, owed, owedGross }) as SupplierSummary;

  it('words use what they will be paid; hollow dots use the unpaid share of the gross spend', () => {
    const { groups } = hundred([supplier('Kazi', 10_000_000, 9_500_000, 10_000_000), supplier('Westlands', 10_000_000, 0, 0)]);
    const kazi = groups.find((g) => g.key === 'Kazi')!;
    expect(kazi).toMatchObject({ dots: 50, owed: 9_500_000, owedGross: 10_000_000, hollow: 50 });
  });
});

describe('clients: totals that say what they count (M1, L5)', () => {
  const inv = (id: string, clientId: string | null, issueDate: string, gross: number) =>
    ({ id, number: id, client: clientId ?? 'Walk-in', clientId, clientCode: null, issueDate, dueDate: issueDate, status: 'issued', gross, outstanding: gross, daysOverdue: 0 }) as InvoiceSummary;
  const client = (id: string, archived: boolean) => ({ id, name: id, archived }) as ClientSummary;

  it('names the months counted when the invoices list was cut', () => {
    const full = buildRhythm([inv('a', 'c1', '2026-03-02', 100)], '2026-12-08');
    expect(rhythmColumnLabel(full)).toBe('Last 12 months');
    const many = Array.from({ length: RHYTHM_LIMIT }, (_, n) => inv(`i${n}`, 'c1', n < 10 ? '2026-06-15' : '2026-11-15', 100));
    const cut = buildRhythm(many, '2026-12-08');
    expect(cut.cut).toBe(true);
    expect(rhythmColumnLabel(cut)).toBe('Since Jul 2026');
  });

  it('says how much of the visual’s total went to archived clients or to no client record', () => {
    const data = buildRhythm([inv('a', 'c1', '2026-11-02', 1_000), inv('b', 'old', '2026-11-03', 300), inv('c', null, '2026-11-04', 50)], '2026-12-08');
    expect(rhythmBeyondTable(data, [client('c1', false), client('old', true)])).toEqual({ archived: 1, archivedTotal: 300, unlinkedTotal: 50 });
    expect(rhythmBeyondTable(data, undefined)).toEqual({ archived: 0, archivedTotal: 0, unlinkedTotal: 0 });
  });
});
