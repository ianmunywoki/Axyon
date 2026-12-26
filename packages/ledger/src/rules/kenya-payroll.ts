import { ACCOUNTS } from '../chart/kenya-services.js';
import { LedgerError } from '../errors.js';
import { KENYA_HOLIDAY_YEARS, isKenyanWorkingDay, nthKenyanWorkingDay } from './kenya-holidays.js';
import { applyRate, assertMinor, type Minor } from '../money.js';
import type { EntryInput, LineInput } from '../types.js';

/**
 * Kenyan payroll rules as data, in the style of the tax rule packs in kenya.ts: each pack has an
 * effective date range, so a pay run for a past month keeps the rules of that month.
 *
 * STATUS: every pack here is `draft-unreviewed`. The figures were read from the sources listed in
 * each pack by the build agent (10 Dec 2026, and again on 17 Dec 2026 from official sources, as
 * Ian directed: Axyon's payroll follows official sources until a CPA reviews it). No
 * ICPAK-registered accountant has reviewed them. Until one has, Axyon shows "draft, not yet
 * reviewed by an accountant" wherever these figures are used.
 *
 * Rates are in basis points (275 = 2.75%). Money is in cents.
 */
export interface PayrollRuleSource {
  topic: string;
  /** The document's title, as its publisher gives it. */
  title?: string;
  url: string;
  /** The date the build agent read the page. */
  checked: string;
  note: string;
}

/** When an amount is due in the month after the one paid: a calendar day, or the nth working day. */
export type DueRule = { day: number } | { workingDay: number };

export interface PayrollRulePack {
  id: string;
  /** Earlier ids of this pack: the same law, before Axyon's handling of it was corrected. */
  replaces?: string[];
  effectiveFrom: string;
  /** A pack with an end date is not used after it: a pay run for a later month is refused until a new pack exists. */
  effectiveTo?: string;
  status: 'approved' | 'draft-unreviewed';
  reviewedBy?: string;
  paye: {
    /** Monthly bands, lowest first. `widthMinor` null is the last band (no upper limit). */
    bands: { widthMinor: Minor | null; rate: number }[];
    /** For residents in their main (primary) employment only. */
    personalReliefMinor: Minor;
    /** Insurance relief, residents only: a share of premiums paid, up to a monthly cap. */
    insuranceReliefRate: number;
    insuranceReliefCapMinor: Minor;
    /** NSSF plus other registered pension contributions are deducted before tax up to this much a month. */
    pensionDeductionCapMinor: Minor;
    /** Contributions to a post-retirement medical fund are deducted before tax up to this much a month. */
    postRetirementMedicalCapMinor: Minor;
    /** Interest on a mortgage for the home the employee lives in is deducted before tax up to this much a month. */
    mortgageInterestCapMinor: Minor;
    /** With a valid exemption certificate, this much of a month's taxable pay is not taxed. */
    disabilityExemptionMinor: Minor;
    /**
     * Secondary employment (a second job): one rate on all taxable pay, and no personal relief.
     * PER KRA P10 TEMPLATE, ACCOUNTANT TO CONFIRM: the rate is what KRA's own P10 return workbook
     * applies to a "Secondary Employee" (macro getTotalTaxPayble, from July 2023), not a figure read
     * from the Income Tax Act.
     */
    secondaryEmploymentRate: number;
  };
  shif: { rate: number; minimumMinor: Minor; deductibleBeforePaye: boolean };
  housingLevy: {
    employeeRate: number;
    employerRate: number;
    deductibleBeforePaye: boolean;
    /** The return's total (every employee, both sides) is paid in whole shillings, rounded up. Each person's amount keeps its cents. */
    returnTotalRounding: 'up_to_shilling';
  };
  nssf: {
    rate: number;
    lowerEarningsLimitMinor: Minor;
    upperEarningsLimitMinor: Minor;
    deductibleBeforePaye: boolean;
    /** An employer may pay Tier II to a scheme the Retirement Benefits Authority approved, instead of to NSSF. Tier I always goes to NSSF. */
    tier2MayBeContractedOut: boolean;
  };
  /** Industrial training levy, paid by the employer for each employee each month. */
  nita: { perEmployeeMinor: Minor };
  /** When each amount is due, in the month after the one paid. */
  due: { paye: DueRule; shif: DueRule; nssf: DueRule; housingLevy: DueRule; nita: DueRule };
  openQuestions: string[];
  sources: PayrollRuleSource[];
}

const CHECKED = '2026-12-17';

/**
 * PAYE as in force for December 2026.
 * Source: KRA "Pay As You Earn (PAYE)" brochure 2026/27 (https://www.kra.go.ke/images/publications/PAYE-Brochure-2026.pdf):
 * monthly bands 10% on the first 24,000, 25% on the next 8,333, 30% on the next 467,667, 32.5% on the next
 * 300,000, 35% above 800,000 (Finance Act 2023, from 1 July 2023); personal relief 2,400 a month; insurance
 * relief 15% of premiums up to 5,000 a month; pension contributions deductible up to 30,000 a month.
 * The Finance Act 2026 left the bands and the relief unchanged.
 *
 * Added on 17 Dec 2026, each from an official source (see SOURCES):
 *  - Personal relief is for resident primary employees only (KRA, Step by Step Guide for the Simplified PAYE
 *    Return, step 14: "personal relief of Kshs. 2,400 for the resident primary employees").
 *  - Post-retirement medical fund: "an allowable benefit of up to Kshs. 15,000 per month" (same guide, step 11).
 *  - Mortgage interest on an owner-occupied house: "up to a maximum of Kshs. 30,000" a month (same guide, step 12).
 *  - Disability: the first KES 150,000 a month (1.8 million a year) is exempt for a holder of an exemption
 *    certificate (KRA public notice of 11 Mar 2024; KRA's P10 workbook, sheet C, takes 150,000 off after the
 *    other deductions: "Taxable Pay (Q) = (I - O - P)").
 *  - Secondary employment: 35% of taxable pay with no personal relief, PER KRA P10 TEMPLATE, ACCOUNTANT TO
 *    CONFIRM (KRA's P10 workbook v26.0.9, macro getTotalTaxPayble: "Secondary Employee ... rtnYear = 2023 And
 *    mCode >= 7 Or rtnYear > 2023 ... TotalTaxableIncome * 35 / 100").
 * WATCH: the Treasury's PAYE relief bill (0% band to KES 32,333, relief scrapped) is NOT law on 17 Dec 2026:
 * no such bill is on Parliament's bills page and the House sits again on 26 Jan 2027. A new pack is needed if it passes.
 */
