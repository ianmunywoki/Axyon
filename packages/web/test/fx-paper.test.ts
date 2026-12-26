import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InvoiceDocument, type DocData } from '../components/InvoiceDocument';
import { rateOn, type RateRow } from '../lib/currencies';
import { comesTo, onPaper, own, rateWords, taxLine } from '../lib/dollars';

// Part FX-2 on the client's paper: dollars throughout, shillings on the tax line alone, and never the paybill.

const doc = { net: 12_900_000, vat: 2_064_000, gross: 14_964_000, lines: [{ description: 'Advice', quantity: 2, net: 12_900_000, vat: 'standard' as const, fx: { rate: 50_000, net: 100_000, vat: 16_000 } }] };
const dollars = { currency: 'USD' as const, foreign: { net: 100_000, vat: 16_000, gross: 116_000, rate: '129.000000', rateDate: '2026-12-03', rateSource: 'entered' as const } };
const plain = (s: string) => s.replace(/\u00a0|&nbsp;/g, ' ');
function paper(over: Partial<DocData>, company: object = { vatRegistered: true, paymentInstructions: 'Equity USD 0123' }) {
  const data = { kind: 'invoice', number: 'INV-1', issueDate: '2026-12-03', dueDate: '2026-12-31', termsDays: 28, poNumber: null, client: null, notes: null, ...over } as DocData;
  return plain(renderToStaticMarkup(createElement(InvoiceDocument, { companyId: '', company: { legalName: 'A Ltd', ...company } as never, look: { primaryColor: '#000' } as never, logoUrl: null, letterhead: null, doc: data })).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
}

describe('a dollar invoice on paper', () => {
  it('is in dollars, with one line of shillings for tax', () => {
    const text = paper(onPaper({ ...doc, ...dollars }));
    expect(text).toContain('Total USD 1,160.00');
    expect(text).toContain('500.00');
    expect(text).toContain('Amounts are in US dollars (USD). For tax in Kenya: before VAT KES 129,000.00, VAT KES 20,640.00, total KES 149,640.00, at KES 129.0000 to the dollar, the rate for 3 Dec 2026.');
    expect(text.split('For tax in Kenya')[0]).not.toContain('KES');
    expect(text).toContain('Equity USD 0123');
  });
  it('names the Central Bank only where a person read the rate there, and VAT only for a company registered for it', () => {
    const t = { ...doc, rate: '129.4567', day: '2026-12-04', centralBank: true };
    expect(plain(taxLine(t, true))).toContain('at KES 129.4567 to the dollar, the Central Bank of Kenya rate for 4 Dec 2026.');
    expect(plain(taxLine({ ...t, centralBank: false }, false))).toBe('For tax in Kenya: total KES 149,640.00, at KES 129.4567 to the dollar, the rate for 4 Dec 2026.');
  });
  it('says nothing on how to pay when there is no dollar text', () => {
    expect(paper(onPaper({ ...doc, ...dollars }), { vatRegistered: true, paymentInstructions: null })).not.toContain('How to pay');
  });
  it('a credit note has the same line; a quote has none and says when the shillings come', () => {
    expect(paper({ kind: 'credit_note', ...onPaper({ ...doc, ...dollars }) })).toMatch(/Total credited USD 1,160\.00.*For tax in Kenya/);
    const quote = paper({ kind: 'quote', ...onPaper({ ...doc, currency: 'USD', foreign: { net: 100_000, vat: 16_000, gross: 116_000 } }) });
    expect(quote).toContain('Prices are in US dollars (USD) and include VAT where shown. The shilling amount for tax is worked out on the day of the invoice.');
    expect(quote).not.toContain('KES');
  });
  it('a paper in shillings says no more than it did', () => {
    const { fx: _, ...line } = doc.lines[0]!;
    const text = paper(onPaper({ ...doc, lines: [{ ...line, rate: 6_450_000 }] }), { vatRegistered: true, paymentInstructions: 'Paybill 522522' });
    expect(text).toContain('Total KES 149,640.00');
    expect(text).not.toMatch(/USD|dollar|For tax/);
  });
});

describe('on the pages', () => {
  it('an amount is its document’s own, and a rate has at least four decimals', () => {
    expect([own(14_964_000, 116_000), own(14_964_000, undefined), comesTo({ gross: null, foreign: { gross: 100 } }), comesTo({ gross: 100 })].map(plain)).toEqual(['USD 1,160.00', 'KES 149,640.00', 'USD 1.00', 'KES 1.00']);
    expect(['129', '129.000000', '129.5', '129.123456'].map(rateWords)).toEqual(['129.0000', '129.0000', '129.5000', '129.123456']);
  });
  it('the rate in force: the day’s current one, or the last from up to five days before', () => {
    const r = (date: string, rate: string, current = true) => ({ id: rate, date, rate, current, version: 1, source: 'cbk', note: null, by: '', at: '' }) as RateRow;
    const rates = [r('2026-12-04', '130'), r('2026-12-04', '131', false), r('2026-12-01', '129')];
    expect(rateOn(rates, '2026-12-06')?.rate).toBe('130');
    expect(rateOn(rates, '2026-12-03')?.rate).toBe('129');
    expect(rateOn(rates, '2026-12-10')).toBeNull();
    expect(rateOn(rates, '2026-11-30')).toBeNull();
  });
});
