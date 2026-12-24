import { fromBooks, fromReversals, fromSettlements, fromTransfers, namesCustomer } from './matching/books.js';
import { fromBills, fromCharges, fromInvoices } from './matching/documents.js';
import { LedgerError } from './errors.js';
import { prepare, type Prepared } from './matching/prepare.js';
import { doubt } from './matching/doubts.js';
import { compareDrafts, hold, read, type Control, type Draft, type Reading } from './matching/reading.js';
import type { MatchContext, MatchLine, MatchNote, MatchReason, MatchResult } from './matching/types.js';

export * from './matching/types.js';
export { MAX_CANDIDATES, MAX_SETS_SHOWN } from './matching/prepare.js';
export { MAX_BLIND_SETS, MAX_SET_INVOICES } from './matching/amounts.js';
export { PAYOUT_WORKING_DAYS, WINDOW_DAYS } from './matching/reading.js';
export { REVERSAL_DAYS } from './matching/books.js';
export { MAX_TEXT, memoryPattern } from './matching/text.js';

/**
 * The matching engine (Gate 2 design, 5.6 and 5.7): what a statement line or an arrival probably is,
 * how sure that is, and why. PURE: no database, no clock, no network, no randomness. It suggests and
 * does nothing else. What a level is allowed to do is decided by whoever calls it (G2-12): only
 * Certain may link by itself, and linking posts nothing.
 *
 * The order of the questions matters more than any score, because the costly mistake is counting the
 * same money twice: is it already in the books; is it our own money moving; is it a reversal; and
 * only then, which invoice.
 *
 * CERTAIN has two doors and no others (fromBooks and fromSettlements): a reference the books already
 * hold with the same amount, or the net of a booked Paystack payout. Both point at an entry that
 * exists, and only suggestForAll can open them. Every condition is listed in docs/DECISIONS.md, G2-11.
 * No invoice, bill, transfer, charge or reversal is ever Certain.
 *
 * Ties: level, then kind in the order above, then amount before name, then nearness in days, then
 * date, then id. The caller's own order never matters.
 */

/** The most suggestions given for one line. */
export const MAX_SUGGESTIONS = 10;

export interface Matcher {
  /** One line on its own, for a page. Never Certain: it cannot see whether another line wants the same entry. */
  suggest(line: MatchLine): MatchResult;
  /** The only call that can say Certain. Pass every line of the account still waiting for a match, not only the new ones. */
  suggestForAll(lines: readonly MatchLine[]): MatchResult[];
}

const NOTHING: Control = { taken: new Set(), contested: new Set() };

/** Reads the candidates once, for any number of lines. */
export function createMatcher(context: MatchContext): Matcher {
  const p = prepare(context);
  const suggest = (line: MatchLine) => {
    const c = consider(read(line, p), p, NOTHING);
    for (const d of c.drafts) if (doubt(d, { code: 'asked_alone' })) d.toRaise = ['whole_statement'];
    return finish(c);
  };
  return { suggest, suggestForAll: (lines) => forAll(lines, p) };
}

/**
 * One line on its own: Strong at best. A line that is in the file twice looks the same as one that is
 * there once, so whatever links by itself must use suggestForAll, which sees both.
 */
export function suggestMatches(line: MatchLine, context: MatchContext): MatchResult {
  return createMatcher(context).suggest(line);
}

/**
 * Every line of a statement, answered together, in the order given. A line that cannot be read gets no
 * suggestion and says why in `problem`; the others are answered as if it were not there. A bad
 * CANDIDATE still throws: leaving one out in silence could make another look like the only one.
 */
export function suggestForAll(lines: readonly MatchLine[], context: MatchContext): MatchResult[] {
  return createMatcher(context).suggestForAll(lines);
}

interface Considered {
  r: Reading;
  drafts: Draft[];
  withheld: MatchResult['invoicesWithheld'];
  notes: Set<MatchNote>;
}