const PAYE_2023_07 = {
  bands: [
    { widthMinor: 24_000_00, rate: 1000 },
    { widthMinor: 8_333_00, rate: 2500 },
    { widthMinor: 467_667_00, rate: 3000 },
    { widthMinor: 300_000_00, rate: 3250 },
    { widthMinor: null, rate: 3500 },
  ],
  personalReliefMinor: 2_400_00,
  insuranceReliefRate: 1500,
  insuranceReliefCapMinor: 5_000_00,
  pensionDeductionCapMinor: 30_000_00,
  postRetirementMedicalCapMinor: 15_000_00,
  mortgageInterestCapMinor: 30_000_00,
  disabilityExemptionMinor: 150_000_00,
  secondaryEmploymentRate: 3500,
};

const COMMON = {
  status: 'draft-unreviewed' as const,
  paye: PAYE_2023_07,
  /**
   * SHIF: 2.75% of gross pay, at least KES 300 a month, no upper limit, due by the 9th of the following month
   * (Social Health Insurance Act 2023; Social Health Insurance Regulations 2024, regs. 17 and 22; SHA "Premium Rates").
   * Deducted before PAYE since the Tax Laws (Amendment) Act 2024, in force 27 Dec 2024 (KRA public notice
   * "Amendments to PAYE computation pursuant to the Tax Laws (Amendment) Act, 2024").
   */
  shif: { rate: 275, minimumMinor: 300_00, deductibleBeforePaye: true },
  /**
   * Affordable Housing Levy: 1.5% of gross pay from the employee and the same again from the employer
   * (Affordable Housing Act 2024). The employee's part is deducted before PAYE since 27 Dec 2024 (same KRA
   * public notice); the old Affordable Housing Relief was repealed then.
   * Due "not later than nine working days after the end of the month" (KRA public notice of 21 Mar 2024,
   * "Collection of Affordable Housing Levy"; KRA's PAYE brochure says the 9th). Axyon shows the ninth working
   * day, counting weekends and the public holidays in kenya-holidays.ts.
   * The return's total is rounded UP to whole shillings (KRA's P10 workbook, sheet M: "Sum of Total
   * Contribution" = ROUNDUP(SUM(...), 0)); each employee's amount keeps its cents (sheet M: gross × 1.5%).
   */
  housingLevy: { employeeRate: 150, employerRate: 150, deductibleBeforePaye: true, returnTotalRounding: 'up_to_shilling' as const },
  /**
   * NITA industrial training levy: KES 50 for each employee each month, paid by the employer (Industrial
   * Training Levy Order 2007, LN 113). Paid through iTax with the PAYE return and due by the 9th since the
   * Statute Law (Miscellaneous Amendments) Act 2024 (KRA notice of 30 Apr 2024).
   */
  nita: { perEmployeeMinor: 50_00 },
  due: { paye: { day: 9 }, shif: { day: 9 }, nssf: { day: 9 }, housingLevy: { workingDay: 9 }, nita: { day: 9 } },
};

