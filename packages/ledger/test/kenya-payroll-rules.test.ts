import { describe, expect, it } from 'vitest';
import {
  KENYA_HOLIDAYS_PENDING, KENYA_HOLIDAY_SOURCES, KENYA_HOLIDAY_YEARS, KENYA_PAYROLL_RULE_PACKS, KENYA_PUBLIC_HOLIDAYS, KENYA_SERVICES_CHART, Ledger, calculatePay,
  housingLevyReturnTotal, isKenyanWorkingDay, kenyaPublicHolidays, kenyanPublicHoliday, kes, nthKenyanWorkingDay, payeOnSecondaryEmployment, payrollDueDates, payrollEntry,
  payrollPaymentEntry, payrollRulesFor,
} from '../src/index.js';

// The rules added on 17 Dec 2026 from official sources (research of that day, gaps D1, D2, D3, D5, D6, D10, D11),
// and the public holidays the housing levy's due date needs.

const pack = payrollRulesFor('2026-12-31');
const pay = (gross: number, extra: Partial<Parameters<typeof calculatePay>[0]> = {}) => calculatePay({ basicMinor: kes(gross), ...extra }, pack);
const weekday = (iso: string) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${iso}T00:00:00Z`).getUTCDay()];

describe('the rule pack names where each new rule comes from', () => {
  it('moved on to 2026.03 and still says it is a draft', () => {
    expect(pack.id).toBe('KE-PAYROLL-2026.03');
    expect(pack.status).toBe('draft-unreviewed');
  });

  it('cites a title, a link and the date checked for every source, the new rules included', () => {
    for (const p of KENYA_PAYROLL_RULE_PACKS) {
      for (const s of p.sources) {
        expect(s.title, s.topic).toBeTruthy();
        expect(s.url, s.topic).toMatch(/^https?:\/\//);
        expect(s.checked, s.topic).toMatch(/^2026-12-\d\d$/);
      }
      const topics = p.sources.map((s) => `${s.topic} ${s.title}`).join(' | ');
      for (const needed of ['Residents only', 'Disability exemption', 'Secondary employment', 'post-retirement medical fund', 'mortgage interest', 'contracted out', 'ninth working day', 'rounded up', 'Public holidays']) {
        expect(topics.toLowerCase(), needed).toContain(needed.toLowerCase());
      }
    }
  });

  it('holds the new figures, and marks the second-job rate for the accountant', () => {
    expect(pack.paye.postRetirementMedicalCapMinor).toBe(kes(15_000));
    expect(pack.paye.mortgageInterestCapMinor).toBe(kes(30_000));
    expect(pack.paye.disabilityExemptionMinor).toBe(kes(150_000));
    expect(pack.paye.secondaryEmploymentRate).toBe(3500);
    expect(pack.openQuestions.join(' ')).toMatch(/Secondary employment: confirm the flat 35%/);
    expect(pack.sources.find((s) => /P10 return template/.test(s.title ?? ''))!.note).toMatch(/not the law/);
  });
});

describe('D2: non-residents', () => {
  it('a resident gets personal relief; a non-resident gets none, and no insurance relief either', () => {
    const resident = pay(100_000, { insurancePremiumsMinor: kes(10_000) });
    const visitor = pay(100_000, { resident: false, insurancePremiumsMinor: kes(10_000) });
    expect(resident.resident).toBe(true);
    expect(resident.personalRelief).toBe(kes(2_400));
    expect(resident.insuranceRelief).toBe(kes(1_500));
    expect(visitor.resident).toBe(false);
    expect(visitor.personalRelief).toBe(0);
    expect(visitor.insuranceRelief).toBe(0);
    // The same bands and the same deductions before tax; only the reliefs differ.
    expect(visitor.taxablePay).toBe(resident.taxablePay);
    expect(visitor.taxBeforeRelief).toBe(kes(21_708.35));
    expect(visitor.paye).toBe(kes(21_708.35));
    expect(visitor.paye - resident.paye).toBe(kes(3_900));
  });
  it('resident is the default', () => {
    expect(pay(50_000).paye).toBe(pay(50_000, { resident: true }).paye);
    expect(pay(50_000).personalRelief).toBe(kes(2_400));
  });
});

describe('D1: secondary employment (per KRA P10 template, accountant to confirm)', () => {
  it('taxes all taxable pay at 35%, with no personal relief', () => {
    const r = pay(50_000, { employment: 'secondary' });
    expect(r.employment).toBe('secondary');
    expect(r.taxablePay).toBe(kes(44_875)); // the same deductions before tax as a main job
    expect(r.taxBands).toEqual([{ rate: 3500, onMinor: kes(44_875), taxMinor: kes(15_706.25) }]);
    expect(r.personalRelief).toBe(0);
    expect(r.paye).toBe(kes(15_706.25));
    expect(r.netPay).toBe(kes(50_000 - 3_000 - 1_375 - 750 - 15_706.25));
  });
  it('even a small second wage pays tax: there is no relief to cancel it', () => {
    const r = pay(10_000, { employment: 'secondary' });
    expect(r.paye).toBe(kes(3_132.5)); // 35% of 8,950
    expect(payeOnSecondaryEmployment(0, pack)).toEqual({ bands: [], total: 0 });
  });
  it('a main job is the default, and anything else is refused', () => {
    expect(pay(50_000).employment).toBe('primary');
    expect(pay(50_000, { employment: 'primary' }).paye).toBe(kes(5_845.85));
    expect(() => pay(50_000, { employment: 'third' as never })).toThrow(/primary or secondary/);
  });
});

describe('D5: disability exemption', () => {
  it('with a valid certificate the first 150,000 of taxable pay is not taxed', () => {
    const r = pay(200_000, { disabilityExempt: true });
    // 200,000 − NSSF 6,480 − SHIF 5,500 − housing levy 3,000 = 185,020; less 150,000 = 35,020.
    expect(r.disabilityExemption).toBe(kes(150_000));
    expect(r.taxablePay).toBe(kes(35_020));
    expect(r.taxBeforeRelief).toBe(kes(2_400 + 2_083.25 + 806.1));
    expect(r.paye).toBe(kes(2_889.35));
    // Nothing else changes: NSSF, SHIF and the levy are on gross pay.
    const plain = pay(200_000);
    expect([r.nssf.employee, r.shif, r.housingLevy.employee]).toEqual([plain.nssf.employee, plain.shif, plain.housingLevy.employee]);
    expect(plain.disabilityExemption).toBe(0);
  });
  it('never exempts more than is left after the deductions, so pay of 150,000 or less pays no PAYE', () => {
    const r = pay(120_000, { disabilityExempt: true });
    expect(r.disabilityExemption).toBe(kes(108_420));
    expect(r.taxablePay).toBe(0);
    expect(r.paye).toBe(0);
    expect(r.netPay).toBe(kes(120_000 - 6_480 - 3_300 - 1_800));
  });
});

describe('D6: post-retirement medical fund and mortgage interest', () => {
  it('each comes off before tax, up to its limit', () => {
    const r = pay(200_000, { postRetirementMedicalMinor: kes(10_000), mortgageInterestMinor: kes(25_000) });
    expect(r.postRetirementMedical).toBe(kes(10_000));
    expect(r.mortgageInterest).toBe(kes(25_000));
    expect(r.taxablePay).toBe(kes(200_000 - 6_480 - 5_500 - 3_000 - 10_000 - 25_000));
    expect(r.deductionsBeforeTax).toBe(kes(6_480 + 5_500 + 3_000 + 10_000 + 25_000));
  });
  it('caps them at 15,000 and 30,000 a month', () => {
    const r = pay(200_000, { postRetirementMedicalMinor: kes(15_000.01), mortgageInterestMinor: kes(80_000) });
    expect(r.postRetirementMedical).toBe(kes(15_000));
    expect(r.mortgageInterest).toBe(kes(30_000));
    expect(r.taxablePay).toBe(kes(200_000 - 6_480 - 5_500 - 3_000 - 15_000 - 30_000));
  });
  it('they lower the tax, not the pay: net pay is gross less the statutory deductions', () => {
    const r = pay(200_000, { mortgageInterestMinor: kes(30_000) });
    const plain = pay(200_000);
    expect(plain.paye - r.paye).toBe(kes(9_000)); // 30% of 30,000
    expect(r.netPay).toBe(r.gross - r.paye - r.nssf.employee - r.shif - r.housingLevy.employee);
    expect(() => pay(200_000, { mortgageInterestMinor: -1 })).toThrow(/below zero/);
    expect(() => pay(200_000, { postRetirementMedicalMinor: 10.5 })).toThrow(/whole number/);
  });
  it('taxable pay never goes below zero', () => {
    const r = pay(20_000, { mortgageInterestMinor: kes(30_000), postRetirementMedicalMinor: kes(15_000) });
    expect(r.taxablePay).toBe(0);
    expect(r.paye).toBe(0);
  });
});

describe('D11: the housing levy return total is rounded up to the shilling', () => {
  it('rounds the total up, and leaves a whole-shilling total alone', () => {
    expect(housingLevyReturnTotal(kes(1_500), pack)).toBe(kes(1_500));
    expect(housingLevyReturnTotal(kes(1_500) + 1, pack)).toBe(kes(1_501));
    expect(housingLevyReturnTotal(kes(1_500.99), pack)).toBe(kes(1_501));
    expect(housingLevyReturnTotal(0, pack)).toBe(0);
  });
  it('each person’s levy keeps its cents', () => {
    const r = pay(77_777.77);
    expect(r.housingLevy.employee).toBe(kes(1_166.67));
    expect(r.housingLevy.employer).toBe(kes(1_166.67));
  });
});

describe('the payroll journal with the new lines', () => {
  const lines = [pay(77_777.77), pay(120_000)];
  const sum = (f: (r: ReturnType<typeof pay>) => number) => lines.reduce((t, r) => t + f(r), 0);
  const levy = sum((r) => r.housingLevy.employee + r.housingLevy.employer);
  const base = {
    gross: sum((r) => r.gross), paye: sum((r) => r.paye), nssfEmployee: sum((r) => r.nssf.employee), nssfEmployer: sum((r) => r.nssf.employer),
    shif: sum((r) => r.shif), housingLevyEmployee: sum((r) => r.housingLevy.employee), housingLevyEmployer: sum((r) => r.housingLevy.employer),
    nita: sum((r) => r.nita), helb: 0, advances: 0, otherDeductions: 0, netPay: sum((r) => r.netPay),
  };
  const tier2 = sum((r) => r.nssf.tier2) * 2;
  const rounding = housingLevyReturnTotal(levy, pack) - levy;
  const run = { id: 'run-2', period: '2026-12', date: '2026-12-31', preparedBy: 'hr', approvedBy: 'owner', totals: { ...base, nssfToScheme: tier2, housingLevyRounding: rounding } };
  const post = (entry = payrollEntry(run)) => new Ledger({ companyId: 'c', accounts: [...KENYA_SERVICES_CHART] }).post(entry);
  const credit = (code: string, entry = post()) => entry.lines.filter((l) => l.account === code).reduce((t, l) => t + (l.credit ?? 0), 0);
  const debit = (code: string, entry = post()) => entry.lines.filter((l) => l.account === code).reduce((t, l) => t + (l.debit ?? 0), 0);

  it('D10: contracted-out Tier II is owed to the pension scheme, Tier I to NSSF', () => {
    expect(tier2).toBe((kes(4_126.67) + kes(5_940)) * 2);
    expect(credit('2127')).toBe(tier2);
    expect(credit('2125')).toBe(kes(540) * 4);
    expect(credit('2125') + credit('2127')).toBe(base.nssfEmployee + base.nssfEmployer);
  });

  it('D11: the housing levy owed is a whole number of shillings, and the employer bears the rounding', () => {
    expect(levy).toBe(kes(5_933.34));
    expect(rounding).toBe(66);
    expect(credit('2135')).toBe(kes(5_934));
    expect(debit('6015')).toBe(base.housingLevyEmployer + 66);
  });

  it('still balances, and is the old journal when nothing is contracted out or rounded', () => {
    const entry = payrollEntry(run);
    expect(entry.lines.reduce((t, l) => t + (l.debit ?? 0), 0)).toBe(entry.lines.reduce((t, l) => t + (l.credit ?? 0), 0));
    const plain = post(payrollEntry({ ...run, totals: base }));
    expect(credit('2127', plain)).toBe(0);
    expect(credit('2125', plain)).toBe(base.nssfEmployee + base.nssfEmployer);
    expect(credit('2135', plain)).toBe(levy);
  });

  it('refuses a scheme share above the NSSF contributed, and a rounding that is not one', () => {
    expect(() => payrollEntry({ ...run, totals: { ...base, nssfToScheme: base.nssfEmployee + base.nssfEmployer + 1 } })).toThrow(/pension scheme/);
    expect(() => payrollEntry({ ...run, totals: { ...base, housingLevyRounding: 100 } })).toThrow(/whole shilling/);
    expect(() => payrollEntry({ ...run, totals: { ...base, housingLevyRounding: 65 } })).toThrow(/whole shilling/);
    expect(() => payrollEntry({ ...run, totals: { ...base, nssfToScheme: -1 } })).toThrow(/below zero/);
  });

  it('paying the pension scheme clears its own account', () => {
    const e = payrollPaymentEntry({ id: 'p9', runId: 'run-2', period: '2026-12', kind: 'pension_scheme', date: '2027-01-08', from: 'bank', amount: tier2, preparedBy: 'owner' });
    expect(e.lines).toEqual([{ account: '2127', debit: tier2 }, { account: '1010', credit: tier2 }]);
    expect(e.memo).toBe('Payroll 2026-12: pension scheme paid');
    expect(payrollPaymentEntry({ id: 'p8', runId: 'run-2', period: '2026-12', kind: 'housing_levy', date: '2027-01-08', from: 'bank', amount: 100, preparedBy: 'o' }).memo).toBe('Payroll 2026-12: housing levy paid');
  });

  it('the chart has the pension scheme account', () => {
    expect(KENYA_SERVICES_CHART.find((a) => a.code === '2127')).toMatchObject({ type: 'liability', statementLine: 'Other payables' });
  });
});

describe('Kenyan public holidays, 2026 and 2027', () => {
  it('lists the days the Public Holidays Act names, on the right weekdays', () => {
    const on = (date: string) => `${weekday(date)} ${KENYA_PUBLIC_HOLIDAYS.find((h) => h.date === date)?.name}`;
    expect(on('2026-01-01')).toBe('Thu New Year’s Day');
    expect(on('2026-04-03')).toBe('Fri Good Friday');
    expect(on('2026-04-06')).toBe('Mon Easter Monday');
    expect(on('2026-05-01')).toBe('Fri Labour Day');
    expect(on('2026-06-01')).toBe('Mon Madaraka Day');
    expect(on('2026-10-10')).toBe('Sat Mazingira Day');
    expect(on('2026-10-20')).toBe('Tue Mashujaa Day');
    expect(on('2026-12-12')).toBe('Sat Jamhuri Day');
    expect(on('2026-12-25')).toBe('Fri Christmas Day');
    expect(on('2026-12-26')).toBe('Sat Boxing Day');
    expect(on('2027-01-01')).toBe('Fri New Year’s Day');
    expect(on('2027-03-26')).toBe('Fri Good Friday');
    expect(on('2027-03-29')).toBe('Mon Easter Monday');
    expect(on('2027-06-01')).toBe('Tue Madaraka Day');
    expect(on('2027-10-20')).toBe('Wed Mashujaa Day');
    expect(KENYA_HOLIDAY_YEARS).toEqual([2026, 2027]);
    // The same fixed days in both years.
    for (const year of KENYA_HOLIDAY_YEARS) {
      for (const day of ['01-01', '05-01', '06-01', '10-10', '10-20', '12-12', '12-25', '12-26']) {
        expect(KENYA_PUBLIC_HOLIDAYS.find((h) => h.date === `${year}-${day}`)?.basis, `${year}-${day}`).toBe('act');
      }
    }
  });

  it('has the days gazetted for 2026, and counts none that is not yet gazetted', () => {
    expect(kenyanPublicHoliday('2026-03-20')).toMatchObject({ name: 'Idd-ul-Fitr', basis: 'gazetted' });
    expect(kenyanPublicHoliday('2026-05-27')).toMatchObject({ name: 'Idd-ul-Adha', basis: 'gazetted' });
    expect(KENYA_PUBLIC_HOLIDAYS.filter((h) => h.basis === 'gazetted').every((h) => h.date.startsWith('2026') && h.note)).toBe(true);
    // 2027's Idd days and election day are expected, not certain: listed as pending, and still working days.
    expect(KENYA_HOLIDAYS_PENDING.join(' ')).toMatch(/Idd-ul-Fitr.*Idd-ul-Adha.*10 August 2027/);
    for (const d of ['2027-03-09', '2027-03-10', '2027-05-17', '2027-08-10']) expect(isKenyanWorkingDay(d), d).toBe(true);
  });

  it('gives one year’s list through kenyaPublicHolidays(year), and refuses a year it has no list for', () => {
    const y2026 = kenyaPublicHolidays(2026);
    expect(y2026).toHaveLength(12);
    expect(y2026.map((h) => h.date)).toEqual([...y2026.map((h) => h.date)].sort());
    expect(y2026.every((h) => h.date.startsWith('2026-'))).toBe(true);
    expect(kenyaPublicHolidays(2027)).toHaveLength(13);
    // Together they are the whole list, so nothing is counted twice or left out.
    expect([...kenyaPublicHolidays(2026), ...kenyaPublicHolidays(2027)]).toEqual([...KENYA_PUBLIC_HOLIDAYS]);
    // The list and "is it a working day" agree.
    for (const h of kenyaPublicHolidays(2027)) expect(isKenyanWorkingDay(h.date), h.date).toBe(false);
    for (const year of [2025, 2028, 2026.5, Number.NaN]) expect(() => kenyaPublicHolidays(year), String(year)).toThrowError(/no list of Kenyan public holidays/);
    expect(KENYA_HOLIDAY_SOURCES.length).toBeGreaterThan(0);
  });

  it('a holiday on a Sunday gives the Monday; one on a Saturday gives nothing', () => {
    for (const [sunday, monday] of [['2027-10-10', '2027-10-11'], ['2027-12-12', '2027-12-13'], ['2027-12-26', '2027-12-27']] as const) {
      expect(weekday(sunday)).toBe('Sun');
      expect(kenyanPublicHoliday(monday)).toMatchObject({ basis: 'sunday_rule' });
      expect(isKenyanWorkingDay(monday)).toBe(false);
    }
    // Every holiday on a Sunday has its Monday, and nothing else is a "day in place".
    const sundays = KENYA_PUBLIC_HOLIDAYS.filter((h) => h.basis !== 'sunday_rule' && weekday(h.date) === 'Sun');
    expect(sundays).toHaveLength(3);
    expect(KENYA_PUBLIC_HOLIDAYS.filter((h) => h.basis === 'sunday_rule')).toHaveLength(3);
    // Saturday 12 Dec 2026 (Jamhuri Day): Monday the 14th is an ordinary working day.
    expect(isKenyanWorkingDay('2026-12-14')).toBe(true);
    expect(isKenyanWorkingDay('2027-05-03')).toBe(true);
  });

  it('knows a working day: not a weekend, not a holiday', () => {
    expect(isKenyanWorkingDay('2026-12-24')).toBe(true);
    expect(isKenyanWorkingDay('2026-12-25')).toBe(false);
    expect(isKenyanWorkingDay('2026-12-26')).toBe(false);
    expect(isKenyanWorkingDay('2026-12-27')).toBe(false);
    expect(isKenyanWorkingDay('2026-12-28')).toBe(true);
    expect(isKenyanWorkingDay('2027-01-01')).toBe(false);
    expect(kenyanPublicHoliday('2026-12-24')).toBeNull();
  });

  it('refuses a year it has no list for, and something that is not a date', () => {
    expect(() => isKenyanWorkingDay('2028-01-03')).toThrow(/no list of Kenyan public holidays for 2028/);
    expect(() => isKenyanWorkingDay('2025-12-31')).toThrow(/2025/);
    expect(() => isKenyanWorkingDay('2026-02-30')).toThrow(/Not a date/);
    expect(() => kenyanPublicHoliday('tomorrow')).toThrow(/Not a date/);
    expect(() => nthKenyanWorkingDay('2026-13', 9)).toThrow(/Not a month/);
    expect(() => nthKenyanWorkingDay('2026-12', 0)).toThrow(/working day/);
    expect(() => nthKenyanWorkingDay('2026-02', 21)).toThrow(/working day/);
  });

  it('has no day twice, every day in a covered year, and names its sources', () => {
    const dates = KENYA_PUBLIC_HOLIDAYS.map((h) => h.date);
    expect(new Set(dates).size).toBe(dates.length);
    expect([...dates].sort()).toEqual(dates);
    for (const d of dates) expect(KENYA_HOLIDAY_YEARS).toContain(Number(d.slice(0, 4)));
    expect(KENYA_HOLIDAY_SOURCES.length).toBeGreaterThanOrEqual(5);
    for (const s of KENYA_HOLIDAY_SOURCES) expect([s.title.length > 10, /^https:\/\//.test(s.url), s.checked]).toEqual([true, true, '2026-12-17']);
    expect(KENYA_HOLIDAY_SOURCES[0]!.title).toMatch(/Public Holidays Act/);
  });
});

describe('D3: the housing levy is due on the ninth working day', () => {
  it('counts neither weekends nor holidays', () => {
    // December 2026: no holiday in the first nine working days.
    expect(nthKenyanWorkingDay('2026-12', 9)).toBe('2026-12-11');
    // January 2027: New Year’s Day is a Friday, so counting starts on Monday the 4th.
    expect(nthKenyanWorkingDay('2027-01', 9)).toBe('2027-01-14');
    expect(nthKenyanWorkingDay('2027-01', 1)).toBe('2027-01-04');
    // February 2027: no holidays.
    expect(nthKenyanWorkingDay('2027-02', 9)).toBe('2027-02-11');
    // April 2026: Good Friday (3rd) and Easter Monday (6th) push it from the 13th to the 15th.
    expect(nthKenyanWorkingDay('2026-04', 9)).toBe('2026-04-15');
    // May 2026: Labour Day is Friday the 1st.
    expect(nthKenyanWorkingDay('2026-05', 9)).toBe('2026-05-14');
    // June 2026: Madaraka Day is Monday the 1st.
    expect(nthKenyanWorkingDay('2026-06', 9)).toBe('2026-06-12');
    // December 2027: Jamhuri Day falls on Sunday the 12th, so Monday the 13th is off.
    expect(nthKenyanWorkingDay('2027-12', 9)).toBe('2027-12-14');
    // April 2027: Easter was in March (26th and 29th), so April is plain.
    expect(nthKenyanWorkingDay('2027-04', 9)).toBe('2027-04-13');
    expect(nthKenyanWorkingDay('2027-03', 20)).toBe('2027-03-30');
  });

  it('a month’s payroll: the 9th for PAYE, SHIF, NSSF and NITA, the ninth working day for the levy', () => {
    expect(payrollDueDates('2026-12', pack)).toEqual({ paye: '2027-01-09', shif: '2027-01-09', nssf: '2027-01-09', housing_levy: '2027-01-14', nita: '2027-01-09' });
    expect(payrollDueDates('2027-01', pack).housing_levy).toBe('2027-02-11');
    expect(payrollDueDates('2026-03', pack).housing_levy).toBe('2026-04-15');
    expect(payrollDueDates('2026-04', pack).housing_levy).toBe('2026-05-14');
  });

  it('every month a pack covers has its due dates: no pack runs past the holiday list', () => {
    for (const p of KENYA_PAYROLL_RULE_PACKS) {
      expect(p.effectiveTo, `${p.id} must end, so it can't outrun the holiday list`).toBeDefined();
      for (let m = p.effectiveFrom.slice(0, 7); m <= p.effectiveTo!.slice(0, 7);) {
        const due = payrollDueDates(m, p);
        // Always after the 9th: nine working days take at least eleven calendar days.
        expect(due.housing_levy > due.paye, m).toBe(true);
        expect(Number(due.housing_levy.slice(8)), m).toBeLessThanOrEqual(17);
        const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
        m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
      }
    }
  });
});

