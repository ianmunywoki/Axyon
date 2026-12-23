import { createHash } from 'node:crypto';
import {
  LedgerError, calculatePay, daysPaidInMonth, housingLevyReturnTotal, payrollDueDates, payrollEntry, payrollPaymentEntry, payrollRulesFor, proRate,
  type DaysPaid, type EmploymentType, type PayResult, type PayrollPaymentKind, type PayrollRulePack, type PayrollTotals,
} from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import type { PayDeduction, PayItem } from './people.js';
import { assertCan, type Actor } from './permissions.js';
import { getDetails } from './settings.js';
import { getPayrollSettings } from './payroll-settings.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// Kenyan payroll: a monthly pay run works out every employee with the rule pack in force
// (packages/ledger/src/rules/kenya-payroll.ts, draft until an accountant reviews it). Someone
// reviews it and adds one-off items; the owner approves it, which posts the journal; net pay and
// each amount owed are paid later. An approved run never changes: a mistake is corrected with a
// one-off item in the next run.

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const ITEM_KINDS = ['overtime', 'bonus', 'deduction', 'advance'] as const;
type ItemKind = (typeof ITEM_KINDS)[number];
export const PAYMENT_KINDS: readonly PayrollPaymentKind[] = ['net_pay', 'paye', 'nssf', 'pension_scheme', 'shif', 'housing_levy', 'nita', 'helb'];
const PAYMENT_NAMES: Record<PayrollPaymentKind, string> = {
  net_pay: 'Net pay', paye: 'PAYE', nssf: 'NSSF', pension_scheme: 'Pension scheme (NSSF Tier II)', shif: 'SHIF', housing_levy: 'Housing levy', nita: 'NITA levy', helb: 'HELB',
};

const periodEnd = (period: string) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
const periodStart = (period: string) => `${period}-01`;

function rulePackFor(period: string): PayrollRulePack {
  try {
    return payrollRulesFor(periodEnd(period));
  } catch (err) {
    if (err instanceof LedgerError) {
      throw unprocessable('NO_RULE_PACK', `Axyon has no payroll rules for ${period} yet (tax bands, NSSF limits and the rest), so it can’t work that month out. Ask RADD to add them.`);
    }
    throw err;
  }
}

const rulePackNote = (pack: PayrollRulePack) => ({
  id: pack.id,
  status: pack.status,
  reviewed: pack.status === 'approved',
  note: pack.status === 'approved' ? null : 'Draft figures: not yet reviewed by an accountant. Check them before you pay anyone.',
});

/* ------------------------------------------------------------ working out */

interface LineDetail {
  earnings: PayItem[];
  deductions: { label: string; kind: 'paye' | 'nssf' | 'shif' | 'housing_levy' | 'helb' | 'advance' | 'other'; amount: number }[];
  tax: {
    taxablePay: number; bands: PayResult['taxBands']; before: number; personalRelief: number; insuranceRelief: number; paye: number; deductionsBeforeTax: number;
    // From rule pack 2026.03 on (lines worked out before it have none of these).
    resident?: boolean; employment?: EmploymentType;
    /** NSSF and other pension, as far as the limit allows. */
    pension?: number; postRetirementMedical?: number; mortgageInterest?: number; disabilityExemption?: number;
    /** The exemption certificate the exemption rests on. On the payslip and the PAYE return; read with payroll:view or by the employee. */
    disabilityCertificate?: string | null;
  };
  nssf: PayResult['nssf'];
  /** Tier II (employee and employer together) contracted out to the company's pension scheme, when it has one. */
  nssfToScheme?: number;
  employer: { nssf: number; housingLevy: number; nita: number };
  helb: number;
  advances: number;
  otherDeductions: number;
  /** The days of the month paid for. Basic pay and allowances are for these days only (pro-rated before tax). */
  days?: DaysPaid;
}

interface Worked {
  basic: number;
  result: PayResult;
  detail: LineDetail;
  other: number;
  net: number;
}

/**
 * One employee's line: the rule pack's sums, then whatever else comes off their pay. Someone who
 * started or left during the month is paid basic pay and fixed allowances for the calendar days they
 * worked (`days`), before tax, so every statutory amount follows the pay actually earned. One-off
 * items and recurring deductions are not pro-rated.
 */
export interface MonthlyPay {
  basic: number; allowances: PayItem[]; deductions: PayDeduction[];
  /** Default: resident, in their main job. */
  resident?: boolean; employmentType?: EmploymentType;
  /** An exemption certificate that is valid for the month being paid (the caller checks the dates). */
  disabilityCertificate?: string | null;
  postRetirementMedical?: number; mortgageInterest?: number;
}

export function workOutLine(
  monthly: MonthlyPay,
  items: { kind: ItemKind; label: string; amount: number }[],
  pack: PayrollRulePack,
  days?: DaysPaid,
  /** The company pays NSSF Tier II to an approved pension scheme instead of to NSSF. */
  tier2ContractedOut = false,
): Worked {
  const part = days && days.worked < days.inMonth ? days : null;
  const pay = part
    ? { ...monthly, basic: proRate(monthly.basic, part), allowances: monthly.allowances.map((a) => ({ label: a.label, amount: proRate(a.amount, part) })) }
    : monthly;
  const extra = items.filter((i) => i.kind === 'overtime' || i.kind === 'bonus');
  const result = calculatePay(
    {
      basicMinor: pay.basic,
      allowancesMinor: pay.allowances.reduce((t, a) => t + a.amount, 0),
      otherEarningsMinor: extra.reduce((t, a) => t + a.amount, 0),
      resident: pay.resident ?? true,
      employment: pay.employmentType ?? 'primary',
      disabilityExempt: Boolean(pay.disabilityCertificate),
      // What the employee pays each month, whole: not pro-rated for part of a month, like their other deductions.
      postRetirementMedicalMinor: pay.postRetirementMedical ?? 0,
      mortgageInterestMinor: pay.mortgageInterest ?? 0,
    },
    pack,
  );
  const taken = [
    ...pay.deductions.map((d) => ({ label: d.label, kind: d.kind, amount: d.amount })),
    ...items.filter((i) => i.kind === 'deduction' || i.kind === 'advance').map((i) => ({ label: i.label, kind: i.kind === 'advance' ? ('advance' as const) : ('other' as const), amount: i.amount })),
  ];
  const of = (kind: string) => taken.filter((d) => d.kind === kind).reduce((t, d) => t + d.amount, 0);
  const other = taken.reduce((t, d) => t + d.amount, 0);
  const detail: LineDetail = {
    earnings: [{ label: 'Basic salary', amount: pay.basic }, ...pay.allowances, ...extra.map((e) => ({ label: e.label, amount: e.amount }))],
    deductions: [
      { label: 'PAYE', kind: 'paye', amount: result.paye },
      { label: 'NSSF', kind: 'nssf', amount: result.nssf.employee },
      { label: 'SHIF', kind: 'shif', amount: result.shif },
      { label: 'Housing levy', kind: 'housing_levy', amount: result.housingLevy.employee },
      ...taken,
    ],
    tax: {
      taxablePay: result.taxablePay, bands: result.taxBands, before: result.taxBeforeRelief, personalRelief: result.personalRelief,
      insuranceRelief: result.insuranceRelief, paye: result.paye, deductionsBeforeTax: result.deductionsBeforeTax,
      resident: result.resident, employment: result.employment, pension: result.pensionDeduction, postRetirementMedical: result.postRetirementMedical,
      mortgageInterest: result.mortgageInterest, disabilityExemption: result.disabilityExemption,
      disabilityCertificate: pay.disabilityCertificate ?? null,
    },
    nssf: result.nssf,
    ...(tier2ContractedOut && pack.nssf.tier2MayBeContractedOut ? { nssfToScheme: result.nssf.tier2 * 2 } : {}),
    employer: { nssf: result.nssf.employer, housingLevy: result.housingLevy.employer, nita: result.nita },
    helb: of('helb'),
    advances: of('advance'),
    otherDeductions: of('other'),
    ...(days ? { days } : {}),
  };
  return { basic: pay.basic, result, detail, other, net: result.netPay - other };
}

