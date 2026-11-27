import type { CompanyDetails, InvoiceDetail, Look } from './api';

/** An issued document prints with the company details it was issued with, not today's. */
export function issuedAs(inv: { issuer: InvoiceDetail['issuer'] }, company: CompanyDetails, look: Look): { company: CompanyDetails; look: Look } {
  if (!inv.issuer) return { company, look };
  const { documentFooter, ...details } = inv.issuer;
  return { company: { ...company, ...details }, look: { ...look, documentFooter: documentFooter ?? look.documentFooter } };
}
