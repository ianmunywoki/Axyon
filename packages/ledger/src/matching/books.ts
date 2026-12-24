import { closest, nearest, placeOf, workingDaysApart } from './days.js';
import { doubt, edgesPhone, isMpesaCode, isTypedNumber, mpesaLike, notPaystack, saysBack, saysPaystack, speaksAgainst, unexplained } from './doubts.js';
import { amountKey, isGenericMpesa, refKey, type BookItem, type Dated, type Hint, type Prepared } from './prepare.js';
import { PAYOUT_WORKING_DAYS, WINDOW_DAYS, claim, freeOf, hold, isProof, settle, type Control, type Draft, type Reading } from './reading.js';
import { LETTERS_AND_DIGITS, hasDigit, holds, isDigits, nearlySame, order, slips } from './text.js';
import type { EarlierMoney, MatchReason, MirrorLine } from './types.js';

/** How far back a line that only says "REVERSAL" may look for the money it takes back. */
export const REVERSAL_DAYS = 60;
/** The most candidates of one kind listed for one line, before the overall cut. */
const LISTED = 8;
/** More entries than this behind one reference, and only those of the line's own amount are compared. */
const MANY = 50;

/** The text names an open invoice, or a client, or a payer somebody taught Axyon. */
export const namesCustomer = (r: Reading): boolean => r.invoices.full.size > 0 || r.clients.size > 0 || r.learned !== null;

/* ------------------------------------------ 1. Is this already in the books? */

/**
 * Looks at the entries on the line's own account.
 *
 * CERTAIN means all of: the line carries a reference the books hold for exactly one movement of this
 * amount, to the cent, in the same direction, currency and account; the reference is long enough not
 * to be chance, and is not an invoice number or a phone number somebody typed; a bank's own reference
 * is within the date window, because banks reuse them (a standing order carries the same one each
 * month); and nothing says otherwise (a reversal word, the same reference already matched, another
 * line wanting the same entry). Beyond that it depends on where the reference stands:
 *
 * - in the statement's reference column, in the scope the books hold it in: nothing more (5.6);
 * - in the bank's narration, which carries whatever the payer typed: only an M-Pesa, Paystack or Wise
 *   reference, within the date window, with the whole text read, and no word left on the line that the
 *   bank, the reference or the entry's own client and invoices do not explain. A bank's own reference found there is Strong;
 * - in a field the payer fills in: never.
 */