interface RunRow {
  id: string; period: string; pay_date: string; rule_pack: string; status: 'draft' | 'approved' | 'cancelled'; prepared_by: string; prepared_by_name: string;
  approved_by: string | null; approved_by_name: string | null; approved_at: string | null; self_approved: boolean; journal_entry_id: string | null; totals: Partial<PayrollTotals> & { employees?: number };
}
const RUN_COLUMNS = `r.id, r.period, r.pay_date::text as pay_date, r.rule_pack, r.status, r.prepared_by, (select u.display_name from users u where u.id = r.prepared_by) as prepared_by_name,
  r.approved_by, (select u.display_name from users u where u.id = r.approved_by) as approved_by_name, r.approved_at::text as approved_at, r.self_approved, r.journal_entry_id, r.totals`;

async function runRow(sql: Sql, id: string, lock = false): Promise<RunRow> {
  if (!isUuid(id)) throw notFound('That pay run');
  const { rows } = await sql.query<RunRow>(`select ${RUN_COLUMNS} from pay_runs r where r.id = $1::uuid${lock ? ' for update of r' : ''}`, [id]);
  if (!rows[0]) throw notFound('That pay run');
  return rows[0];
}

interface LineRow {
  id: string; employee_id: string; employee: { number: string; name: string; kraPin: string | null; nssfNumber: string | null; shifNumber: string | null; idNumber: string | null; jobTitle: string | null; division: string | null; payMethod: string | null; payTo: string | null };
  basic_minor: string; gross_minor: string; nssf_employee_minor: string; nssf_employer_minor: string; shif_minor: string; levy_employee_minor: string;
  levy_employer_minor: string; nita_minor: string; taxable_minor: string; paye_minor: string; other_deductions_minor: string; net_minor: string; detail: LineDetail;
  period: string; pay_date: string;
}
const LINE_COLUMNS = `id, employee_id, employee, basic_minor::text as basic_minor, gross_minor::text as gross_minor, nssf_employee_minor::text as nssf_employee_minor,
  nssf_employer_minor::text as nssf_employer_minor, shif_minor::text as shif_minor, levy_employee_minor::text as levy_employee_minor, levy_employer_minor::text as levy_employer_minor,
  nita_minor::text as nita_minor, taxable_minor::text as taxable_minor, paye_minor::text as paye_minor, other_deductions_minor::text as other_deductions_minor,
  net_minor::text as net_minor, detail, period, pay_date::text as pay_date`;

/** The ID number is kept on the line for the return files only: it is not sent with a run or a payslip. */
const withoutId = ({ idNumber: _id, ...rest }: LineRow['employee']) => rest;

const presentLine = (l: LineRow) => ({
  id: l.id, employeeId: l.employee_id, employee: withoutId(l.employee), basic: Number(l.basic_minor), gross: Number(l.gross_minor),
  nssf: Number(l.nssf_employee_minor), nssfEmployer: Number(l.nssf_employer_minor), shif: Number(l.shif_minor), housingLevy: Number(l.levy_employee_minor),
  housingLevyEmployer: Number(l.levy_employer_minor), nita: Number(l.nita_minor), taxablePay: Number(l.taxable_minor), paye: Number(l.paye_minor),
  otherDeductions: Number(l.other_deductions_minor), net: Number(l.net_minor), detail: l.detail,
});

function totalsOf(lines: LineRow[], pack: PayrollRulePack): PayrollTotals & { employees: number; nssfToScheme: number; housingLevyRounding: number } {
  const sum = (f: (l: LineRow) => number) => lines.reduce((t, l) => t + f(l), 0);
  const levy = sum((l) => Number(l.levy_employee_minor) + Number(l.levy_employer_minor));
  return {
    employees: lines.length,
    gross: sum((l) => Number(l.gross_minor)),
    paye: sum((l) => Number(l.paye_minor)),
    nssfEmployee: sum((l) => Number(l.nssf_employee_minor)),
    nssfEmployer: sum((l) => Number(l.nssf_employer_minor)),
    shif: sum((l) => Number(l.shif_minor)),
    housingLevyEmployee: sum((l) => Number(l.levy_employee_minor)),
    housingLevyEmployer: sum((l) => Number(l.levy_employer_minor)),
    nita: sum((l) => Number(l.nita_minor)),
    helb: sum((l) => l.detail.helb),
    advances: sum((l) => l.detail.advances),
    otherDeductions: sum((l) => l.detail.otherDeductions),
    netPay: sum((l) => Number(l.net_minor)),
    nssfToScheme: sum((l) => l.detail.nssfToScheme ?? 0),
    // The housing levy return is paid in whole shillings, rounded up; nobody's own amount changes.
    housingLevyRounding: housingLevyReturnTotal(levy, pack) - levy,
  };
}

/**
 * A fingerprint of everything an approver checks on a run: each line's figures and working, the
 * one-off items and the totals. The page sends back the one it showed, and approval is refused if
 * the run has changed since (someone added an item or recalculated in between).
 */
