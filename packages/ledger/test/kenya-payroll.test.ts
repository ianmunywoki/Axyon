import { describe, expect, it } from 'vitest';
import {
  KENYA_LEAVE_RULES, KENYA_PAYROLL_RULE_PACKS, Ledger, KENYA_SERVICES_CHART, annualLeaveAccrued, calculatePay, daysPaidInMonth, kes, leaveDays, nssfContribution,
  payeOnTaxablePay, payrollDueDates, payrollEntry, payrollPaymentEntry, payrollRulesFor, proRate, shifContribution,
} from '../src/index.js';

const pack = payrollRulesFor('2026-12-31');
const pay = (gross: number, extra: Partial<Parameters<typeof calculatePay>[0]> = {}) => calculatePay({ basicMinor: kes(gross), ...extra }, pack);

describe('Kenyan payroll rule pack', () => {
  it('is a draft until an accountant reviews it, and names its sources', () => {
    for (const p of KENYA_PAYROLL_RULE_PACKS) {
      expect(p.status).toBe('draft-unreviewed');
      expect(p.reviewedBy).toBeUndefined();
      expect(p.sources.length).toBeGreaterThan(3);
      expect(p.openQuestions.length).toBeGreaterThan(0);
    }
  });

  it('covers December 2026 and refuses a month no pack covers', () => {
    expect(pack.id).toBe('KE-PAYROLL-2026.03');
    expect(pack.replaces).toEqual(['KE-PAYROLL-2026.02']);
    expect(payrollRulesFor('2026-02-01').id).toBe('KE-PAYROLL-2026.03');
    expect(payrollRulesFor('2027-01-31').id).toBe('KE-PAYROLL-2026.03');
    // NSSF year 5 starts in February 2027: no silent use of old limits.
    expect(() => payrollRulesFor('2027-02-28')).toThrow(/No Kenyan payroll rule pack/);
    // January 2026 was NSSF year 3: not in this pack.
    expect(() => payrollRulesFor('2026-01-31')).toThrow(/No Kenyan payroll rule pack/);
  });

  it('holds the figures read from the sources', () => {
    expect(pack.paye.bands).toEqual([
      { widthMinor: kes(24_000), rate: 1000 },
      { widthMinor: kes(8_333), rate: 2500 },
      { widthMinor: kes(467_667), rate: 3000 },
      { widthMinor: kes(300_000), rate: 3250 },
      { widthMinor: null, rate: 3500 },
    ]);
    expect(pack.paye.personalReliefMinor).toBe(kes(2_400));
    expect(pack.shif).toEqual({ rate: 275, minimumMinor: kes(300), deductibleBeforePaye: true });
    expect(pack.housingLevy).toEqual({ employeeRate: 150, employerRate: 150, deductibleBeforePaye: true, returnTotalRounding: 'up_to_shilling' });
    expect(pack.nssf).toEqual({ rate: 600, lowerEarningsLimitMinor: kes(9_000), upperEarningsLimitMinor: kes(108_000), deductibleBeforePaye: true, tier2MayBeContractedOut: true });
    expect(pack.nita.perEmployeeMinor).toBe(kes(50));
    // Everything on the 9th, except the housing levy: the ninth working day.
    expect(pack.due).toEqual({ paye: { day: 9 }, shif: { day: 9 }, nssf: { day: 9 }, housingLevy: { workingDay: 9 }, nita: { day: 9 } });
  });
});

describe('PAYE bands', () => {
  const tax = (taxable: number) => payeOnTaxablePay(kes(taxable), pack).total;
  it('taxes each band at its own rate, exactly at the edges', () => {
    expect(tax(0)).toBe(0);
    expect(tax(24_000)).toBe(kes(2_400));
    expect(tax(24_001)).toBe(kes(2_400.25));
    expect(tax(32_333)).toBe(kes(4_483.25));
    expect(tax(32_334)).toBe(kes(4_483.55));
    expect(tax(500_000)).toBe(kes(4_483.25 + 140_300.1));
    expect(tax(500_001)).toBe(kes(4_483.25 + 140_300.1) + 33); // 32.5% of one shilling, rounded
    expect(tax(800_000)).toBe(kes(4_483.25 + 140_300.1 + 97_500));
    expect(tax(1_000_000)).toBe(kes(4_483.25 + 140_300.1 + 97_500 + 70_000));
  });
  it('lists the bands used', () => {
    const { bands } = payeOnTaxablePay(kes(40_000), pack);
    expect(bands.map((b) => [b.rate, b.onMinor])).toEqual([[1000, kes(24_000)], [2500, kes(8_333)], [3000, kes(7_667)]]);
  });
  it('refuses a negative or fractional amount', () => {
    expect(() => payeOnTaxablePay(-1, pack)).toThrow(/below zero/);
    expect(() => payeOnTaxablePay(10.5, pack)).toThrow(/whole number/);
  });
});

