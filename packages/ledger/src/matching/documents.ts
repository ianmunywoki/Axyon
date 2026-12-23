import { MAX_SET_INVOICES, clientSums, compareSets, exactlyThese, explain, setKey, setsFor, sharesOf, shortByCharge, tolerance, type Explained, type FoundSets, type InvoiceSet, type OpenInvoice } from './amounts.js';
import { closest, daysBetween } from './days.js';
import { MAX_SETS_SHOWN, amountKey, clientKey, type OpenBill, type Prepared } from './prepare.js';
import { WRITTEN, claim, hold, settle, type Control, type Draft, type Reading } from './reading.js';
import { memoryPattern } from './text.js';
import type { MatchNote, MatchReason } from './types.js';

/** A known client's open invoices listed when only the name fits. */
const NAME_ONLY = 5;
/** The most of those over all the clients one text can name. */
const MAX_NAME_ONLY = 50;

type Payer = 'agrees' | 'blank' | 'differs';

const absent = <T>(list: (T | false | null)[]): T[] => list.filter((x): x is T => Boolean(x));

/* ---------------------------------------------------------- 4. Which invoice? */

export function fromInvoices(r: Reading, p: Prepared, control: Control, notes: Set<MatchNote>): Draft[] {
  const { line } = r;
  const n = r.invoices;
  const exact = p.exact(line.currency, line.amount);
  const near = tolerance(line.currency);
  const pays = (o: OpenInvoice) => o.inv.currency === line.currency && o.expected.some((e) => Math.abs(line.amount - e.expected) <= near);
  // Another client's name in the text counts against an invoice; no name at all counts neither way.
  const payerFor = (clientId: string): Payer => (r.clients.has(clientId) ? 'agrees' : r.clients.size || r.payerNamed ? 'differs' : 'blank');
  const known = new Set([...r.clients.keys(), ...(r.learned ? [r.learned] : [])]);

  const drafts: Draft[] = [];
  const singles = new Set<string>([...n.full, ...n.cut, ...n.lastFour, ...n.short, ...n.nearly]);
  // Thousands may owe one amount (school fees). Those the text names are all here; of the rest, the
  // nearest to their due date: the ones that would be shown, since nothing else tells them apart.
  const cutNumber = (o: OpenInvoice) => n.wideCut.size > 0 && n.wideCut.has(o.key.slice(0, 12));
  const lastFourOf = (o: OpenInvoice) => n.wideLastFour.size > 0 && n.wideLastFour.has(o.key.slice(-4));
  const wide = (o: OpenInvoice) => cutNumber(o) || lastFourOf(o);
  const apart = (o: OpenInvoice) => Math.abs(o.day - r.day);
  const pick = (from: readonly OpenInvoice[], accept?: (o: OpenInvoice) => boolean) => {
    for (const o of closest(from, r.day, Infinity, WRITTEN, accept)) singles.add(o.inv.id);
  };
  const knownWithExact = new Set<string>();
  if (exact.length <= WRITTEN) for (const o of exact) singles.add(o.inv.id);
  else {
    pick(exact, (o) => !known.has(o.inv.clientId));
    if (n.wideCut.size || n.wideLastFour.size) pick(exact, wide);
  }
  for (const client of known) {
    const theirs = p.clientExact(client, line.currency, line.amount);
    if (!theirs.length) continue;
    knownWithExact.add(client);
    if (singles.size < MAX_NAME_ONLY) pick(theirs);
  }
  // A number cut to twelve characters that many invoices share, and no amount to choose by.
  if (n.wideCut.size && !exact.length) for (const key of n.wideCut) pick(p.cutNumbers(key), (o) => o.inv.currency === line.currency);
  const nameOnly = new Set<string>();
  for (const client of known) {
    if (knownWithExact.has(client)) continue;
    for (const o of (p.byClient.get(clientKey(client, line.currency)) ?? []).slice(0, NAME_ONLY)) {
      if (nameOnly.size >= MAX_NAME_ONLY) break;
      if (!singles.has(o.inv.id)) nameOnly.add(o.inv.id);
      singles.add(o.inv.id);
    }
  }

  for (const id of singles) {
    const open = p.invoices.get(id)!;
    const { inv } = open;
    const named = n.full.has(id);
    const form = named ? 'full' : n.cut.has(id) || cutNumber(open) ? 'cut' : n.lastFour.has(id) || lastFourOf(open) ? 'last_four' : n.short.has(id) ? 'short' : n.nearly.has(id) ? 'nearly' : null;
    const payer = payerFor(inv.clientId);
    if (inv.currency !== line.currency) {
      if (named) drafts.push(otherCurrency(r, p, control, open));
      continue;
    }
    let x: Explained = explain(line.amount, inv, open.expected);
    if (!x.exact && (r.account.kind === 'bank' || r.account.kind === 'wise') && (named || known.has(inv.clientId))) {
      x = shortByCharge(line.amount, inv, open.expected, p.cap(line.currency)) ?? x;
    }
    // Four stray digits, or a bare "1023", are only worth showing beside an amount or a name that also fits.
    if (!x.exact && !named && form !== 'cut' && form !== 'nearly' && !known.has(inv.clientId)) continue;

    const contradicted = !named && (n.full.size > 0 || n.others.length > 0) && !(form === 'cut' && !n.full.size);
    let level: Draft['level'] = 'possible';
    if (x.exact) {
      const alone = exact.length === 1;
      if (named) level = alone && n.full.size === 1 ? 'strong' : [...n.full].filter((f) => pays(p.invoices.get(f)!)).length === 1 ? 'likely' : 'possible';
      else if (alone && payer !== 'differs' && !contradicted) level = 'likely';
      else if (!alone && form === 'cut' && n.cut.size === 1 && !n.wideCut.size && !contradicted) level = 'likely';
    } else if (named && n.full.size === 1) level = 'likely';

    const early = daysBetween(line.date, inv.issueDate);
    if (early > 0 && level === 'strong') level = 'likely';
    // Another client of ours is named as the payer, or known as it: one look before one click.
    const otherClient = payer === 'differs' && (r.clients.size > 0 || (r.learned !== null && r.learned !== inv.clientId));
    if (otherClient && level === 'strong') level = 'likely';

    const reasons = absent<MatchReason>([
      ...amountReasons(x),
      form && { code: 'number_in_text', number: inv.number, form },
      contradicted && n.others.length > 0 && { code: 'other_number_in_text', seen: n.others[0]! },
      contradicted && n.full.size > 0 && { code: 'text_says_otherwise' },
      payer === 'agrees' ? { code: 'payer_name', name: inv.clientName } : { code: payer === 'blank' ? 'payer_blank' : 'payer_differs' },
      r.learned === inv.clientId && { code: 'payer_learned' },
      Boolean(line.phoneLast3) && /^[0-9]{3}$/.test(line.phoneLast3!) && line.phoneLast3 === inv.clientPhoneLast3 && { code: 'phone_ending', last3: line.phoneLast3! },
      early > 0 ? { code: 'before_issue_date', days: early } : { code: 'days_from_due', days: daysBetween(inv.dueDate, line.date) },
      exact.length > 1 && x.exact && { code: 'several_fit', count: exact.length },
    ]);
    const d: Draft = {
      key: `invoice:${id}`, level,
      target: { kind: 'invoice', invoiceId: id, payment: x.payment, creditFirst: early > 0 }, reasons,
      toRaise: level === 'strong' ? ['entry_in_books'] : absent([
        !named && 'invoice_number_in_text', !x.exact && 'exact_amount', x.exact && payer === 'differs' && (!named || otherClient) && 'payer_known',
        ((x.exact && exact.length > 1) || n.full.size > 1) && 'only_one_that_fits', early > 0 && 'person_decides',
      ]),
      claims: [claim.invoice(id)],
      rank: [4, x.exact ? 0 : 1, named ? 0 : form ? 1 : 2, payer === 'agrees' ? 0 : payer === 'blank' ? 1 : 2, nameOnly.has(id) ? 1 : 0, apart(open), inv.dueDate],
    };
    drafts.push(settle(d, r, p, control));
  }

  if (exact.some((o) => !singles.has(o.inv.id))) notes.add('more_suggestions');

  // One invoice named in full and paid exactly leaves nothing for a set to explain.
  if (!drafts.some((d) => d.level === 'strong')) drafts.push(...fromSets(r, p, control, notes, known));
  raiseByMemory(r, p, drafts, exact.length);
  return drafts;
}