function runVersion(run: Pick<RunRow, 'period' | 'pay_date' | 'rule_pack'>, lines: LineRow[], items: { id: string; employee_id: string; kind: string; amount_minor: string }[]): string {
  const figures = [...lines].sort((a, b) => a.employee_id.localeCompare(b.employee_id)).map((l) => [
    l.employee_id, l.basic_minor, l.gross_minor, l.nssf_employee_minor, l.nssf_employer_minor, l.shif_minor, l.levy_employee_minor, l.levy_employer_minor,
    l.nita_minor, l.taxable_minor, l.paye_minor, l.other_deductions_minor, l.net_minor,
    l.detail.earnings.map((e) => [e.label, e.amount]), l.detail.deductions.map((d) => [d.label, d.kind, d.amount]),
    l.detail.days ? [l.detail.days.from, l.detail.days.to, l.detail.days.worked, l.detail.days.inMonth] : null,
    [l.detail.tax.resident ?? null, l.detail.tax.employment ?? null, l.detail.tax.disabilityExemption ?? 0, l.detail.tax.postRetirementMedical ?? 0, l.detail.tax.mortgageInterest ?? 0, l.detail.nssfToScheme ?? 0],
  ]);
  const extras = [...items].sort((a, b) => a.id.localeCompare(b.id)).map((i) => [i.id, i.employee_id, i.kind, i.amount_minor]);
  return createHash('sha256').update(JSON.stringify([run.period, run.pay_date, run.rule_pack, figures, extras, totalsOf(lines, rulePackFor(run.period))])).digest('hex');
}

async function itemsOf(sql: Sql, runId: string) {
  return (await sql.query<{ id: string; employee_id: string; kind: string; label: string; amount_minor: string }>(
    `select id, employee_id, kind, label, amount_minor::text as amount_minor from pay_run_items where run_id = $1::uuid order by created_at, id`, [runId])).rows;
}

/** Who is paid in a month: started by its end, not left before it began, and with pay set. */
async function payableEmployees(sql: Sql, period: string) {
  const { rows } = await sql.query<{
    id: string; employee_number: string; full_name: string; kra_pin: string | null; nssf_number: string | null; shif_number: string | null; id_number: string | null;
    job_title: string | null; division: string | null; pay_method: string | null; bank_name: string | null; bank_account: string | null; mpesa_phone: string | null;
    start_date: string; end_date: string | null; left_on: string | null; status: string;
    basic: string | null; allowances: PayItem[] | null; deductions: PayDeduction[] | null; resident: boolean | null; employment_type: EmploymentType | null;
    disability_cert_number: string | null; disability_cert_expires: string | null; post_retirement_medical: string | null; mortgage_interest: string | null;
  }>(
    `select e.id, e.employee_number, e.full_name, e.kra_pin, e.nssf_number, e.shif_number, e.id_number, e.job_title, e.division, e.pay_method, e.bank_name,
            e.bank_account, e.mpesa_phone, e.start_date::text as start_date, e.end_date::text as end_date, e.left_on::text as left_on, e.status,
            p.basic_salary_minor::text as basic, p.allowances, p.deductions, p.resident, p.employment_type, p.disability_cert_number,
            p.disability_cert_expires::text as disability_cert_expires, p.post_retirement_medical_minor::text as post_retirement_medical,
            p.mortgage_interest_minor::text as mortgage_interest
       from employees e left join employee_pay p on p.employee_id = e.id
      where e.start_date <= $2::date and (e.status <> 'left' or e.left_on >= $1::date) and (e.end_date is null or e.end_date >= $1::date)
      order by e.full_name`,
    [periodStart(period), periodEnd(period)],
  );
  return rows;
}

/** The last four characters of where pay goes: enough to recognise on a payslip, not enough to use. */
const maskTail = (v: string | null) => (v ? `••••${v.replace(/\s/g, '').slice(-4)}` : null);

async function writeLines(sql: Sql, actor: Actor, run: { id: string; period: string; payDate: string }, pack: PayrollRulePack, onlyEmployee?: string) {
  const employees = await payableEmployees(sql, run.period);
  const { rows: items } = await sql.query<{ employee_id: string; kind: ItemKind; label: string; amount_minor: string }>(
    `select employee_id, kind, label, amount_minor::text as amount_minor from pay_run_items where run_id = $1::uuid order by created_at`,
    [run.id],
  );
  const skipped: { number: string; name: string; why: string }[] = [];
  const notes: { number: string; name: string; note: string }[] = [];
  const contractedOut = (await getPayrollSettings(sql)).nssfTier2ContractedOut;
  // A run worked out again follows the rule pack of the day, and says which (drafts only: the database refuses the rest).
  await sql.query(`update pay_runs set rule_pack = $2 where id = $1::uuid and rule_pack <> $2`, [run.id, pack.id]);
  if (onlyEmployee) await sql.query(`delete from pay_run_lines where run_id = $1::uuid and employee_id = $2::uuid`, [run.id, onlyEmployee]);
  else await sql.query(`delete from pay_run_lines where run_id = $1::uuid`, [run.id]);
  for (const e of employees) {
    if (e.basic === null) {
      skipped.push({ number: e.employee_number, name: e.full_name, why: 'No pay is set for them yet' });
      continue;
    }
    // The last day of employment: the day they left, or the end of a contract, whichever comes first.
    const lastDay = [e.status === 'left' ? e.left_on : null, e.end_date].filter((d): d is string => Boolean(d)).sort()[0] ?? null;
    const days = daysPaidInMonth(run.period, e.start_date, lastDay);
    if (!days) continue;
    if (days.worked < days.inMonth) {
      const why = [days.from > periodStart(run.period) ? `started on ${days.from}` : null, days.to < periodEnd(run.period) ? `last day ${days.to}` : null].filter(Boolean).join(', ');
      notes.push({ number: e.employee_number, name: e.full_name, note: `Part of the month (${why}): basic pay and allowances are for ${days.worked} of ${days.inMonth} days, before tax.` });
    }
    if (!e.kra_pin) notes.push({ number: e.employee_number, name: e.full_name, note: 'No KRA PIN on record: the PAYE return needs one.' });
    // A disability exemption counts only while the certificate is valid to the end of the month being paid.
    const certificateValid = Boolean(e.disability_cert_number && e.disability_cert_expires && e.disability_cert_expires >= periodEnd(run.period));
    if (e.disability_cert_number && !certificateValid) {
      notes.push({ number: e.employee_number, name: e.full_name, note: `Their disability exemption certificate ran out on ${e.disability_cert_expires}, so no exemption is given this month. Record the renewed certificate, then work the run out again.` });
    }
    if (e.employment_type === 'secondary') notes.push({ number: e.employee_number, name: e.full_name, note: 'A second job: taxed at 35% of taxable pay with no personal relief, as KRA’s P10 return does. An accountant is still to confirm this rule.' });
    if (e.resident === false) notes.push({ number: e.employee_number, name: e.full_name, note: 'Not resident in Kenya for tax: no personal relief.' });
    if (onlyEmployee && e.id !== onlyEmployee) continue;
    const mine = items.filter((i) => i.employee_id === e.id).map((i) => ({ kind: i.kind, label: i.label, amount: Number(i.amount_minor) }));
    const w = workOutLine({
      basic: Number(e.basic), allowances: e.allowances ?? [], deductions: e.deductions ?? [], resident: e.resident ?? true, employmentType: e.employment_type ?? 'primary',
      disabilityCertificate: certificateValid ? e.disability_cert_number : null,
      postRetirementMedical: Number(e.post_retirement_medical ?? 0), mortgageInterest: Number(e.mortgage_interest ?? 0),
    }, mine, pack, days, contractedOut);
    const snapshot = {
      number: e.employee_number, name: e.full_name, kraPin: e.kra_pin, nssfNumber: e.nssf_number, shifNumber: e.shif_number, idNumber: e.id_number,
      jobTitle: e.job_title, division: e.division, payMethod: e.pay_method,
      payTo: e.pay_method === 'mpesa' ? maskTail(e.mpesa_phone) : e.pay_method === 'bank' ? [e.bank_name, maskTail(e.bank_account)].filter(Boolean).join(' ') : null,
    };
    await sql.query(
      `insert into pay_run_lines (company_id, run_id, employee_id, period, pay_date, employee, basic_minor, gross_minor, nssf_employee_minor, nssf_employer_minor,
                                  shif_minor, levy_employee_minor, levy_employer_minor, nita_minor, taxable_minor, paye_minor, other_deductions_minor, net_minor, detail)
       values ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6::jsonb, $7::bigint, $8::bigint, $9::bigint, $10::bigint, $11::bigint, $12::bigint, $13::bigint, $14::bigint,
               $15::bigint, $16::bigint, $17::bigint, $18::bigint, $19::jsonb)`,
      [actor.companyId, run.id, e.id, run.period, run.payDate, JSON.stringify(snapshot), w.basic, w.result.gross, w.result.nssf.employee, w.result.nssf.employer, w.result.shif,
        w.result.housingLevy.employee, w.result.housingLevy.employer, w.result.nita, w.result.taxablePay, w.result.paye, w.other, w.net, JSON.stringify(w.detail)],
    );
  }
  const lines = await linesOf(sql, run.id);
  await sql.query(`update pay_runs set totals = $2::jsonb where id = $1::uuid`, [run.id, JSON.stringify({ ...totalsOf(lines, pack), skipped, notes })]);
  return { lines, skipped, notes };
}

