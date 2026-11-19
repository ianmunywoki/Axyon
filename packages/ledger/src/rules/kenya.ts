import { LedgerError } from '../errors.js';

/**
 * Kenyan tax rules as data, never as code. Each pack has an effective date range so past periods
 * keep the rules that applied at the time. New packs are drafted by the statutory watch job and
 * published only after a finance reviewer approves them.
 *
 * Rates are in basis points (1600 = 16%).
 */
export interface RulePack {
  id: string;
  effectiveFrom: string;
  effectiveTo?: string;
  status: 'approved' | 'draft-unreviewed';
  reviewedBy?: string;
  vat: { standard: number; reduced: number; zero: number };
  withholdingIncomeTax: {
    professionalResident: number;
    professionalNonResident: number;
    managementResident: number;
    trainingResident: number;
    /** Monthly aggregate below which local professional fees are not subject to WHT (KRA exemption). */
    monthlyExemptBelowMinor: number;
  };
  withholdingVat: number;
  corporationTax: number;
  turnoverTax: { rate: number; minTurnoverMinor: number; maxTurnoverMinor: number };
  /** Day of the following month a payment or return is due. */
  dueDay: { vat: number; withholdingIncomeTax: number; paye: number; helb: number; turnoverTax: number };
  /** Working days after deduction, for appointed withholding VAT agents. */
  withholdingVatDueWorkingDays: number;
  /** Open questions an accountant must confirm before the pack is approved. */
  openQuestions: string[];
  sources: string[];
}

const BASE = {
  vat: { standard: 1600, reduced: 800, zero: 0 },
  withholdingIncomeTax: {
    professionalResident: 500,
    professionalNonResident: 2000,
    managementResident: 500,
    trainingResident: 500,
    monthlyExemptBelowMinor: 24_000_00,
  },
  withholdingVat: 200,
  corporationTax: 3000,
  dueDay: { vat: 20, withholdingIncomeTax: 20, paye: 9, helb: 15, turnoverTax: 20 },
  withholdingVatDueWorkingDays: 5,
};

export const KENYA_RULE_PACKS: readonly RulePack[] = [
  {
    id: 'KE-2026.01',
    effectiveFrom: '2026-01-01',
    effectiveTo: '2026-06-30',
    status: 'draft-unreviewed',
    ...BASE,
    turnoverTax: { rate: 100, minTurnoverMinor: 1_000_000_00, maxTurnoverMinor: 25_000_000_00 },
    openQuestions: [
      'Confirm withholding income tax remittance: 20th of the following month or within 5 working days.',
      'Confirm turnover tax rate before the Finance Act 2026.',
    ],
    sources: ['https://kra.go.ke/component/kra_faq/faqcategory/39', 'https://taxsummaries.pwc.com/kenya/corporate'],
  },
  {
    id: 'KE-2026.07',
    effectiveFrom: '2026-07-01',
    status: 'draft-unreviewed',
    ...BASE,
    turnoverTax: { rate: 300, minTurnoverMinor: 1_000_000_00, maxTurnoverMinor: 25_000_000_00 },
    openQuestions: [
      'Confirm withholding income tax remittance: 20th of the following month or within 5 working days.',
      'Finance Act 2026: do payers withhold on card interchange and merchant service fees (e.g. Paystack)?',
      'Confirm capital allowance classes and rates for 2026.',
    ],
    sources: [
      'https://www.kra.go.ke/helping-tax-payers/faqs/more-about-withholding-tax',
      'https://www.kra.go.ke/images/publications/Overview-of-Withholding-VAT-December-2024.pdf',
      'https://taxsummaries.pwc.com/kenya/corporate',
      'https://www.ensafrica.com/uploads/newsarticles/0_finance%20act%202026%20-%20tax%20alert%20on%20notable%20changes.pdf',
    ],
  },
];

/** The rule pack in force on a date. */
export function rulesFor(date: string, packs: readonly RulePack[] = KENYA_RULE_PACKS): RulePack {
  const pack = packs.find((p) => p.effectiveFrom <= date && (!p.effectiveTo || date <= p.effectiveTo));
  if (!pack) throw new LedgerError('NO_RULE_PACK', `No Kenyan rule pack covers ${date}`);
  return pack;
}

export type VatCode = 'standard' | 'reduced' | 'zero' | 'exempt';

export function vatRate(pack: RulePack, code: VatCode): number {
  return code === 'exempt' ? 0 : pack.vat[code];
}