const SOURCES: PayrollRuleSource[] = [
  { topic: 'PAYE bands, personal relief, insurance relief, pension limit, due date', title: 'KRA, Pay As You Earn (PAYE) brochure 2026/27', url: 'https://www.kra.go.ke/images/publications/PAYE-Brochure-2026.pdf', checked: CHECKED, note: 'KRA. Bands from the Finance Act 2023; PAYE and the return due by the 9th. Read on 10 Dec and again for the research of 17 Dec 2026.' },
  { topic: 'SHIF and the housing levy deducted before PAYE; pension limit 30,000; post-retirement medical fund 15,000; mortgage interest 30,000', title: 'KRA public notice, 19 Dec 2024, Amendments to PAYE Computation Pursuant to the Tax Laws (Amendment) Act, 2024', url: 'https://www.kra.go.ke/news-center/public-notices/2157-amendments-to-paye-computation-pursuant-to-the-tax-laws-amendment-act%2C-2024', checked: CHECKED, note: 'In force 27 Dec 2024, applied from the December 2024 payroll.' },
  { topic: 'Residents only for personal relief; post-retirement medical fund up to 15,000 a month; mortgage interest up to 30,000; pension limit 30,000 for NSSF and other schemes together; the fields of the P10’s employee sheet', title: 'KRA, Step by Step Guide for the Simplified PAYE Return', url: 'https://www.kra.go.ke/images/publications/STEP-BY-STEP-GUIDE-FOR-THE-SIMPLIFIED-PAYE-RETURN.pdf', checked: CHECKED, note: 'Read in full on 17 Dec 2026 (7 pages). Step 14: personal relief "for the resident primary employees". Steps 11 and 12 give the two limits. It does not say whether the mortgage limit is a month’s or a year’s; the notice of 19 Dec 2024 and the research of 17 Dec read it as a month’s.' },
  { topic: 'Employers must apply the reliefs, deductions and exemptions an employee declares with documents', title: 'KRA public notice, 6 Oct 2025, Guidance on Employer Obligations in Applying Income Tax Deductions, Reliefs and Exemptions', url: 'https://www.kra.go.ke/news-center/public-notices/2307-guidance-on-employer-obligations-in-applying-income-tax-deductions,-reliefs-and-exemptions', checked: CHECKED, note: 'From the Finance Act 2025. Read for the research of 17 Dec 2026, not again by the builder.' },
  { topic: 'Disability exemption: the first KES 150,000 a month', title: 'KRA public notice, 11 Mar 2024, Income Tax Exemption for Persons with Disability', url: 'https://www.kra.go.ke/news-center/public-notices/2095-income-tax-exemption-for-persons-with-disability', checked: CHECKED, note: 'Read on 17 Dec 2026: exemption on the first KES 1,800,000 a year (150,000 a month) for a holder of an exemption certificate; employers "should effect the tax exemption in the payroll" and check the certificate on iTax. It does not say how long a certificate lasts.' },
  { topic: 'Secondary employment at 35% with no personal relief; the disability exemption taken off after the other deductions; the housing levy total rounded up', title: 'KRA, P10 return template (Excel workbook) v26.0.9', url: 'https://www.kra.go.ke/images/publications/P10_Return_XLSM-26.0.9-Updated.xlsm', checked: CHECKED, note: 'Read on 17 Dec 2026: macro getTotalTaxPayble (secondary employee, 35% from July 2023); sheet C_Disabled_Employees_Dtls (exemption 150,000; taxable pay = gross − benefits − exemption); sheet M_Affordable Housing Levy_Dtls (total = ROUNDUP(sum, 0)). This workbook is KRA’s return tool, not the law, and its employee sheet is the older layout: the newer simplified workbook was not found.' },
  { topic: 'Finance Act 2026: PAYE bands unchanged', title: 'Finance Act 2026 (No. 19 of 2026)', url: 'https://www.kra.go.ke/images/publications/Finance-Act-2026.pdf', checked: CHECKED, note: 'Assented 23 Jun 2026. Read for the research of 17 Dec 2026. PwC Kenya’s tax alert on the Act (read 10 Dec) says the same.' },
  { topic: 'SHIF rate, minimum and due date', title: 'Social Health Authority, Premium Rates; Social Health Insurance Regulations 2024 (LN 49 of 2024), regs. 17 and 22', url: 'https://www.sha.go.ke/premium-rates/', checked: CHECKED, note: '2.75% of gross salary or wage, at least KES 300 a month, no upper limit, by the ninth day. What "gross" includes is not defined. Read for the research of 17 Dec 2026.' },
  { topic: 'NSSF year 4 limits', title: 'NSSF, Notice to Employers: Year 4 (2026) NSSF Contribution Rates', url: 'https://gaa.go.ke/sites/default/files/2026-02/Notice%20To%20Employers%20%E2%80%94%20Year%204%20%282026%29%20NSSF%20Contribution%20Rates%20.pdf', checked: CHECKED, note: 'From 1 Feb 2026 to 31 Jan 2027: lower limit 9,000, upper limit 108,000, 6% each side. Read for the research of 17 Dec 2026; KPMG and PwC Kenya’s notes agree.' },
  { topic: 'NSSF: Tier II may be contracted out to an approved scheme; Tier I always goes to NSSF', title: 'National Social Security Fund Act, No. 45 of 2013, ss. 20 and 21 (Parliament library copy)', url: 'https://libraryir.parliament.go.ke/bitstreams/c70c94c5-b293-4ec6-b453-2e9625359264/download', checked: CHECKED, note: 'Read for the research of 17 Dec 2026, not again by the builder. When the contracted-out Tier II is due to the scheme is the scheme’s rule: not read.' },
  { topic: 'Housing levy: collected by KRA, due by the ninth working day after the month', title: 'KRA public notice, 21 Mar 2024, Collection of Affordable Housing Levy', url: 'https://www.kra.go.ke/news-center/public-notices/2099-collection-of-the-affordable-housing-levy-by-kenya-revenue-authority', checked: CHECKED, note: 'Read for the research of 17 Dec 2026. The Affordable Housing Act 2024 itself (Kenya Law) could not be opened. KRA’s PAYE brochure says the 9th; paying by the 9th meets both.' },
  { topic: 'NITA levy and its due date', title: 'KRA, NITA Levy Compliance by Employers, 30 Apr 2024', url: 'https://www.kra.go.ke/images/publications/External-Notice-on-PAYE-Return-Errors-and-NITA-Levy---30-04-2024.pdf', checked: CHECKED, note: 'Paid with the PAYE return for every employee on it, due by the 9th. KES 50 from the Industrial Training Levy Order 2007 (NITA, Levy Inspectorate).' },
  { topic: 'Public holidays, for the ninth working day', title: 'Public Holidays Act (Cap. 110) and the 2026 gazette notices', url: 'https://new.kenyalaw.org/akn/ke/act/1912/21/eng@2024-04-26', checked: CHECKED, note: 'See kenya-holidays.ts for the list, each day’s basis and what could not be read.' },
  { topic: 'Proposed change to PAYE relief (not law)', title: 'Parliament of Kenya, National Assembly, Bills', url: 'http://www.parliament.go.ke/the-national-assembly/house-business/bills', checked: CHECKED, note: 'No PAYE relief bill listed (copy of 16 Dec 2026). Business Daily, 4 Nov 2026 (read 10 Dec): the Treasury is moving to replace the 2,400 relief with new bands. Watch.' },
];