async function linesOf(sql: Sql, runId: string): Promise<LineRow[]> {
  return (await sql.query<LineRow>(`select ${LINE_COLUMNS} from pay_run_lines where run_id = $1::uuid order by employee->>'name'`, [runId])).rows;
}

/* --------------------------------------------------------------- pay runs */

/** What is owed from a run and what has been paid towards it, by kind. */
function owedFrom(totals: Partial<PayrollTotals>, paid: Map<string, number>) {
  const owed: Record<PayrollPaymentKind, number> = {
    net_pay: totals.netPay ?? 0,
    paye: totals.paye ?? 0,
    // Contracted-out Tier II is owed to the approved scheme, not to NSSF.
    nssf: (totals.nssfEmployee ?? 0) + (totals.nssfEmployer ?? 0) - (totals.nssfToScheme ?? 0),
    pension_scheme: totals.nssfToScheme ?? 0,
    shif: totals.shif ?? 0,
    // The return's total, in whole shillings (rounded up).
    housing_levy: (totals.housingLevyEmployee ?? 0) + (totals.housingLevyEmployer ?? 0) + (totals.housingLevyRounding ?? 0),
    nita: totals.nita ?? 0,
    helb: totals.helb ?? 0,
  };
  return PAYMENT_KINDS.filter((k) => owed[k] > 0).map((kind) => ({ kind, name: PAYMENT_NAMES[kind], owed: owed[kind], paid: paid.get(kind) ?? 0, left: owed[kind] - (paid.get(kind) ?? 0) }));
}

/** Can someone else approve payroll here? If not, the owner may approve a run they prepared, and the run says so. */
async function otherApprovers(sql: Sql, actor: Actor): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `select count(distinct m.user_id)::int as n from memberships m join role_permissions rp on rp.role_id = m.role_id join users u on u.id = m.user_id
      where m.status = 'active' and not u.is_agent and m.user_id <> $1::uuid and rp.module = 'payroll' and rp.action in ('approve', 'admin')`,
    [actor.userId],
  );
  return rows[0]!.n;
}

/**
 * Where a run's money goes, for the Pay Stack: net pay to staff; what is taken from pay for KRA,
 * the funds and others; and what the employer adds on top. Read from the run's stored totals.
 */
export function runParts(t: Partial<PayrollTotals>) {
  return {
    netPay: t.netPay ?? 0, paye: t.paye ?? 0, nssf: t.nssfEmployee ?? 0, shif: t.shif ?? 0, housingLevy: t.housingLevyEmployee ?? 0,
    helb: t.helb ?? 0, advances: t.advances ?? 0, otherDeductions: t.otherDeductions ?? 0,
    // The employer bears the rounding of the housing levy return (under a shilling).
    employer: { nssf: t.nssfEmployer ?? 0, housingLevy: (t.housingLevyEmployer ?? 0) + (t.housingLevyRounding ?? 0), nita: t.nita ?? 0 },
  };
}

export async function listPayRuns(sql: Sql, deps: Deps, actor: Actor) {
  assertCan(actor, 'payroll', 'view');
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<RunRow>(`select ${RUN_COLUMNS} from pay_runs r where r.status <> 'cancelled' order by r.period desc limit 120`);
  const { rows: paid } = await sql.query<{ run_id: string; kind: string; v: string }>(`select run_id, kind, sum(amount_minor)::text as v from payroll_payments group by 1, 2`);
  const month = today.slice(0, 7);
  let pack: ReturnType<typeof rulePackNote> | null = null;
  try {
    pack = rulePackNote(rulePackFor(month));
  } catch {
    pack = null;
  }
  return {
    today,
    suggestedPeriod: month,
    rulePack: pack,
    runs: rows.map((r) => {
      const mine = new Map(paid.filter((p) => p.run_id === r.id).map((p) => [p.kind, Number(p.v)]));
      const owed = r.status === 'approved' ? owedFrom(r.totals, mine) : [];
      // The earliest date anything from the run is due: the 9th. The housing levy follows on its ninth working day.
      const due = payrollDueDates(r.period, rulePackFor(r.period));
      return {
        id: r.id, period: r.period, payDate: r.pay_date, status: r.status, employees: r.totals.employees ?? 0, gross: r.totals.gross ?? 0, netPay: r.totals.netPay ?? 0,
        employerCost: (r.totals.nssfEmployer ?? 0) + (r.totals.housingLevyEmployer ?? 0) + (r.totals.housingLevyRounding ?? 0) + (r.totals.nita ?? 0),
        stillToPay: owed.reduce((t, o) => t + o.left, 0), statutoryDue: due.paye,
        parts: runParts(r.totals),
      };
    }),
    can: { create: actor.can('payroll', 'create') && actor.can('hr', 'view'), approve: actor.can('payroll', 'approve') },
  };
}