function amountReasons(x: Explained): MatchReason[] {
  const { payment } = x;
  if (x.exact || payment.variant === 'full_less_charge') return [{ code: 'amount_variant', variant: payment.variant, expected: x.expected, difference: x.difference }];
  return [payment.toCredit > 0 ? { code: 'more_than_owed', owed: x.expected, over: payment.toCredit } : { code: 'part_amount', owed: x.expected, leaves: payment.leaves }];
}

/** KES for a USD invoice, or the reverse: the engine holds no rate, so a person says what it settles. */
function otherCurrency(r: Reading, p: Prepared, control: Control, { inv }: OpenInvoice): Draft {
  return settle({
    key: `invoice:${inv.id}`, level: 'possible',
    target: { kind: 'invoice', invoiceId: inv.id, payment: null, creditFirst: r.line.date < inv.issueDate },
    reasons: [{ code: 'number_in_text', number: inv.number, form: 'full' }, { code: 'currency_differs', line: r.line.currency, invoice: inv.currency }],
    toRaise: ['person_decides'], claims: [claim.invoice(inv.id)], rank: [4, 1, 0, 0, 0, 0, inv.dueDate],
  }, r, p, control);
}

/**
 * Several invoices of ONE client that add up to the amount. The clients the text names, or whose
 * invoices it names, are searched; when it names nobody, every client within the ceiling.
 */
