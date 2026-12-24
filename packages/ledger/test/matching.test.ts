import { describe, expect, it } from 'vitest';
import {
  MAX_CANDIDATES, MAX_SET_INVOICES, createMatcher, matchPayment, memoryPattern, suggestForAll, suggestMatches,
  type BookEntry, type MatchAccount, type MatchBill, type MatchContext, type MatchInvoice, type MatchLevel, type MatchLine, type MatchReason, type MatchResult, type MatchSettlement,
} from '../src/index.js';

// Every name, number and code here is made up. No sample comes from a real statement.

const BANK: MatchAccount = { id: 'bank', kind: 'bank', currency: 'KES', hintWords: ['ZIWA CURRENT'] };
const MPESA: MatchAccount = { id: 'mpesa', kind: 'mpesa', currency: 'KES', shortCode: '000123' };
const PAYSTACK: MatchAccount = { id: 'paystack', kind: 'paystack', currency: 'KES' };
const WISE: MatchAccount = { id: 'wise', kind: 'wise', currency: 'USD' };
const accounts = [BANK, MPESA, PAYSTACK, WISE];

const line = (over: Partial<MatchLine> = {}): MatchLine => ({ id: 'l1', moneyAccountId: 'bank', amount: 11_600_000, currency: 'KES', date: '2026-12-10', description: 'CREDIT', ...over });
/** KES 100,000 and VAT: 116,000 in full, 111,000 less 5%, 114,000 less 2% VAT, 109,000 less both. */
const inv = (n: string, over: Partial<MatchInvoice> = {}): MatchInvoice => {
  const net = over.net ?? 10_000_000;
  const vat = over.vat ?? 1_600_000;
  return {
    id: `i${n}`, number: `INV-2026-${n}`, clientId: `c${n}`, clientName: `Mlima ${n.split('').map((d) => 'ABCDEFGHIJ'[Number(d)]).join('')} Traders Ltd`,
    currency: 'KES', issueDate: '2026-12-01', dueDate: '2026-12-15', net, vat, outstanding: net + vat, ...over,
  };
};
const entry = (id: string, over: Partial<BookEntry> = {}): BookEntry => ({ id, moneyAccountId: 'bank', amount: 11_600_000, currency: 'KES', date: '2026-12-10', kind: 'receipt', ...over });
const payout = (id: string, over: Partial<MatchSettlement> = {}): MatchSettlement => ({ id, moneyAccountId: 'bank', currency: 'KES', date: '2026-12-09', gross: 11_776_650, fee: 176_650, net: 11_600_000, entryIds: [`${id}-line`], ...over });
const bill = (id: string, over: Partial<MatchBill> = {}): MatchBill => ({ id, number: `KP-${id}77`, supplierName: 'Pwani Stationers Ltd', currency: 'KES', dueDate: '2026-12-12', toPay: 11_600_000, ...over });

const run = (l: Partial<MatchLine>, c: Partial<MatchContext> = {}) => suggestForAll([line(l)], { accounts, ...c })[0]!;
const codes = (r: MatchResult, at = 0) => r.suggestions[at]?.reasons.map((x) => x.code) ?? [];
const reason = <C extends MatchReason['code']>(r: MatchResult, code: C, at = 0) => r.suggestions[at]?.reasons.find((x) => x.code === code) as Extract<MatchReason, { code: C }> | undefined;
const levelOf = (r: MatchResult, key: string) => r.suggestions.find((s) => s.key === key)?.level ?? 'none';
const kinds = (r: MatchResult) => r.suggestions.map((s) => s.target.kind);

type Case = [name: string, l: Partial<MatchLine>, c: Partial<MatchContext>, level: MatchLevel | 'none', key?: string, ...codes: MatchReason['code'][]];
const table = (cases: Case[]) => it.each(cases)('%s', (_name, l, c, level, key, ...want) => {
  const r = run(l, c);
  expect({ level: r.level, key: r.suggestions[0]?.key }).toEqual({ level, key });
  expect(codes(r)).toEqual(expect.arrayContaining(want));
});

const mp = (value: string) => [{ scope: 'mpesa', value }];
const bk = (value: string) => [{ scope: 'bank:bank', value }];