function consider(r: Reading, p: Prepared, control: Control): Considered {
  const notes = new Set<MatchNote>();
  if (r.cut) notes.add('text_cut');
  if (p.cut) notes.add('candidates_cut');
  const done = (drafts: Draft[], withheld: MatchResult['invoicesWithheld']): Considered => ({ r, drafts, withheld: r.moneyIn ? withheld : null, notes });
  const holdAll = (drafts: Draft[], reason: MatchReason) => drafts.forEach((d) => hold(d, reason));

  // 1. Already in the books? A booked payout is both an entry and a settlement: the settlement says more.
  const payouts = fromSettlements(r, p, control);
  const paidOut = new Set(payouts.flatMap((d) => d.claims));
  const books = fromBooks(r, p, control);
  const proven = books.find((d) => d.level === 'certain');
  if (proven) return done([proven], 'already_recorded');
  const entries = books.filter((d) => !d.claims.every((c) => paidOut.has(c)));
  if (payouts.length && entries.length) {
    holdAll(payouts, { code: 'may_be_recorded_already' });
    holdAll(entries, { code: 'may_be_own_money' });
  }
  const payout = payouts.find((d) => d.level === 'certain');
  if (payout) return done([payout], 'own_money');
  if (entries.some((d) => d.level === 'strong')) return done(entries, 'already_recorded');
  // The reference is ours but the amount is not: the money is in the books, in some form.
  const held = entries.some((d) => d.held);
  const sameAmount = entries.some((d) => d.reasons.some((x) => x.code === 'same_amount'));

  // 2 and 3. Our own money moving, or money going back.
  const moves = payouts.length ? payouts : fromTransfers(r, p, control);
  const reversals = fromReversals(r, p, control);
  if (entries.length) {
    holdAll(moves, { code: 'may_be_recorded_already' });
    holdAll(reversals, { code: 'may_be_recorded_already' });
  }
  if (moves.length && reversals.length) holdAll(moves, { code: 'says_reversal', word: r.reversalWord ?? '' });
  const first = [...entries, ...moves, ...reversals];

  // 5. Money out.
  if (!r.moneyIn) {
    const out = [...fromCharges(r, p, control), ...(held || reversals.length ? [] : fromBills(r, p, control, notes))];
    if (sameAmount) holdAll(out, { code: 'may_be_recorded_already' });
    if (moves.length) holdAll(out, { code: 'may_be_own_money' });
    return done([...first, ...out], null);
  }

  // 4. Which invoice? Not asked when the money is ours, going back, or in the books by its reference.
  if (reversals.length) return done(first, 'reversal');
  if (held) return done(first, 'already_recorded');
  // Stricter reading of 5.6 would stop here whenever step 2 fires. A line that also names a client is offered
  // both, all at Possible, so neither is preselected (docs/DECISIONS.md, G2-11, for Theo).
  if (moves.length && !namesCustomer(r)) return done(first, 'own_money');
  const invoices = fromInvoices(r, p, control, notes);
  if (entries.length) holdAll(invoices, { code: 'may_be_recorded_already' });
  if (moves.length) holdAll(invoices, { code: 'may_be_own_money' });
  if (r.reversalWord) holdAll(invoices, { code: 'says_reversal', word: r.reversalWord });
  return done([...first, ...invoices], null);
}

function finish({ r, drafts, withheld, notes }: Considered): MatchResult {
  const sorted = [...drafts].sort(compareDrafts);
  if (sorted.length > MAX_SUGGESTIONS) notes.add('more_suggestions');
  const suggestions = sorted.slice(0, MAX_SUGGESTIONS).map(({ key, level, target, reasons, toRaise }) => ({ key, level, target, reasons, toRaise }));
  return { lineId: r.line.id, level: suggestions[0]?.level ?? 'none', suggestions, invoicesWithheld: withheld, notes: [...notes].sort(), problem: null };
}

/**
 * Lines compete. An entry that exactly one line proves belongs to that line, and the others are
 * asked again without it. Anything Strong or better that two lines still want is Possible for both:
 * the same line twice in a file can never be linked twice, or confirmed twice in one click.
 */
function forAll(lines: readonly MatchLine[], p: Prepared): MatchResult[] {
  const readings = lines.map((line): Reading | MatchResult => {
    try {
      return read(line, p);
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      return { lineId: line.id, level: 'none', suggestions: [], invoicesWithheld: null, notes: [], problem: err.code };
    }
  });
  const answers = answer(readings.filter((x): x is Reading => 'line' in x), p);
  let at = 0;
  return readings.map((x) => ('line' in x ? answers[at++]! : x));
}

function answer(readings: readonly Reading[], p: Prepared): MatchResult[] {
  const claimsOf = (all: readonly Considered[], levels: readonly string[]) => {
    const count = new Map<string, number>();
    for (const c of all) for (const k of new Set(c.drafts.filter((d) => levels.includes(d.level)).flatMap((d) => d.claims))) count.set(k, (count.get(k) ?? 0) + 1);
    return count;
  };
  const first = readings.map((r) => consider(r, p, NOTHING));
  const taken = new Set([...claimsOf(first, ['certain'])].filter(([, n]) => n === 1).map(([k]) => k));
  const settled = (c: Considered) => c.drafts.some((d) => d.level === 'certain' && d.claims.every((k) => taken.has(k)));
  const second = first.map((c) => (settled(c) || !taken.size ? c : consider(c.r, p, { taken, contested: new Set() })));
  const contested = new Set([...claimsOf(second, ['certain', 'strong'])].filter(([, n]) => n > 1).map(([k]) => k));
  return second.map((c) => finish(contested.size && c.drafts.some((d) => d.claims.some((k) => contested.has(k)))
    ? consider(c.r, p, { taken: settled(c) ? new Set() : taken, contested }) : c));
}