export function fromBooks(r: Reading, p: Prepared, control: Control): Draft[] {
  const { line } = r;
  const apart = (i: { day: number }) => Math.abs(r.day - i.day);
  const free = (claims: readonly string[]) => !control.taken.size || !claims.some((c) => control.taken.has(c));
  const usable = (i: BookItem) => i.moneyAccountId === line.moneyAccountId && i.currency === line.currency
    && Math.sign(i.amount) === Math.sign(line.amount) && free(i.claims);

  interface Hit {
    value: string;
    where: 'column' | 'text' | 'payer';
    /** Only a bank's own reference, which banks reuse. */
    bank: boolean;
    proof: boolean;
    /** An invoice number or a phone number, not a reference at all. */
    typed: boolean;
    otherCode?: boolean;
  }
  const hits = new Map<BookItem, Hit>();
  const maybeCodes = mpesaLike(r);
  const codes = r.refs.filter((x) => x.scope === 'mpesa').map((x) => x.value);
  // The name and account fields hold what the payer chose to type, so a code found only there proves nothing.
  const byBank = new Set([r.fields[0]!, ...r.fields.slice(3)].flatMap((f) => f.joined.map((j) => j.text)));
  /** Entries beyond MANY that hold one reference and the line's amount: counted, not compared. */
  let more = 0;
  const holding = (value: string): readonly BookItem[] => {
    const all = p.booksByRef.get(value) ?? [];
    if (all.length <= MANY) return all;
    const same = freeOf(p.booksByRefAmount.get(refKey(value, line)), control);
    more = Math.max(more, same.length - LISTED);
    return same.length ? closest(same, r.day, Infinity, LISTED) : closest(all, r.day, Infinity, LISTED, usable);
  };
  // What the line's own columns point at, even when another line has proved that entry by now: this line
  // still carries its reference, so what is left over is not proved by the other one.
  const owned = r.refs.filter((ref) => isProof(ref) && !isTypedNumber(ref, p)
    && p.booksByRef.get(ref.value)?.some((i) => i.refs.some((x) => x.scope === ref.scope && x.value === ref.value))).map((ref) => ref.value);
  for (const ref of r.refs) {
    for (const item of holding(ref.value)) {
      if (usable(item) && item.refs.some((x) => x.scope === ref.scope && x.value === ref.value) && !hits.get(item)?.proof) {
        hits.set(item, { value: ref.value, where: 'column', bank: ref.scope.startsWith('bank:'), proof: isProof(ref), typed: isTypedNumber(ref, p, item) });
      }
    }
  }
  for (const said of r.said) {
    // In free text a reference must be longer: eight characters, or ten when it is digits only (a date is eight).
    if (said.length < 8 || !hasDigit(said) || (isDigits(said) && said.length < 10)) continue;
    for (const item of holding(said)) {
      if (!usable(item) || hits.get(item)?.proof) continue;
      const held = item.refs.filter((x) => x.value === said);
      const scopes = held.map((x) => x.scope);
      hits.set(item, {
        value: said, where: byBank.has(said) ? 'text' : 'payer', proof: true, bank: scopes.every((x) => x.startsWith('bank:')),
        typed: held.some((x) => edgesPhone(x.value) || isTypedNumber(x, p, item)) || (scopes.every((x) => x === 'mpesa') && !isMpesaCode(said)),
        // The line has an M-Pesa code of its own, and it is not this one.
        otherCode: scopes.includes('mpesa') && codes.length > 0 && !codes.includes(said),
      });
    }
  }

  const drafts: Draft[] = [];
  const draft = (item: BookItem, level: Draft['level'], reasons: MatchReason[]): Draft => {
    const d: Draft = {
      key: `entry:${item.ids.join('+')}`, level, target: { kind: 'entry', entryIds: [...item.ids] }, reasons,
      toRaise: level === 'certain' ? [] : ['reference_in_books'],
      claims: item.claims, rank: [0, item.amount === line.amount ? 0 : 1, apart(item), item.date],
    };
    drafts.push(settle(d, r, p, control));
    return d;
  };

  /** The line's own reference is this entry's: the money is in the books, in some form. */
  const isHeld = (hit: Hit) => hit.proof && !hit.typed && !hit.otherCode && (hit.where === 'column' || (hit.where === 'text' && !hit.bank));
  const window = WINDOW_DAYS[r.account.kind];
  const same = [...hits].filter(([i]) => i.amount === line.amount);
  // An invoice number typed as a reference comes back with every instalment, so the amount still has to say which.
  const settled = same.some(([, hit]) => !hit.typed);
  const { best: fits, count: byAmount } = settled ? { best: [], count: 0 } : fromAmount();
  // A payment and its charge share one M-Pesa code: only entries of the line's own amount compete.
  const count = same.length + byAmount + (settled ? more : 0);

  const byRef = [...hits].map(([item, hit]) => ({ item, hit, days: apart(item) }))
    .sort((a, b) => Number(b.item.amount === line.amount) - Number(a.item.amount === line.amount) || a.days - b.days);
  for (const { item, hit, days } of byRef.slice(0, LISTED)) {
    const reasons: MatchReason[] = [hit.proof ? { code: 'reference_held', reference: hit.value, where: hit.where } : { code: 'reference_short', reference: hit.value }];
    const against = hit.where === 'column' ? null : speaksAgainst(r, p, item);
    if (item.amount !== line.amount) {
      const d = draft(item, 'possible', [...reasons, { code: 'amount_differs', expected: item.amount, difference: line.amount - item.amount }]);
      d.toRaise = ['exact_amount'];
      d.held = isHeld(hit) && against !== 'other';
      continue;
    }
    const near = !hit.bank || days <= window;
    reasons.push({ code: 'same_amount', amount: line.amount, currency: line.currency }, near ? { code: 'days_apart', days } : { code: 'outside_window', days });
    const d = draft(item, hit.proof && !hit.typed && hit.where !== 'payer' && near && !r.reversalWord ? 'certain' : 'strong', reasons);
    d.held = isHeld(hit) && against !== 'other';
    if (hit.typed) {
      d.reasons.push({ code: 'reference_typed', reference: hit.value });
      if (days > window) hold(d, { code: 'outside_window', days });
    }
    // Another movement's own reference stands beside this one. What the payer typed does not count against the bank's column.
    const another = [...hits.values()].some((h) => h.value !== hit.value && h.proof && !h.typed && (hit.where !== 'column' || h.where === 'column') && !item.refs.some((x) => x.value === h.value))
      || owned.some((v) => v !== hit.value && !item.refs.some((x) => x.value === v));
    if (another) doubt(d, { code: 'text_says_otherwise' });
    if (hit.where !== 'column') {
      const seen = item.refs.filter((x) => x.value === hit.value).flatMap((x) => p.matchedByRef.get(`${x.scope}\n${x.value}`) ?? [])
        .find((m) => m.id !== line.id && m.moneyAccountId === line.moneyAccountId && m.amount === line.amount);
      if (seen) hold(d, { code: 'line_seen_before', lineId: seen.id });
      // A second code, or money coming back; text nobody read to the end; an old code quoted beside new money.
      const second = maybeCodes.some((w) => w !== hit.value && !item.refs.some((x) => x.value === w)) || saysBack(r) || unexplained(r, item, hit.value);
      if (against === 'other') hold(d, { code: 'text_says_otherwise' });
      else if (against || r.cut || second) doubt(d, { code: 'text_says_otherwise' });
      if (hit.bank) doubt(d, { code: 'reference_in_text_only' });
      if (days > window) doubt(d, { code: 'outside_window', days });
    }
    if (hit.otherCode) hold(d, { code: 'text_says_otherwise' });
    if (count > 1) hold(d, { code: 'several_fit', count });
    if (d.level === 'strong') {
      if (!near && !hit.typed) d.toRaise = ['day_in_window'];
      if (r.reversalWord) d.reasons.push({ code: 'says_reversal', word: r.reversalWord });
    }
  }
  // The line's own reference belongs to an entry of another amount, so an entry found by amount alone is only a guess.
  const elsewhere = drafts.some((d) => d.held);
  for (const { item, days } of fits) {
    const payout = item.kind === 'settlement';
    const why = whyNot(item);
    const d = draft(item, 'strong', [{ code: 'same_amount', amount: line.amount, currency: line.currency }, { code: payout ? 'working_days_apart' : 'days_apart', days }]);
    if (why) hold(d, why);
    if (elsewhere) hold(d, { code: 'text_says_otherwise' });
    if (count > 1) hold(d, { code: 'several_fit', count });
  }
  return drafts;

  /** Entries of the line's amount, near its date, that its reference did not find. Nearest first. */
  function fromAmount(): { best: { item: BookItem; days: number }[]; count: number } {
    const key = amountKey(line.moneyAccountId, line.currency, line.amount);
    const of = p.booksByAmount.get(key);
    if (!of) return { best: [], count: 0 };
    const near = (i: BookItem) => apart(i) <= window;
    // Two different M-Pesa codes are two different payments, whatever the amount: with a code on the
    // line, a coded entry counts only when its code is one slip away.
    const slipped = codes.length ? new Set([...codes, ...maybeCodes].flatMap((c) => slips(c, LETTERS_AND_DIGITS)).flatMap((c) => p.booksByRefAmount.get(refKey(c, line)) ?? [])
      .filter((i) => i.kind !== 'settlement' && i.codes.length && usable(i) && !hits.has(i) && near(i) && slip(i))) : new Set<BookItem>();
    const list = freeOf(codes.length ? of.uncoded : of.entries, control);
    const inHits = (codes.length ? [...hits.keys()].filter((i) => !i.codes.length) : [...hits.keys()])
      .filter((i) => i.kind !== 'settlement' && i.amount === line.amount && near(i)).length;
    const plain = placeOf(list, r.day + window + 1) - placeOf(list, r.day - window) - inHits;
    const payouts = nearest(freeOf(of.payouts, control), r.day, 30, LISTED, (i) => {
      const days = workingDaysApart(r.day, i.day);
      return days <= PAYOUT_WORKING_DAYS && !hits.has(i) && !(codes.length && i.codes.length && !slip(i)) ? days : null;
    });
    const best = [...[...slipped, ...closest(list, r.day, window, LISTED, (i) => !hits.has(i))].map((item) => ({ item, days: apart(item) })), ...payouts.best];
    best.sort((a, b) => a.days - b.days || order(a.item.date, b.item.date) || order(a.item.ids[0]!, b.item.ids[0]!));
    return { best: best.slice(0, LISTED), count: slipped.size + plain + payouts.count };
  }

  function slip(item: BookItem): { h: string; c: string } | null {
    for (const h of item.codes) {
      for (const c of codes) if (nearlySame(h, c)) return { h, c };
      for (const c of maybeCodes) if (nearlySame(h, c)) return { h, c };
    }
    return null;
  }

  function whyNot(item: BookItem): MatchReason | null {
    if (item.codes.length && (codes.length || maybeCodes.length)) {
      const s = slip(item);
      return s ? { code: 'reference_nearly', reference: s.h, seen: s.c } : { code: 'text_says_otherwise' };
    }
    if (speaksAgainst(r, p, item) === 'other') return { code: 'text_says_otherwise' };
    return r.reversalWord ? { code: 'says_reversal', word: r.reversalWord } : null;
  }
}