describe('NSSF, SHIF and the housing levy', () => {
  it('NSSF year 4: Tier I to 9,000, Tier II to 108,000, the employer the same', () => {
    expect(nssfContribution(kes(5_000), pack)).toEqual({ tier1: kes(300), tier2: 0, employee: kes(300), employer: kes(300) });
    expect(nssfContribution(kes(9_000), pack)).toEqual({ tier1: kes(540), tier2: 0, employee: kes(540), employer: kes(540) });
    expect(nssfContribution(kes(9_001), pack).tier2).toBe(6);
    // PwC Kenya, "Year 4 NSSF rates 2026": 50,000 gives 3,000 each.
    expect(nssfContribution(kes(50_000), pack).employee).toBe(kes(3_000));
    // PwC Kenya, same alert: the most is Tier I 540 + Tier II 5,940 = 6,480 each, 12,960 together.
    expect(nssfContribution(kes(108_000), pack)).toEqual({ tier1: kes(540), tier2: kes(5_940), employee: kes(6_480), employer: kes(6_480) });
    expect(nssfContribution(kes(108_001), pack).employee).toBe(kes(6_480));
    expect(nssfContribution(kes(900_000), pack).employee).toBe(kes(6_480));
  });
  it('SHIF is 2.75% of gross pay, never under 300, with no upper limit', () => {
    expect(shifContribution(0, pack)).toBe(0);
    expect(shifContribution(kes(5_000), pack)).toBe(kes(300));
    expect(shifContribution(kes(10_909), pack)).toBe(kes(300)); // 299.9975 rounds to 300.00; the minimum holds anyway
    expect(shifContribution(kes(10_910), pack)).toBe(kes(300.03));
    expect(shifContribution(kes(100_000), pack)).toBe(kes(2_750));
    expect(shifContribution(kes(2_000_000), pack)).toBe(kes(55_000));
  });
  it('the housing levy is 1.5% from each side', () => {
    expect(pay(50_000).housingLevy).toEqual({ employee: kes(750), employer: kes(750) });
  });
});