const OPEN_QUESTIONS = [
  'An ICPAK-registered accountant to review every figure in this pack before it is marked approved.',
  'Secondary employment: confirm the flat 35% with no personal relief (from KRA’s P10 workbook, not read in the Income Tax Act), and whether insurance relief may still be given.',
  'Non-residents and second jobs: KRA’s older P10 workbook allows the pension deduction only to resident primary employees. Confirm whether NSSF and pension contributions still come off before tax for the others.',
  'Pension limit: PwC lists a limit of 30% of pensionable income beside the KES 30,000; KRA’s guide gives only KES 30,000. Confirm Income Tax Act s.22A.',
  'Mortgage interest: confirm KES 30,000 is a month’s limit (360,000 a year).',
  'Disability exemption: confirm it is taken off after the other deductions, as KRA’s workbook does, and that a certificate that runs out during a month no longer counts for that month.',
  'PAYE: confirm that no law replacing the KES 2,400 personal relief with new bands is in force for the month being paid.',
  'NSSF: the Act’s "wages" leaves out fluctuating emoluments; Axyon uses all gross cash pay, overtime and bonus included. Confirm the base, and the limits from February 2027 (year 5).',
  'Contracted-out Tier II: confirm when it is due to the approved scheme, and what NSSF’s return should show for it.',
  'Rounding: the housing levy’s return total is rounded up to the shilling. Confirm whether SHA, NSSF or the PAYE figures on iTax expect whole shillings too.',
  'Due dates: 9 January 2027 is a Saturday. Confirm whether a due date on a weekend or holiday moves.',
  'SHIF and the housing levy: what "gross" includes is not defined (non-cash benefits?).',
  'Not handled yet: non-cash benefits, meals and per diem; gratuity exemptions; HELB/TEFA due dates; minimum wage checks.',
];

export const KENYA_PAYROLL_RULE_PACKS: readonly PayrollRulePack[] = [
  {
    /**
     * NSSF year 4 under the NSSF Act 2013 phase-in, from 1 Feb 2026: 6% from the employee and 6% from the
     * employer; Tier I on pay up to the lower earnings limit of KES 9,000 (at most 540 each), Tier II on pay
     * between that and the upper earnings limit of KES 108,000 (at most 5,940 each); 6,480 each at most.
     * Source: NSSF, "Notice to Employers: Year 4 (2026) NSSF Contribution Rates". NSSF contributions are a pension
     * deduction before PAYE (within the 30,000 limit). Year 5 starts in February 2027, so this pack ends in January.
     *
     * 2026.03 (17 Dec 2026) replaces 2026.02: the same law and the same rates, with the special cases the
     * official sources give (non-residents, secondary employment, disability, post-retirement medical fund,
     * mortgage interest, contracted-out Tier II), the housing levy's due date and its rounded-up total.
     */
    id: 'KE-PAYROLL-2026.03',
    replaces: ['KE-PAYROLL-2026.02'],
    effectiveFrom: '2026-02-01',
    effectiveTo: '2027-01-31',
    ...COMMON,
    nssf: { rate: 600, lowerEarningsLimitMinor: 9_000_00, upperEarningsLimitMinor: 108_000_00, deductibleBeforePaye: true, tier2MayBeContractedOut: true },
    openQuestions: OPEN_QUESTIONS,
    sources: SOURCES,
  },
];

/** The payroll rule pack in force on a date (use the last day of the month being paid). */
export function payrollRulesFor(date: string, packs: readonly PayrollRulePack[] = KENYA_PAYROLL_RULE_PACKS): PayrollRulePack {
  const pack = packs.find((p) => p.effectiveFrom <= date && (!p.effectiveTo || date <= p.effectiveTo));
  if (!pack) throw new LedgerError('NO_RULE_PACK', `No Kenyan payroll rule pack covers ${date}`);
  return pack;
}

/* ------------------------------------------------------------ calculation */

export type EmploymentType = 'primary' | 'secondary';

export interface PayInput {
  /** Basic salary for the month. */
  basicMinor: Minor;
  /** Cash allowances for the month (house, transport and so on): all taxable. */
  allowancesMinor?: Minor;
  /** Overtime, bonus and other one-off cash pay: all taxable. */
  otherEarningsMinor?: Minor;
  /** The employee's own contributions to a registered pension scheme other than NSSF. */
  otherPensionMinor?: Minor;
  /** Life, health or education insurance premiums the employee paid this month. */
  insurancePremiumsMinor?: Minor;
  /** Resident in Kenya for tax. Only residents get personal relief and insurance relief. Default true. */
  resident?: boolean;
  /** A second job is `secondary`: no personal relief, and tax at the pack's one rate. Default primary. */
  employment?: EmploymentType;
  /** True when the employee holds an exemption certificate that is valid for this month. */
  disabilityExempt?: boolean;
  /** What the employee paid into a post-retirement medical fund this month (deducted before tax, up to the limit). */
  postRetirementMedicalMinor?: Minor;
  /** Mortgage interest the employee paid this month on the home they live in (deducted before tax, up to the limit). */
  mortgageInterestMinor?: Minor;
}