export async function getPayRun(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'payroll', 'view');
  const r = await runRow(sql, id);
  const pack = rulePackFor(r.period);
  const lines = await linesOf(sql, id);
  const items = await itemsOf(sql, id);
  const { rows: payments } = await sql.query<{ id: string; kind: PayrollPaymentKind; payment_date: string; channel: string; reference: string | null; amount_minor: string }>(
    `select id, kind, payment_date::text as payment_date, channel, reference, amount_minor::text as amount_minor from payroll_payments where run_id = $1::uuid order by payment_date, created_at`, [id]);
  const paid = new Map<string, number>();
  for (const p of payments) paid.set(p.kind, (paid.get(p.kind) ?? 0) + Number(p.amount_minor));
  const due = payrollDueDates(r.period, pack);
  const extras = r.totals as { skipped?: unknown[]; notes?: unknown[] };
  const canApprove = actor.can('payroll', 'approve');
  const ownRun = r.prepared_by === actor.userId;
  // An approved run shows what was posted: a run approved before the levy was rounded has no rounding.
  const worked = totalsOf(lines, pack);
  const totals = r.status === 'approved' ? { ...worked, housingLevyRounding: r.totals.housingLevyRounding ?? 0, nssfToScheme: r.totals.nssfToScheme ?? 0 } : worked;
  const dueFor = (kind: PayrollPaymentKind) => (kind === 'net_pay' || kind === 'helb' || kind === 'pension_scheme' ? null : due[kind]);
  const sole = canApprove && ownRun && r.status === 'draft' ? (await otherApprovers(sql, actor)) === 0 && actor.isOwner : false;
  return {
    run: {
      id: r.id, period: r.period, payDate: r.pay_date, journalDate: periodEnd(r.period), status: r.status, preparedBy: r.prepared_by_name, approvedBy: r.approved_by_name,
      approvedAt: r.approved_at, selfApproved: r.self_approved, journalEntryId: r.journal_entry_id,
      // Sent back when approving, so the approval covers exactly these figures.
      version: runVersion(r, lines, items),
    },
    rulePack: rulePackNote(pack),
    totals,
    lines: lines.map(presentLine),
    items: items.map((i) => ({ id: i.id, employeeId: i.employee_id, kind: i.kind, label: i.label, amount: Number(i.amount_minor) })),
    skipped: extras.skipped ?? [],
    notes: extras.notes ?? [],
    owed: r.status === 'approved' ? owedFrom(r.totals, paid).map((o) => ({ ...o, dueDate: dueFor(o.kind) })) : [],
    payments: payments.map((p) => ({ id: p.id, kind: p.kind, name: PAYMENT_NAMES[p.kind], date: p.payment_date, channel: p.channel, reference: p.reference, amount: Number(p.amount_minor) })),
    can: {
      change: r.status === 'draft' && actor.can('payroll', 'create'),
      approve: r.status === 'draft' && canApprove && (!ownRun || sole),
      // Why the Approve button is missing or what approving alone means: shown on the page.
      approveNote: r.status !== 'draft' || !canApprove ? null
        : ownRun && !sole ? 'You prepared this run, so someone else who approves payroll must approve it.'
        : ownRun ? 'You prepared this run and you are the only person who can approve payroll. If you approve it, the run will say that one person did both.'
        : null,
      pay: r.status === 'approved' && canApprove,
      export: r.status === 'approved' && actor.can('payroll', 'export'),
    },
  };
}

export async function createPayRun(sql: Sql, deps: Deps, actor: Actor, input: { period?: string; payDate?: string }) {
  assertCan(actor, 'payroll', 'create');
  // Working out a run reads every employee's record, so the preparer needs that too.
  assertCan(actor, 'hr', 'view');
  const period = String(input?.period ?? '');
  if (!PERIOD.test(period)) throw badRequest('INVALID_PERIOD', 'Choose the month to pay, like 2026-12');
  const today = kenyaDate(deps.now());
  if (period > today.slice(0, 7)) throw badRequest('INVALID_PERIOD', 'That month hasn’t started yet');
  const pack = rulePackFor(period);
  const payDate = input?.payDate ? assertDate(input.payDate, 'Pay date') : periodEnd(period);
  if (payDate < periodStart(period)) throw badRequest('INVALID_DATE', 'The pay date can’t be before the month being paid');
  await lockCompany(sql, actor.companyId);
  const ledger = await ledgerFor(sql, actor.companyId);
  if (ledger.periodLockedThrough && periodEnd(period) <= ledger.periodLockedThrough) {
    throw unprocessable('PERIOD_LOCKED', `The books are locked through ${ledger.periodLockedThrough}, so payroll for ${period} can’t be posted. Ask the owner to reopen the books first.`);
  }
  const id = deps.newId();
  try {
    await sql.query(`insert into pay_runs (id, company_id, period, pay_date, rule_pack, prepared_by, created_at) values ($1::uuid, $2::uuid, $3, $4::date, $5, $6::uuid, $7::timestamptz)`,
      [id, actor.companyId, period, payDate, pack.id, actor.userId, deps.now().toISOString()]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('RUN_EXISTS', `There is already a pay run for ${period}. Open it, or cancel it if it is still a draft.`);
    throw err;
  }
  const { lines } = await writeLines(sql, actor, { id, period, payDate }, pack);
  if (lines.length === 0) throw unprocessable('NOBODY_TO_PAY', `Nobody can be paid for ${period} yet. Add employees and set their pay first.`);
  await audit(sql, actor, 'payroll.run_created', 'pay_run', id, { period, employees: lines.length, rulePack: pack.id });
  return getPayRun(sql, deps, actor, id);
}

async function draftRun(sql: Sql, id: string): Promise<RunRow> {
  const r = await runRow(sql, id, true);
  if (r.status !== 'draft') throw conflict('RUN_FINAL', `The pay run for ${r.period} is ${r.status} and can no longer be changed. Correct a mistake with a one-off item in the next run.`);
  return r;
}

/** Work the whole run out again from the employees' current pay (after someone's pay or record was corrected). */
export async function recalculatePayRun(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'payroll', 'create');
  assertCan(actor, 'hr', 'view');
  const r = await draftRun(sql, id);
  await writeLines(sql, actor, { id, period: r.period, payDate: r.pay_date }, rulePackFor(r.period));
  return getPayRun(sql, deps, actor, id);
}

/** Nobody changes their own pay, one-off items included, except the owner. The database checks this again. */
async function assertNotOwnPay(sql: Sql, actor: Actor, employeeId: string) {
  if (actor.isOwner) return;
  const { rows } = await sql.query(`select 1 from employees where id = $1::uuid and user_id = $2::uuid`, [employeeId, actor.userId]);
  if (rows[0]) throw forbidden('You can’t change your own pay, one-off items included. Ask someone else who runs payroll, or the owner.');
}