/* --------------------------------------------- 2. Is this our own money moving? */

/** A payout cannot arrive before Paystack sent it; a day's grace for a date set in another time zone. */
const EARLY_DAYS = 1;

/**
 * A Paystack payout whose net is this amount.
 *
 * CERTAIN means all of: it is booked; its own figures add up; no other payout or entry of that amount
 * is near; the line is within five working days after it and at most a day before; and every word on
 * the line is Paystack's, the bank's or its own reference (notPaystack). A line without Paystack's name is
 * Certain only when no open invoice, and no line on another of our accounts, explains the amount too.
 */
export function fromSettlements(r: Reading, p: Prepared, control: Control): Draft[] {
  const { line } = r;
  if (!r.moneyIn) return [];
  const { best: near, count } = nearest(freeOf(p.settlements.get(amountKey(line.moneyAccountId, line.currency, line.amount)), control), r.day, 30, LISTED, (x) => {
    const days = workingDaysApart(r.day, x.day);
    return days <= PAYOUT_WORKING_DAYS ? days : null;
  });
  if (!near.length) return [];
  const against = notPaystack(r, p);
  const elsewhere = !saysPaystack(r, p) && p.exact(line.currency, line.amount).length > 0
    || (p.mirrors.get(amountKey('', line.currency, -line.amount)) ?? []).some((m) => m.moneyAccountId !== line.moneyAccountId && p.accounts.get(m.moneyAccountId)?.kind !== 'paystack' && Math.abs(r.day - m.day) <= WINDOW_DAYS.bank);
  return near.map(({ item: { s, day, claims }, days }) => {
    const deductions = s.deductions ?? 0;
    const off = s.gross - s.fee - deductions - s.net;
    const booked = s.entryIds.length > 0;
    const d: Draft = {
      key: `settlement:${s.id}`, level: booked ? 'certain' : 'strong',
      target: { kind: 'settlement', settlementId: s.id, entryIds: [...s.entryIds] },
      reasons: [{ code: 'settlement_net', gross: s.gross, fee: s.fee, deductions, net: s.net }, { code: 'working_days_apart', days }],
      toRaise: booked ? [] : ['settlement_booked'],
      claims, rank: [1, 0, days, s.date],
    };
    if (!booked) d.reasons.push({ code: 'settlement_not_booked' });
    settle(d, r, p, control);
    // The books' own lines for it, when the caller gave them, must come to the same money on this account.
    const lines = s.entryIds.map((id) => p.entries.get(id));
    const inBooks = lines.reduce((sum, e) => sum + (e ? (e.moneyAccountId === line.moneyAccountId ? e.amount : NaN) : 0), 0);
    if (booked && lines.every(Boolean) && inBooks !== s.net) hold(d, { code: 'settlement_figures_differ', difference: Number.isNaN(inBooks) ? 0 : inBooks - s.net });
    if (off !== 0) hold(d, { code: 'settlement_figures_differ', difference: off });
    if (count > 1) hold(d, { code: 'several_fit', count });
    if (namesCustomer(r)) hold(d, { code: 'text_says_otherwise' });
    if (r.reversalWord) hold(d, { code: 'says_reversal', word: r.reversalWord });
    const early = day - r.day;
    if (early > EARLY_DAYS) doubt(d, { code: 'before_payout_date', days: early });
    if (against) doubt(d, against);
    else if (elsewhere) doubt(d, { code: 'may_be_other_money' });
    return d;
  });
}