describe('everything at once', () => {
  it('a resident with a disability certificate, a mortgage and a medical fund', () => {
    const r = pay(300_000, { disabilityExempt: true, mortgageInterestMinor: kes(30_000), postRetirementMedicalMinor: kes(15_000) });
    // 300,000 − 6,480 − 8,250 − 4,500 − 15,000 − 30,000 = 235,770; less 150,000 = 85,770.
    expect(r.taxablePay).toBe(kes(85_770));
    expect(r.paye).toBe(kes(2_400 + 2_083.25 + 0.3 * 53_437 - 2_400));
    expect(r.paye + r.nssf.employee + r.shif + r.housingLevy.employee + r.netPay).toBe(r.gross);
  });
  it('a non-resident in a second job: 35% on everything taxable, no reliefs', () => {
    const r = pay(80_000, { resident: false, employment: 'secondary', insurancePremiumsMinor: kes(5_000) });
    expect(r.taxablePay).toBe(kes(80_000 - 4_800 - 2_200 - 1_200));
    expect(r.paye).toBe(kes(0.35 * 71_800));
    expect([r.personalRelief, r.insuranceRelief]).toEqual([0, 0]);
  });
  it('gross pay always equals deductions plus net pay, whatever the case', () => {
    for (const g of [1, 9_000, 24_000, 77_777.77, 150_000, 499_999.99, 3_000_000]) {
      for (const extra of [{ resident: false }, { employment: 'secondary' as const }, { disabilityExempt: true }, { mortgageInterestMinor: kes(12_345.67) }, { postRetirementMedicalMinor: kes(20_000) }]) {
        const r = pay(g, extra);
        expect(r.paye + r.nssf.employee + r.shif + r.housingLevy.employee + r.netPay).toBe(r.gross);
        expect(r.paye).toBeGreaterThanOrEqual(0);
        expect(r.taxablePay).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