export async function addPayRunItem(sql: Sql, deps: Deps, actor: Actor, id: string, input: { employeeId?: string; kind?: string; label?: string; amount?: number }) {
  assertCan(actor, 'payroll', 'create');
  assertCan(actor, 'hr', 'view');
  const r = await draftRun(sql, id);
  const kind = input?.kind as ItemKind;
  if (!ITEM_KINDS.includes(kind)) throw badRequest('INVALID_ITEM', 'A one-off item is overtime, a bonus, a deduction or an advance taken back');
  const label = optionalText(input?.label, 80, 'Description') ?? { overtime: 'Overtime', bonus: 'Bonus', deduction: 'Deduction', advance: 'Advance taken back' }[kind];
  const amount = assertAmount(input?.amount, 'Amount');
  if (!isUuid(input?.employeeId)) throw badRequest('INVALID_ITEM', 'Choose the employee');
  const { rows } = await sql.query(`select 1 from pay_run_lines where run_id = $1::uuid and employee_id = $2::uuid`, [id, input.employeeId]);
  if (!rows[0]) throw badRequest('INVALID_ITEM', 'That employee is not in this pay run');
  await assertNotOwnPay(sql, actor, input.employeeId);
  await sql.query(`insert into pay_run_items (company_id, run_id, employee_id, kind, label, amount_minor, created_by) values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::bigint, $7::uuid)`,
    [actor.companyId, id, input.employeeId, kind, label, amount, actor.userId]);
  await writeLines(sql, actor, { id, period: r.period, payDate: r.pay_date }, rulePackFor(r.period), input.employeeId);
  await audit(sql, actor, 'payroll.item_added', 'pay_run', id, { period: r.period, kind });
  return getPayRun(sql, deps, actor, id);
}

export async function removePayRunItem(sql: Sql, deps: Deps, actor: Actor, id: string, itemId: string) {
  assertCan(actor, 'payroll', 'create');
  assertCan(actor, 'hr', 'view');
  const r = await draftRun(sql, id);
  if (!isUuid(itemId)) throw notFound('That item');
  const { rows: found } = await sql.query<{ employee_id: string }>(`select employee_id from pay_run_items where id = $1::uuid and run_id = $2::uuid`, [itemId, id]);
  if (!found[0]) throw notFound('That item');
  await assertNotOwnPay(sql, actor, found[0].employee_id);
  const { rows } = await sql.query<{ employee_id: string }>(`delete from pay_run_items where id = $1::uuid and run_id = $2::uuid returning employee_id`, [itemId, id]);
  if (!rows[0]) throw notFound('That item');
  await writeLines(sql, actor, { id, period: r.period, payDate: r.pay_date }, rulePackFor(r.period), rows[0].employee_id);
  await audit(sql, actor, 'payroll.item_removed', 'pay_run', id, { period: r.period });
  return getPayRun(sql, deps, actor, id);
}

export async function cancelPayRun(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'payroll', 'create');
  const r = await draftRun(sql, id);
  await sql.query(`update pay_runs set status = 'cancelled' where id = $1::uuid`, [id]);
  await audit(sql, actor, 'payroll.run_cancelled', 'pay_run', id, { period: r.period });
  return { id, status: 'cancelled' };
}

/**
 * Approve a run: it posts the payroll journal, releases the payslips and becomes final.
 * Separation of duties: whoever prepared the run does not approve it. The one exception is a
 * company where the owner is the only person who can approve payroll; then the run records that
 * one person did both, and every page that shows the run says so.
 */
export async function approvePayRun(sql: Sql, deps: Deps, actor: Actor, id: string, input: { version?: unknown } = {}) {
  if (!actor.can('payroll', 'approve')) throw forbidden('Only the owner approves a pay run, unless the owner has given that to another role.');
  const seen = input?.version;
  await lockCompany(sql, actor.companyId);
  const r = await draftRun(sql, id);
  let selfApproved = false;
  if (r.prepared_by === actor.userId) {
    if (!actor.isOwner || (await otherApprovers(sql, actor)) > 0) {
      throw forbidden('You prepared this pay run, so someone else must approve it. Whoever prepares payroll doesn’t approve it.');
    }
    selfApproved = true;
  }
  const lines = await linesOf(sql, id);
  // The approval covers exactly the figures the approver checked. The run row is locked (draftRun), and
  // every change to its lines or items locks it first, so nothing can slip in between this and posting.
  if (typeof seen !== 'string' || !/^[0-9a-f]{64}$/.test(seen)) {
    throw badRequest('INVALID_VERSION', 'Open the pay run and approve it from there, so Axyon knows which figures you checked.');
  }
  if (seen !== runVersion(r, lines, await itemsOf(sql, id))) {
    throw conflict('RUN_CHANGED', 'This pay run changed since you opened it. Check it again, then approve.');
  }
  if (lines.length === 0) throw unprocessable('NOBODY_TO_PAY', 'This pay run has nobody in it');
  const short = lines.find((l) => Number(l.net_minor) < 0);
  if (short) throw unprocessable('NEGATIVE_NET_PAY', `${short.employee.name}’s deductions are more than their pay this month. Lower a deduction before approving.`);
  const totals = totalsOf(lines, rulePackFor(r.period));
  const { employees: _n, ...forJournal } = totals;
  const ledger = await ledgerFor(sql, actor.companyId);
  let entryId: string;
  try {
    // The journal's own approver field needs two different people (a database rule); a run approved alone records that on the run instead.
    entryId = await postEntry(sql, deps, ledger, actor, payrollEntry({ id, period: r.period, date: periodEnd(r.period), totals: forJournal, preparedBy: r.prepared_by, ...(selfApproved ? {} : { approvedBy: actor.userId }) }));
  } catch (err) {
    if ((err as { code?: string }).code === 'PERIOD_LOCKED') throw unprocessable('PERIOD_LOCKED', `The books are locked for ${r.period}, so this pay run can’t be posted. Ask the owner to reopen the books first.`);
    throw err;
  }
  const extras = r.totals as { skipped?: unknown; notes?: unknown };
  await sql.query(`update pay_run_lines set released = true where run_id = $1::uuid`, [id]);
  await sql.query(
    `update pay_runs set status = 'approved', approved_by = $2::uuid, approved_at = $3::timestamptz, self_approved = $4, journal_entry_id = $5::uuid, totals = $6::jsonb where id = $1::uuid`,
    [id, actor.userId, deps.now().toISOString(), selfApproved, entryId, JSON.stringify({ ...totals, skipped: extras.skipped ?? [], notes: extras.notes ?? [] })],
  );
  // Totals only: the audit log is read by more people than may read anyone's pay.
  await audit(sql, actor, 'payroll.run_approved', 'pay_run', id, { period: r.period, employees: totals.employees, selfApproved, rulePack: r.rule_pack });
  return getPayRun(sql, deps, actor, id);
}