export interface PayResult {
  rulePack: string;
  resident: boolean;
  employment: EmploymentType;
  gross: Minor;
  nssf: { tier1: Minor; tier2: Minor; employee: Minor; employer: Minor };
  shif: Minor;
  housingLevy: { employee: Minor; employer: Minor };
  nita: Minor;
  /** NSSF plus other pension, as far as the monthly limit allows. */
  pensionDeduction: Minor;
  /** Post-retirement medical fund contributions, as far as the monthly limit allows. */
  postRetirementMedical: Minor;
  /** Mortgage interest, as far as the monthly limit allows. */
  mortgageInterest: Minor;
  /** Everything taken off gross pay before tax is worked out (the disability exemption is separate). */
  deductionsBeforeTax: Minor;
  /** The part of the month's pay a valid disability certificate exempts: never more than is left after the deductions. */
  disabilityExemption: Minor;
  taxablePay: Minor;
  taxBands: { rate: number; onMinor: Minor; taxMinor: Minor }[];
  taxBeforeRelief: Minor;
  personalRelief: Minor;
  insuranceRelief: Minor;
  paye: Minor;
  /** PAYE, NSSF, SHIF and the housing levy taken from the employee (other pension is not counted here). */
  statutoryDeductions: Minor;
  /** Gross pay less the statutory deductions. Other deductions come off after this. */
  netPay: Minor;
  /** What the employer pays on top of gross pay: its NSSF, its housing levy and NITA. */
  employerCost: Minor;
}

const nonNegative = (value: number | undefined, label: string): Minor => {
  const v = value ?? 0;
  assertMinor(v, label);
  if (v < 0) throw new LedgerError('INVALID_AMOUNT', `${label} can’t be below zero`);
  return v;
};

/** Tax on a month's taxable pay, band by band, before any relief. */
export function payeOnTaxablePay(taxablePay: Minor, pack: PayrollRulePack): { bands: PayResult['taxBands']; total: Minor } {
  nonNegative(taxablePay, 'Taxable pay');
  let left = taxablePay;
  let total = 0;
  const bands: PayResult['taxBands'] = [];
  for (const band of pack.paye.bands) {
    if (left <= 0) break;
    const on = band.widthMinor === null ? left : Math.min(left, band.widthMinor);
    const tax = applyRate(on, band.rate);
    bands.push({ rate: band.rate, onMinor: on, taxMinor: tax });
    total += tax;
    left -= on;
  }
  return { bands, total };
}

/**
 * Tax on a month's taxable pay from a second job: one rate on all of it, no bands.
 * Per KRA's P10 template; an accountant is to confirm it (see the pack's `secondaryEmploymentRate`).
 */
export function payeOnSecondaryEmployment(taxablePay: Minor, pack: PayrollRulePack): { bands: PayResult['taxBands']; total: Minor } {
  nonNegative(taxablePay, 'Taxable pay');
  if (taxablePay === 0) return { bands: [], total: 0 };
  const tax = applyRate(taxablePay, pack.paye.secondaryEmploymentRate);
  return { bands: [{ rate: pack.paye.secondaryEmploymentRate, onMinor: taxablePay, taxMinor: tax }], total: tax };
}

/** NSSF for one month: Tier I up to the lower limit, Tier II between the limits; the employer pays the same again. */
export function nssfContribution(gross: Minor, pack: PayrollRulePack): PayResult['nssf'] {
  nonNegative(gross, 'Gross pay');
  const { rate, lowerEarningsLimitMinor: lel, upperEarningsLimitMinor: uel } = pack.nssf;
  const tier1 = applyRate(Math.min(gross, lel), rate);
  const tier2 = gross > lel ? applyRate(Math.min(gross, uel) - lel, rate) : 0;
  return { tier1, tier2, employee: tier1 + tier2, employer: tier1 + tier2 };
}

/** SHIF for one month: a share of gross pay with a minimum. Nothing when nothing was paid. */
export function shifContribution(gross: Minor, pack: PayrollRulePack): Minor {
  nonNegative(gross, 'Gross pay');
  return gross === 0 ? 0 : Math.max(applyRate(gross, pack.shif.rate), pack.shif.minimumMinor);
}

/**
 * What the housing levy return asks for: the exact total of every employee's levy, both sides,
 * rounded up to whole shillings. Each person's amount is not rounded.
 */
export function housingLevyReturnTotal(exactTotal: Minor, pack: PayrollRulePack): Minor {
  nonNegative(exactTotal, 'Housing levy');
  return pack.housingLevy.returnTotalRounding === 'up_to_shilling' ? Math.ceil(exactTotal / 100) * 100 : exactTotal;
}

/**
 * One employee's pay for one month. Pure: the same input and pack always give the same answer.
 * Order (KRA public notice on the Tax Laws (Amendment) Act 2024, and KRA's P10 return): gross pay,
 * less NSSF and other pension (up to the limit), SHIF, the housing levy, post-retirement medical
 * fund contributions and mortgage interest (each up to its limit), less the disability exemption for
 * a certificate holder, gives taxable pay; tax by band (or at the one rate for a second job), less
 * personal relief and insurance relief where they apply, gives PAYE, never below zero.
 */