describe('step 1: already in the books', () => {
  table([
    ['an M-Pesa code in its column', { moneyAccountId: 'mpesa', references: mp('TLA1B2C3D4') }, { entries: [entry('e1', { moneyAccountId: 'mpesa', references: mp('tla1 b2c3d4') })] }, 'certain', 'entry:e1', 'reference_held', 'same_amount'],
    ['an M-Pesa code needs no date window', { moneyAccountId: 'mpesa', references: mp('TLA1B2C3D4') }, { entries: [entry('e1', { moneyAccountId: 'mpesa', date: '2026-11-20', references: mp('TLA1B2C3D4') })] }, 'certain', 'entry:e1'],
    ['an M-Pesa code inside a bank narration', { description: 'MPS 2547XXXXX345 TLA1B2C3D4 PAYBILL' }, { entries: [entry('e1', { references: mp('TLA1B2C3D4') })] }, 'strong', 'entry:e1', 'reference_held', 'reference_in_text_only'],
    ['our own online reference in the text', { description: 'CARD AXP0123456789ABCDEF0123456789ABCD' }, { entries: [entry('e1', { references: [{ scope: 'paystack', value: 'AXP0123456789ABCDEF0123456789ABCD' }] })] }, 'strong', 'entry:e1', 'reference_held', 'reference_in_text_only'],
    ['a bank reference inside the window', { references: bk('FT26344ABC12') }, { entries: [entry('e1', { date: '2026-12-07', references: bk('FT26344ABC12') })] }, 'certain', 'entry:e1', 'days_apart'],
    ['a cheque number in its column', { description: 'CHQ DEP', references: bk('000231') }, { entries: [entry('e1', { references: bk('000231') })] }, 'certain', 'entry:e1'],
    ['near miss: a bank reference used again next month', { references: bk('SO44821090') }, { entries: [entry('e1', { date: '2026-11-10', references: bk('SO44821090') })] }, 'strong', 'entry:e1', 'outside_window'],
    ['near miss: the same reference, one cent different', { references: bk('FT26344ABC12') }, { entries: [entry('e1', { amount: 11_600_001, references: bk('FT26344ABC12') })] }, 'possible', 'entry:e1', 'reference_held', 'amount_differs'],
    ['near miss: a reference too short to prove anything', { references: bk('231') }, { entries: [entry('e1', { references: bk('231') })] }, 'strong', 'entry:e1', 'reference_short'],
    ['near miss: a cheque number only in the narration', { description: 'CHQ 000231' }, { entries: [entry('e1', { references: bk('000231') })] }, 'strong', 'entry:e1', 'same_amount'],
    ['near miss: two entries with that reference', { references: bk('FT26344ABC12') }, { entries: [entry('e1', { references: bk('FT26344ABC12') }), entry('e2', { references: bk('FT26344ABC12') })] }, 'possible', 'entry:e1', 'several_fit'],
    ['near miss: the reference is right but the text says reversal', { description: 'REVERSAL', references: bk('FT26344ABC12') }, { entries: [entry('e1', { references: bk('FT26344ABC12') })] }, 'strong', 'entry:e1', 'says_reversal'],
    ['near miss: that reference already has its line', { references: bk('FT26344ABC12') }, { entries: [entry('e1', { references: bk('FT26344ABC12') })], matchedLines: [{ id: 'old', moneyAccountId: 'bank', amount: 11_600_000, references: bk('FT26344ABC12') }] }, 'possible', 'entry:e1', 'line_seen_before'],
    ['near miss: two swapped characters in an M-Pesa code', { moneyAccountId: 'mpesa', references: mp('TLA1B2C3D4') }, { entries: [entry('e1', { moneyAccountId: 'mpesa', references: mp('TLA1B23CD4') })] }, 'possible', 'entry:e1', 'reference_nearly'],
    ['near miss: a code the payer typed as the account', { accountText: 'TLA1B2C3D4' }, { entries: [entry('e1', { references: mp('TLA1B2C3D4') })] }, 'strong', 'entry:e1', 'reference_held'],
    ['near miss: another payment’s code typed beside the line’s own', { moneyAccountId: 'mpesa', description: 'PAID TLA1B2C3D4', references: mp('TLZ9Y8X7W6') }, { entries: [entry('e1', { moneyAccountId: 'mpesa', references: mp('TLA1B2C3D4') })] }, 'possible', 'entry:e1', 'text_says_otherwise'],
    ['a different M-Pesa code is a different payment', { moneyAccountId: 'mpesa', references: mp('TLA1B2C3D4') }, { entries: [entry('e1', { moneyAccountId: 'mpesa', references: mp('TLZ9Y8X7W6') })] }, 'none'],
    ['the same reference in another scope is not the same', { references: [{ scope: 'wise', value: '99887766' }] }, { entries: [entry('e1', { date: '2026-11-01', references: bk('99887766') })] }, 'none'],
    ['no reference, the only one of its amount in the window', {}, { entries: [entry('e1', { date: '2026-12-07' })] }, 'strong', 'entry:e1', 'same_amount', 'days_apart'],
    ['two of the same amount', {}, { entries: [entry('e1'), entry('e2')] }, 'possible', 'entry:e1', 'several_fit'],
    ['money out: a bill already recorded as paid', { amount: -5_000_000 }, { entries: [entry('e1', { amount: -5_000_000, kind: 'bill_payment' })] }, 'strong', 'entry:e1'],
    ['the same figure the other way is not a match', { amount: -11_600_000 }, { entries: [entry('e1')] }, 'none'],
    ['another account is not a match', {}, { entries: [entry('e1', { moneyAccountId: 'mpesa' })] }, 'none'],
    ['another currency is not a match', {}, { entries: [entry('e1', { currency: 'USD' })] }, 'none'],
    ['the text names another client’s invoice', { description: 'INV-2026-0042' }, { entries: [entry('e1', { invoiceNumbers: ['INV-2026-0041'] })], invoices: [inv('0042', { net: 1_000, vat: 0 })] }, 'possible', 'entry:e1', 'text_says_otherwise'],
  ]);

  // Review M1: a reference that belongs to another amount must not hide the right answer.
  describe('a reference held with another amount', () => {
    const first = entry('e1', { amount: 5_600_000, references: bk('INV-2026-0041'), invoiceNumbers: ['INV-2026-0041'] });
    const balance = { amount: 6_000_000, description: 'INV-2026-0041 BALANCE' };
    const owing = { invoices: [inv('0041', { outstanding: 6_000_000 })] };
    it('still finds the entry of the line’s own amount', () => {
      const r = run(balance, { ...owing, entries: [first, entry('e2', { amount: 6_000_000, invoiceNumbers: ['INV-2026-0041'] })] });
      expect(r.suggestions.map((s) => [s.key, s.level])).toEqual([['entry:e2', 'strong'], ['entry:e1', 'possible']]);
      // The entry does not say what it paid: a choice, and still offered.
      expect(levelOf(run(balance, { ...owing, entries: [first, entry('e2', { amount: 6_000_000 })] }), 'entry:e2')).toBe('possible');
    });
    it('still offers the invoice when the reference is an invoice number', () => {
      const r = run(balance, { ...owing, entries: [first] });
      expect(r.invoicesWithheld).toBeNull();
      expect(r.suggestions.map((s) => [s.key, s.level])).toEqual([['entry:e1', 'possible'], ['invoice:i0041', 'possible']]);
    });
    it('withholds the invoice when the reference is the provider’s own', () => {
      const r = run({ description: 'TLA1B2C3D4' }, { ...owing, entries: [entry('e1', { amount: 5_600_000, references: mp('TLA1B2C3D4') }), entry('e2')] });
      expect(r.invoicesWithheld).toBe('already_recorded');
      expect(r.suggestions.map((s) => [s.key, s.level])).toEqual([['entry:e2', 'possible'], ['entry:e1', 'possible']]);
    });
    it('does not prefer the first of two equal instalments for its typed reference', () => {
      const r = run({ description: 'TRF INV-2026-0041' }, { entries: [entry('e1', { date: '2026-12-08', references: bk('INV-2026-0041') }), entry('e2')] });
      expect(r.suggestions.map((s) => [s.key, s.level])).toEqual([['entry:e2', 'possible'], ['entry:e1', 'possible']]);
    });
    it('does not preselect last month’s instalment', () => {
      expect(run({ description: 'TRF INV-2026-0041' }, { entries: [entry('e1', { date: '2026-11-10', references: bk('INV-2026-0041') })] })).toMatchObject({ level: 'possible' });
    });
  });

  // Review M2: M-Pesa gives a payment and its charge one code, and books them as two movements.
  it('tells a payment from its charge when both carry one code', () => {
    const c = { entries: [entry('pay', { moneyAccountId: 'mpesa', amount: -500_000, kind: 'bill_payment', references: mp('TLA1B2C3D4') }), entry('fee', { moneyAccountId: 'mpesa', amount: -3_300, kind: 'charge', references: mp('TLA1B2C3D4') })] };
    const of = (amount: number) => line({ id: `l${amount}`, moneyAccountId: 'mpesa', amount, references: mp('TLA1B2C3D4') });
    expect(suggestForAll([of(-500_000), of(-3_300)], { accounts, ...c }).map((r) => [r.level, r.suggestions[0]?.key])).toEqual([['certain', 'entry:pay'], ['certain', 'entry:fee']]);
    // Near miss: two entries of the payment's own amount are still a choice.
    const twice = run({ moneyAccountId: 'mpesa', amount: -500_000, references: mp('TLA1B2C3D4') }, { entries: [...c.entries, { ...c.entries[0]!, id: 'pay2' }] });
    expect(twice.level).toBe('possible');
    expect(reason(twice, 'several_fit')?.count).toBe(2);
    // Near miss: neither amount.
    expect(run({ moneyAccountId: 'mpesa', amount: -503_300, references: mp('TLA1B2C3D4') }, c).level).toBe('possible');
  });

  // Review H2: a reference in free text, where the payer can type anything.
  describe('a reference in free text proves nothing by itself', () => {
    const held = entry('e1', { references: mp('TLA1B2C3D4'), clientId: 'c0041', invoiceNumbers: ['INV-2026-0041'] });
    const other = { invoices: [inv('0042')], entries: [held] };
    const at = (key: string, ...want: MatchReason['code'][]) => ['possible', key, ...want] as const;
    table([
      ['another client’s receipt', { description: 'EFT MLIMA AAEC TRADERS TLA1B2C3D4' }, other, ...at('entry:e1', 'text_says_otherwise')],
      ['another client’s open invoice', { description: 'INV-2026-0042 TLA1B2C3D4' }, other, ...at('entry:e1', 'text_says_otherwise')],
      ['the last four of another invoice', { description: 'INVOICE 0042 TLA1B2C3D4' }, other, 'strong', 'entry:e1', 'text_says_otherwise'],
      ['an invoice that is not open', { description: 'INV-2026-0035 TLA1B2C3D4' }, { entries: [held] }, 'strong', 'entry:e1', 'text_says_otherwise'],
      ['its own invoice and another', { description: 'INV-2026-0041 INV-2026-0042 TLA1B2C3D4' }, { entries: [held], invoices: [inv('0041', { outstanding: 100 }), inv('0042')] }, 'strong', 'entry:e1', 'text_says_otherwise'],
      ['a payer taught for another client', { description: 'TLA1B2C3D4', payerText: 'JABALI NURU' }, { entries: [held], memory: [{ kind: 'payer', pattern: 'JABALI NURU', clientId: 'c9' }] }, 'strong', 'entry:e1', 'text_says_otherwise'],
      ['a second code beside it', { description: 'TLA1B2C3D4 TLZ9Y8X7W6' }, { entries: [held] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      ['an old code', { description: 'TLA1B2C3D4', date: '2026-12-14' }, { entries: [held] }, 'strong', 'entry:e1', 'outside_window'],
      ['a code whose line was matched already', { description: 'TLA1B2C3D4' }, { entries: [held], matchedLines: [{ id: 'old', moneyAccountId: 'bank', amount: 11_600_000, references: mp('TLA1B2C3D4') }] }, ...at('entry:e1', 'line_seen_before')],
      ['a refund', { description: 'REFUND TLA1B2C3D4' }, { entries: [held] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      ['two references in the line’s own columns, held by two movements', { references: [...mp('TLA1B2C3D4'), ...bk('FT26344ABC12')] }, { entries: [held, entry('e2', { amount: 5_000, references: bk('FT26344ABC12') })] }, 'strong', 'entry:e1', 'text_says_otherwise'],
      ['text not read to the end', { description: `TLA1B2C3D4 ${'EFT '.repeat(300)}` }, { entries: [held] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      ['the first instalment, whose reference is the invoice number', { description: 'TRF INV-2026-0041', date: '2026-12-12' }, { entries: [entry('e1', { references: bk('INV-2026-0041') })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['the same, from the reference column', { references: bk('INV-2026-0041'), date: '2026-12-12' }, { entries: [entry('e1', { references: bk('INV-2026-0041') })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['a number of our own kind that the entry paid', { references: bk('MLIMA/0041') }, { entries: [entry('e1', { references: bk('MLIMA/0041'), invoiceNumbers: ['MLIMA-0041'] })] }, 'strong', 'entry:e1', 'reference_typed'],
      // Fix check N2: the same with other words around it.
      ...['PAYMENT INV 0041', 'PAYMENT FOR INVOICE NO. 41', 'INV-2026-0041 BALANCE', '0712345678 JANE', 'JANE 0712 345 678', 'JANE254712345678', 'DEC 2 0712345678']
        .map((v): Case => [`"${v}" in the reference column`, { references: bk(v) }, { entries: [entry('e1', { references: bk(v) })] }, 'strong', 'entry:e1', 'reference_typed']),
      ['our own kind of number with a word before it', { references: bk('PAYMENT AX-2026-0041') }, { entries: [entry('e1', { references: bk('PAYMENT AX-2026-0041') })], invoices: [inv('0041', { number: 'AX-2026-0041', net: 1_000, vat: 0 })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['the entry’s own invoice with a word before it', { references: bk('PAYMENT AX-2026-0041') }, { entries: [entry('e1', { references: bk('PAYMENTAX20260041'), invoiceNumbers: ['AX-2026-0041'] })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['a phone number, and another client', { description: 'MPESA 0712345678 MLIMA AAEC TRADERS' }, { invoices: [inv('0042')], entries: [entry('e1', { references: bk('0712345678'), clientId: 'c0041' })] }, ...at('entry:e1', 'text_says_otherwise')],
      ['a phone number held as an M-Pesa code', { description: 'MPESA 254712345678' }, { entries: [entry('e1', { references: mp('254712345678') })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['a phone number in the reference column', { references: bk('0712 345 678') }, { entries: [entry('e1', { references: bk('0712345678') })] }, 'strong', 'entry:e1', 'reference_typed'],
      ['a bank’s own reference in the narration', { description: 'TRF FT26344ABC12' }, { entries: [entry('e1', { references: bk('FT26344ABC12') })] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      // Fix check N1: somebody or something the engine has never heard of.
      ...([
        ['a payer nobody knows', { description: 'EFT TLA1B2C3D4', payerText: 'BETA SUPPLIES LTD' }],
        ['a name with nothing owing', { description: 'EFT BETA SUPPLIES TLA1B2C3D4' }],
        ['a second invoice after a comma', { description: 'INVOICES 0041, 0099 TLA1B2C3D4' }],
        ['a second invoice after a slash', { description: 'INV-2026-0041/0099 TLA1B2C3D4' }],
        ['a second number after a comma', { description: 'INV-2026-0041, 0099 TLA1B2C3D4' }],
        ['a number without its letters', { description: 'FOR 2026-0099 TLA1B2C3D4' }],
        ['a number with other letters', { description: 'RCT-2026-0099 TLA1B2C3D4' }],
        ['a second code split by a space', { description: 'TLA1B2C3D4 TLZ9Y 8X7W6' }],
        ['a second reference nobody holds', { description: 'TLA1B2C3D4 AXPTEST9' }],
        ['a linked transaction of another payment', { description: 'TLA1B2C3D4', linkedReference: 'TLZ9Y8X7W6' }],
      ] satisfies [string, Partial<MatchLine>][]).map(([name, l]): Case => [name, l, { entries: [held] }, 'strong', 'entry:e1', 'reference_in_text_only']),
      ['a client named, and an entry that does not say whose it is', { description: 'MLIMA AAEC TRADERS TLA1B2C3D4' }, { invoices: [inv('0042', { net: 77_000, vat: 0 })], entries: [entry('e1', { references: mp('TLA1B2C3D4') })] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      ['money out to another supplier', { amount: -11_600_000, description: 'PAYMENT TO BETA SUPPLIES TLA1B2C3D4' }, { entries: [entry('e1', { amount: -11_600_000, kind: 'bill_payment', references: mp('TLA1B2C3D4') })] }, 'strong', 'entry:e1', 'reference_in_text_only'],
      // AP-025, item 4: nothing on the line disagrees, and a person still confirms.
      ['the code alone, and nobody named', { description: 'EFT TLA1B2C3D4' }, { entries: [held] }, 'strong', 'entry:e1', 'reference_held', 'reference_in_text_only'],
      ['its own invoice by its ending', { description: 'PAYMENT FOR INVOICE 0041 TLA1B2C3D4' }, { entries: [held] }, 'strong', 'entry:e1', 'reference_held', 'reference_in_text_only'],
      ['its own client and invoice, paid off since', { description: 'MLIMA AAEB TRADERS INV-2026-0041 TLA1B2C3D4' }, { entries: [held], invoices: [inv('0050', { clientId: 'c0041', clientName: 'Mlima AAEB Traders Ltd', net: 1_000, vat: 0 })] }, 'strong', 'entry:e1', 'reference_held', 'reference_in_text_only'],
      ['a code the payer typed as the account', { description: 'EFT', accountText: 'TLA1B2C3D4' }, { entries: [held] }, 'strong', 'entry:e1', 'reference_held'],
      // In its own column it stays Certain, also when the narration repeats it.
      ['the code in its column and in the narration', { description: 'EFT TLA1B2C3D4', references: mp('TLA1B2C3D4') }, { entries: [held] }, 'certain', 'entry:e1'],
      ['a reference in its own column, whatever the text names', { description: 'INV-2026-0042', references: mp('TLA1B2C3D4') }, other, 'certain', 'entry:e1'],
    ]);
  });

  it.each<[MatchAccount['kind'], string, string]>([
    ['bank', '2026-12-13', '2026-12-14'],
    ['mpesa', '2026-12-11', '2026-12-12'],
    ['wise', '2026-12-12', '2026-12-13'],
  ])('the window on a %s account: in by %s, out by %s', (kind, inside, outside) => {
    const c = { accounts: [{ id: 'bank', kind, currency: 'KES' }], entries: [entry('e1')] };
    expect(suggestMatches(line({ date: inside }), c).level).toBe('strong');
    expect(suggestMatches(line({ date: outside }), c).level).toBe('none');
  });

  it('gives a payout five working days, skipping weekends and Jamhuri Day', () => {
    const c = { entries: [entry('e1', { kind: 'settlement', date: '2026-12-11' })] };
    expect(run({ date: '2026-12-18' }, c).level).toBe('strong');
    expect(reason(run({ date: '2026-12-18' }, c), 'working_days_apart')?.days).toBe(5);
    expect(run({ date: '2026-12-21' }, c).level).toBe('none');
    // Christmas and Boxing Day are holidays; years with no list count weekdays only.
    expect(reason(run({ date: '2026-12-28' }, { entries: [entry('e1', { kind: 'settlement', date: '2026-12-24' })] }), 'working_days_apart')?.days).toBe(1);
    expect(reason(run({ date: '2031-01-02' }, { entries: [entry('e1', { kind: 'settlement', date: '2031-01-01' })] }), 'working_days_apart')?.days).toBe(1);
  });

  it('matches the parts of one movement by their total: three invoices, and a charge the bank kept', () => {
    const refs = { group: 'a1', references: bk('FT26344ABC12') };
    const three = run({ references: bk('FT26344ABC12') }, { entries: [entry('e2', { ...refs, amount: 1_600_000 }), entry('e1', { ...refs, amount: 7_000_000 }), entry('e3', { ...refs, amount: 3_000_000 })] });
    expect(three.suggestions).toMatchObject([{ level: 'certain', target: { entryIds: ['e1', 'e2', 'e3'] } }]);
    const charged = run({}, { entries: [entry('e1', { group: 'a1', amount: 11_650_000 }), entry('e2', { group: 'a1', amount: -50_000, kind: 'charge' })] });
    expect(charged.suggestions).toMatchObject([{ level: 'strong', target: { entryIds: ['e1', 'e2'] } }]);
  });

  it('does not offer an invoice for money the books already hold', () => {
    const c = { invoices: [inv('0041')] };
    expect(run({ references: bk('FT26344ABC12') }, { ...c, entries: [entry('e1', { references: bk('FT26344ABC12') })] })).toMatchObject({ invoicesWithheld: 'already_recorded', suggestions: [{ level: 'certain' }] });
    expect(run({}, { ...c, entries: [entry('e1')] })).toMatchObject({ invoicesWithheld: 'already_recorded', suggestions: [{ level: 'strong' }] });
    // A code the payer typed cannot hide the invoices.
    expect(kinds(run({ accountText: 'TLA1B2C3D4' }, { ...c, entries: [entry('e1', { amount: 5_000, references: mp('TLA1B2C3D4') })] }))).toContain('invoice');
    // Not sure it is in the books: invoices are offered, but never above Possible.
    const unsure = run({ description: 'INV-2026-0041' }, { ...c, entries: [entry('e1'), entry('e2')] });
    expect(kinds(unsure)).toContain('invoice');
    expect(unsure.level).toBe('possible');
  });
});

describe('step 2: our own money', () => {
  const invoices = [inv('0041')];
  table([
    ['a booked Paystack payout', { description: 'PAYSTACK PAYOUT' }, { settlements: [payout('s1')] }, 'certain', 'settlement:s1', 'settlement_net', 'working_days_apart'],
    ['near miss: a payout not booked yet has nothing to link to', {}, { settlements: [payout('s1', { entryIds: [] })], invoices }, 'strong', 'settlement:s1', 'settlement_not_booked'],
    ['near miss: two payouts of the same net', {}, { settlements: [payout('s1'), payout('s2')], invoices }, 'possible', 'settlement:s1', 'several_fit'],
    ['near miss: figures that do not add up', {}, { settlements: [payout('s1', { fee: 176_649 })] }, 'possible', 'settlement:s1', 'settlement_figures_differ'],
    ['near miss: the same amount, but a client’s invoice is named', { description: 'INV-2026-0041' }, { settlements: [payout('s1')], invoices }, 'possible', 'settlement:s1', 'text_says_otherwise'],
    ['near miss: another entry of the same amount', {}, { settlements: [payout('s1')], entries: [entry('e1')] }, 'possible', 'entry:e1', 'may_be_own_money'],
    ['near miss: a shilling off the net is no payout', { amount: 11_600_100 }, { settlements: [payout('s1')] }, 'none'],
    ['near miss: outside five working days', { date: '2026-12-18' }, { settlements: [payout('s1')] }, 'none'],
    ['the word alone, when no payout is known', { description: 'PAYSTACK PAYMENTS KE' }, { invoices }, 'likely', 'transfer:paystack', 'own_account_words'],
    ['an M-Pesa sweep with our own short code', { description: 'SAFARICOM M-PESA 000123 UTILITY TO BANK' }, { invoices }, 'likely', 'transfer:mpesa', 'own_account_words'],
    ['near miss: a client’s M-Pesa payment also says MPESA', { description: 'MPESA C2B 2547XXXXX345' }, { invoices }, 'likely', 'invoice:i0041', 'amount_variant'],
    ['a Wise withdrawal', { description: 'TRANSFERWISE LTD' }, { invoices }, 'likely', 'transfer:wise'],
    ['the owner’s own hint words', { moneyAccountId: 'mpesa', amount: -900_000, description: 'Business transfer to Ziwa Current' }, {}, 'likely', 'transfer:bank'],
    // Review L8: a hint of more than five words, or 48 characters, never matched anything.
    ['the owner’s hint, longer than five words', { moneyAccountId: 'mpesa', amount: -900_000, description: 'TRF TO BIASHARA BANK OF KENYA WESTLANDS BRANCH CURRENT A/C' }, { accounts: [{ ...BANK, hintWords: ['Biashara Bank of Kenya, Westlands Branch, Current'] }, MPESA] }, 'likely', 'transfer:bank', 'own_account_words'],
    ['near miss: only the start of a long hint', { moneyAccountId: 'mpesa', amount: -900_000, description: 'TRF TO BIASHARA BANK OF KENYA WESTLANDS BRANCH' }, { accounts: [{ ...BANK, hintWords: ['Biashara Bank of Kenya, Westlands Branch, Current'] }, MPESA] }, 'none'],
    ['the other half on the other account', { amount: -900_000 }, { mirrorLines: [{ id: 'm1', moneyAccountId: 'mpesa', amount: 900_000, currency: 'KES', date: '2026-12-11' }] }, 'likely', 'transfer:mpesa:m1', 'mirror_line'],
    ['the words and the other half', { description: 'MPESA 000123' }, { mirrorLines: [{ id: 'm1', moneyAccountId: 'mpesa', amount: -11_600_000, currency: 'KES', date: '2026-12-09' }], invoices }, 'strong', 'transfer:mpesa:m1', 'mirror_line', 'own_account_words'],
    ['near miss: the other half too far away', { amount: -900_000 }, { mirrorLines: [{ id: 'm1', moneyAccountId: 'mpesa', amount: 900_000, currency: 'KES', date: '2026-12-14' }] }, 'none'],
    ['near miss: two possible other halves', { amount: -900_000 }, { mirrorLines: ['m1', 'm2'].map((id) => ({ id, moneyAccountId: 'mpesa', amount: 900_000, currency: 'KES', date: '2026-12-10' })) }, 'possible', 'transfer:mpesa:m1', 'several_fit'],
    ['a client called Wise is a client', { description: 'WISE OWL TUTORS' }, { invoices: [inv('0041', { clientName: 'Wise Owl Tutors Ltd' })] }, 'likely', 'invoice:i0041', 'payer_name'],
  ]);

  // Review H1: an exact net, and a line that says it is something else.
  describe('a payout is Strong, not Certain, when the line points elsewhere', () => {
    const s1 = { settlements: [payout('s1')] };
    table([
      ['a person paid', { payerText: 'JANE WANJIKU', description: 'EFT FROM JANE WANJIKU SCHOOL FEES' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a person paid, and only the narration says so', { description: 'EFT FROM JANE WANJIKU SCHOOL FEES' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['an invoice number that is not open', { description: 'JABALI INV-2026-0035' }, { ...s1, invoices }, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['an invoice number when nothing is open', { description: 'PAYSTACK INV-2026-0035' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['"invoice no." and a number, beside the word Paystack', { description: 'PAYSTACK INVOICE NO 35' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['the last four of an open invoice', { description: 'INVOICE 0041 PAYMENT' }, { ...s1, invoices }, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['an M-Pesa code on the line', { references: mp('TLA1B2C3D4'), payerText: 'JOHN DOE' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['an M-Pesa code and nothing else', { references: mp('TLA1B2C3D4') }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['an M-Pesa code in the text, beside the word Paystack', { description: 'PAYSTACK TLA1B2C3D4' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a phone number', { description: 'PAYSTACK 0712345678' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['something typed as the account', { description: 'PAYSTACK', accountText: 'SCHOOL FEES' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['another of our accounts is named', { description: 'PAYSTACK MPESA' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['text too long to have been read to the end', { description: `PAYSTACK ${'EFT '.repeat(300)}` }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a refund', { description: 'PAYSTACK REFUND' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['the books hold another amount for it', { description: 'PAYSTACK' }, { settlements: [payout('s1', { entryIds: ['e1'] })], entries: [entry('e1', { amount: 11_500_000, kind: 'settlement' })] }, 'possible', 'settlement:s1', 'settlement_figures_differ'],
      ['the books hold it on another account', { description: 'PAYSTACK' }, { settlements: [payout('s1', { entryIds: ['e1'] })], entries: [entry('e1', { moneyAccountId: 'mpesa', kind: 'settlement' })] }, 'possible', 'settlement:s1', 'settlement_figures_differ'],
      // Fix check N4: the word Paystack, and somebody after it.
      ['a person named after Paystack', { description: 'PAYSTACK JANE WANJIKU SCHOOL FEES' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a person named after Paystack as the payer', { payerText: 'PAYSTACK JANE WANJIKU' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a bill number after Paystack', { description: 'PAYSTACK BILL 2026-0099' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['a number nobody can place', { description: 'PAYSTACK 9931' }, s1, 'strong', 'settlement:s1', 'text_says_otherwise'],
      ['money a week before the payout', { date: '2026-12-09' }, { settlements: [payout('s1', { date: '2026-12-16' })] }, 'strong', 'settlement:s1', 'before_payout_date'],
      ['two days before', { description: 'PAYSTACK', date: '2026-12-07' }, s1, 'strong', 'settlement:s1', 'before_payout_date'],
      ['a line that says nothing, and an open invoice of that amount', {}, { ...s1, invoices }, 'strong', 'settlement:s1', 'may_be_other_money'],
      // AP-025 read the same way: a payer can type PAYSTACK, so the word does not settle which it is.
      ['a line that says Paystack, and an open invoice of that amount', { description: 'PAYSTACK PAYOUT' }, { ...s1, invoices }, 'strong', 'settlement:s1', 'may_be_other_money'],
      ['the same money leaving another of our accounts', { description: 'PAYSTACK' }, { ...s1, mirrorLines: [{ id: 'm1', moneyAccountId: 'mpesa', amount: -11_600_000, currency: 'KES', date: '2026-12-10' }] }, 'strong', 'settlement:s1', 'may_be_other_money'],
      // And these stay Certain.
      ['one day before', { description: 'PAYSTACK', date: '2026-12-08' }, s1, 'certain', 'settlement:s1'],
      ['Paystack and the line’s own reference', { description: 'PAYSTACK PAYMENTS KENYA LTD FT26344ABC12', references: bk('FT26344ABC12') }, s1, 'certain', 'settlement:s1'],
      ['Paystack is the payer', { payerText: 'Paystack Payments Kenya', description: 'EFT CREDIT' }, s1, 'certain', 'settlement:s1'],
      ['the words the owner taught for the Paystack account', { description: 'PSTK KE' }, { ...s1, accounts: [BANK, { ...PAYSTACK, hintWords: ['PSTK'] }] }, 'certain', 'settlement:s1'],
      ['a line that says nothing', { description: 'EFT CREDIT FT26344ABC12', references: bk('FT26344ABC12') }, s1, 'certain', 'settlement:s1'],
    ]);
  });

  it('offers no invoice when it fires, and says why', () => {
    for (const r of [run({ description: 'PAYSTACK' }, { invoices }), run({}, { settlements: [payout('s1', { entryIds: [] })], invoices })]) {
      expect(r.invoicesWithheld).toBe('own_money');
      expect(kinds(r)).not.toContain('invoice');
    }
  });

  // Review L2: a recorded difference from 5.6, which would offer no invoice here.
  it('offers both, and preselects neither, when own-account words and a client are both named', () => {
    const r = run({ description: 'TRANSFERWISE MLIMA AAEB TRADERS' }, { invoices });
    expect(r.invoicesWithheld).toBeNull();
    expect(r.suggestions.map((s) => [s.key, s.level])).toEqual([['transfer:wise', 'possible'], ['invoice:i0041', 'possible']]);
  });

  it('shows a booked payout once, though it is an entry too', () => {
    const r = run({}, { settlements: [payout('s1', { entryIds: ['e1'] })], entries: [entry('e1', { kind: 'settlement' })] });
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions[0]).toMatchObject({ level: 'certain', target: { kind: 'settlement', entryIds: ['e1'] } });
  });

  it('takes refunds inside a payout into account', () => {
    const r = run({}, { settlements: [payout('s1', { gross: 12_776_650, deductions: 1_000_000 })] });
    expect(reason(r, 'settlement_net')).toEqual({ code: 'settlement_net', gross: 12_776_650, fee: 176_650, deductions: 1_000_000, net: 11_600_000 });
    expect(r.level).toBe('certain');
  });
});

describe('step 3: reversals', () => {
  const earlier = { id: 'a1', moneyAccountId: 'mpesa', amount: 500_000, currency: 'KES', date: '2026-12-08', references: mp('TLA1B2C3D4') };
  const back = { moneyAccountId: 'mpesa', amount: -500_000 };
  table([
    ['M-Pesa’s linked transaction', { ...back, linkedReference: 'TLA1B2C3D4' }, { earlierMoney: [earlier] }, 'strong', 'reversal:a1', 'reversal_link'],
    ['the payment’s code in the text', { ...back, description: 'Reversal of TLA1B2C3D4' }, { earlierMoney: [earlier] }, 'strong', 'reversal:a1', 'reversal_word'],
    ['the word and the amount', { ...back, description: 'TRANSACTION REVERSED' }, { earlierMoney: [earlier] }, 'likely', 'reversal:a1', 'reversal_word'],
    ['near miss: the word and two of that amount', { ...back, description: 'RETURNED' }, { earlierMoney: [earlier, { ...earlier, id: 'a2' }] }, 'possible', 'reversal:a1', 'several_fit'],
    ['near miss: linked, but only part of it', { ...back, amount: -200_000, linkedReference: 'TLA1B2C3D4' }, { earlierMoney: [earlier] }, 'possible', 'reversal:a1', 'amount_differs'],
    ['near miss: the money came later', { ...back, date: '2026-12-07', description: 'REVERSAL' }, { earlierMoney: [earlier] }, 'none'],
    ['near miss: the word, too long ago', { ...back, date: '2027-02-07', description: 'REVERSAL' }, { earlierMoney: [earlier] }, 'none'],
    ['near miss: same amount out, no word', back, { earlierMoney: [earlier] }, 'none'],
    ['near miss: "VAT RETURN" is not a reversal', { ...back, description: 'VAT RETURN' }, { earlierMoney: [earlier] }, 'none'],
    ['the charge on a payment carries its code and is no reversal', { ...back, amount: -3_300, description: 'Pay bill charge TLA1B2C3D4' }, { earlierMoney: [earlier] }, 'none'],
  ]);

  it('offers no invoice for money coming back, and holds one that only says reversal', () => {
    const out = { ...earlier, amount: -11_600_000, moneyAccountId: 'bank' };
    expect(run({ description: 'RETURNED EFT' }, { earlierMoney: [out], invoices: [inv('0041')] })).toMatchObject({ level: 'likely', invoicesWithheld: 'reversal' });
    const r = run({ description: 'REVERSAL INV-2026-0041' }, { invoices: [inv('0041')] });
    expect(r.level).toBe('possible');
    expect(codes(r)).toContain('says_reversal');
  });
});

describe('step 4: which invoice', () => {
  const one = { invoices: [inv('0041')] };
  const two = { invoices: [inv('0041'), inv('0042')] };
  const long = { invoices: [inv('0041', { number: 'MLIMA-INV-2026-0041' })] };
  const name = 'MLIMA AAEB TRADERS';
  table([
    // The number, however it is written.
    ...['INV-2026-0041', 'INV20260041', 'inv 2026 0041', 'Pmt:inv/2026/0041.', 'ＩＮＶ-２０２６-００４１', 'INV-2026-00\u200b41', 'INV2026-0041 ACC 99'].map((text): Case => [`the number as "${text}"`, { description: text }, one, 'strong', 'invoice:i0041', 'number_in_text', 'amount_variant']),
    ['the number in M-Pesa’s account field', { moneyAccountId: 'mpesa', accountText: 'INV20260041' }, one, 'strong', 'invoice:i0041'],
    ['near miss: another open invoice fits the amount too', { description: 'INV-2026-0041' }, two, 'likely', 'invoice:i0041', 'several_fit'],
    ['near miss: the number is the start of a longer one', { description: 'INV-2026-00411' }, one, 'possible', 'invoice:i0041', 'other_number_in_text'],
    ['near miss: digits split where the number never is', { description: 'INV-2026-004 1' }, one, 'possible', 'invoice:i0041'],
    // Review L6: a look-alike from another alphabet used to end the number early.
    ['near miss: a Cyrillic letter that looks like a digit', { description: 'INV-2026-004\u0417' }, { invoices: [inv('004')] }, 'possible', 'invoice:i004', 'other_number_in_text'],
    ['near miss: a digit of another alphabet at the end', { description: 'INV-2026-0041\u0665x' }, one, 'possible', 'invoice:i0041', 'other_number_in_text'],
    ['near miss: a look-alike outside the basic plane', { description: 'INV-2026-0041\u{10400}' }, one, 'possible', 'invoice:i0041', 'other_number_in_text'],
    ['a client whose name is in another alphabet', { description: 'EFT ЗАРЯ СТРОЙ' }, { invoices: [inv('0041', { clientName: 'Заря Строй' })] }, 'likely', 'invoice:i0041', 'payer_name'],
    ['near miss: two digits swapped', { description: 'INV-2026-0014' }, one, 'possible', 'invoice:i0041', 'number_in_text', 'other_number_in_text'],
    ['near miss: "invoice no. 0014"', { description: 'INVOICE NO. 0014' }, one, 'possible', 'invoice:i0041', 'other_number_in_text'],
    ['near miss: another invoice, not open any more', { description: 'INV-2026-0035' }, one, 'possible', 'invoice:i0041', 'other_number_in_text'],
    ['the last four digits are weak: the amount carries it', { description: 'INVOICE 0041' }, one, 'likely', 'invoice:i0041', 'number_in_text'],
    ['"INV 41" is weak too', { description: 'INV 41' }, one, 'likely', 'invoice:i0041', 'number_in_text'],
    ['near miss: the last four and nothing else', { amount: 777_700, description: 'TRF 0041' }, one, 'none'],
    ['a number cut to twelve characters', { moneyAccountId: 'mpesa', accountText: 'MLIMAINV2026' }, long, 'likely', 'invoice:i0041', 'number_in_text'],
    ['near miss: cut, and the amount is only part', { moneyAccountId: 'mpesa', amount: 100_000, accountText: 'MLIMAINV2026' }, long, 'possible', 'invoice:i0041', 'part_amount'],
    ['near miss: a bare number proves nothing', { description: '1023' }, { invoices: [inv('0041', { number: '1023' }), inv('0042')] }, 'possible', 'invoice:i0041', 'number_in_text'],
    // The amount, by matchReceipt's own rule.
    ['less 5% withholding tax', { amount: 11_100_000, description: 'INV-2026-0041' }, one, 'strong', 'invoice:i0041', 'amount_variant'],
    ['less 2% withholding VAT', { amount: 11_400_000 }, one, 'likely', 'invoice:i0041', 'amount_variant'],
    ['less both', { amount: 10_900_000 }, one, 'likely', 'invoice:i0041', 'amount_variant'],
    ['a shilling over', { amount: 11_600_100 }, one, 'likely', 'invoice:i0041', 'amount_variant'],
    ['a shilling under', { amount: 11_599_900 }, one, 'likely', 'invoice:i0041', 'amount_variant'],
    ['near miss: a shilling and a cent over', { amount: 11_600_101 }, one, 'none'],
    ['near miss: a shilling and a cent under', { amount: 11_599_899 }, one, 'none'],
    ['what is left after a part payment', { amount: 4_000_000 }, { invoices: [inv('0041', { outstanding: 4_000_000 })] }, 'likely', 'invoice:i0041'],
    ['near miss: tax is not taken off what is left', { amount: 3_500_000 }, { invoices: [inv('0041', { outstanding: 4_000_000 })] }, 'none'],
    ['two invoices of one amount', {}, two, 'possible', 'invoice:i0041', 'several_fit'],
    ['a part payment naming the invoice', { amount: 5_000_000, description: 'INV-2026-0041' }, one, 'likely', 'invoice:i0041', 'part_amount'],
    ['too much money naming the invoice', { amount: 12_000_000, description: 'INV-2026-0041' }, one, 'likely', 'invoice:i0041', 'more_than_owed'],
    // Who paid.
    ['the client’s name, whatever the order and the noise', { payerText: 'Traders, Mlima AAEB (K) LIMITED' }, one, 'likely', 'invoice:i0041', 'payer_name'],
    ['a name the bank cut short', { description: 'TRF MLIMA AAEB TRAD' }, one, 'likely', 'invoice:i0041', 'payer_name'],
    ['near miss: somebody else paid', { payerText: 'JABALI NURU' }, one, 'possible', 'invoice:i0041', 'payer_differs'],
    ['near miss: another client’s name', { description: 'MLIMA AAEC TRADERS' }, { invoices: [inv('0041'), inv('0042', { net: 77_000, vat: 0 })] }, 'possible', 'invoice:i0041', 'payer_differs'],
    ['the name and nothing else', { amount: 777_700, description: name }, one, 'possible', 'invoice:i0041', 'payer_name', 'part_amount'],
    ['two of one amount, one client named: still a choice', { description: name }, two, 'possible', 'invoice:i0041', 'payer_name', 'several_fit'],
    ['the end of a phone number is shown, and changes nothing', { phoneLast3: '345', payerText: 'JABALI NURU' }, { invoices: [inv('0041', { clientPhoneLast3: '345' })] }, 'possible', 'invoice:i0041', 'phone_ending'],
    // Review L1: the number and the amount agree, and another client of ours is named as the payer.
    ['near miss: the number and amount, and another client’s name', { description: 'INV-2026-0041 MLIMA AAEC TRADERS' }, { invoices: [inv('0041'), inv('0042', { net: 77_000, vat: 0 })] }, 'likely', 'invoice:i0041', 'payer_differs'],
    ['near miss: the number and amount, and a payer taught for another client', { description: 'INV-2026-0041', payerText: 'JABALI NURU' }, { ...one, memory: [{ kind: 'payer', pattern: 'JABALI NURU', clientId: 'c9' }] }, 'likely', 'invoice:i0041', 'payer_differs'],
    ['the number and amount, paid by somebody Axyon does not know', { description: 'INV-2026-0041', payerText: 'JABALI NURU' }, one, 'strong', 'invoice:i0041', 'payer_differs'],
    // Before the invoice, and after.
    ['near miss: money that came before the invoice', { date: '2026-11-29', description: 'INV-2026-0041' }, one, 'likely', 'invoice:i0041', 'before_issue_date'],
    // Bank charges taken out of the money (6.4).
    ['the bank kept KES 500', { amount: 11_550_000, description: 'RTGS INV-2026-0041' }, one, 'likely', 'invoice:i0041', 'amount_variant'],
    ['near miss: a cent more than the bank may keep', { amount: 11_549_999, description: 'RTGS INV-2026-0041' }, one, 'likely', 'invoice:i0041', 'part_amount'],
    ['nothing at all to go on', { amount: 777_700, description: 'CREDIT' }, one, 'none'],
  ]);

  it('says what the payment would do, to the cent', () => {
    const paid = (amount: number) => (run({ amount, description: 'INV-2026-0041' }, one).suggestions[0]!.target as { payment: object }).payment;
    expect(paid(10_900_000)).toMatchObject({ variant: 'full_less_wht_and_whvat', amount: 10_900_000, withheldIncomeTax: 500_000, withheldVat: 200_000, leaves: 0, toCredit: 0, charge: 0 });
    expect(paid(5_000_000)).toMatchObject({ variant: 'partial', leaves: 6_600_000 });
    expect(paid(12_000_000)).toMatchObject({ variant: 'overpayment', toCredit: 400_000, leaves: 0 });
    expect(paid(11_555_000)).toMatchObject({ variant: 'full_less_charge', charge: 45_000, leaves: 0 });
    expect(paid(11_055_000)).toMatchObject({ variant: 'full_less_charge', charge: 45_000, withheldIncomeTax: 500_000 });
  });

  it('never takes more than 1% or the company’s own limit for a bank charge, and none on M-Pesa', () => {
    const small = { invoices: [inv('0041', { net: 1_000_000, vat: 0 })] };
    const variant = (l: Partial<MatchLine>, c: Partial<MatchContext>) => reason(run({ description: 'INV-2026-0041', ...l }, c), 'amount_variant')?.variant;
    expect(variant({ amount: 990_100 }, small)).toBe('full_less_charge');
    expect(variant({ amount: 990_000 }, small)).toBeUndefined();
    expect(variant({ amount: 11_550_000 }, { ...one, bankChargeCap: { KES: 10_000 } })).toBeUndefined();
    expect(variant({ amount: 11_550_000, moneyAccountId: 'mpesa' }, one)).toBeUndefined();
  });

  it('counts days from the due date, both ways', () => {
    expect(reason(run({ date: '2026-12-17' }, one), 'days_from_due')?.days).toBe(2);
    expect(reason(run({ date: '2026-12-10' }, one), 'days_from_due')?.days).toBe(-5);
  });

  it('recognises an invoice older than the first rule pack in full only', () => {
    const old = { invoices: [inv('0041', { issueDate: '2025-06-01', dueDate: '2025-07-01' })] };
    expect(run({}, old).level).toBe('likely');
    expect(run({ amount: 11_100_000 }, old).level).toBe('none');
  });
});

describe('several invoices, one amount', () => {
  const mine = (n: string, major: number, over: Partial<MatchInvoice> = {}) => inv(n, { clientId: 'c1', clientName: 'Bahari Dental Clinic', net: major * 100, vat: 0, issueDate: `2026-11-${n.slice(2)}`, ...over });
  const set = [mine('0001', 1_000), mine('0002', 2_500), mine('0003', 4_300), mine('0004', 9_900)];

  it('finds the set, and shares that add up to the money exactly', () => {
    const r = run({ amount: 1_420_080, description: 'BAHARI DENTAL CLINIC' }, { invoices: set });
    const s = r.suggestions.find((x) => x.target.kind === 'invoices')!;
    expect(s.level).toBe('possible');
    expect(s.key).toBe('invoices:i0003+i0004');
    const { payments } = s.target as { payments: { amount: number }[] };
    expect(payments.map((x) => x.amount)).toEqual([430_000, 990_080]);
  });

  it('tries all in full and all less withholding tax, and never a mix', () => {
    const find = (amount: number) => run({ amount }, { invoices: set }).suggestions.filter((s) => s.target.kind === 'invoices');
    expect(find(332_500)).toHaveLength(1); // 95% of 3,500
    expect(find(100_000 + 237_500)).toHaveLength(0); // one in full, one less tax
  });

  it('is Likely when the text names every one of them, and only then', () => {
    expect(run({ amount: 350_000, description: 'INV-2026-0001 INV-2026-0002' }, { invoices: set })).toMatchObject({ level: 'likely', suggestions: [{ key: 'invoices:i0001+i0002' }, {}, {}] });
    expect(levelOf(run({ amount: 350_000, description: 'INV-2026-0001' }, { invoices: set }), 'invoices:i0001+i0002')).toBe('possible');
  });

  it('lists several sets as choices', () => {
    const r = run({ amount: 500_000 }, { invoices: [mine('0001', 1_000), mine('0002', 4_000), mine('0003', 2_000), mine('0004', 3_000)] });
    expect(r.level).toBe('possible');
    expect(kinds(r)).toEqual(['invoices', 'invoices']);
    expect(reason(r, 'several_fit')?.count).toBe(2);
  });

  // Review L7: sets used to be cut at 200 before they were ranked, and the count with them.
  it('ranks every set before it cuts, and counts them all', () => {
    const many = Array.from({ length: 12 }, (_, i) => mine(`00${10 + i}`, i < 10 ? 100 : 400));
    const r = run({ amount: 80_000, description: 'BAHARI DENTAL CLINIC' }, { invoices: many });
    const sets = r.suggestions.flatMap((s, i) => (s.target.kind === 'invoices' ? [{ key: s.key, count: reason(r, 'several_fit', i)?.count }] : []));
    // The two of 400; four of 100 with either (2 x 210); eight of 100 (45).
    expect(sets[0]).toEqual({ key: 'invoices:i0020+i0021', count: 466 });
    expect(sets).toHaveLength(5);
    expect(r.notes).toContain('more_suggestions');
  });
  it('keeps the very set the text names, however many others add up', () => {
    const many = Array.from({ length: 12 }, (_, i) => mine(`00${10 + i}`, 100));
    const r = run({ amount: 30_000, description: 'INV-2026-0019 INV-2026-0020 INV-2026-0021' }, { invoices: many });
    expect(r.suggestions[0]).toMatchObject({ level: 'likely', key: 'invoices:i0019+i0020+i0021' });
  });

  it('never mixes two clients', () => {
    expect(run({ amount: 350_000 }, { invoices: [set[0]!, { ...set[1]!, clientId: 'c2' }] }).level).toBe('none');
  });

  it(`beyond ${MAX_SET_INVOICES} open invoices tries oldest first only, and says so`, () => {
    const many = Array.from({ length: 13 }, (_, i) => mine(`00${String(i + 1).padStart(2, '0')}`, 2 ** i));
    const at = (amount: number, invoices = many) => run({ amount, description: 'BAHARI DENTAL CLINIC' }, { invoices });
    expect(at(700).suggestions.find((s) => s.target.kind === 'invoices')?.key).toBe('invoices:i0001+i0002+i0003');
    expect(at(700).notes).toContain('sets_oldest_first');
    expect(kinds(at(1_000))).not.toContain('invoices'); // 2 + 8: the first and third oldest are left out
    expect(kinds(at(1_000, many.slice(0, 12)))).toContain('invoices');
    // Unless the text says which they are.
    expect(run({ amount: 1_000, description: 'INV-2026-0002 INV-2026-0004' }, { invoices: many }).suggestions[0]).toMatchObject({ level: 'likely', key: 'invoices:i0002+i0004' });
  });
});

describe('step 5: money out', () => {
  const memory = [{ kind: 'charge' as const, moneyAccountId: 'bank', pattern: memoryPattern('LEDGER FEE 30/11/2026'), largest: 5_000 }];
  table([
    ['a charge booked before', { amount: -5_000, description: 'Ledger fee 31/12/2026' }, { memory }, 'likely', 'charge:LEDGER FEE', 'charge_as_before'],
    ['near miss: a charge much larger than before', { amount: -10_001, description: 'LEDGER FEE' }, { memory }, 'possible', 'charge:LEDGER FEE', 'charge_unusual_amount'],
    ['near miss: learned on another account', { moneyAccountId: 'mpesa', amount: -5_000, description: 'LEDGER FEE' }, { memory }, 'none'],
    ['near miss: other words', { amount: -5_000, description: 'LEDGER FEE EXCISE' }, { memory }, 'none'],
    ['near miss: money in is no charge', { amount: 5_000, description: 'LEDGER FEE' }, { memory }, 'none'],
    ['a bill, by amount and supplier', { amount: -11_600_000, description: 'EFT PWANI STATIONERS' }, { bills: [bill('b1')] }, 'likely', 'bill:b1', 'payer_name'],
    ['a bill, by amount and number', { amount: -11_600_000, description: 'KP-B177' }, { bills: [bill('b1')] }, 'likely', 'bill:b1', 'number_in_text'],
    ['near miss: the amount alone', { amount: -11_600_000 }, { bills: [bill('b1')] }, 'possible', 'bill:b1', 'same_amount'],
    ['near miss: two bills of one amount', { amount: -11_600_000, description: 'PWANI STATIONERS' }, { bills: [bill('b1'), bill('b2')] }, 'possible', 'bill:b1', 'several_fit'],
    ['near miss: a cent different', { amount: -11_600_001, description: 'PWANI STATIONERS' }, { bills: [bill('b1')] }, 'none'],
    ['nothing known', { amount: -4_200, description: 'POS PURCHASE' }, {}, 'none'],
    ['an M-Pesa charge that carries the payment’s code', { moneyAccountId: 'mpesa', amount: -3_300, description: 'Pay merchant charge', references: mp('TLA1B2C3D4') },
      { entries: [entry('e1', { moneyAccountId: 'mpesa', amount: -500_000, references: mp('TLA1B2C3D4') })], memory: [{ kind: 'charge', moneyAccountId: 'mpesa', pattern: 'PAY MERCHANT CHARGE' }] }, 'likely', 'charge:PAY MERCHANT CHARGE'],
  ]);
});

describe('memory', () => {
  const teach = (clientId: string) => ({ kind: 'payer' as const, pattern: memoryPattern('JABALI NURU 0712'), clientId });
  const by = { payerText: 'Jabali Nuru' };
  const one = [inv('0041')];
  it('lifts one suggestion one level, and says so', () => {
    expect(run(by, { invoices: one }).level).toBe('possible');
    const r = run(by, { invoices: one, memory: [teach('c0041')] });
    expect(r.level).toBe('likely');
    expect(reason(r, 'raised_by_memory')?.from).toBe('possible');
  });
  it('lifts Likely to Strong, and never to Certain', () => {
    const memory = [{ kind: 'payer' as const, pattern: 'STANDING ORDER JN', clientId: 'c0041' }];
    expect(run({ description: 'STANDING ORDER JN' }, { invoices: one, memory }).level).toBe('strong');
    const r = run({ ...by, description: 'INV-2026-0041' }, { invoices: one, memory: [teach('c0041')] });
    expect(r.level).toBe('strong');
    expect(codes(r)).not.toContain('raised_by_memory');
  });
  it('never decides between two invoices of one amount', () => {
    expect(run(by, { invoices: [inv('0041'), inv('0042')], memory: [teach('c0041')] }).level).toBe('possible');
  });
  it('is ignored when it contradicts itself or the text, or belongs to another client', () => {
    expect(run(by, { invoices: one, memory: [teach('c0041'), teach('c9')] }).level).toBe('possible');
    expect(run(by, { invoices: one, memory: [teach('c9')] }).level).toBe('possible');
    expect(run({ ...by, description: 'INV-2026-0035' }, { invoices: one, memory: [teach('c0041')] }).level).toBe('possible');
  });
  it('does not make a part payment one click', () => {
    expect(run({ ...by, amount: 5_000_000, description: 'INV-2026-0041' }, { invoices: one, memory: [teach('c0041')] }).level).toBe('likely');
  });
  it('remembers words, not numbers, and nothing too short', () => {
    expect(memoryPattern('Ledger-fee, 30/11/2026 ref TLA1B2C3D4')).toBe('LEDGER FEE REF');
    expect(memoryPattern('FT 26344')).toBe('');
    expect(run({ amount: -5_000, description: '12345' }, { memory: [{ kind: 'charge', moneyAccountId: 'bank', pattern: '' }] }).level).toBe('none');
  });
});

describe('USD: amounts in the invoice’s own currency (3.5)', () => {
  const usd = inv('0061', { currency: 'USD', net: 100_000, vat: 0 });
  const wise = { moneyAccountId: 'wise', currency: 'USD' };
  table([
    ['USD 1,000.00 for a USD invoice', { ...wise, amount: 100_000, description: 'INV-2026-0061' }, { invoices: [usd] }, 'strong', 'invoice:i0061'],
    ['less 5% withholding tax, in dollars', { ...wise, amount: 95_000, description: 'INV-2026-0061' }, { invoices: [usd] }, 'strong', 'invoice:i0061'],
    ['a cent of rounding', { ...wise, amount: 99_999 }, { invoices: [usd] }, 'likely', 'invoice:i0061'],
    ['near miss: a dollar is not rounding', { ...wise, amount: 99_900, description: 'INV-2026-0061' }, { invoices: [usd] }, 'likely', 'invoice:i0061', 'part_amount'],
    ['KES for a USD invoice: named, so shown, with no amount guessed', { amount: 12_900_000, description: 'INV-2026-0061' }, { invoices: [usd] }, 'possible', 'invoice:i0061', 'currency_differs'],
    ['near miss: the same figure in another currency', { amount: 100_000 }, { invoices: [usd] }, 'none'],
  ]);
  it('never adds up invoices of two currencies, and takes a charge only with a limit in that currency', () => {
    const pair = [{ ...usd, clientId: 'c1' }, inv('0062', { clientId: 'c1', net: 50_000, vat: 0 })];
    expect(run({ ...wise, amount: 150_000 }, { invoices: pair }).level).toBe('none');
    const short = { ...wise, amount: 99_500, description: 'INV-2026-0061' };
    expect(codes(run(short, { invoices: [usd] }))).toContain('part_amount');
    expect(reason(run(short, { invoices: [usd], bankChargeCap: { USD: 600 } }), 'amount_variant')?.variant).toBe('full_less_charge');
  });
});

// How Kenyan banks and M-Pesa are ASSUMED to word things. To be checked against real exports (G2-15).
describe('statement texts as they are assumed to look', () => {
  const invoices = [inv('0041', { clientName: 'Bahari Dental Clinic Ltd' }), inv('0050', { net: 333_300, vat: 0, clientName: 'Kilele Hardware' })];
  table([
    ['M-Pesa paybill', { moneyAccountId: 'mpesa', description: 'Pay Bill Online from 2547******345 - WANGARI TESTER Acc. INV20260041', payerText: '2547******345 - WANGARI TESTER', accountText: 'INV20260041', references: mp('TLA1B2C3D4') }, { invoices }, 'strong', 'invoice:i0041'],
    ['M-Pesa till, no account given', { moneyAccountId: 'mpesa', amount: 333_300, description: 'Merchant Payment Online from 2547******345 - KILELE HARDWARE', references: mp('TLB1B2C3D4') }, { invoices }, 'likely', 'invoice:i0050'],
    ['M-Pesa business to bank', { moneyAccountId: 'mpesa', amount: -5_000_000, description: 'Business Transfer to ZIWA CURRENT' }, { invoices }, 'likely', 'transfer:bank'],
    ['a bank transfer', { description: 'EFT CR/BAHARI DENTAL CLINIC/INV 2026 0041/DEC' }, { invoices }, 'strong', 'invoice:i0041'],
    ['RTGS, less withholding tax', { amount: 11_100_000, description: 'RTGS:FT26344XYZ01:BAHARI DENTAL CLINIC LTD:INV-2026-0041' }, { invoices }, 'strong', 'invoice:i0041'],
    ['PesaLink', { amount: 333_300, description: 'PESALINK 01-000-KILELE HARDWARE-SHELVES' }, { invoices }, 'likely', 'invoice:i0050'],
    ['a cheque deposit', { description: 'CHQ DEP 000231 MAMA NGINA BR', references: bk('000231') }, { invoices, entries: [entry('e1', { references: bk('000231') })] }, 'certain', 'entry:e1'],
    ['a bounced cheque', { amount: -11_600_000, description: 'CHQ 000231 RETURNED REFER TO DRAWER' }, { earlierMoney: [{ id: 'a1', moneyAccountId: 'bank', amount: 11_600_000, currency: 'KES', date: '2026-12-08' }] }, 'likely', 'reversal:a1'],
  ]);
});

describe('a whole statement at once', () => {
  const ctx: MatchContext = { accounts, entries: [entry('e1', { references: bk('FT26344ABC12') })], invoices: [inv('0041')] };
  it('never links one entry to two copies of a line', () => {
    const twice = [line({ id: 'a', references: bk('FT26344ABC12') }), line({ id: 'b', references: bk('FT26344ABC12') })];
    const r = suggestForAll(twice, ctx);
    expect(r.map((x) => x.level)).toEqual(['possible', 'possible']);
    expect(codes(r[0]!)).toContain('another_line_fits_too');
  });
  // Review L4: asked one at a time, both copies of a line used to come out Certain.
  it('never says Certain about a line asked on its own', () => {
    const copy = line({ id: 'a', references: bk('FT26344ABC12') });
    expect(suggestForAll([copy], ctx)[0]).toMatchObject({ level: 'certain' });
    for (const r of [suggestMatches(copy, ctx), createMatcher(ctx).suggest(copy)]) {
      expect(r).toMatchObject({ level: 'strong', invoicesWithheld: 'already_recorded', suggestions: [{ key: 'entry:e1', toRaise: ['whole_statement'] }] });
      expect(codes(r)).toContain('asked_alone');
    }
    expect(suggestMatches(line({ description: 'PAYSTACK' }), { accounts, settlements: [payout('s1')] }).level).toBe('strong');
  });
  it('gives an entry to the line that proves it, and asks again for the other', () => {
    const r = suggestForAll([line({ id: 'a' }), line({ id: 'b', references: bk('FT26344ABC12') })], ctx);
    expect(r.map((x) => [x.lineId, x.level, x.suggestions[0]?.key])).toEqual([['a', 'likely', 'invoice:i0041'], ['b', 'certain', 'entry:e1']]);
  });
  // Fix check N3: once a had proved e1, b was asked again without it, and its first reference was forgotten.
  it('remembers a second reference whose entry another line has proved', () => {
    const c = { accounts, entries: [entry('e1', { references: bk('FT11111111') }), entry('e2', { references: bk('FT22222222') })] };
    const r = suggestForAll([line({ id: 'a', references: bk('FT11111111') }), line({ id: 'b', references: [...bk('FT11111111'), ...bk('FT22222222')] })], c);
    expect(r.map((x) => [x.level, x.suggestions[0]?.key])).toEqual([['certain', 'entry:e1'], ['strong', 'entry:e2']]);
  });
  it('does not make two payments of one invoice one click each', () => {
    const r = suggestForAll(['a', 'b'].map((id) => line({ id, description: 'INV-2026-0041' })), { accounts, invoices: [inv('0041')] });
    expect(r.map((x) => x.level)).toEqual(['possible', 'possible']);
  });
  it('gives the same answers whatever order the lines are in', () => {
    const lines = [line({ id: 'a' }), line({ id: 'b', references: bk('FT26344ABC12') }), line({ id: 'c', description: 'INV-2026-0041' })];
    const by = (r: MatchResult[]) => [...r].sort((x, y) => (x.lineId < y.lineId ? -1 : 1));
    expect(by(suggestForAll([...lines].reverse(), ctx))).toEqual(by(suggestForAll(lines, ctx)));
  });
});

describe('bad input is refused, not guessed at', () => {
  it.each<[string, Partial<MatchLine>, string]>([
    ['a nil amount', { amount: 0 }, 'INVALID_AMOUNT'],
    ['half a cent', { amount: 0.5 }, 'INVALID_AMOUNT'],
    ['a date that is not one', { date: '2026-02-30' }, 'INVALID_DATE'],
    ['an account nobody gave', { moneyAccountId: 'x' }, 'UNKNOWN_ACCOUNT'],
  ])('%s', (_n, l, code) => expect(() => suggestMatches(line(l), { accounts })).toThrow(expect.objectContaining({ code })));
  // Review L5: one bad row used to lose the answer for the whole statement.
  it('answers the rest of the statement, and says what is wrong with the bad line', () => {
    const good = line({ id: 'good', description: 'INV-2026-0041' });
    const bad = [{ amount: 0 }, { amount: 0.5 }, { amount: NaN }, { date: '2026-02-30' }, { date: '' }, { moneyAccountId: 'x' }, { currency: 'shillings' }, { description: 7 as unknown as string }]
      .map((over, i) => line({ id: `bad${i}`, ...over }));
    const c = { accounts, invoices: [inv('0041')] };
    const r = suggestForAll([bad[0]!, good, ...bad.slice(1)], c);
    expect(r.map((x) => x.lineId)).toEqual(['bad0', 'good', ...bad.slice(1).map((x) => x.id)]);
    expect(r[1]).toEqual(suggestForAll([good], c)[0]);
    expect(r[1]).toMatchObject({ level: 'strong', problem: null });
    expect(r.filter((x) => x.lineId !== 'good').map((x) => [x.level, x.suggestions.length, x.problem])).toEqual(
      ['INVALID_AMOUNT', 'INVALID_AMOUNT', 'INVALID_AMOUNT', 'INVALID_DATE', 'INVALID_DATE', 'UNKNOWN_ACCOUNT', 'INVALID_AMOUNT', 'INVALID_LINE'].map((code) => ['none', 0, code]));
  });
  it('candidates too', () => {
    expect(() => run({}, { entries: [entry('e', { amount: 1.5 })] })).toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
    expect(() => run({}, { invoices: [inv('0041', { dueDate: 'soon' })] })).toThrow(expect.objectContaining({ code: 'INVALID_DATE' }));
  });
});

/* ------------------------------------------------ Properties, from a fixed seed */

function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  const shuffle = <T>(list: readonly T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = upTo(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  return { upTo, shuffle, pick: <T>(list: readonly T[]) => list[upTo(list.length)]! };
}

describe('always true, over made-up companies', () => {
  const rnd = random(20261223);
  const texts = ['CREDIT', 'INV-2026-1003', 'INV 1004', 'PAYSTACK', 'REVERSAL', 'MLIMA BAAC TRADERS', 'INV-2026-1001 INV-2026-1002', 'FT26344ABC12', 'MPESA 000123', 'JABALI NURU'];
  const worlds = Array.from({ length: 300 }, () => {
    const amounts = [100_000, 200_000, 300_000, 500_000, 285_000];
    const day = () => `2026-12-${String(1 + rnd.upTo(20)).padStart(2, '0')}`;
    const ctx = {
      accounts,
      invoices: Array.from({ length: 8 }, (_, i) => inv(`100${i}`, { clientId: `c${i % 3}`, clientName: `Mlima BAA${'ABC'[i % 3]} Traders`, net: rnd.pick(amounts), vat: 0, issueDate: day(), ...(rnd.upTo(4) ? {} : { outstanding: rnd.pick([0, 100_000]) }) })),
      entries: Array.from({ length: 5 }, (_, i) => entry(`e${i}`, { amount: rnd.pick(amounts) * rnd.pick([1, 1, -1]), date: day(), ...(rnd.upTo(2) ? { references: bk('FT26344ABC12') } : {}) })),
      settlements: Array.from({ length: 2 }, (_, i) => payout(`s${i}`, { net: rnd.pick(amounts), gross: 600_000, fee: 100_000, date: day() })),
      mirrorLines: Array.from({ length: 2 }, (_, i) => ({ id: `m${i}`, moneyAccountId: 'mpesa', amount: rnd.pick(amounts) * rnd.pick([1, -1]), currency: 'KES', date: day() })),
      earlierMoney: Array.from({ length: 2 }, (_, i) => ({ id: `a${i}`, moneyAccountId: 'bank', amount: rnd.pick(amounts), currency: 'KES', date: day() })),
      bills: [bill('b1', { toPay: rnd.pick(amounts) })],
      memory: [{ kind: 'payer' as const, pattern: 'JABALI NURU', clientId: 'c1' }],
    } satisfies MatchContext;
    const lines = Array.from({ length: 6 }, (_, i) => line({ id: `l${i}`, amount: rnd.pick(amounts) * rnd.pick([1, 1, 1, -1]), date: day(), description: rnd.pick(texts), ...(rnd.upTo(3) ? {} : { references: bk('FT26344ABC12') }) }));
    return { ctx, lines };
  });

  it('the same answer whatever order the candidates are in', () => {
    for (const { ctx, lines } of worlds) {
      const mixed = Object.fromEntries(Object.entries(ctx).map(([k, v]) => [k, rnd.shuffle(v as unknown[])])) as unknown as MatchContext;
      const answers = suggestForAll(lines, ctx);
      expect(suggestForAll(lines, mixed)).toEqual(answers);
      const other = suggestForAll([...lines].reverse(), ctx);
      expect(other.reverse()).toEqual(answers);
    }
  });

  it('Certain only ever points at one entry with the same amount; paid invoices never appear; shares add up; order holds', () => {
    const rank = ['certain', 'strong', 'likely', 'possible'];
    let certain = 0;
    for (const { ctx, lines } of worlds) {
      const results = suggestForAll(lines, ctx);
      const claimed: string[] = [];
      results.forEach((r, i) => {
        const l = lines[i]!;
        expect(r.suggestions.map((s) => rank.indexOf(s.level))).toEqual(r.suggestions.map((s) => rank.indexOf(s.level)).sort());
        expect(new Set(r.suggestions.map((s) => s.key)).size).toBe(r.suggestions.length);
        for (const s of r.suggestions) {
          expect(s.reasons.length).toBeGreaterThan(0);
          expect(s.toRaise.length === 0).toBe(s.level === 'certain');
          if (s.level === 'certain') {
            certain++;
            expect(r.suggestions).toHaveLength(1);
            expect(['entry', 'settlement']).toContain(s.target.kind);
            if (s.target.kind === 'entry') {
              expect(ctx.entries.filter((e) => (s.target as { entryIds: string[] }).entryIds.includes(e.id)).map((e) => e.amount)).toEqual([l.amount]);
            }
            claimed.push(...(s.target as { entryIds: string[] }).entryIds);
          }
          const payments = s.target.kind === 'invoice' && s.target.payment ? [s.target.payment] : s.target.kind === 'invoices' ? s.target.payments : [];
          if (payments.length) {
            expect(payments.reduce((a, x) => a + x.amount, 0)).toBe(l.amount);
            expect(new Set(payments.map((x) => x.invoiceId)).size).toBe(payments.length);
            for (const x of payments) expect(ctx.invoices.find((v) => v.id === x.invoiceId)!.outstanding).toBeGreaterThan(0);
          }
        }
      });
      expect(new Set(claimed).size).toBe(claimed.length);
    }
    // The worlds are not empty of the case this is about.
    expect(certain).toBeGreaterThan(10);
  });

  it('finds an exact amount exactly when matchPayment does', () => {
    for (let i = 0; i < 3_000; i++) {
      const net = 1 + rnd.upTo(3_000_000);
      const vat = rnd.upTo(2) ? Math.round(net * 0.16) : 0;
      const one = inv('0041', { net, vat });
      const amount = Math.max(1, net + vat - rnd.pick([0, Math.round(net * 0.05), Math.round(net * 0.07), Math.round(net * 0.02)]) + rnd.upTo(260) - 130);
      const kind = matchPayment(amount, { date: one.issueDate, net, vat, outstanding: net + vat }).kind;
      const r = run({ amount }, { invoices: [one] });
      expect({ net, vat, amount, found: reason(r, 'amount_variant')?.variant }).toEqual({ net, vat, amount, found: kind === 'partial' || kind === 'overpayment' ? undefined : kind });
    }
  });
});

/**
 * Every condition that makes a match Certain, broken one, two or three at a time. The list is the one
 * in docs/DECISIONS.md ("What makes a match Certain"): a new way to Certain needs a row here.
 */
describe('Certain: every near miss of every condition', () => {
  const rnd = random(5_7);
  const digits = (n: number) => Array.from({ length: n }, () => rnd.upTo(10)).join('');
  const on = (from: string, days: number) => new Date(Date.parse(`${from}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  interface World { l: MatchLine; e: BookEntry; s: MatchSettlement | null; more: MatchLine[]; ctx: { entries: BookEntry[]; settlements: MatchSettlement[]; invoices: MatchInvoice[]; mirrorLines: NonNullable<MatchContext['mirrorLines']>[number][]; matchedLines: NonNullable<MatchContext['matchedLines']>[number][]; memory: NonNullable<MatchContext['memory']>[number][] } }
  type Break = [name: string, how: (w: World) => void];

  const say = (text: string): Break[1] => (w) => { w.l.description = rnd.upTo(2) ? `${w.l.description} ${text}` : `${text} ${w.l.description}`; };
  const other = inv('0042', { net: 77_000, vat: 0 });
  const COPY = 'the same line twice';
  const TWIN = 'a second entry like it';
  const last = ([name]: Break) => Number(name === COPY || name === TWIN);
  // Whatever the way to Certain.
  const always: Break[] = [
    ['a cent off', (w) => { w.l.amount += rnd.pick([1, -1]); }],
    ['the other direction', (w) => { w.l.amount = -w.l.amount; }],
    ['another currency', (w) => { w.l.currency = 'USD'; }],
    ['another account', (w) => { w.l.moneyAccountId = 'mpesa'; }],
    ['a reversal word', say('REVERSAL')],
    // A copy is always made last, so that both carry the other faults.
    [COPY, (w) => { w.more.push({ ...w.l, id: 'copy' }); }],
  ];
  const linked: Break = ['a linked transaction of another payment', (w) => { w.l.linkedReference = 'TZZ9Y8X7W6'; }];
  const byReference: Break[] = [
    [TWIN, (w) => { w.ctx.entries.push({ ...w.e, id: 'twin' }); }],
    ['its line was matched before', (w) => { w.ctx.matchedLines.push({ id: 'old', moneyAccountId: 'bank', amount: w.l.amount, references: w.e.references! }); }],
    ['one character of the reference changed', (w) => { const was = w.e.references![0]; if (!was) return; const v = was.value; w.e.references = [{ ...was, value: `${v.slice(0, -1)}${v.endsWith('7') ? '8' : '7'}` }]; }],
    ['the entry has no reference', (w) => { w.e.references = []; }],
  ];
  const retyped = (value: () => string): Break[1] => (w) => {
    const v = value();
    const was = w.e.references![0];
    if (!was) return;
    w.l.description = w.l.description.replaceAll(was.value, v);
    w.l.references = w.l.references?.map((x) => ({ ...x, value: v }));
    w.e.references = [{ ...was, value: v }];
  };
  // Both references held, and the first entry proved by a line of its own.
  const second: Break = ['a second reference, whose entry another line proves', (w) => {
    const theirs = bk('FT99999999');
    w.ctx.entries.push({ ...w.e, id: 'e8', references: theirs });
    w.l.references = [...(w.l.references ?? []), ...theirs];
    w.more.push(line({ id: 'theirs', moneyAccountId: 'bank', currency: 'KES', amount: w.e.amount, date: w.e.date, references: theirs }));
  }];
  const typed: Break[] = [
    ['the reference is an invoice number', retyped(() => `INV-2026-${digits(4)}`)],
    ['the reference is a phone number', retyped(() => `07${digits(8)}`)],
    ['the reference is a payment for an invoice', retyped(() => `PAYMENT INV ${digits(4)}`)],
    ['the reference is a phone number and a name', retyped(() => `07${digits(8)} JANE`)],
    ['the reference is too short', retyped(() => digits(4))],
  ];
  // Somebody or something the engine has never heard of.
  const strangers: Break[] = [
    ['a name nobody knows', say('BETA SUPPLIES')],
    ['a payer nobody knows', (w) => { w.l.payerText = 'BETA SUPPLIES LTD'; }],
    ['a second invoice after a slash', say('INV-2026-0041/0099')],
    ['a list of invoices', say('INVOICES 0041, 0099')],
    ['a number without its letters', say('FOR 2026-0099')],
    ['a number with other letters', say('RCT-2026-0099')],
    ['a second code split by a space', say('TZZ9Y 8X7W6')],
    ['a second reference nobody holds', say('AXPTEST9')],
  ];
  const text: Break[] = [
    ['another client', (w) => { w.ctx.invoices.push(other); say('MLIMA AAEC TRADERS')(w); }],
    ['another client’s open invoice', (w) => { w.ctx.invoices.push(other); say('INV-2026-0042')(w); }],
    ['the last four of another open invoice', (w) => { w.ctx.invoices.push(other); say('0042')(w); }],
    ['an invoice nobody has open', say('INV-2026-0035')],
    ['"invoice no." and a number', say('INVOICE NO 35')],
    ['a second M-Pesa code', say('TZZ9Y8X7W6')],
    ['a refund', say('REFUND')],
    ['text too long to read', (w) => { w.l.description += ' EFT'.repeat(300); }],
    ['a payer taught for another client', (w) => { w.l.payerText = 'JABALI NURU'; w.ctx.memory.push({ kind: 'payer', pattern: 'JABALI NURU', clientId: 'c9' }); }],
    ['too late, or too early', (w) => { w.l.date = on(w.l.date, rnd.pick([1, -1]) * (20 + rnd.upTo(20))); }],
  ];
  const settlement: Break[] = [
    ['not booked', (w) => { w.s!.entryIds = []; }],
    ['figures that do not add up', (w) => { w.s!.fee += 1; }],
    ['a second payout of that net', (w) => { w.ctx.settlements.push({ ...w.s!, id: 's2', entryIds: ['p2'] }); }],
    ['an entry of that amount', (w) => { w.ctx.entries.push({ ...w.e, references: [] }); }],
    ['two days before the payout', (w) => { w.l.date = on(w.s!.date, -2 - rnd.upTo(5)); }],
    ['a person as the payer', (w) => { w.l.payerText = 'JANE WANJIKU'; }],
    ['something typed as the account', (w) => { w.l.accountText = 'SCHOOL FEES'; }],
    ['an M-Pesa code in its column', (w) => { w.l.references = mp(`T${digits(9)}`); }],
    ['a phone number', say(`2547${digits(8)}`)],
    ['another of our accounts', say('MPESA')],
    ['the same money leaving another of our accounts', (w) => { w.ctx.mirrorLines.push({ id: 'm1', moneyAccountId: 'mpesa', amount: -w.s!.net, currency: 'KES', date: w.s!.date }); }],
  ];
  const silent: Break[] = [
    ['a name in the narration', say('FROM JANE WANJIKU')],
    ['an open invoice of that amount', (w) => { w.ctx.invoices.push(inv('0050', { net: w.s!.net, vat: 0 })); }],
  ];

  const reference = (value: string, scope: string, where: 'column' | 'text') => (): World => {
    const amount = (1 + rnd.upTo(90_000)) * 100;
    const date = on('2026-12-01', rnd.upTo(20));
    const e = entry('e1', { amount, date, clientId: 'c0041', invoiceNumbers: ['INV-2026-0041'], references: [{ scope, value }] });
    const l = line({ amount, date: on(date, rnd.upTo(3)), description: where === 'text' ? `EFT ${value}` : rnd.pick(['CREDIT', 'INWARD EFT', '']), ...(where === 'column' ? { references: [{ scope, value }] } : {}) });
    return { l, e, s: null, more: [], ctx: { entries: [e], settlements: [], invoices: [], mirrorLines: [], matchedLines: [], memory: [] } };
  };
  const paidOut = (description: string) => (): World => {
    const net = (1 + rnd.upTo(90_000)) * 100;
    const date = on('2026-12-01', rnd.upTo(20));
    const s = payout('s1', { net, gross: net + 900, fee: 900, date });
    const l = line({ amount: net, date: on(date, rnd.upTo(4) - 1), description });
    return { l, e: entry('e9', { amount: net, date: l.date }), s, more: [], ctx: { entries: [], settlements: [s], invoices: [], mirrorLines: [], matchedLines: [], memory: [] } };
  };
  const ways: [string, () => World, Break[], MatchLevel?][] = [
    ['an M-Pesa code in its column', reference('TLA1B2C3D4', 'mpesa', 'column'), [second, ...always, ...byReference, ...typed]],
    ['a bank reference in its column', reference('FT26344ABC12', 'bank:bank', 'column'), [second, ...always, ...byReference, ...typed, ...text.slice(-1)]],
    // AP-025: never Certain, whole or broken.
    ['an M-Pesa code in the text', reference('TLA1B2C3D4', 'mpesa', 'text'), [second, linked, ...always, ...byReference, ...typed, ...text, ...strangers], 'strong'],
    ['our Paystack reference in the text', reference('AXPTEST1234', 'paystack', 'text'), [second, linked, ...always, ...byReference, ...typed, ...text, ...strangers], 'strong'],
    ['a payout that says Paystack', paidOut('PAYSTACK PAYOUT'), [...always, ...settlement, ...silent, ...text, ...strangers]],
    ['a payout that says nothing', paidOut('EFT CREDIT'), [...always, ...settlement, ...silent, ...text, ...strangers]],
  ];

  it.each(ways)('%s', (_way, make, breaks, whole = 'certain') => {
    const answer = (w: World) => suggestForAll([w.l, ...w.more], { accounts, ...w.ctx });
    for (let i = 0; i < 40; i++) expect(answer(make())[0]!.level).toBe(whole);
    const wrong = new Set<string>();
    const attempt = (chosen: Break[]) => {
      const w = make();
      for (const [, how] of [...chosen].sort((a, b) => last(a) - last(b))) how(w);
      if (answer(w).some((r) => r.level === 'certain' && r.lineId !== 'theirs')) wrong.add(chosen.map(([name]) => name).join(' + '));
    };
    for (const one of breaks) for (let i = 0; i < 12; i++) attempt([one]);
    expect([...wrong]).toEqual([]);
    for (let i = 0; i < 1_500; i++) attempt(rnd.shuffle(breaks).slice(0, 2 + rnd.upTo(2)));
    expect([...wrong]).toEqual([]);
  });
});

/** Processor time this test process has used. A clock on the wall also counts the time other programs took. */
const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
};

describe('bounds', () => {
  const BUDGET_MS = 30_000;
  const big = Array.from({ length: MAX_CANDIDATES }, (_, i) => inv(String(i).padStart(4, '0'), { clientId: `c${i % 400}`, net: 100_000 + i * 37, vat: 0 }));
  const entries = Array.from({ length: MAX_CANDIDATES }, (_, i) => entry(`e${i}`, { amount: 5_000 + i, references: bk(`FT26344X${i}`) }));

  it('reads a 10,000-character line against 5,000 of everything in under a second', () => {
    const hostile = ['INV-2026-', 'INVOICE 9 ', 'MLIMA ', '(a+)+$ ', 'INV 20260 ', '\u202e\ufdfa', '99 '].map((s) => s.repeat(Math.ceil(10_000 / s.length)).slice(0, 10_000));
    const matcher = createMatcher({ accounts, invoices: big, entries, bills: big.map((b) => bill(b.id)), mirrorLines: [], earlierMoney: [] });
    for (const description of hostile) {
      const l = line({ description, payerText: description, accountText: description, amount: 777_777 });
      // The best of three, so a busy build machine does not fail it.
      let best = Infinity;
      for (let n = 0; n < 3 && best >= 1_000; n++) {
        const started = cpuMs();
        matcher.suggest(l);
        best = Math.min(best, cpuMs() - started);
      }
      expect(best).toBeLessThan(1_000);
      const r = matcher.suggest(l);
      expect(r.notes).toContain('text_cut');
      // Nothing this text says is worth more than a choice, and nothing is offered twice.
      expect(['none', 'possible', 'likely']).toContain(r.level);
      expect(new Set(r.suggestions.map((s) => s.key)).size).toBe(r.suggestions.length);
    }
  });

  // Review M3: school fees and subscriptions put every line and every candidate on one amount. Each of
  // these took minutes (work grew as lines times candidates); they take 1 to 7 seconds on the shared
  // two-core build machine. The budget is processor time, generous for a slow runner, and still far under the old time.
  describe(`5,000 lines against 5,000 of everything, all of one amount, within ${BUDGET_MS / 1_000} seconds`, () => {
    const FEE = 1_500_000;
    const many = <T,>(f: (i: number) => T) => Array.from({ length: MAX_CANDIDATES }, (_, i) => f(i));
    const letters = (i: number) => String(i).padStart(4, '0').split('').map((d) => 'ABCDEFGHIJ'[Number(d)]).join('');
    const code = (lead: string, i: number) => `${lead}${letters(i)}${String(i).padStart(5, '0')}`;
    const school = (each: number) => many((i) => inv(String(i).padStart(4, '0'), { clientId: `c${Math.floor(i / each)}`, clientName: `Shule ${letters(Math.floor(i / each))} Academy`, net: FEE, vat: 0, dueDate: `2026-12-${10 + (i % 20)}` }));
    const booked = many((i) => entry(`e${i}`, { amount: FEE, references: mp(code('T', i)) }));
    const fees = (over: (i: number) => Partial<MatchLine>) => many((i) => line({ id: `l${i}`, amount: FEE, description: 'EFT CREDIT', ...over(i) }));
    it.each<[string, MatchLine[], Partial<MatchContext>, MatchLevel]>([
      ['nothing to tell them apart', fees(() => ({})), { invoices: school(1), entries: booked, bills: many((i) => bill(`b${i}`, { toPay: FEE })) }, 'possible'],
      ['a client named, twelve invoices each', fees((i) => ({ description: `EFT SHULE ${letters(Math.floor(i / 12))} ACADEMY` })), { invoices: school(12) }, 'possible'],
      ['one client owing all of them', fees(() => ({ description: 'EFT SHULE AAAA ACADEMY' })), { invoices: school(MAX_CANDIDATES) }, 'possible'],
      ['codes the books do not hold', fees((i) => ({ references: mp(code('Z', i)) })), { invoices: school(1), entries: booked }, 'possible'],
      ['codes the books hold', fees((i) => ({ references: mp(code('T', i)) })), { invoices: school(1), entries: booked }, 'certain'],
      ['one reference on every entry', fees(() => ({ description: 'FEES2026 TERM3' })), { invoices: school(1), entries: booked.map((e) => ({ ...e, references: bk('FEES2026TERM3') })) }, 'possible'],
    ])('%s', (_name, lines, c, level) => {
      const started = cpuMs();
      const r = suggestForAll(lines, { accounts, ...c });
      expect(cpuMs() - started).toBeLessThan(BUDGET_MS);
      expect(new Set(r.map((x) => x.level))).toEqual(new Set([level]));
      // Counted in full, though only a few are written out.
      if (level === 'possible') expect(Math.max(...r[0]!.suggestions.map((_, i) => reason(r[0]!, 'several_fit', i)?.count ?? 0))).toBeGreaterThanOrEqual(12);
    }, 120_000);
  });

  // Fix check N5: every set of every client written out and ranked, again for each amount. It took 11 seconds.
  it('ranks the sets of 417 clients with twelve equal fees each, for 201 amounts', () => {
    const FEE = 1_500_000;
    const invoices = Array.from({ length: MAX_CANDIDATES }, (_, i) => inv(String(i).padStart(4, '0'), { clientId: `c${Math.floor(i / 12)}`, clientName: `Shule ${Math.floor(i / 12)}`, net: FEE, vat: 0 }));
    const lines = Array.from({ length: 201 }, (_, i) => line({ id: `l${i}`, amount: 6 * FEE - 100 + i, description: 'EFT CREDIT' }));
    const started = cpuMs();
    const r = suggestForAll(lines, { accounts, invoices });
    expect(cpuMs() - started).toBeLessThan(6_000);
    for (const x of r) {
      expect(x.suggestions.map((s) => (s.target.kind === 'invoices' ? s.target.payments.length : 0))).toEqual([6, 6, 6, 6, 6]);
      // 924 ways to take six of twelve for each client within the ceiling, and 28 for the last one's eight.
      expect(reason(x, 'several_fit')!.count % 924).toBe(28);
    }
    expect(r[0]!.notes).toContain('sets_limited');
  }, 60_000);

  it('gives the nearest ten of many invoices, and says there were more', () => {
    const r = run({ amount: 300_000 }, { invoices: Array.from({ length: 60 }, (_, i) => inv(`${1_000 + i}`, { net: 300_000, vat: 0, issueDate: '2026-10-01', dueDate: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10) })) });
    // Due dates run from 1 Nov to 30 Dec; the line is dated 10 Dec.
    expect(r.suggestions.map((_, at) => Math.abs(reason(r, 'days_from_due', at)!.days))).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4, 5]);
    expect(reason(r, 'several_fit')?.count).toBe(60);
    expect(r.notes).toContain('more_suggestions');
  });

  it('still finds the named one among thousands of the same amount', () => {
    const r = run({ amount: 300_000, description: 'INV-2026-0007' }, { invoices: Array.from({ length: 900 }, (_, i) => inv(String(i).padStart(4, '0'), { net: 300_000, vat: 0, dueDate: i < 100 ? '2025-01-01' : '2026-12-10' })) });
    expect(r).toMatchObject({ level: 'likely', suggestions: [{ key: 'invoice:i0007' }, {}, {}, {}, {}, {}, {}, {}, {}, {}] });
  });

  it('sees a slip in a code typed in the text, beside another code', () => {
    const r = run({ description: 'TLA1B2C3D5', references: mp('TLZ9Y8X7W6') }, { entries: [entry('e1', { references: mp('TLA1B2C3D4') })] });
    expect(r).toMatchObject({ level: 'possible' });
    expect(codes(r)).toContain('reference_nearly');
  });

  it('answers 5,000 lines against 5,000 invoices and 5,000 entries within the budget', () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => line({ id: `l${i}`, amount: 100_000 + i * 37, description: i % 2 ? `INV-2026-${String(i).padStart(4, '0')}` : 'EFT CREDIT' }));
    const started = cpuMs();
    const r = suggestForAll(lines, { accounts, invoices: big, entries });
    expect(cpuMs() - started).toBeLessThan(BUDGET_MS);
    expect(r).toHaveLength(5_000);
    expect(r[1]!.notes).not.toContain('candidates_cut');
    // Right, not only quick: every line is offered its own invoice, and first when it names it.
    r.forEach((x, i) => {
      const at = x.suggestions.findIndex((s) => s.key === `invoice:i${String(i).padStart(4, '0')}`);
      if (i % 2 ? at !== 0 || x.level !== 'likely' : at < 0) throw new Error(`line ${i}: ${x.level} ${x.suggestions[0]?.key}`);
    });
  }, 120_000);

  it('does not trust a number standing at the cut', () => {
    const text = `${'X'.repeat(986)} INV-2026-00411`; // cut after INV-2026-0041
    expect(text.slice(0, 1_000).endsWith('INV-2026-0041')).toBe(true);
    const r = run({ description: text }, { invoices: [inv('0041')] });
    expect(r.notes).toContain('text_cut');
    expect(codes(r)).not.toContain('number_in_text');
  });

  it('holds everything at Possible once there are more candidates than it compares', () => {
    const more = [...entries, entry('zz', { date: '2026-12-31' })];
    const r = run({ amount: 5_001, references: bk('FT26344X1') }, { entries: more });
    expect(r).toMatchObject({ level: 'possible', notes: ['candidates_cut'] });
    expect(codes(r)).toContain('too_many_to_compare');
  });

  // Review L3: a statement is about recent money. Dropping the newest offered invoices for money already booked.
  it('keeps the newest when there are too many, and lets the oldest go', () => {
    const c = { entries: [...entries.map((e) => ({ ...e, date: '2026-11-01' })), entry('new')], invoices: [inv('0041')] };
    expect(run({}, c)).toMatchObject({ level: 'possible', suggestions: [{ key: 'entry:new' }, { key: 'invoice:i0041' }], notes: ['candidates_cut'] });
    expect(run({ amount: 5_000, date: '2026-11-01' }, c).level).toBe('none');
  });

  it('shows ten suggestions at most, and says there were more', () => {
    const r = run({}, { invoices: Array.from({ length: 14 }, (_, i) => inv(`00${10 + i}`)) });
    expect(r.suggestions).toHaveLength(10);
    expect(r.notes).toContain('more_suggestions');
  });
});