function hintIn(r: Reading, p: Prepared, h: Hint): boolean {
  // The owner's own words may be longer than any reference: "Biashara Bank of Kenya Westlands Branch Current".
  if (h.account.id === r.account.id || !(r.said.has(h.text) || r.fields.some((f) => holds(f.words, h.text)))) return false;
  // Paystack only ever pays out.
  if (h.account.kind === 'paystack' && !r.moneyIn) return false;
  // Every client's M-Pesa payment says MPESA. Only the company's own number beside it makes it ours.
  if (isGenericMpesa(h.text)) return r.said.has(p.shortCodes.get(h.account.id) ?? '-');
  // "Wise Owl Tutors" is a client, not our Wise account.
  for (const name of [...r.clients.values(), ...r.suppliers.values()]) if (name.includes(h.text)) return false;
  return true;
}

/** A move between two of the company's accounts: its words in the text, the other half on the other account, or both. */
export function fromTransfers(r: Reading, p: Prepared, control: Control): Draft[] {
  const { line } = r;
  const hinted = new Map<string, Hint>();
  for (const h of p.hints) if (!hinted.has(h.account.id) && hintIn(r, p, h)) hinted.set(h.account.id, h);
  const { best: mirrors, count } = nearest(p.mirrors.get(amountKey('', line.currency, -line.amount)), r.day, 30, LISTED, (m) => {
    const other = p.accounts.get(m.moneyAccountId);
    if (!other || other.id === r.account.id || (control.taken.size && control.taken.has(claim.mirror(m.id)))) return null;
    const days = Math.abs(r.day - m.day);
    return days <= Math.max(WINDOW_DAYS[other.kind], WINDOW_DAYS[r.account.kind]) ? days : null;
  });
  const drafts: Draft[] = [];
  const add = (accountId: string, mirror: { m: MirrorLine; days: number } | null) => {
    const hint = hinted.get(accountId);
    const reasons: MatchReason[] = [];
    if (hint) reasons.push({ code: 'own_account_words', word: hint.word });
    if (mirror) reasons.push({ code: 'same_amount', amount: line.amount, currency: line.currency }, { code: 'mirror_line', days: mirror.days });
    const d: Draft = {
      key: `transfer:${accountId}${mirror ? `:${mirror.m.id}` : ''}`, level: hint && mirror ? 'strong' : 'likely',
      target: { kind: 'transfer', moneyAccountId: accountId, mirrorLineId: mirror?.m.id ?? null }, reasons,
      toRaise: hint && mirror ? ['entry_in_books'] : [hint ? 'mirror_line' : 'own_account_words'],
      claims: mirror ? [claim.mirror(mirror.m.id)] : [], rank: [2, hint ? 0 : 1, mirror?.days ?? 99, accountId],
    };
    settle(d, r, p, control);
    if (r.moneyIn ? namesCustomer(r) : r.bills.full.size > 0 || r.suppliers.size > 0) hold(d, { code: 'text_says_otherwise' });
    drafts.push(d);
  };
  for (const { item: m, days } of mirrors) add(m.moneyAccountId, { m, days });
  for (const id of hinted.keys()) if (!mirrors.some((x) => x.item.moneyAccountId === id)) add(id, null);
  const all = drafts.length + count - mirrors.length;
  if (all > 1) for (const d of drafts) hold(d, { code: 'several_fit', count: all });
  return drafts;
}

