import { ACCOUNTS } from '../chart/kenya-services.js';
import { LedgerError } from '../errors.js';
import { applyRate, assertMinor, type Minor } from '../money.js';
import type { EntryInput, LineInput } from '../types.js';

/**
 * Kenyan payroll rules as data, in the style of the tax rule packs in kenya.ts: each pack has an
 * effective date range, so a pay run for a past month keeps the rules of that month.
 *
 * STATUS: every pack here is `draft-unreviewed`. The figures were read from the sources listed in
 * each pack on 10 Dec 2026 by the build agent; no ICPAK-registered accountant has reviewed them.
 * Until one has, Axyon shows "draft, not yet reviewed by an accountant" wherever these figures are used.
 *
 * Rates are in basis points (275 = 2.75%). Money is in cents.
 */
export interface PayrollRuleSource {
  topic: string;
  url: string;
  /** The date the build agent read the page. */
  checked: string;
  note: string;
}

export interface PayrollRulePack {
  id: string;
  effectiveFrom: string;
  /** A pack with an end date is not used after it: a pay run for a later month is refused until a new pack exists. */
  effectiveTo?: string;
  status: 'approved' | 'draft-unreviewed';
  reviewedBy?: string;
  paye: {
    /** Monthly bands, lowest first. `widthMinor` null is the last band (no upper limit). */
    bands: { widthMinor: Minor | null; rate: number }[];
    personalReliefMinor: Minor;
    /** Insurance relief: a share of premiums paid, up to a monthly cap. */
    insuranceReliefRate: number;
    insuranceReliefCapMinor: Minor;
    /** NSSF plus other registered pension contributions are deducted before tax up to this much a month. */
    pensionDeductionCapMinor: Minor;
  };
  shif: { rate: number; minimumMinor: Minor; deductibleBeforePaye: boolean };
  housingLevy: { employeeRate: number; employerRate: number; deductibleBeforePaye: boolean };
  nssf: { rate: number; lowerEarningsLimitMinor: Minor; upperEarningsLimitMinor: Minor; deductibleBeforePaye: boolean };
  /** Industrial training levy, paid by the employer for each employee each month. */
  nita: { perEmployeeMinor: Minor };
  /** Day of the following month each amount is due. */
  dueDay: { paye: number; shif: number; nssf: number; housingLevy: number; nita: number };
  openQuestions: string[];
  sources: PayrollRuleSource[];
}

const CHECKED = '2026-12-10';

/**
 * PAYE as in force for December 2026.
 * Source: KRA "PAYE Brochure 2026" (https://www.kra.go.ke/images/publications/PAYE-Brochure-2026.pdf, read 10 Dec 2026):
 * monthly bands 10% on the first 24,000, 25% on the next 8,333, 30% on the next 467,667, 32.5% on the next
 * 300,000, 35% above 800,000 (Finance Act 2023, from 1 July 2023); personal relief 2,400 a month; insurance
 * relief 15% of premiums up to 5,000 a month; pension contributions deductible up to 30,000 a month.
 * The Finance Act 2026 left the bands and the relief unchanged (PwC Kenya tax alert on the Finance Act 2026,
 * read 10 Dec 2026: the Act "does not provide for any review of the PAYE tax bands").
 * WATCH: the Treasury said in October and November 2026 that it will replace the 2,400 relief with new bands
 * (Business Daily, 4 Nov 2026). Not law on 10 Dec 2026 as far as the sources read show. A new pack is needed if it passes.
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
};

const COMMON = {
  status: 'draft-unreviewed' as const,
  paye: PAYE_2023_07,
  /**
   * SHIF: 2.75% of gross pay, at least KES 300 a month, no upper limit, due by the 9th of the following month
   * (Social Health Insurance Act 2023 and its 2024 regulations; EY tax alert of 25 Sep 2024, read 10 Dec 2026).
   * Deducted before PAYE since the Tax Laws (Amendment) Act 2024, in force 27 Dec 2024 (KRA public notice
   * "Amendments to PAYE computation pursuant to the Tax Laws (Amendment) Act, 2024", read 10 Dec 2026).
   */
  shif: { rate: 275, minimumMinor: 300_00, deductibleBeforePaye: true },
  /**
   * Affordable Housing Levy: 1.5% of gross pay from the employee and the same again from the employer
   * (Affordable Housing Act 2024; KRA PAYE Brochure 2026). The employee's part is deducted before PAYE since
   * 27 Dec 2024 (same KRA public notice); the old Affordable Housing Relief was repealed then.
   */
  housingLevy: { employeeRate: 150, employerRate: 150, deductibleBeforePaye: true },
  /**
   * NITA industrial training levy: KES 50 for each employee each month, paid by the employer (Industrial
   * Training Levy Order 2007, LN 113; PwC Kenya note on NITA). Paid through iTax with the PAYE return and due
   * by the 9th since the Statute Law (Miscellaneous Amendments) Act 2024 (KRA external notice of 30 Apr 2024).
   */
  nita: { perEmployeeMinor: 50_00 },
  dueDay: { paye: 9, shif: 9, nssf: 9, housingLevy: 9, nita: 9 },
};