describe('a month’s pay, worked through', () => {
  // Cross-check 1 to 5: Business Radar Kenya, "PAYE tax bands and housing levy table, Kenya 2026"
  // (https://businessradar.co.ke/paye-tax-bands-and-housing-levy-table-kenya-2026/, published 20 Oct 2026,
  // updated 15 Nov 2026, read 10 Dec 2026). Its table gives, for gross 25,000 / 30,000 / 50,000 / 100,000 /
  // 120,000: NSSF, SHIF, housing levy, taxable pay, PAYE and net pay. Every figure below matches it to the cent.
  it.each([
    [25_000, 1_500, 687.5, 375, 22_437.5, 0, 22_437.5],
    [30_000, 1_800, 825, 450, 26_925, 731.25, 26_193.75],
    [50_000, 3_000, 1_375, 750, 44_875, 5_845.85, 39_029.15],
    [100_000, 6_000, 2_750, 1_500, 89_750, 19_308.35, 70_441.65],
    [120_000, 6_480, 3_300, 1_800, 108_420, 24_909.35, 83_510.65],
  ])('gross %d matches the published table', (gross, nssf, shif, levy, taxable, paye, net) => {
    const r = pay(gross);
    expect(r.nssf.employee).toBe(kes(nssf));
    expect(r.shif).toBe(kes(shif));
    expect(r.housingLevy.employee).toBe(kes(levy));
    expect(r.taxablePay).toBe(kes(taxable));
    expect(r.paye).toBe(kes(paye));
    expect(r.netPay).toBe(kes(net));
  });

  // Cross-check 6, a second publisher: PaybillKE, "KRA tax rates 2026" (https://paybillke.com/guides/kra-tax-rates-2026,
  // 25 Oct 2026, read 10 Dec 2026). Gross 100,000: NSSF 6,000, SHIF 2,750, housing levy 1,500, taxable pay 89,750,
  // tax 21,708 less 2,400 relief = PAYE 19,308, net pay 70,442. It rounds to the shilling; Axyon keeps the cents.
  it('gross 100,000 matches a second published example, to the shilling', () => {
    const r = pay(100_000);
    expect(Math.round(r.taxBeforeRelief / 100)).toBe(21_708);
    expect(Math.round(r.paye / 100)).toBe(19_308);
    expect(Math.round(r.netPay / 100)).toBe(70_442);
  });

  it('nothing paid, nothing deducted', () => {
    const r = pay(0);
    expect([r.gross, r.shif, r.nssf.employee, r.paye, r.nita, r.netPay, r.employerCost]).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('a low wage: the SHIF minimum applies and relief wipes out the tax', () => {
    const r = pay(10_000);
    expect(r.shif).toBe(kes(300));
    expect(r.nssf).toEqual({ tier1: kes(540), tier2: kes(60), employee: kes(600), employer: kes(600) });
    expect(r.housingLevy.employee).toBe(kes(150));
    expect(r.taxablePay).toBe(kes(8_950));
    expect(r.taxBeforeRelief).toBe(kes(895));
    expect(r.personalRelief).toBe(kes(895)); // only as much relief as there was tax
    expect(r.paye).toBe(0);
    expect(r.netPay).toBe(kes(8_950));
  });

  it('PAYE starts where the tax passes the relief: taxable pay of 24,000 pays none, one shilling more pays 25 cents', () => {
    // gross g with taxable 24,000: g × (1 − 0.06 − 0.0275 − 0.015) = 24,000 has no whole-cent answer, so test both sides.
    expect(pay(26_740).paye).toBe(0);
    const r = pay(26_741);
    expect(r.taxablePay).toBeGreaterThan(kes(24_000));
    expect(r.paye).toBeGreaterThan(0);
    expect(r.paye).toBeLessThan(100);
  });

  it('the NSSF upper limit: at 108,000 and above the contribution stops growing', () => {
    expect(pay(108_000).nssf.employee).toBe(kes(6_480));
    const r = pay(500_000);
    expect(r.nssf.employee).toBe(kes(6_480));
    expect(r.shif).toBe(kes(13_750));
    expect(r.housingLevy.employee).toBe(kes(7_500));
    expect(r.taxablePay).toBe(kes(472_270));
    // 2,400 + 2,083.25 + 30% × (472,270 − 32,333) − 2,400
    expect(r.paye).toBe(kes(2_083.25 + 131_981.1));
    expect(r.netPay).toBe(kes(500_000 - 6_480 - 13_750 - 7_500 - 134_064.35));
  });

  it('high pay reaches the 32.5% and 35% bands', () => {
    const r = pay(1_000_000);
    expect(r.taxablePay).toBe(kes(1_000_000 - 6_480 - 27_500 - 15_000));
    expect(r.taxBands.map((b) => b.rate)).toEqual([1000, 2500, 3000, 3250, 3500]);
    expect(r.paye).toBe(kes(2_400 + 2_083.25 + 140_300.1 + 97_500 + 0.35 * 151_020 - 2_400));
  });

  it('allowances and one-off pay are part of gross pay', () => {
    const r = calculatePay({ basicMinor: kes(40_000), allowancesMinor: kes(8_000), otherEarningsMinor: kes(2_000) }, pack);
    expect(r.gross).toBe(kes(50_000));
    expect(r.paye).toBe(pay(50_000).paye);
  });

  it('the employer pays its NSSF, its housing levy and NITA on top', () => {
    const r = pay(50_000);
    expect(r.nita).toBe(kes(50));
    expect(r.employerCost).toBe(kes(3_000 + 750 + 50));
  });

  it('gross pay always equals deductions plus net pay', () => {
    for (const g of [1, 299, 300, 9_000, 10_909, 24_000, 32_333, 77_777.77, 108_000, 499_999.99, 800_000, 3_000_000]) {
      const r = pay(g);
      expect(r.paye + r.nssf.employee + r.shif + r.housingLevy.employee + r.netPay).toBe(r.gross);
      expect(r.paye).toBeGreaterThanOrEqual(0);
    }
  });

  it('insurance relief is 15% of premiums, at most 5,000 a month', () => {
    expect(pay(100_000, { insurancePremiumsMinor: kes(10_000) }).paye).toBe(kes(19_308.35 - 1_500));
    expect(pay(100_000, { insurancePremiumsMinor: kes(100_000) }).paye).toBe(kes(19_308.35 - 5_000));
    expect(pay(30_000, { insurancePremiumsMinor: kes(100_000) }).paye).toBe(0);
  });

  it('pension: NSSF and other contributions come off before tax, up to 30,000 a month together', () => {
    const r = pay(200_000, { otherPensionMinor: kes(10_000) });
    expect(r.pensionDeduction).toBe(kes(16_480));
    expect(r.taxablePay).toBe(kes(200_000 - 16_480 - 5_500 - 3_000));
    const capped = pay(200_000, { otherPensionMinor: kes(50_000) });
    expect(capped.pensionDeduction).toBe(kes(30_000));
    expect(capped.taxablePay).toBe(kes(200_000 - 30_000 - 5_500 - 3_000));
  });

  it('refuses amounts that are negative or not whole cents', () => {
    expect(() => calculatePay({ basicMinor: -1 }, pack)).toThrow(/below zero/);
    expect(() => calculatePay({ basicMinor: 100.5 }, pack)).toThrow(/whole number/);
    expect(() => calculatePay({ basicMinor: 100, allowancesMinor: -5 }, pack)).toThrow(/below zero/);
    expect(() => calculatePay({ basicMinor: Number.NaN }, pack)).toThrow();
  });
});

describe('due dates', () => {
  it('PAYE, SHIF, NSSF and NITA are due on the 9th of the next month; the housing levy on its ninth working day', () => {
    expect(payrollDueDates('2026-11', pack)).toEqual({ paye: '2026-12-09', shif: '2026-12-09', nssf: '2026-12-09', housing_levy: '2026-12-11', nita: '2026-12-09' });
    expect(payrollDueDates('2026-12', pack).paye).toBe('2027-01-09');
  });
  it('refuses something that is not a month', () => {
    expect(() => payrollDueDates('2026-13', pack)).toThrow(/Not a month/);
    expect(() => payrollDueDates('December', pack)).toThrow(/Not a month/);
  });
});

describe('the payroll journal', () => {
  const two = [pay(50_000), pay(120_000)];
  const sum = (f: (r: ReturnType<typeof pay>) => number) => two.reduce((t, r) => t + f(r), 0);
  const totals = {
    gross: sum((r) => r.gross), paye: sum((r) => r.paye), nssfEmployee: sum((r) => r.nssf.employee), nssfEmployer: sum((r) => r.nssf.employer),
    shif: sum((r) => r.shif), housingLevyEmployee: sum((r) => r.housingLevy.employee), housingLevyEmployer: sum((r) => r.housingLevy.employer),
    nita: sum((r) => r.nita), helb: kes(3_000), advances: kes(5_000), otherDeductions: kes(1_000), netPay: sum((r) => r.netPay) - kes(9_000),
  };
  const run = { id: 'run-1', period: '2026-12', date: '2026-12-31', totals, preparedBy: 'hr', approvedBy: 'owner' };

  it('balances and posts through the ledger', () => {
    const entry = payrollEntry(run);
    const debit = entry.lines.reduce((t, l) => t + (l.debit ?? 0), 0);
    const credit = entry.lines.reduce((t, l) => t + (l.credit ?? 0), 0);
    expect(debit).toBe(credit);
    expect(debit).toBe(totals.gross + totals.nssfEmployer + totals.housingLevyEmployer + totals.nita);
    const ledger = new Ledger({ companyId: 'c', accounts: [...KENYA_SERVICES_CHART] });
    const posted = ledger.post(entry);
    expect(posted.lines.find((l) => l.account === '2120')!.credit).toBe(totals.paye);
    expect(posted.lines.find((l) => l.account === '2125')!.credit).toBe(totals.nssfEmployee + totals.nssfEmployer);
    expect(posted.lines.find((l) => l.account === '2135')!.credit).toBe(totals.housingLevyEmployee + totals.housingLevyEmployer);
    expect(posted.lines.find((l) => l.account === '2150')!.credit).toBe(totals.netPay);
    expect(posted.lines.find((l) => l.account === '6000')!.debit).toBe(totals.gross);
    expect(entry.source).toEqual({ type: 'payroll', id: 'run-1' });
  });

  it('refuses totals that do not add up', () => {
    expect(() => payrollEntry({ ...run, totals: { ...totals, netPay: totals.netPay + 1 } })).toThrow(/does not add up/);
    expect(() => payrollEntry({ ...run, totals: { ...totals, paye: -1 } })).toThrow(/below zero/);
  });

  it('refuses to post in a locked period', () => {
    const ledger = new Ledger({ companyId: 'c', accounts: [...KENYA_SERVICES_CHART] });
    ledger.lockThrough('2026-12-31');
    expect(() => ledger.post(payrollEntry(run))).toThrow();
  });

  it('paying a liability clears it from the bank or M-Pesa', () => {
    const e = payrollPaymentEntry({ id: 'p1', runId: 'run-1', period: '2026-12', kind: 'paye', date: '2027-01-08', from: 'bank', amount: totals.paye, preparedBy: 'owner' });
    expect(e.lines).toEqual([{ account: '2120', debit: totals.paye }, { account: '1010', credit: totals.paye }]);
    expect(payrollPaymentEntry({ id: 'p2', runId: 'run-1', period: '2026-12', kind: 'net_pay', date: '2026-12-31', from: 'mpesa', amount: 100, preparedBy: 'o' }).lines[1]).toEqual({ account: '1020', credit: 100 });
    expect(() => payrollPaymentEntry({ id: 'p3', runId: 'run-1', period: '2026-12', kind: 'nita', date: '2027-01-08', from: 'bank', amount: 0, preparedBy: 'o' })).toThrow(/above zero/);
  });
});

describe('leave', () => {
  it('lists what the Employment Act gives, and marks what is only policy', () => {
    const by = Object.fromEntries(KENYA_LEAVE_RULES.map((r) => [r.code, r]));
    expect(by.annual!.daysPerYear).toBe(21);
    expect(by.sick!.daysPerYear).toBe(14);
    expect(by.maternity!.daysPerYear).toBe(90);
    expect(by.paternity!.daysPerYear).toBe(14);
    expect(by.pre_adoptive!.daysPerYear).toBe(30);
    expect(by.compassionate!.statutory).toBe(false);
  });
  it('annual leave builds up at 1.75 days for each full month, to 21 in a year', () => {
    expect(annualLeaveAccrued('2020-03-01', '2026-01-30')).toBe(0);
    expect(annualLeaveAccrued('2020-03-01', '2026-01-31')).toBe(1.75);
    expect(annualLeaveAccrued('2020-03-01', '2026-06-30')).toBe(10.5);
    expect(annualLeaveAccrued('2020-03-01', '2026-12-10')).toBe(19.25);
    expect(annualLeaveAccrued('2020-03-01', '2026-12-31')).toBe(21);
    expect(annualLeaveAccrued('2026-09-15', '2026-10-13')).toBe(0);
    expect(annualLeaveAccrued('2026-09-15', '2026-10-14')).toBe(1.75);
    expect(annualLeaveAccrued('2026-09-15', '2026-12-10')).toBe(3.5);
    expect(annualLeaveAccrued('2027-01-05', '2026-12-10')).toBe(0);
  });
  it('counts working days without weekends, and calendar days in full', () => {
    expect(leaveDays('2026-12-07', '2026-12-11', 'working')).toBe(5);
    expect(leaveDays('2026-12-11', '2026-12-14', 'working')).toBe(2);
    expect(leaveDays('2026-12-12', '2026-12-13', 'working')).toBe(0);
    expect(leaveDays('2026-12-01', '2027-02-28', 'calendar')).toBe(90);
    // Public holidays aren't leave: Christmas and Boxing Day 2026 (a Friday and a Saturday), New Year's Day 2027.
    expect(leaveDays('2026-12-21', '2027-01-01', 'working')).toBe(8);
    expect(leaveDays('2026-12-25', '2026-12-27', 'working')).toBe(0);
    expect(leaveDays('2026-12-21', '2027-01-01', 'calendar')).toBe(12);
    // A year with no list yet: weekends alone, rather than no leave at all.
    expect(leaveDays('2027-12-30', '2028-01-04', 'working')).toBe(4);
    expect(() => leaveDays('2026-12-11', '2026-12-10', 'working')).toThrow(/end on or after/);
  });
});

describe('part of a month', () => {
  it('counts calendar days from the start date, or to the last day of employment, both counted', () => {
    // November 2026 has 30 days.
    expect(daysPaidInMonth('2026-11', '2026-11-15', null)).toEqual({ from: '2026-11-15', to: '2026-11-30', worked: 16, inMonth: 30 });
    expect(daysPaidInMonth('2026-11', '2024-03-01', '2026-11-10')).toEqual({ from: '2026-11-01', to: '2026-11-10', worked: 10, inMonth: 30 });
    expect(daysPaidInMonth('2026-11', '2026-11-05', '2026-11-20')).toMatchObject({ worked: 16 });
  });

  it('the edges of the month: the 1st and the last day are whole months, one day in is one day', () => {
    expect(daysPaidInMonth('2026-11', '2026-11-01', null)).toMatchObject({ worked: 30, inMonth: 30 });
    expect(daysPaidInMonth('2026-11', '2020-01-01', '2026-11-30')).toMatchObject({ worked: 30, inMonth: 30 });
    expect(daysPaidInMonth('2026-11', '2020-01-01', '2027-03-31')).toMatchObject({ worked: 30 });
    expect(daysPaidInMonth('2026-11', '2026-11-30', null)).toMatchObject({ from: '2026-11-30', to: '2026-11-30', worked: 1 });
    expect(daysPaidInMonth('2026-11', '2020-01-01', '2026-11-01')).toMatchObject({ from: '2026-11-01', to: '2026-11-01', worked: 1 });
    expect(daysPaidInMonth('2026-12', '2026-12-15', null)).toMatchObject({ worked: 17, inMonth: 31 });
    expect(daysPaidInMonth('2026-02', '2026-02-15', null)).toMatchObject({ worked: 14, inMonth: 28 });
    expect(daysPaidInMonth('2028-02', '2028-02-15', null)).toMatchObject({ worked: 15, inMonth: 29 });
  });

  it('no day of the month worked: nothing', () => {
    expect(daysPaidInMonth('2026-11', '2026-12-01', null)).toBeNull();
    expect(daysPaidInMonth('2026-11', '2020-01-01', '2026-10-31')).toBeNull();
    expect(() => daysPaidInMonth('2026-13', '2026-11-01', null)).toThrow(/Not a month/);
  });

  it('pro-rates a monthly amount to the cent, half up; a whole month is left as it is', () => {
    expect(proRate(kes(100_000), { worked: 16, inMonth: 30 })).toBe(kes(53_333.33));
    expect(proRate(kes(100_000), { worked: 10, inMonth: 30 })).toBe(kes(33_333.33));
    expect(proRate(kes(100_000), { worked: 17, inMonth: 31 })).toBe(kes(54_838.71));
    expect(proRate(1, { worked: 15, inMonth: 30 })).toBe(1); // half a cent rounds up
    expect(proRate(kes(123_456.78), { worked: 31, inMonth: 31 })).toBe(kes(123_456.78));
    expect(proRate(kes(1_000), { worked: 0, inMonth: 30 })).toBe(0);
    expect(() => proRate(kes(1_000), { worked: 31, inMonth: 30 })).toThrow(/part of a month/);
    expect(() => proRate(kes(1_000), { worked: 5, inMonth: 40 })).toThrow(/part of a month/);
    expect(() => proRate(-1, { worked: 5, inMonth: 30 })).toThrow();
  });

  it('pay pro-rated before tax lands on the band edges exactly', () => {
    const pack = payrollRulesFor('2026-11-30');
    // A starter on the 15th of November (16 of 30 days) whose pay for those days is 26,740.95: taxable pay is exactly 24,000, the top of the 10% band.
    const starter = calculatePay({ basicMinor: proRate(kes(50_139.28), { worked: 16, inMonth: 30 }) }, pack);
    expect(starter.gross).toBe(kes(26_740.95));
    expect(starter.taxablePay).toBe(kes(24_000));
    expect(starter.taxBands).toEqual([{ rate: 1000, onMinor: kes(24_000), taxMinor: kes(2_400) }]);
    // A leaver on the 10th (10 of 30 days) whose pay is 36,025.62: taxable pay is exactly 32,333, the top of the 25% band.
    const leaver = calculatePay({ basicMinor: proRate(kes(108_076.86), { worked: 10, inMonth: 30 }) }, pack);
    expect(leaver.taxablePay).toBe(kes(32_333));
    expect(leaver.taxBands.map((b) => b.rate)).toEqual([1000, 2500]);
  });
});
