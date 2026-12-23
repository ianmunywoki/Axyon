import { LedgerError } from '../errors.js';
import { assertMinor, type Minor } from '../money.js';

/**
 * Kenyan capital allowances ("wear and tear", now the investment allowance on capital expenditure in
 * the Income Tax Act's Second Schedule), as data, for the tax view of the asset register.
 *
 * STATUS: draft-unreviewed. Read from the sources below on 17 Dec 2026 by the build agent. No
 * ICPAK-registered accountant has reviewed it, and Axyon takes no tax position with it: the tax view
 * sets book depreciation beside these allowances so an accountant can prepare the return.
 *
 * Rates are in basis points (2500 = 25%).
 */

export interface CapitalAllowanceSource {
  title: string;
  url: string;
  /** The date the build agent read it. */
  checked: string;
  note: string;
}

export interface CapitalAllowanceClass {
  key: string;
  /** In the Act's words, shortened. */
  name: string;
  /** Where in the Second Schedule. */
  paragraph: string;
  /**
   * `equal_instalments`: the rate a year on cost, until the cost is used up.
   * `first_year_then_residual`: `firstYearBp` of cost in the first year of use, then the rate a year
   * on what is left (the residual value), in equal instalments.
   */
  basis: 'equal_instalments' | 'first_year_then_residual';
  rateBp: number;
  firstYearBp?: number;
}

export interface CapitalAllowancePack {
  id: string;
  effectiveFrom: string;
  status: 'approved' | 'draft-unreviewed';
  classes: readonly CapitalAllowanceClass[];
  /** Implements, utensils and similar articles that are not machinery or plant: deducted in full in the year (s.15(2)(g)). */
  smallItemsRateBp: number;
  openQuestions: string[];
  sources: CapitalAllowanceSource[];
}

const CHECKED = '2026-12-17';

export const KENYA_CAPITAL_ALLOWANCES: CapitalAllowancePack = {
  id: 'KE-CAPITAL-ALLOWANCES-2026.07',
  effectiveFrom: '2026-07-01',
  status: 'draft-unreviewed',
  classes: [
    { key: 'computers', name: 'Computers and peripheral computer hardware and software, calculators, copiers and duplicating machines', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 2500 },
    { key: 'motor_vehicles', name: 'Motor vehicles and heavy earth-moving equipment', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 2500 },
    { key: 'furniture', name: 'Furniture and fittings', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 1000 },
    { key: 'telecoms', name: 'Telecommunications equipment', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 1000 },
    { key: 'other_machinery', name: 'Other machinery', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 1000 },
    { key: 'manufacturing_machinery', name: 'Machinery used for manufacture', paragraph: 'Second Schedule, para 1(b)', basis: 'first_year_then_residual', firstYearBp: 5000, rateBp: 2500 },
    { key: 'hospital_equipment', name: 'Hospital equipment', paragraph: 'Second Schedule, para 1(b)', basis: 'first_year_then_residual', firstYearBp: 5000, rateBp: 2500 },
    { key: 'filming_equipment', name: 'Filming equipment of a licensed local film producer', paragraph: 'Second Schedule, para 1(b)', basis: 'equal_instalments', rateBp: 2500 },
    { key: 'commercial_building', name: 'Commercial, industrial and educational buildings', paragraph: 'Second Schedule, para 1(a)', basis: 'equal_instalments', rateBp: 1000 },
    { key: 'hotel_hospital_manufacturing_building', name: 'Hotel, hospital and manufacturing buildings', paragraph: 'Second Schedule, para 1(a)', basis: 'first_year_then_residual', firstYearBp: 5000, rateBp: 2500 },
  ],
  smallItemsRateBp: 10_000,
  openQuestions: [
    'The allowance is taken here for the whole year of first use and none in the year of disposal (paragraph 2: the written-down value is worked out after the sale). Confirm KRA does not apportion the first year by months.',
    'The year of income is the calendar year here. Confirm the company’s accounting year.',
    'Which class each category falls in is the company’s choice in Axyon (office equipment starts as "Other machinery"). Confirm the classes, above all printers, phones and air conditioners.',
    'Small items: confirm which equipment counts as "implements, utensils or similar articles" for the 100% deduction (s.15(2)(g), reinstated by the Finance Act 2025), rather than machinery.',
    'Disposals: the excess of the sale price over the written-down value is a trading receipt and a shortfall a trading loss (paragraph 3). Confirm the figures shown for disposals.',
  ],
  sources: [
    {
      title: 'Income Tax Act (Cap. 470), consolidated by KRA, "Legislation as at 1 July 2026": Second Schedule, paragraph 1; section 15(2)(g)',
      url: 'https://www.kra.go.ke/images/publications/Income-Tax-Act-2026.pdf',
      checked: CHECKED,
      note: 'Rates and classes in paragraph 1(a) and 1(b); disposal in paragraphs 2 and 3; 100% for implements and utensils in s.15(2)(g). The cover notes that Act No. 19 of 2026 has amendments not yet applied.',
    },
    {
      title: 'KRA, "Investment Allowance on Capital Expenditure" (reviewed November 2024)',
      url: 'https://kra.go.ke/images/publications/Investment-Allowance-On-Capital-Expenditure.pdf',
      checked: CHECKED,
      note: 'The same classes and rates as the Act: 25% a year for computers and motor vehicles, 10% for furniture, telecoms and other machinery, 50% then 25% on the residual for manufacturing machinery.',
    },
    {
      title: 'EY Tax News, "Kenya enacts Finance Act, 2025" (16 July 2025)',
      url: 'https://taxnews.ey.com/news/2025-1498-kenya-enacts-finance-act-2025',
      checked: CHECKED,
      note: 'Secondary source: spectrum licences join fibre-optic rights at 10%; the 100% diminution allowance for implements and utensils is reinstated. No change to the other rates.',
    },
    {
      title: 'PwC Kenya, tax alert on the Finance Act 2026 (July 2026)',
      url: 'https://www.pwc.com/ke/en/assets/pdf/tax-alert-finance-act-2026.pdf',
      checked: CHECKED,
      note: 'Secondary source: the Finance Act 2026 changes only industrial buildings (10% in equal instalments, confirmed) and petroleum or gas storage (100% above KES 10 billion). No change to the classes used here.',
    },
  ],
};