function fromSets(r: Reading, p: Prepared, control: Control, notes: Set<MatchNote>, known: ReadonlySet<string>): Draft[] {
  const { line } = r;
  const clients = new Set([...known, ...[...r.invoices.full].map((id) => p.invoices.get(id)!.inv.clientId)]);
  const found = new Map<string, InvoiceSet>();
  let count = 0;
  const take = (sets: FoundSets) => {
    count += sets.count;
    for (const { key, set } of sets.best) found.set(key, set);
  };
  if (clients.size) {
    let deep = false;
    for (const c of clients) {
      if ((p.byClient.get(clientKey(c, line.currency))?.length ?? 0) > MAX_SET_INVOICES) deep = true;
      take(p.clientSets(c, line.currency, line.amount));
    }
    if (deep) notes.add('sets_oldest_first');
    if (r.invoices.full.size > 1 && r.invoices.full.size <= MAX_SET_INVOICES) {
      const named = [...r.invoices.full].map((id) => p.invoices.get(id)!).filter((o) => o.inv.currency === line.currency)
        .sort((a, b) => daysBetween(b.inv.issueDate, a.inv.issueDate) || (a.inv.id < b.inv.id ? -1 : 1));
      if (new Set(named.map((o) => o.inv.clientId)).size === 1) {
        const before = found.size;
        // More than twelve open, but the text says which: those are tried together whatever their age.
        if (deep) for (const { key, set } of setsFor(line.amount, line.currency, clientSums(named), MAX_SETS_SHOWN).best) found.set(key, set);
        count += found.size - before;
        // The very ones the text names are kept, however many other sets add up.
        const all = exactlyThese(line.amount, line.currency, named);
        if (all) found.set(setKey(all), all);
        count = Math.max(count, found.size);
      }
    }
  } else {
    const blind = p.blindSets(line.currency, line.amount);
    if (blind.limited) notes.add('sets_limited');
    take(blind);
  }
  if (count > MAX_SETS_SHOWN) notes.add('more_suggestions');
  const allNamed = (s: InvoiceSet) => r.invoices.full.size === s.members.length && s.members.every((m) => r.invoices.full.has(m.inv.id));
  // Ranked first, then cut.
  const ranked = [...found].map(([key, set]) => ({ key, set, named: allNamed(set) })).sort((a, b) => Number(b.named) - Number(a.named) || compareSets(a, b));
  return ranked.slice(0, MAX_SETS_SHOWN).map(({ key, set: s, named }): Draft => {
    const clientId = s.members[0]!.inv.clientId;
    const creditFirst = s.members.some((m) => m.inv.issueDate > line.date);
    const d: Draft = {
      key, level: named ? 'likely' : 'possible',
      target: { kind: 'invoices', clientId, payments: sharesOf(s, line.amount), creditFirst },
      reasons: absent<MatchReason>([
        { code: 'set_adds_up', count: s.members.length, expected: s.expected, difference: line.amount - s.expected },
        ...s.members.filter((m) => r.invoices.full.has(m.inv.id)).map((m) => ({ code: 'number_in_text' as const, number: m.inv.number, form: 'full' as const })),
        r.clients.has(clientId) && { code: 'payer_name', name: s.members[0]!.inv.clientName },
        r.learned === clientId && { code: 'payer_learned' },
        count > 1 && { code: 'several_fit', count },
      ]),
      toRaise: absent([!named && 'invoice_number_in_text', count > 1 && 'only_one_that_fits', 'person_decides']),
      claims: s.members.map((m) => claim.invoice(m.inv.id)),
      rank: [5, named ? 0 : 1, s.members.length, s.members[0]!.inv.issueDate, key],
    };
    return settle(d, r, p, control);
  });
}