export function calculatePay(input: PayInput, pack: PayrollRulePack): PayResult {
  const basic = nonNegative(input.basicMinor, 'Basic salary');
  const allowances = nonNegative(input.allowancesMinor, 'Allowances');
  const other = nonNegative(input.otherEarningsMinor, 'Other earnings');
  const otherPension = nonNegative(input.otherPensionMinor, 'Pension contribution');
  const premiums = nonNegative(input.insurancePremiumsMinor, 'Insurance premiums');
  const medicalFund = nonNegative(input.postRetirementMedicalMinor, 'Post-retirement medical fund');
  const mortgage = nonNegative(input.mortgageInterestMinor, 'Mortgage interest');
  const resident = input.resident !== false;
  const employment: EmploymentType = input.employment ?? 'primary';
  if (employment !== 'primary' && employment !== 'secondary') throw new LedgerError('INVALID_DOCUMENT', 'Employment is primary or secondary');
  const gross = basic + allowances + other;

  const nssf = nssfContribution(gross, pack);
  const shif = shifContribution(gross, pack);
  const levyEmployee = applyRate(gross, pack.housingLevy.employeeRate);
  const levyEmployer = applyRate(gross, pack.housingLevy.employerRate);
  const nita = gross === 0 ? 0 : pack.nita.perEmployeeMinor;

  const pensionDeduction = Math.min((pack.nssf.deductibleBeforePaye ? nssf.employee : 0) + otherPension, pack.paye.pensionDeductionCapMinor);
  const postRetirementMedical = Math.min(medicalFund, pack.paye.postRetirementMedicalCapMinor);
  const mortgageInterest = Math.min(mortgage, pack.paye.mortgageInterestCapMinor);
  const deductionsBeforeTax = pensionDeduction + (pack.shif.deductibleBeforePaye ? shif : 0) + (pack.housingLevy.deductibleBeforePaye ? levyEmployee : 0)
    + postRetirementMedical + mortgageInterest;
  const beforeExemption = Math.max(gross - deductionsBeforeTax, 0);
  const disabilityExemption = input.disabilityExempt === true ? Math.min(pack.paye.disabilityExemptionMinor, beforeExemption) : 0;
  const taxablePay = beforeExemption - disabilityExemption;

  const { bands, total: taxBeforeRelief } = employment === 'secondary' ? payeOnSecondaryEmployment(taxablePay, pack) : payeOnTaxablePay(taxablePay, pack);
  const personalRelief = resident && employment === 'primary' ? pack.paye.personalReliefMinor : 0;
  const insuranceRelief = resident ? Math.min(applyRate(premiums, pack.paye.insuranceReliefRate), pack.paye.insuranceReliefCapMinor) : 0;
  const paye = Math.max(taxBeforeRelief - personalRelief - insuranceRelief, 0);

  const statutoryDeductions = paye + nssf.employee + shif + levyEmployee;
  return {
    rulePack: pack.id,
    resident,
    employment,
    gross,
    nssf,
    shif,
    housingLevy: { employee: levyEmployee, employer: levyEmployer },
    nita,
    pensionDeduction,
    postRetirementMedical,
    mortgageInterest,
    deductionsBeforeTax,
    disabilityExemption,
    taxablePay,
    taxBands: bands,
    taxBeforeRelief,
    personalRelief: Math.min(personalRelief, taxBeforeRelief),
    insuranceRelief: Math.min(insuranceRelief, Math.max(taxBeforeRelief - personalRelief, 0)),
    paye,
    statutoryDeductions,
    netPay: gross - statutoryDeductions,
    employerCost: nssf.employer + levyEmployer + nita,
  };
}

/* ------------------------------------------------------ part of a month */

/** The days of a month someone is paid for, when they start, leave or end a contract in it. */
export interface DaysPaid {
  /** First and last day paid, both counted. */
  from: string;
  to: string;
  worked: number;
  inMonth: number;
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;

/**
 * Calendar days paid in a month (`period` is YYYY-MM): from the later of the 1st and the start date,
 * to the earlier of the month's last day and the last day of employment (the day they left, or the
 * contract's end), both counted. Null when no day of the month is worked.
 */
export function daysPaidInMonth(period: string, startDate: string, lastDay: string | null): DaysPaid | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new LedgerError('INVALID_DATE', `Not a month: ${period}`);
  const first = `${period}-01`;
  const last = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const from = startDate > first ? startDate : first;
  const to = lastDay && lastDay < last ? lastDay : last;
  if (to < from) return null;
  return { from, to, worked: dayNumber(to) - dayNumber(from) + 1, inMonth: dayNumber(last) - dayNumber(first) + 1 };
}

/**
 * A monthly amount (basic pay, a fixed allowance) for part of a month: days paid over days in the
 * month, to the cent, half up. Worked out before tax, so PAYE, NSSF, SHIF and the levies follow the
 * pay actually earned.
 */
export function proRate(amount: Minor, days: Pick<DaysPaid, 'worked' | 'inMonth'>): Minor {
  nonNegative(amount, 'Amount');
  if (!Number.isInteger(days.worked) || !Number.isInteger(days.inMonth) || days.inMonth < 28 || days.inMonth > 31 || days.worked < 0 || days.worked > days.inMonth) {
    throw new LedgerError('INVALID_AMOUNT', `Not a part of a month: ${days.worked} of ${days.inMonth} days`);
  }
  if (days.worked === days.inMonth) return amount;
  return Math.round((amount * days.worked) / days.inMonth);
}

/* ------------------------------------------------------------ due dates */

export type PayrollLiability = 'paye' | 'shif' | 'nssf' | 'housing_levy' | 'nita';

/**
 * When each amount from a month's payroll is due, in the following month. `period` is YYYY-MM.
 * A rule that counts working days leaves out weekends and Kenyan public holidays (kenya-holidays.ts),
 * and is refused for a year the holiday list does not cover.
 */