const SOURCES: PayrollRuleSource[] = [
  { topic: 'PAYE bands, personal relief, insurance relief, pension limit, due date', url: 'https://www.kra.go.ke/images/publications/PAYE-Brochure-2026.pdf', checked: CHECKED, note: 'KRA. Bands from the Finance Act 2023; PAYE and the return due by the 9th.' },
  { topic: 'SHIF and the housing levy deducted before PAYE; pension limit 30,000', url: 'https://www.kra.go.ke/news-center/public-notices/2157-amendments-to-paye-computation-pursuant-to-the-tax-laws-amendment-act%2C-2024', checked: CHECKED, note: 'KRA public notice. In force 27 Dec 2024, applied from the December 2024 payroll.' },
  { topic: 'Finance Act 2026: PAYE bands unchanged', url: 'https://www.pwc.com/ke/en/assets/pdf/tax-alert-finance-act-2026.pdf', checked: CHECKED, note: 'PwC Kenya. Not an official source; the KRA brochure agrees.' },
  { topic: 'SHIF rate, minimum and due date', url: 'https://www.ey.com/en_gl/technical/tax-alerts/kenya-employers-to-begin-making-contributions-to-social-health-insurance-fund', checked: CHECKED, note: 'EY, 25 Sep 2024: 2.75% of gross, minimum KES 300, no maximum, by the 9th. The SHA site itself was not read.' },
  { topic: 'NSSF year 4 limits', url: 'https://www.pwc.com/ke/en/assets/pdf/tax-alert-year-4nssf-rates-2026.pdf', checked: CHECKED, note: 'PwC Kenya: from 1 Feb 2026, lower limit 9,000, upper limit 108,000, 6% each. The NSSF notice itself (gaa.go.ke copy) was found but not read.' },
  { topic: 'NITA levy and its due date', url: 'https://kra.go.ke/images/publications/External-Notice-on-PAYE-Return-Errors-and-NITA-Levy---30-04-2024.pdf', checked: CHECKED, note: 'KRA notice: paid with the PAYE return, due by the 9th. KES 50 from PwC Kenya’s NITA note (Industrial Training Levy Order 2007).' },
  { topic: 'Proposed change to PAYE relief (not law)', url: 'https://www.businessdailyafrica.com/bd/economy/workers-earning-over-sh32-333-pocket-sh2-000-more-in-review-11203374', checked: CHECKED, note: 'Business Daily, 4 Nov 2026: the Treasury is moving to replace the 2,400 relief with new bands. Watch.' },
];

const OPEN_QUESTIONS = [
  'An ICPAK-registered accountant to review every figure in this pack before it is marked approved.',
  'PAYE: confirm that no law replacing the KES 2,400 personal relief with new bands is in force for the month being paid (proposed by the Treasury in Oct to Nov 2026).',
  'NSSF: confirm that "pensionable earnings" is gross cash pay for our staff, and the limits from February 2027 (year 5).',
  'Housing levy: KRA says the 9th; the Affordable Housing Act says nine working days after the end of the month. Confirm which date to show.',
  'Rounding: Axyon keeps cents on every amount. Confirm whether SHA, NSSF or iTax expect whole shillings.',
  'Not handled yet: non-cash benefits, people with a disability exemption, non-residents, a second job (no personal relief is offered as a switch only), mortgage interest and post-retirement medical fund deductions.',
];

