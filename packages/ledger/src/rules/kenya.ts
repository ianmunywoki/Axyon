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
  dueDay: { vat: number; paye: number; helb: number; turnoverTax: number };
  /**
   * Working days after the payment it was deducted from, for withholding income tax kept back
   * from a supplier (KRA's rule since the Finance Act 2023, not the 20th of the next month).
   */
  withholdingIncomeTaxDueWorkingDays: number;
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
  dueDay: { vat: 20, paye: 9, helb: 15, turnoverTax: 20 },
  withholdingIncomeTaxDueWorkingDays: 5,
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
      'Confirm withholding income tax remittance within 5 working days of the payment (KRA since the Finance Act 2023), and which public holidays move the date.',
      'Confirm turnover tax rate before the Finance Act 2026.',
    ],
    sources: [
      'https://kra.go.ke/component/kra_faq/faqcategory/39',
      'https://www.kra.go.ke/helping-tax-payers/faqs/everything-about-withholding-tax',
      'https://taxsummaries.pwc.com/kenya/corporate',
    ],
  },
  {
    id: 'KE-2026.07',
    effectiveFrom: '2026-07-01',
    status: 'draft-unreviewed',
    ...BASE,
    turnoverTax: { rate: 300, minTurnoverMinor: 1_000_000_00, maxTurnoverMinor: 25_000_000_00 },
    openQuestions: [
      'Confirm withholding income tax remittance within 5 working days of the payment (KRA since the Finance Act 2023), and which public holidays move the date.',
      'Finance Act 2026: do payers withhold on card interchange and merchant service fees (e.g. Paystack)?',
      'Confirm capital allowance classes and rates for 2026.',
    ],
    sources: [
      'https://www.kra.go.ke/helping-tax-payers/faqs/more-about-withholding-tax',
      'https://www.kra.go.ke/helping-tax-payers/faqs/everything-about-withholding-tax',
      'https://www.kra.go.ke/images/publications/Overview-of-Withholding-VAT-December-2024.pdf',
      'https://taxsummaries.pwc.com/kenya/corporate',
      'https://www.ensafrica.com/uploads/newsarticles/0_finance%20act%202026%20-%20tax%20alert%20on%20notable%20changes.pdf',
    ],
  },
];

/**
 * The date `days` working days after `date` (both YYYY-MM-DD), skipping Saturdays and Sundays.
 * Kenyan public holidays are not skipped yet (Axyon has no list of them), so the date given is
 * never later than the true one: at worst a day or two early.
 */
export function addWorkingDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(t)) throw new LedgerError('INVALID_DATE', `Not a date: ${date}`);
  const d = new Date(t);
  for (let left = days; left > 0; ) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d.toISOString().slice(0, 10);
}

/**
 * When withholding income tax kept back from a supplier is due to KRA: a set number of working
 * days after the payment it was deducted from (five, under the draft rule packs). A payment from
 * before the first rule pack uses the first pack's rule.
 */
export function withholdingTaxDueDate(paymentDate: string, packs: readonly RulePack[] = KENYA_RULE_PACKS): string {
  const pack = packs.find((p) => p.effectiveFrom <= paymentDate && (!p.effectiveTo || paymentDate <= p.effectiveTo))
    ?? [...packs].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0];
  if (!pack) throw new LedgerError('NO_RULE_PACK', `No Kenyan rule pack covers ${paymentDate}`);
  return addWorkingDays(paymentDate, pack.withholdingIncomeTaxDueWorkingDays);
}

/** The rule pack in force on a date. */
export function rulesFor(date: string, packs: readonly RulePack[] = KENYA_RULE_PACKS): RulePack {
  const pack = packs.find((p) => p.effectiveFrom <= date && (!p.effectiveTo || date <= p.effectiveTo));
  if (!pack) throw new LedgerError('NO_RULE_PACK', `No Kenyan rule pack covers ${date}`);
  return pack;
}

export type VatCode = 'standard' | 'reduced' | 'zero' | 'exempt';

/**
 * The VAT a new line starts with. Only a company registered for VAT charges it, so any other starts at
 * the code that adds none. Every form and service that needs a first choice asks here.
 */
export const startingVat = (vatRegistered: boolean): VatCode => (vatRegistered ? 'standard' : 'exempt');

/** Whether a line with this code adds VAT to what a client pays. */
export const chargesVat = (code: VatCode): boolean => code === 'standard' || code === 'reduced';

export function vatRate(pack: RulePack, code: VatCode): number {
  return code === 'exempt' ? 0 : pack.vat[code];
}