export function payrollDueDates(period: string, pack: PayrollRulePack): Record<PayrollLiability, string> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new LedgerError('INVALID_DATE', `Not a month: ${period}`);
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  const on = (rule: DueRule) => ('workingDay' in rule ? nthKenyanWorkingDay(next, rule.workingDay) : `${next}-${String(rule.day).padStart(2, '0')}`);
  return { paye: on(pack.due.paye), shif: on(pack.due.shif), nssf: on(pack.due.nssf), housing_levy: on(pack.due.housingLevy), nita: on(pack.due.nita) };
}

/* ------------------------------------------------------------ the journal */

export interface PayrollTotals {
  gross: Minor;
  paye: Minor;
  nssfEmployee: Minor;
  nssfEmployer: Minor;
  shif: Minor;
  housingLevyEmployee: Minor;
  housingLevyEmployer: Minor;
  nita: Minor;
  /** HELB loan repayments taken from pay, owed to HELB. */
  helb: Minor;
  /** Salary advances taken back from pay. */
  advances: Minor;
  /** Other amounts taken from pay and owed to someone else (a sacco, a court order). */
  otherDeductions: Minor;
  netPay: Minor;
  /**
   * The part of the NSSF above (employee and employer together) that is Tier II contracted out to an
   * approved pension scheme: owed to the scheme, not to NSSF. Nothing unless the company has contracted out.
   */
  nssfToScheme?: Minor;
  /** What rounding the housing levy return's total up to the shilling adds: paid by the employer. Under one shilling. */
  housingLevyRounding?: Minor;
}

export interface PayrollRun {
  id: string;
  /** YYYY-MM. */
  period: string;
  /** The journal date: the last day of the month being paid. */
  date: string;
  totals: PayrollTotals;
  preparedBy: string;
  approvedBy?: string;
}

/**
 * Approving a pay run: Dr salaries (gross) and the employer's costs; Cr what is owed to KRA (PAYE,
 * housing levy, NITA), NSSF, an approved pension scheme (contracted-out Tier II), SHA, HELB and
 * others, and Cr net salaries payable. The housing levy is owed in whole shillings (its return's
 * total is rounded up): the employer bears the rounding.
 */
export function payrollEntry(run: PayrollRun): EntryInput {
  const t = run.totals;
  for (const [k, v] of Object.entries(t)) nonNegative(v, k);
  const employeeSide = t.paye + t.nssfEmployee + t.shif + t.housingLevyEmployee + t.helb + t.advances + t.otherDeductions + t.netPay;
  if (employeeSide !== t.gross) {
    throw new LedgerError('INVALID_DOCUMENT', `Pay run ${run.period} does not add up: gross ${t.gross}, deductions and net pay ${employeeSide}`);
  }
  const toScheme = t.nssfToScheme ?? 0;
  const rounding = t.housingLevyRounding ?? 0;
  if (toScheme > t.nssfEmployee + t.nssfEmployer) {
    throw new LedgerError('INVALID_DOCUMENT', `Pay run ${run.period}: more NSSF goes to the pension scheme than was contributed`);
  }
  if (rounding >= 100 || (rounding > 0 && (t.housingLevyEmployee + t.housingLevyEmployer + rounding) % 100 !== 0)) {
    throw new LedgerError('INVALID_DOCUMENT', `Pay run ${run.period}: the housing levy rounding must bring the total up to a whole shilling`);
  }
  const lines: LineInput[] = [
    { account: ACCOUNTS.salaries, debit: t.gross, memo: 'Gross pay' },
    { account: ACCOUNTS.employerNssf, debit: t.nssfEmployer, memo: 'Employer NSSF' },
    { account: ACCOUNTS.employerHousingLevy, debit: t.housingLevyEmployer, memo: 'Employer housing levy' },
    { account: ACCOUNTS.employerHousingLevy, debit: rounding, memo: 'Housing levy return rounded up to the shilling' },
    { account: ACCOUNTS.nitaLevy, debit: t.nita, memo: 'NITA levy' },
    { account: ACCOUNTS.payePayable, credit: t.paye, memo: 'PAYE' },
    { account: ACCOUNTS.nssfPayable, credit: t.nssfEmployee + t.nssfEmployer - toScheme, memo: toScheme > 0 ? 'NSSF Tier I, employee and employer' : 'NSSF, employee and employer' },
    { account: ACCOUNTS.pensionSchemePayable, credit: toScheme, memo: 'NSSF Tier II contracted out to the pension scheme, employee and employer' },
    { account: ACCOUNTS.shifPayable, credit: t.shif, memo: 'SHIF' },
    { account: ACCOUNTS.housingLevyPayable, credit: t.housingLevyEmployee + t.housingLevyEmployer + rounding, memo: 'Housing levy, employee and employer' },
    { account: ACCOUNTS.nitaPayable, credit: t.nita, memo: 'NITA levy' },
    { account: ACCOUNTS.helbPayable, credit: t.helb, memo: 'HELB repayments' },
    { account: ACCOUNTS.staffAdvances, credit: t.advances, memo: 'Salary advances taken back' },
    { account: ACCOUNTS.accruedExpenses, credit: t.otherDeductions, memo: 'Other deductions owed on' },
    { account: ACCOUNTS.netSalariesPayable, credit: t.netPay, memo: 'Net pay' },
  ];
  return {
    date: run.date,
    memo: `Payroll ${run.period}`,
    lines: lines.filter((l) => (l.debit ?? l.credit ?? 0) > 0),
    source: { type: 'payroll', id: run.id },
    preparedBy: run.preparedBy,
    ...(run.approvedBy ? { approvedBy: run.approvedBy } : {}),
  };
}

export type PayrollPaymentKind = 'net_pay' | PayrollLiability | 'helb' | 'pension_scheme';

