import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InvoiceDocument, type DocData, type DocKind } from '@/components/InvoiceDocument';
import type { CompanyDetails, Look } from '@/lib/api';
import { issuedAs } from '@/lib/issued';
import { vatOptions } from '@/lib/labels';

// What a client reads from a company that isn't registered for VAT: nothing about VAT, and no word for its
// sales that the accountant hasn't confirmed (docs/DECISIONS.md, 25 Dec 2026).
const look = { primaryColor: '#0A0A0C', documentFooter: null, documentStyle: 'axyon' } as unknown as Look;
const company = (vatRegistered: boolean) => ({ legalName: 'Jaribio Ltd', tradingName: null, kraPin: 'P051400012B', vatRegistered, address: null, phone: null, email: null, website: null, paymentInstructions: null }) as unknown as CompanyDetails;
const doc = (kind: DocKind, vat: 'exempt' | 'standard' | 'zero'): DocData => ({
  kind, number: 'X-1', issueDate: '2026-12-10', dueDate: '2026-12-31', termsDays: 21, poNumber: null, client: null, notes: null, reason: 'Part of it',
  lines: [{ description: 'Work', quantity: 1, rate: 100_000, net: 100_000, vat }], net: 100_000, vat: vat === 'standard' ? 16_000 : 0, gross: vat === 'standard' ? 116_000 : 100_000,
});
const words = (c: CompanyDetails, d: DocData) =>
  renderToStaticMarkup(createElement(InvoiceDocument, { companyId: 'c', company: c, look, logoUrl: null, letterhead: null, doc: d, scale: 1 })).replace(/<[^>]+>/g, ' ');

describe('the paper of a company that isn’t registered for VAT', () => {
  it('says nothing of VAT on an invoice, a quote or a credit note', () => {
    for (const kind of ['invoice', 'quote', 'credit_note'] as const) for (const vat of ['exempt', 'zero'] as const) {
      const said = words(company(false), doc(kind, vat));
      expect(said).toContain('1,000.00');
      expect(said, `${kind} ${vat}`).not.toMatch(/VAT|exempt|zero|0%/i);
    }
  });

  it('shows the VAT of a document that did charge it, and a registered company’s as before', () => {
    for (const registered of [true, false]) expect(words(company(registered), doc('credit_note', 'standard'))).toMatch(/VAT[\s\S]*16%[\s\S]*160\.00/);
    expect(words(company(true), doc('invoice', 'exempt'))).toMatch(/Exempt/);
  });

  it('prints as it was issued, whatever the company says today', () => {
    // The answer is on the document; one from before it was kept there stays as it was.
    expect(issuedAs({ issuer: { vatRegistered: false } }, company(true), look).company.vatRegistered).toBe(false);
    expect(issuedAs({ issuer: { legalName: 'Old Ltd' } }, company(false), look).company.vatRegistered).toBe(true);
  });

  it('is offered no VAT on its forms, by a plain name, and a code a thing already has is kept in sight', () => {
    expect(vatOptions(false).map((o) => o.label)).toEqual(['Zero-rated', 'No VAT']);
    expect(vatOptions(false, 'standard').map((o) => o.value)).toEqual(['standard', 'zero', 'exempt']);
    expect(vatOptions(true)).toHaveLength(4);
  });
});