/* ----------------------------------------------------- 3. Is this a reversal? */

/** Never Certain: taking a payment back posts entries, so a person confirms it. */
export function fromReversals(r: Reading, p: Prepared, control: Control): Draft[] {
  const { line } = r;
  const takesBack = (e: Dated<EarlierMoney>) => (e.moneyAccountId === line.moneyAccountId && e.currency === line.currency && e.id !== line.id
    && Math.sign(e.amount) === -Math.sign(line.amount) && e.day <= r.day && !(control.taken.size && control.taken.has(claim.earlier(e.id))) ? r.day - e.day : null);
  const found = new Map<Dated<EarlierMoney>, { ref: string | null; days: number }>();
  let more = 0;
  const take = (list: readonly Dated<EarlierMoney>[] | undefined, ref: string | null, within: number, accept: (e: Dated<EarlierMoney>) => number | null) => {
    const { best, count } = nearest(list, r.day, within, LISTED, accept);
    more = Math.max(more, count - best.length);
    for (const { item, days } of best) found.set(item, { ref, days });
  };
  if (r.linked.length >= 6) take(p.earlierByRef.get(r.linked), r.linked, Infinity, takesBack);
  if (!found.size) {
    for (const said of r.said) {
      if (said.length < 8 || !hasDigit(said) || isDigits(said)) continue;
      // The charge on a payment carries the payment's own code, so another amount needs the word as well.
      take(p.earlierByRef.get(said), said, Infinity, (e) => (e.amount === -line.amount || r.reversalWord ? takesBack(e) : null));
    }
  }
  if (!found.size && r.reversalWord) take(p.earlierByAmount.get(amountKey(line.moneyAccountId, line.currency, -line.amount)), null, REVERSAL_DAYS, takesBack);
  const count = found.size + more;
  const list = [...found].map(([e, { ref, days }]) => ({ e, ref, days })).sort((a, b) => a.days - b.days);
  return list.slice(0, LISTED).map(({ e, ref, days }) => {
    const same = e.amount === -line.amount;
    const reasons: MatchReason[] = [];
    if (ref) reasons.push({ code: 'reversal_link', reference: ref });
    if (r.reversalWord) reasons.push({ code: 'reversal_word', word: r.reversalWord });
    if (same) reasons.push({ code: 'same_amount', amount: line.amount, currency: line.currency });
    reasons.push({ code: 'days_apart', days });
    const d: Draft = {
      key: `reversal:${e.id}`, level: ref ? 'strong' : 'likely', target: { kind: 'reversal', earlierId: e.id }, reasons,
      toRaise: ['person_decides'], claims: [claim.earlier(e.id)], rank: [3, days, e.date],
    };
    settle(d, r, p, control);
    if (!same) hold(d, { code: 'amount_differs', expected: -e.amount, difference: line.amount + e.amount });
    if (count > 1) hold(d, { code: 'several_fit', count });
    return d;
  });
}
