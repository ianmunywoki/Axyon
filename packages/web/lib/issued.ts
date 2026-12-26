import type { CompanyDetails, InvoiceDetail, Look } from './api';

/** An issued document prints with the company details it was issued with, not today's. */
export function issuedAs(inv: { issuer: InvoiceDetail['issuer'] }, company: CompanyDetails, look: Look): { company: CompanyDetails; look: Look } {
  if (!inv.issuer) return { company, look };
  const { documentFooter, ...details } = inv.issuer;
  return { // A document from before the company's answer was kept on it stays as it was issued.
    company: { ...company, ...details, vatRegistered: details.vatRegistered ?? true }, look: { ...look, documentFooter: documentFooter ?? look.documentFooter } };
}