export const KENYA_PAYROLL_RULE_PACKS: readonly PayrollRulePack[] = [
  {
    /**
     * NSSF year 4 under the NSSF Act 2013 phase-in, from 1 Feb 2026: 6% from the employee and 6% from the
     * employer; Tier I on pay up to the lower earnings limit of KES 9,000 (at most 540 each), Tier II on pay
     * between that and the upper earnings limit of KES 108,000 (at most 5,940 each); 6,480 each at most.
     * Source: PwC Kenya tax alert "Year 4 NSSF rates 2026", read 10 Dec 2026. NSSF contributions are a pension
     * deduction before PAYE (within the 30,000 limit). Year 5 starts in February 2027, so this pack ends in January.
     */
    id: 'KE-PAYROLL-2026.02',
    effectiveFrom: '2026-02-01',
    effectiveTo: '2027-01-31',
    ...COMMON,
    nssf: { rate: 600, lowerEarningsLimitMinor: 9_000_00, upperEarningsLimitMinor: 108_000_00, deductibleBeforePaye: true },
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
  /** False for a second job, where the relief is claimed with the main employer. Default true. */
  personalRelief?: boolean;
}

export interface PayResult {
  rulePack: string;
  gross: Minor;
  nssf: { tier1: Minor; tier2: Minor; employee: Minor; employer: Minor };
  shif: Minor;
  housingLevy: { employee: Minor; employer: Minor };
  nita: Minor;
  /** NSSF plus other pension, as far as the monthly limit allows. */
  pensionDeduction: Minor;
  /** Everything taken off gross pay before tax is worked out. */
  deductionsBeforeTax: Minor;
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
 * One employee's pay for one month. Pure: the same input and pack always give the same answer.
 * Order (KRA public notice on the Tax Laws (Amendment) Act 2024): gross pay, less NSSF and other
 * pension (up to the limit), SHIF and the housing levy, gives taxable pay; tax by band, less
 * personal relief and insurance relief, gives PAYE, never below zero.
 */
export function calculatePay(input: PayInput, pack: PayrollRulePack): PayResult {
  const basic = nonNegative(input.basicMinor, 'Basic salary');
  const allowances = nonNegative(input.allowancesMinor, 'Allowances');
  const other = nonNegative(input.otherEarningsMinor, 'Other earnings');
  const otherPension = nonNegative(input.otherPensionMinor, 'Pension contribution');
  const premiums = nonNegative(input.insurancePremiumsMinor, 'Insurance premiums');
  const gross = basic + allowances + other;

  const nssf = nssfContribution(gross, pack);
  const shif = shifContribution(gross, pack);
  const levyEmployee = applyRate(gross, pack.housingLevy.employeeRate);
  const levyEmployer = applyRate(gross, pack.housingLevy.employerRate);
  const nita = gross === 0 ? 0 : pack.nita.perEmployeeMinor;

  const pensionDeduction = Math.min((pack.nssf.deductibleBeforePaye ? nssf.employee : 0) + otherPension, pack.paye.pensionDeductionCapMinor);
  const deductionsBeforeTax = pensionDeduction + (pack.shif.deductibleBeforePaye ? shif : 0) + (pack.housingLevy.deductibleBeforePaye ? levyEmployee : 0);
  const taxablePay = Math.max(gross - deductionsBeforeTax, 0);

  const { bands, total: taxBeforeRelief } = payeOnTaxablePay(taxablePay, pack);
  const personalRelief = input.personalRelief === false ? 0 : pack.paye.personalReliefMinor;
  const insuranceRelief = Math.min(applyRate(premiums, pack.paye.insuranceReliefRate), pack.paye.insuranceReliefCapMinor);
  const paye = Math.max(taxBeforeRelief - personalRelief - insuranceRelief, 0);

  const statutoryDeductions = paye + nssf.employee + shif + levyEmployee;
  return {
    rulePack: pack.id,
    gross,
    nssf,
    shif,
    housingLevy: { employee: levyEmployee, employer: levyEmployer },
    nita,
    pensionDeduction,
    deductionsBeforeTax,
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

/** When each amount from a month's payroll is due: a day of the following month. `period` is YYYY-MM. */
export function payrollDueDates(period: string, pack: PayrollRulePack): Record<PayrollLiability, string> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new LedgerError('INVALID_DATE', `Not a month: ${period}`);
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  const on = (day: number) => `${next}-${String(day).padStart(2, '0')}`;
  return { paye: on(pack.dueDay.paye), shif: on(pack.dueDay.shif), nssf: on(pack.dueDay.nssf), housing_levy: on(pack.dueDay.housingLevy), nita: on(pack.dueDay.nita) };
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
 * housing levy, NITA), NSSF, SHA, HELB and others, and Cr net salaries payable.
 */
export function payrollEntry(run: PayrollRun): EntryInput {
  const t = run.totals;
  for (const [k, v] of Object.entries(t)) nonNegative(v, k);
  const employeeSide = t.paye + t.nssfEmployee + t.shif + t.housingLevyEmployee + t.helb + t.advances + t.otherDeductions + t.netPay;
  if (employeeSide !== t.gross) {
    throw new LedgerError('INVALID_DOCUMENT', `Pay run ${run.period} does not add up: gross ${t.gross}, deductions and net pay ${employeeSide}`);
  }
  const lines: LineInput[] = [
    { account: ACCOUNTS.salaries, debit: t.gross, memo: 'Gross pay' },
    { account: ACCOUNTS.employerNssf, debit: t.nssfEmployer, memo: 'Employer NSSF' },
    { account: ACCOUNTS.employerHousingLevy, debit: t.housingLevyEmployer, memo: 'Employer housing levy' },
    { account: ACCOUNTS.nitaLevy, debit: t.nita, memo: 'NITA levy' },
    { account: ACCOUNTS.payePayable, credit: t.paye, memo: 'PAYE' },
    { account: ACCOUNTS.nssfPayable, credit: t.nssfEmployee + t.nssfEmployer, memo: 'NSSF, employee and employer' },
    { account: ACCOUNTS.shifPayable, credit: t.shif, memo: 'SHIF' },
    { account: ACCOUNTS.housingLevyPayable, credit: t.housingLevyEmployee + t.housingLevyEmployer, memo: 'Housing levy, employee and employer' },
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

export type PayrollPaymentKind = 'net_pay' | PayrollLiability | 'helb';

const PAYMENT_ACCOUNT: Record<PayrollPaymentKind, string> = {
  net_pay: ACCOUNTS.netSalariesPayable,
  paye: ACCOUNTS.payePayable,
  nssf: ACCOUNTS.nssfPayable,
  shif: ACCOUNTS.shifPayable,
  housing_levy: ACCOUNTS.housingLevyPayable,
  nita: ACCOUNTS.nitaPayable,
  helb: ACCOUNTS.helbPayable,
};

/** Paying net salaries, or one of the amounts owed from a pay run: Dr what was owed, Cr bank or M-Pesa. */
export function payrollPaymentEntry(p: { id: string; runId: string; period: string; kind: PayrollPaymentKind; date: string; from: 'bank' | 'mpesa'; amount: Minor; preparedBy: string }): EntryInput {
  nonNegative(p.amount, 'Payment');
  if (p.amount === 0) throw new LedgerError('INVALID_AMOUNT', 'A payment must be above zero');
  return {
    date: p.date,
    memo: `Payroll ${p.period}: ${p.kind.replace('_', ' ')} paid`,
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

/** Days of leave between two dates, both counted. Working days leave out Saturdays and Sundays (public holidays are not known yet). */
export function leaveDays(start: string, end: string, unit: LeaveRule['unit']): number {
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) throw new LedgerError('INVALID_DATE', 'Leave must end on or after the day it starts');
  let n = 0;
  for (let t = a; t <= b; t += 86_400_000) {
    const wd = new Date(t).getUTCDay();
    if (unit === 'calendar' || (wd !== 0 && wd !== 6)) n++;
  }
  return n;
}