/** Record paying net salaries, or one of the amounts owed from an approved run. In parts if need be, never more than is left. */
export async function recordPayrollPayment(sql: Sql, deps: Deps, actor: Actor, id: string, input: { kind?: string; date?: string; channel?: string; reference?: string | null; amount?: number }) {
  if (!actor.can('payroll', 'approve')) throw forbidden('Only people who approve payroll can record paying it. Ask the owner.');
  const kind = input?.kind as PayrollPaymentKind;
  if (!PAYMENT_KINDS.includes(kind)) throw badRequest('INVALID_PAYMENT', 'Choose what was paid: net pay, PAYE, NSSF, the pension scheme, SHIF, the housing levy, NITA or HELB');
  const date = assertDate(input?.date, 'Payment date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'A payment can’t be dated in the future');
  const channel = input?.channel;
  if (channel !== 'bank' && channel !== 'mpesa') throw badRequest('INVALID_CHANNEL', 'Paid from the bank or M-Pesa');
  const reference = optionalText(input?.reference, 80, 'Reference');
  const amount = assertAmount(input?.amount, 'Amount');
  await lockCompany(sql, actor.companyId);
  const r = await runRow(sql, id);
  if (r.status !== 'approved') throw conflict('RUN_NOT_APPROVED', 'Nothing is owed from this pay run until it is approved');
  if (date < periodStart(r.period)) throw badRequest('INVALID_DATE', 'The payment can’t be before the month it pays');
  const { rows: paidRows } = await sql.query<{ kind: string; v: string }>(`select kind, sum(amount_minor)::text as v from payroll_payments where run_id = $1::uuid group by 1`, [id]);
  const owed = owedFrom(r.totals, new Map(paidRows.map((p) => [p.kind, Number(p.v)]))).find((o) => o.kind === kind);
  if (!owed || owed.left <= 0) throw conflict('NOTHING_OWED', `Nothing is left to pay for ${PAYMENT_NAMES[kind]} from this run`);
  if (amount > owed.left) throw badRequest('TOO_MUCH', `Only ${(owed.left / 100).toFixed(2)} is left to pay for ${PAYMENT_NAMES[kind]} from this run`);
  const ledger = await ledgerFor(sql, actor.companyId);
  const paymentId = deps.newId();
  const entryId = await postEntry(sql, deps, ledger, actor, payrollPaymentEntry({ id: paymentId, runId: id, period: r.period, kind, date, from: channel, amount, preparedBy: actor.userId }));
  await sql.query(
    `insert into payroll_payments (id, company_id, run_id, kind, payment_date, channel, reference, amount_minor, journal_entry_id, created_by, created_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6, $7, $8::bigint, $9::uuid, $10::uuid, $11::timestamptz)`,
    [paymentId, actor.companyId, id, kind, date, channel, reference, amount, entryId, actor.userId, deps.now().toISOString()],
  );
  await audit(sql, actor, 'payroll.paid', 'pay_run', id, { period: r.period, kind, amount, channel });
  return getPayRun(sql, deps, actor, id);
}

/* --------------------------------------------------------------- payslips */

async function payslipFrom(sql: Sql, line: LineRow, run: { status: string; selfApproved: boolean; preparedBy: string | null; approvedBy: string | null; rulePack: string } | null) {
  const company = await getDetails(sql);
  const pack = rulePackFor(line.period);
  return {
    company: { name: company.tradingName ?? company.legalName, legalName: company.legalName, kraPin: company.kraPin, address: company.address, phone: company.phone, email: company.email },
    period: line.period,
    payDate: line.pay_date,
    ...presentLine(line),
    draft: run ? run.status !== 'approved' : false,
    approval: run ? { preparedBy: run.preparedBy, approvedBy: run.approvedBy, selfApproved: run.selfApproved } : null,
    rulePack: rulePackNote(pack),
  };
}

/** One employee's payslip from a run, for someone who runs payroll. */
export async function getPayslip(sql: Sql, actor: Actor, runId: string, lineId: string) {
  assertCan(actor, 'payroll', 'view');
  const r = await runRow(sql, runId);
  if (!isUuid(lineId)) throw notFound('That payslip');
  const { rows } = await sql.query<LineRow>(`select ${LINE_COLUMNS} from pay_run_lines where id = $1::uuid and run_id = $2::uuid`, [lineId, runId]);
  if (!rows[0]) throw notFound('That payslip');
  return payslipFrom(sql, rows[0], { status: r.status, selfApproved: r.self_approved, preparedBy: r.prepared_by_name, approvedBy: r.approved_by_name, rulePack: r.rule_pack });
}

/** The signed-in employee's own payslip. Only from an approved run, and only theirs (the database checks both again). */
export async function getMyPayslip(sql: Sql, actor: Actor, lineId: string) {
  if (!isUuid(lineId)) throw notFound('That payslip');
  const { rows } = await sql.query<LineRow>(
    `select ${LINE_COLUMNS} from pay_run_lines l where l.id = $1::uuid and l.released
        and exists (select 1 from employees e where e.id = l.employee_id and e.user_id = $2::uuid)`,
    [lineId, actor.userId],
  );
  if (!rows[0]) throw notFound('That payslip');
  return payslipFrom(sql, rows[0], null);
}

/* ---------------------------------------------------------------- returns */

/** A CSV cell: quoted when needed, and never starting a formula in a spreadsheet. */
export function csvCell(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (rows: (string | number | null | undefined)[][]) => `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
const money = (minor: number) => (minor / 100).toFixed(2);

export const RETURN_KINDS = ['paye', 'shif', 'nssf', 'housing_levy'] as const;
export type ReturnKind = (typeof RETURN_KINDS)[number];

/** The header row of the PAYE (P10) file: sheet B of KRA's simplified PAYE return, field by field. */
export const P10_COLUMNS = [
  'PIN of Employee', 'Name of Employee', 'Residential Status', 'Type of Employee', 'Person with Disability', 'Exemption Certificate Number', 'Total Cash Pay',
  'Value of Car Benefit', 'Meals', 'Non-Cash Benefits', 'Value of Housing', 'Other Benefits', 'SHIF', 'NSSF and Pension Contributions', 'Post Retirement Medical Fund',
  'Mortgage Interest', 'Affordable Housing Levy', 'Exemption for Persons with Disability', 'Taxable Pay', 'Tax Payable', 'Personal Relief', 'Insurance Relief',
  'PAYE Tax (Self Assessed)',
] as const;
/** The header row of the housing levy file: sheet M of KRA's P10 workbook (v26.0.9, read 17 Dec 2026). */
export const HOUSING_LEVY_COLUMNS = ['Member Number (ID Number)', 'Member Name', 'KRA PIN', 'Gross Salary', 'Basic Salary', 'Member Contribution - Housing Levy (A)', 'Employer Contribution (B)', 'Total Contribution (A+B) (Ksh)'] as const;

/**
 * Files to help fill in the monthly returns. TO VERIFY, all of them: the official upload templates
 * were not all read (10 and 17 Dec 2026).
 *  - paye: the fields of Sheet B (employee details) of KRA's PAYE return, in the order KRA's
 *    "Step by step guide for the simplified PAYE return" walks through them (read 10 and 17 Dec 2026). The
 *    guide does not print the sheet's header row, and iTax's own CSV import has its own layout.
 *    Residential status, type of employee and disability are the employee's own (0025); the words are
 *    the ones KRA's P10 workbook uses ("Resident", "Non-Resident", "Primary Employee", "Secondary
 *    Employee"). The exemption certificate number and the exemption amount are from the workbook's
 *    sheet C (persons with disability); where the simplified sheet puts them was not seen.
 *  - housing_levy: sheet M of KRA's P10 workbook v26.0.9 (read 17 Dec 2026): one row a person with
 *    their own amounts to the cent, and the "Sum of Total Contribution" rounded UP to the shilling.
 *  - shif: the fields a SHA employer schedule row holds according to a third-party guide
 *    (paybillke.com, read 10 Dec 2026): ID, names, gross pay, contribution, period. Not the portal's template.
 *  - nssf: the usual employer return fields (payroll number, names, ID, KRA PIN, NSSF number, gross
 *    pay, contributions by tier). The NSSF self-service guide was found but not read.
 * Each file starts with a header row, which the official uploads may not want.
 */
export async function payrollReturn(sql: Sql, actor: Actor, runId: string, kind: string) {
  assertCan(actor, 'payroll', 'export');
  if (!RETURN_KINDS.includes(kind as ReturnKind)) throw notFound('That return');
  const r = await runRow(sql, runId);
  if (r.status !== 'approved') throw conflict('RUN_NOT_APPROVED', 'Returns come from an approved pay run. Approve this one first.');
  const lines = await linesOf(sql, runId);
  let rows: (string | number | null)[][];
  if (kind === 'paye') {
    rows = [
      [...P10_COLUMNS],
      ...lines.map((l) => {
        const t = l.detail.tax;
        // A line worked out before rule pack 2026.03 has no type: a second job then showed only as "no personal relief".
        const secondary = t.employment ? t.employment === 'secondary' : !(t.personalRelief > 0 || t.before === 0);
        return [l.employee.kraPin, l.employee.name, t.resident === false ? 'Non-Resident' : 'Resident', secondary ? 'Secondary Employee' : 'Primary Employee',
          t.disabilityCertificate ? 'Yes' : 'No', t.disabilityCertificate ?? '', money(Number(l.gross_minor)), '0.00', '0.00', '0.00', '0.00', '0.00',
          money(Number(l.shif_minor)), money(Number(l.nssf_employee_minor)), money(t.postRetirementMedical ?? 0), money(t.mortgageInterest ?? 0),
          money(Number(l.levy_employee_minor)), money(t.disabilityExemption ?? 0), money(Number(l.taxable_minor)), money(t.before), money(t.personalRelief),
          money(t.insuranceRelief), money(Number(l.paye_minor))];
      }),
    ];
  } else if (kind === 'housing_levy') {
    const total = lines.reduce((sum, l) => sum + Number(l.levy_employee_minor) + Number(l.levy_employer_minor), 0);
    rows = [
      [...HOUSING_LEVY_COLUMNS],
      ...lines.map((l) => [l.employee.idNumber, l.employee.name, l.employee.kraPin, money(Number(l.gross_minor)), money(Number(l.basic_minor)), money(Number(l.levy_employee_minor)),
        money(Number(l.levy_employer_minor)), money(Number(l.levy_employee_minor) + Number(l.levy_employer_minor))]),
      // What is paid: the total in whole shillings, rounded up (the employer bears the difference).
      ['Sum of Total Contribution', '', '', '', '', '', '', money(housingLevyReturnTotal(total, rulePackFor(r.period)))],
    ];
  } else if (kind === 'shif') {
    rows = [
      ['Payroll Number', 'ID Number', 'Name of Employee', 'SHIF Number', 'KRA PIN', 'Gross Pay', 'SHIF Contribution', 'Period'],
      ...lines.map((l) => [l.employee.number, l.employee.idNumber, l.employee.name, l.employee.shifNumber, l.employee.kraPin, money(Number(l.gross_minor)), money(Number(l.shif_minor)), l.period]),
    ];
  } else {
    rows = [
      ['Payroll Number', 'Name of Employee', 'ID Number', 'KRA PIN', 'NSSF Number', 'Gross Pay', 'Employee Tier I', 'Employee Tier II', 'Employer Tier I', 'Employer Tier II', 'Total Contribution', 'Period'],
      // Tier II contracted out to an approved scheme stays off NSSF's return: it is paid to the scheme.
      ...lines.map((l) => {
        const tier2 = (l.detail.nssfToScheme ?? 0) > 0 ? 0 : l.detail.nssf.tier2;
        return [l.employee.number, l.employee.name, l.employee.idNumber, l.employee.kraPin, l.employee.nssfNumber, money(Number(l.gross_minor)), money(l.detail.nssf.tier1), money(tier2),
          money(l.detail.nssf.tier1), money(tier2), money(Number(l.nssf_employee_minor) + Number(l.nssf_employer_minor) - (l.detail.nssfToScheme ?? 0)), l.period];
      }),
    ];
  }
  // Who took a file of everyone's pay and ID numbers, and when.
  await audit(sql, actor, 'payroll.return_exported', 'pay_run', runId, { period: r.period, kind, employees: lines.length });
  return { filename: `${kind.replace('_', '-')}-return-${r.period}.csv`, csv: csv(rows), toVerify: true };
}

/**
 * For Home's tax calendar: what approved pay runs still owe KRA, NSSF and SHA, by due date. The
 * housing levy has its own date (the ninth working day), so it is kept apart. Only for payroll:view.
 */
export async function payrollDueByDate(sql: Sql, actor: Actor): Promise<{ payrollTax: Map<string, number>; housingLevy: Map<string, number> }> {
  const out = { payrollTax: new Map<string, number>(), housingLevy: new Map<string, number>() };
  if (!actor.can('payroll', 'view')) return out;
  const { rows } = await sql.query<{ id: string; period: string; totals: Partial<PayrollTotals> }>(`select id, period, totals from pay_runs where status = 'approved' order by period desc limit 6`);
  if (rows.length === 0) return out;
  const { rows: paid } = await sql.query<{ run_id: string; kind: string; v: string }>(`select run_id, kind, sum(amount_minor)::text as v from payroll_payments group by 1, 2`);
  for (const r of rows) {
    let due: ReturnType<typeof payrollDueDates>;
    try {
      due = payrollDueDates(r.period, rulePackFor(r.period));
    } catch {
      continue;
    }
    const owed = owedFrom(r.totals, new Map(paid.filter((p) => p.run_id === r.id).map((p) => [p.kind, Number(p.v)])));
    const left = (kinds: string[]) => owed.filter((o) => kinds.includes(o.kind)).reduce((t, o) => t + o.left, 0);
    const taxes = left(['paye', 'shif', 'nssf', 'nita']);
    const levy = left(['housing_levy']);
    if (taxes > 0) out.payrollTax.set(due.paye, (out.payrollTax.get(due.paye) ?? 0) + taxes);
    if (levy > 0) out.housingLevy.set(due.housing_levy, (out.housingLevy.get(due.housing_levy) ?? 0) + levy);
  }
  return out;
}