/**
 * "This payer pays for client Y" lifts ONE suggestion by ONE level, never to Certain, and only when
 * it stands alone: two invoices of the same amount stay choices whoever paid. Strong is one click,
 * so memory lifts to it only an exact amount for an invoice already issued.
 */
function raiseByMemory(r: Reading, p: Prepared, drafts: Draft[], exactCount: number): void {
  if (!r.learned || r.repeats || p.cut || r.invoices.others.length) return;
  if ([...r.clients.keys()].some((c) => c !== r.learned)) return;
  const best = drafts.some((d) => d.level === 'likely') ? 'likely' : 'possible';
  const at = drafts.filter((d) => d.level === best);
  const d = at[0];
  if (at.length !== 1 || !d || exactCount > 1 || d.level === 'strong') return;
  if (d.reasons.some((x) => x.code === 'another_line_fits_too' || x.code === 'text_says_otherwise')) return;
  const t = d.target;
  const client = t.kind === 'invoices' ? t.clientId : t.kind === 'invoice' ? t.payment?.clientId : null;
  if (client !== r.learned) return;
  if (best === 'likely') {
    if (t.kind !== 'invoice' || t.creditFirst || exactCount !== 1 || t.payment!.variant === 'full_less_charge' || t.payment!.leaves || t.payment!.toCredit) return;
    d.level = 'strong';
    d.toRaise = ['entry_in_books'];
  } else d.level = 'likely';
  d.reasons.push({ code: 'raised_by_memory', from: best });
}

/* -------------------------------------------------------------- 5. Money out */

/** A charge people booked before with the same words on the same account. */
export function fromCharges(r: Reading, p: Prepared, control: Control): Draft[] {
  if (r.moneyIn) return [];
  const known = p.charges.get(`${r.account.id}\n${memoryPattern(r.line.description)}`);
  if (!known) return [];
  const d: Draft = {
    key: `charge:${known.pattern}`, level: 'likely', target: { kind: 'charge', pattern: known.pattern },
    reasons: [{ code: 'charge_as_before', pattern: known.pattern }], toRaise: ['person_decides'], claims: [], rank: [6, known.pattern],
  };
  if (known.largest !== null && -r.line.amount > known.largest * 2) hold(d, { code: 'charge_unusual_amount', largest: known.largest });
  return [settle(d, r, p, control)];
}

/** A bill that is still to be recorded as paid. At most Likely: paying it needs its own approval. */
export function fromBills(r: Reading, p: Prepared, control: Control, notes: Set<MatchNote>): Draft[] {
  if (r.moneyIn) return [];
  const { line } = r;
  const same = p.billsByAmount.get(amountKey('', line.currency, -line.amount)) ?? [];
  const picked = new Map<string, OpenBill>();
  // Of many bills of one amount, those the text names, and the nearest to their due date.
  const pick = (accept: (o: OpenBill) => boolean) => {
    for (const o of closest(same, r.day, Infinity, WRITTEN, accept)) picked.set(o.b.id, o);
  };
  pick((o) => !r.suppliers.has(o.supplier));
  if (r.suppliers.size) pick((o) => r.suppliers.has(o.supplier));
  for (const id of r.bills.full) {
    const o = p.bills.get(id)!;
    if (o.b.currency === line.currency) picked.set(id, o);
  }
  if (same.some((o) => !picked.has(o.b.id))) notes.add('more_suggestions');
  return [...picked.values()].map(({ b, day, supplier }) => {
    const exact = b.toPay === -line.amount;
    const byNumber = r.bills.full.has(b.id);
    const byName = r.suppliers.has(supplier);
    const d: Draft = {
      key: `bill:${b.id}`, level: exact && same.length === 1 && (byNumber || byName) ? 'likely' : 'possible', target: { kind: 'bill', billId: b.id },
      reasons: absent<MatchReason>([
        exact ? { code: 'same_amount', amount: line.amount, currency: line.currency } : { code: 'amount_differs', expected: -b.toPay, difference: line.amount + b.toPay },
        byNumber && { code: 'number_in_text', number: b.number!, form: 'full' },
        byName && { code: 'payer_name', name: b.supplierName },
        { code: 'days_from_due', days: r.day - day },
        exact && same.length > 1 && { code: 'several_fit', count: same.length },
      ]),
      toRaise: absent([!exact && 'exact_amount', !byNumber && 'invoice_number_in_text', exact && same.length > 1 && 'only_one_that_fits', 'person_decides']),
      claims: [claim.bill(b.id)], rank: [5, exact ? 0 : 1, byNumber ? 0 : 1, byName ? 0 : 1, Math.abs(r.day - day), b.dueDate],
    };
    return settle(d, r, p, control);
  });
}