export function allowanceClass(key: string, pack: CapitalAllowancePack = KENYA_CAPITAL_ALLOWANCES): CapitalAllowanceClass {
  const c = pack.classes.find((x) => x.key === key);
  if (!c) throw new LedgerError('UNKNOWN_CLASS', `No capital allowance class "${key}"`);
  return c;
}

/** Basis points of an amount, rounded half up, in integers. */
const share = (amount: Minor, bp: number) => Number((BigInt(amount) * BigInt(bp) + 5_000n) / 10_000n);

/**
 * The allowance for one asset in one year of income, with its tax written-down value before and
 * after. The allowance is taken in full for every year from the year of first use (no apportioning
 * by months), and stops when the cost is used up. In the year of disposal there is no allowance:
 * the sale price less the written-down value is the balancing figure (a trading receipt if positive,
 * a deduction if negative).
 */
export function taxAllowanceFor(input: { cost: Minor; firstYear: number; year: number; cls: CapitalAllowanceClass; disposal?: { year: number; proceeds: Minor } | null }): {
  writtenDownStart: Minor; allowance: Minor; writtenDownEnd: Minor; balancing: Minor | null;
} {
  assertMinor(input.cost, 'cost');
  const { cls } = input;
  const allowanceIn = (y: number, wdv: Minor): Minor => {
    if (wdv <= 0) return 0;
    if (cls.basis === 'equal_instalments') return Math.min(wdv, share(input.cost, cls.rateBp));
    if (y === input.firstYear) return Math.min(wdv, share(input.cost, cls.firstYearBp ?? 0));
    const residual = input.cost - share(input.cost, cls.firstYearBp ?? 0);
    return Math.min(wdv, share(residual, cls.rateBp));
  };
  let wdv = input.cost;
  for (let y = input.firstYear; y < input.year; y++) wdv -= allowanceIn(y, wdv);
  if (input.year < input.firstYear) return { writtenDownStart: 0, allowance: 0, writtenDownEnd: 0, balancing: null };
  if (input.disposal && input.disposal.year === input.year) {
    return { writtenDownStart: wdv, allowance: 0, writtenDownEnd: 0, balancing: input.disposal.proceeds - wdv };
  }
  const allowance = allowanceIn(input.year, wdv);
  return { writtenDownStart: wdv, allowance, writtenDownEnd: wdv - allowance, balancing: null };
}