const PAYMENT_ACCOUNT: Record<PayrollPaymentKind, string> = {
  net_pay: ACCOUNTS.netSalariesPayable,
  paye: ACCOUNTS.payePayable,
  nssf: ACCOUNTS.nssfPayable,
  shif: ACCOUNTS.shifPayable,
  housing_levy: ACCOUNTS.housingLevyPayable,
  nita: ACCOUNTS.nitaPayable,
  helb: ACCOUNTS.helbPayable,
  pension_scheme: ACCOUNTS.pensionSchemePayable,
};

/** Paying net salaries, or one of the amounts owed from a pay run: Dr what was owed, Cr bank or M-Pesa. */
export function payrollPaymentEntry(p: { id: string; runId: string; period: string; kind: PayrollPaymentKind; date: string; from: 'bank' | 'mpesa'; amount: Minor; preparedBy: string }): EntryInput {
  nonNegative(p.amount, 'Payment');
  if (p.amount === 0) throw new LedgerError('INVALID_AMOUNT', 'A payment must be above zero');
  return {
    date: p.date,
    memo: `Payroll ${p.period}: ${p.kind.replace(/_/g, ' ')} paid`,
    lines: [
      { account: PAYMENT_ACCOUNT[p.kind], debit: p.amount },
      { account: p.from === 'bank' ? ACCOUNTS.bankKes : ACCOUNTS.mpesa, credit: p.amount },
    ],
    source: { type: 'payroll', id: p.id, documentId: p.runId },
    preparedBy: p.preparedBy,
  };
}

/* ------------------------------------------------------------ leave */

/**
 * Leave under the Employment Act 2007 (Cap. 226), as amended by the Employment (Amendment) Act 2021.
 * Read on 10 Dec 2026 from WageIndicator Kenya (sections 28 and 27) and the search results for the
 * Act (sections 29, 29A, 30); the Act's own text on kenyalaw.org was not read. draft-unreviewed.
 * `unit`: working days leave out Saturdays and Sundays; calendar days count every day.
 */
export interface LeaveRule {
  code: string;
  name: string;
  daysPerYear: number;
  unit: 'working' | 'calendar';
  /** Annual leave builds up month by month; the rest are there in full when the event happens. */
  accruesMonthly: boolean;
  statutory: boolean;
  basis: string;
}

export const KENYA_LEAVE_RULES: readonly LeaveRule[] = [
  { code: 'annual', name: 'Annual leave', daysPerYear: 21, unit: 'working', accruesMonthly: true, statutory: true, basis: 'Employment Act s.28: at least 21 working days on full pay after 12 months, earned at 1.75 days a month.' },
  { code: 'sick', name: 'Sick leave', daysPerYear: 14, unit: 'working', accruesMonthly: false, statutory: true, basis: 'Employment Act s.30: after two months’ service, at least 7 days on full pay then 7 days on half pay in each 12 months, with a medical certificate.' },
  { code: 'maternity', name: 'Maternity leave', daysPerYear: 90, unit: 'calendar', accruesMonthly: false, statutory: true, basis: 'Employment Act s.29(1): three months on full pay.' },
  { code: 'paternity', name: 'Paternity leave', daysPerYear: 14, unit: 'calendar', accruesMonthly: false, statutory: true, basis: 'Employment Act s.29(8): two weeks on full pay.' },
  { code: 'pre_adoptive', name: 'Pre-adoptive leave', daysPerYear: 30, unit: 'calendar', accruesMonthly: false, statutory: true, basis: 'Employment Act s.29A (added in 2021): one month on full pay when a child is placed for adoption.' },
  { code: 'compassionate', name: 'Compassionate leave', daysPerYear: 5, unit: 'working', accruesMonthly: false, statutory: false, basis: 'Not in the Employment Act: a company policy. Five days is a common figure; change it to match your policy.' },
];

/** Annual leave earned so far in a calendar year: 1.75 days for each full month worked in it, up to the year's 21. */
export function annualLeaveAccrued(startDate: string, asOf: string, rule: LeaveRule = KENYA_LEAVE_RULES[0]!): number {
  const year = asOf.slice(0, 4);
  const from = startDate > `${year}-01-01` ? startDate : `${year}-01-01`;
  if (from > asOf) return 0;
  // A month counts once it is complete: started on the 15th, the first month is complete on the 14th of the next.
  const end = new Date(Date.parse(`${asOf}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const months = (Number(end.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(end.slice(5, 7)) - Number(from.slice(5, 7)) - (Number(end.slice(8, 10)) < Number(from.slice(8, 10)) ? 1 : 0);
  const perMonth = rule.daysPerYear / 12;
  return Math.min(Math.round(months * perMonth * 100) / 100, rule.daysPerYear);
}

/** Days of leave between two dates, both counted. Working days leave out Saturdays, Sundays and
 * Kenyan public holidays (kenya-holidays.ts). In a year with no list of holidays yet, only weekends are left out. */
export function leaveDays(start: string, end: string, unit: LeaveRule['unit']): number {
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) throw new LedgerError('INVALID_DATE', 'Leave must end on or after the day it starts');
  let n = 0;
  for (let t = a; t <= b; t += 86_400_000) {
    const day = new Date(t);
    const wd = day.getUTCDay();
    if (unit === 'calendar') n++;
    else if (KENYA_HOLIDAY_YEARS.includes(day.getUTCFullYear()) ? isKenyanWorkingDay(day.toISOString().slice(0, 10)) : wd !== 0 && wd !== 6) n++;
  }
  return n;
}
