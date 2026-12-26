import { KENYA_LEAVE_RULES, annualLeaveAccrued, leaveDays, type LeaveRule } from '@axyon/ledger';
import { pgCode, type Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit } from './books.js';
import { assertLeaverClear } from './equipment.js';
import { assertCan, type Actor } from './permissions.js';
import { EMAIL, assertAmount, assertDate, isUuid, kenyaDate, optionalBool, optionalText } from './validate.js';

// People: employee records, pay details, leave, and what an employee sees of their own.
//
// This is sensitive personal data (Data Protection Act 2019). Every function checks the role first,
// and the database checks it again row by row (migrations/0016). Salaries live in their own table and
// are returned only to someone with payroll:view, or to the employee they belong to. Nothing personal
// goes into the audit log or the activity feed: only the employee number and what kind of change it was.

const CONTRACTS = ['permanent', 'fixed_term', 'casual'] as const;
const STATUSES = ['active', 'on_leave', 'left'] as const;
/** An individual's KRA PIN starts with A (a company's starts with P). */
const PERSON_PIN = /^A[0-9]{9}[A-Z]$/;
const PHONE = /^\+?[0-9][0-9 ]{6,18}$/;
const EMPLOYEE_NUMBER = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,19}$/;
const DEDUCTION_KINDS = ['helb', 'advance', 'other'] as const;

export interface PayItem { label: string; amount: number }
export interface PayDeduction extends PayItem { kind: (typeof DEDUCTION_KINDS)[number] }

interface EmployeeRow {
  id: string; employee_number: string; full_name: string; id_type: string; id_number: string | null; date_of_birth: string | null;
  phone: string | null; email: string | null; next_of_kin_name: string | null; next_of_kin_phone: string | null; next_of_kin_relation: string | null;
  job_title: string | null; division: string | null; start_date: string; contract_type: string; end_date: string | null;
  kra_pin: string | null; nssf_number: string | null; shif_number: string | null; pay_method: string | null; bank_name: string | null;
  bank_branch: string | null; bank_account: string | null; mpesa_phone: string | null; status: string; left_on: string | null;
  left_reason: string | null; user_id: string | null; account_email: string | null;
}

const EMPLOYEE_COLUMNS = `e.id, e.employee_number, e.full_name, e.id_type, e.id_number, e.date_of_birth::text as date_of_birth, e.phone, e.email,
  e.next_of_kin_name, e.next_of_kin_phone, e.next_of_kin_relation, e.job_title, e.division, e.start_date::text as start_date, e.contract_type,
  e.end_date::text as end_date, e.kra_pin, e.nssf_number, e.shif_number, e.pay_method, e.bank_name, e.bank_branch, e.bank_account, e.mpesa_phone,
  e.status, e.left_on::text as left_on, e.left_reason, e.user_id, (select u.email from users u where u.id = e.user_id) as account_email`;

const present = (r: EmployeeRow) => ({
  id: r.id, number: r.employee_number, name: r.full_name, idType: r.id_type, idNumber: r.id_number, dateOfBirth: r.date_of_birth,
  phone: r.phone, email: r.email, nextOfKin: { name: r.next_of_kin_name, phone: r.next_of_kin_phone, relation: r.next_of_kin_relation },
  jobTitle: r.job_title, division: r.division, startDate: r.start_date, contractType: r.contract_type, endDate: r.end_date,
  kraPin: r.kra_pin, nssfNumber: r.nssf_number, shifNumber: r.shif_number,
  payMethod: r.pay_method, bankName: r.bank_name, bankBranch: r.bank_branch, bankAccount: r.bank_account, mpesaPhone: r.mpesa_phone,
  status: r.status, leftOn: r.left_on, leftReason: r.left_reason, account: r.user_id ? { userId: r.user_id, email: r.account_email } : null,
});

async function employeeRow(sql: Sql, id: string): Promise<EmployeeRow> {
  if (!isUuid(id)) throw notFound('That employee');
  const { rows } = await sql.query<EmployeeRow>(`select ${EMPLOYEE_COLUMNS} from employees e where e.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('That employee');
  return rows[0];
}

/* ------------------------------------------------------------------ input */

export interface EmployeeInput {
  number?: string; name?: string; idType?: string; idNumber?: string | null; dateOfBirth?: string | null; phone?: string | null; email?: string | null;
  nextOfKin?: { name?: string | null; phone?: string | null; relation?: string | null } | null;
  jobTitle?: string | null; division?: string | null; startDate?: string; contractType?: string; endDate?: string | null;
  kraPin?: string | null; nssfNumber?: string | null; shifNumber?: string | null;
  payMethod?: string | null; bankName?: string | null; bankBranch?: string | null; bankAccount?: string | null; mpesaPhone?: string | null;
  status?: string; leftOn?: string | null; leftReason?: string | null;
  /** Marking someone as left while they still hold company equipment: the owner's reason for going ahead. */
  equipmentOverride?: { reason?: string } | null;
  pay?: PayInput;
}
export interface PayInput {
  basicSalary?: number; allowances?: unknown; deductions?: unknown;
  /** Resident in Kenya for tax (default true). Only residents get personal and insurance relief. */
  resident?: boolean;
  /** 'primary' (the main job, the default) or 'secondary' (a second job). */
  employmentType?: string;
  /** Before 17 Dec 2026 a second job was sent as `personalRelief: false`. Still read, when `employmentType` is not sent. */
  personalRelief?: boolean;
  /** KRA's income tax exemption certificate for a person with a disability, or null for none. */
  disabilityCertificate?: { number?: unknown; expires?: unknown } | null;
  /** Monthly amounts deducted before tax, up to the rule pack's limits. Not taken from pay. */
  postRetirementMedical?: number;
  mortgageInterest?: number;
  /** Which documents were seen for the amounts and the certificate above. */
  reliefNote?: string | null;
}
export const EMPLOYMENT_TYPES = ['primary', 'secondary'] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];
const CERTIFICATE_NUMBER = /^[A-Za-z0-9][A-Za-z0-9/ -]{2,39}$/;

function cleanEmployee(input: EmployeeInput, today: string) {
  if (!input || typeof input !== 'object') throw badRequest('INVALID_EMPLOYEE', 'Send the employee’s details');
  const name = optionalText(input.name, 200, 'Name');
  if (!name) throw badRequest('INVALID_EMPLOYEE', 'Enter the employee’s full name');
  const idType = input.idType ?? 'national_id';
  if (idType !== 'national_id' && idType !== 'passport') throw badRequest('INVALID_EMPLOYEE', 'The ID is a national ID or a passport');
  const idNumber = optionalText(input.idNumber, 30, 'ID or passport number');
  if (idNumber && (idNumber.length < 4 || !/^[A-Za-z0-9 -]+$/.test(idNumber))) throw badRequest('INVALID_EMPLOYEE', 'Check the ID or passport number');
  const dateOfBirth = input.dateOfBirth ? assertDate(input.dateOfBirth, 'Date of birth') : null;
  if (dateOfBirth && dateOfBirth > today) throw badRequest('INVALID_DATE', 'A date of birth can’t be in the future');
  const phoneOf = (v: unknown, label: string) => {
    const s = optionalText(v, 40, label);
    if (s && !PHONE.test(s)) throw badRequest('INVALID_PHONE', `${label} should be a number like +254 712 345 678`);
    return s;
  };
  const email = optionalText(input.email, 200, 'Email')?.toLowerCase() ?? null;
  if (email && !EMAIL.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  const startDate = assertDate(input.startDate, 'Start date');
  const contractType = (input.contractType ?? 'permanent') as (typeof CONTRACTS)[number];
  if (!CONTRACTS.includes(contractType)) throw badRequest('INVALID_EMPLOYEE', 'The contract is permanent, fixed-term or casual');
  const endDate = input.endDate ? assertDate(input.endDate, 'End date') : null;
  if (endDate && endDate < startDate) throw badRequest('INVALID_DATE', 'The end date can’t be before the start date');
  if (contractType === 'fixed_term' && !endDate) throw badRequest('INVALID_EMPLOYEE', 'A fixed-term contract needs an end date');
  const kraPin = optionalText(input.kraPin, 11, 'KRA PIN')?.toUpperCase() ?? null;
  if (kraPin && !PERSON_PIN.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A person’s KRA PIN looks like A012345678Z');
  const payMethod = input.payMethod ?? null;
  if (payMethod !== null && payMethod !== 'bank' && payMethod !== 'mpesa') throw badRequest('INVALID_EMPLOYEE', 'Pay goes to a bank account or to M-Pesa');
  const bankAccount = optionalText(input.bankAccount, 40, 'Bank account');
  if (bankAccount && !/^[A-Za-z0-9 -]+$/.test(bankAccount)) throw badRequest('INVALID_EMPLOYEE', 'Check the bank account number');
  const status = (input.status ?? 'active') as (typeof STATUSES)[number];
  if (!STATUSES.includes(status)) throw badRequest('INVALID_EMPLOYEE', 'Status is active, on leave or left');
  let leftOn: string | null = null;
  let leftReason: string | null = null;
  if (status === 'left') {
    leftOn = assertDate(input.leftOn, 'The date they left');
    if (leftOn < startDate) throw badRequest('INVALID_DATE', 'They can’t have left before they started');
    leftReason = optionalText(input.leftReason, 300, 'Reason for leaving');
    if (!leftReason) throw badRequest('INVALID_EMPLOYEE', 'Say why they left (resigned, contract ended, and so on)');
  }
  return {
    name, idType, idNumber, dateOfBirth, phone: phoneOf(input.phone, 'Phone'), email,
    kinName: optionalText(input.nextOfKin?.name, 200, 'Next of kin'), kinPhone: phoneOf(input.nextOfKin?.phone, 'Next of kin’s phone'),
    kinRelation: optionalText(input.nextOfKin?.relation, 60, 'Relationship'),
    jobTitle: optionalText(input.jobTitle, 120, 'Job title'), division: optionalText(input.division, 100, 'Division'),
    startDate, contractType, endDate, kraPin, nssfNumber: optionalText(input.nssfNumber, 30, 'NSSF number'), shifNumber: optionalText(input.shifNumber, 30, 'SHIF number'),
    payMethod, bankName: optionalText(input.bankName, 100, 'Bank'), bankBranch: optionalText(input.bankBranch, 100, 'Branch'), bankAccount,
    mpesaPhone: phoneOf(input.mpesaPhone, 'M-Pesa number'), status, leftOn, leftReason,
  };
}

function cleanItems<T extends PayItem>(value: unknown, label: string, withKind: boolean): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) throw badRequest('INVALID_PAY', `${label}: send a list of at most 20`);
  return value.map((raw, i) => {
    const item = raw as { label?: unknown; amount?: unknown; kind?: unknown };
    const text = optionalText(item?.label, 80, `${label} ${i + 1}`);
    if (!text) throw badRequest('INVALID_PAY', `${label} ${i + 1} needs a name`);
    const amount = assertAmount(item.amount, `${label} ${i + 1}`);
    if (!withKind) return { label: text, amount } as T;
    const kind = (item.kind ?? 'other') as (typeof DEDUCTION_KINDS)[number];
    if (!DEDUCTION_KINDS.includes(kind)) throw badRequest('INVALID_PAY', `${label} ${i + 1}: the kind is HELB, an advance or other`);
    return { label: text, amount, kind } as unknown as T;
  });
}

function cleanPay(input: PayInput | undefined) {
  if (!input || typeof input !== 'object') throw badRequest('INVALID_PAY', 'Send the pay details');
  const legacyRelief = optionalBool(input.personalRelief, 'Personal relief');
  const employmentType = (input.employmentType ?? (legacyRelief === false ? 'secondary' : 'primary')) as EmploymentType;
  if (!EMPLOYMENT_TYPES.includes(employmentType)) throw badRequest('INVALID_PAY', 'This is their main job or a second job');
  let certificate: { number: string; expires: string } | null = null;
  if (input.disabilityCertificate !== undefined && input.disabilityCertificate !== null) {
    const raw = input.disabilityCertificate;
    if (typeof raw !== 'object') throw badRequest('INVALID_PAY', 'Send the exemption certificate’s number and the day it runs out');
    const number = optionalText(raw.number, 40, 'Certificate number');
    const expires = raw.expires === undefined || raw.expires === null || raw.expires === '' ? null : assertDate(raw.expires, 'The day the certificate runs out');
    if (number || expires) {
      if (!number || !expires) throw badRequest('INVALID_PAY', 'A disability exemption certificate needs both its number and the day it runs out');
      if (!CERTIFICATE_NUMBER.test(number)) throw badRequest('INVALID_PAY', 'Check the certificate number: letters, digits, dashes and slashes, at least three');
      certificate = { number, expires };
    }
  }
  return {
    basic: assertAmount(input.basicSalary, 'Basic salary', true),
    allowances: cleanItems<PayItem>(input.allowances, 'Allowance', false),
    deductions: cleanItems<PayDeduction>(input.deductions, 'Deduction', true),
    resident: optionalBool(input.resident, 'Resident') ?? true,
    employmentType,
    certificate,
    postRetirementMedical: input.postRetirementMedical === undefined || input.postRetirementMedical === null ? 0 : assertAmount(input.postRetirementMedical, 'Post-retirement medical fund', true),
    mortgageInterest: input.mortgageInterest === undefined || input.mortgageInterest === null ? 0 : assertAmount(input.mortgageInterest, 'Mortgage interest', true),
    reliefNote: optionalText(input.reliefNote, 500, 'Note'),
  };
}

/* -------------------------------------------------------------- employees */

export async function listEmployees(sql: Sql, actor: Actor) {
  assertCan(actor, 'hr', 'view');
  const { rows } = await sql.query<{ id: string; employee_number: string; full_name: string; job_title: string | null; division: string | null; status: string; contract_type: string; start_date: string; end_date: string | null; linked: boolean; has_pay: boolean }>(
    `select e.id, e.employee_number, e.full_name, e.job_title, e.division, e.status, e.contract_type, e.start_date::text as start_date,
            e.end_date::text as end_date, e.user_id is not null as linked,
            exists (select 1 from employee_pay p where p.employee_id = e.id) as has_pay
       from employees e order by (e.status = 'left'), e.full_name limit 2000`,
  );
  const canSeePay = actor.can('payroll', 'view');
  return {
    employees: rows.map((r) => ({
      id: r.id, number: r.employee_number, name: r.full_name, jobTitle: r.job_title, division: r.division, status: r.status,
      contractType: r.contract_type, startDate: r.start_date, endDate: r.end_date, linked: r.linked,
      // Whether a salary is set, only for people who may see salaries (the database hides the rows from anyone else).
      ...(canSeePay ? { paySet: r.has_pay } : {}),
    })),
    can: { add: actor.can('hr', 'create'), edit: actor.can('hr', 'edit'), seePay: canSeePay, setPay: actor.can('payroll', 'create') },
  };
}

/** What the add and edit forms offer: divisions already in use, and (to link an account) the company's members. */
export async function peopleOptions(sql: Sql, actor: Actor) {
  assertCan(actor, 'hr', 'view');
  const { rows: divisions } = await sql.query<{ d: string }>(
    `select distinct d from (select division as d from employees union select division from catalogue_items union select default_division from clients) x where d is not null order by 1 limit 100`,
  );
  let members: { userId: string; name: string; email: string; role: string }[] = [];
  // Only for linking an account, which only the owner does.
  if (actor.isOwner && actor.can('hr', 'edit')) {
    const { rows } = await sql.query<{ id: string; name: string; email: string; role: string }>(
      `select u.id, u.display_name as name, u.email, r.name as role from memberships m join users u on u.id = m.user_id join roles r on r.id = m.role_id
        where m.status = 'active' and not u.is_agent and not exists (select 1 from employees e where e.user_id = u.id) order by u.display_name`,
    );
    members = rows.map((m) => ({ userId: m.id, name: m.name, email: m.email, role: m.role }));
  }
  return { divisions: divisions.map((d) => d.d), members, leaveTypes: KENYA_LEAVE_RULES };
}

async function nextEmployeeNumber(sql: Sql): Promise<string> {
  const { rows } = await sql.query<{ n: number }>(
    `select coalesce(max(substring(employee_number from '^EMP-([0-9]{1,9})$')::int), 0) + 1 as n from employees`,
  );
  return `EMP-${String(rows[0]!.n).padStart(4, '0')}`;
}

async function getPay(sql: Sql, employeeId: string) {
  const { rows } = await sql.query<{
    basic_salary_minor: string; allowances: PayItem[]; deductions: PayDeduction[]; resident: boolean; employment_type: EmploymentType;
    disability_cert_number: string | null; disability_cert_expires: string | null; post_retirement_medical_minor: string; mortgage_interest_minor: string;
    relief_note: string | null; updated_at: string;
  }>(
    `select basic_salary_minor::text as basic_salary_minor, allowances, deductions, resident, employment_type, disability_cert_number,
            disability_cert_expires::text as disability_cert_expires, post_retirement_medical_minor::text as post_retirement_medical_minor,
            mortgage_interest_minor::text as mortgage_interest_minor, relief_note, updated_at::text as updated_at
       from employee_pay where employee_id = $1::uuid`,
    [employeeId],
  );
  const p = rows[0];
  return p ? {
    basicSalary: Number(p.basic_salary_minor), allowances: p.allowances, deductions: p.deductions,
    resident: p.resident, employmentType: p.employment_type,
    // Kept for pages written before 17 Dec 2026: personal relief goes to residents in their main job.
    personalRelief: p.resident && p.employment_type === 'primary',
    disabilityCertificate: p.disability_cert_number && p.disability_cert_expires ? { number: p.disability_cert_number, expires: p.disability_cert_expires } : null,
    postRetirementMedical: Number(p.post_retirement_medical_minor), mortgageInterest: Number(p.mortgage_interest_minor), reliefNote: p.relief_note,
    updatedAt: p.updated_at,
  } : null;
}

export async function getEmployee(sql: Sql, deps: Deps, actor: Actor, id: string) {
  assertCan(actor, 'hr', 'view');
  const row = await employeeRow(sql, id);
  const canSeePay = actor.can('payroll', 'view');
  return {
    employee: present(row),
    // Never sent to someone without payroll:view. The database would return no row for them either.
    pay: canSeePay ? await getPay(sql, id) : null,
    payHidden: !canSeePay,
    leave: await leaveFor(sql, deps, row),
    can: {
      edit: actor.can('hr', 'edit'),
      // Nobody sets their own pay or links accounts but the owner (the database checks both again).
      setPay: actor.can('payroll', 'create') && (row.user_id !== actor.userId || actor.isOwner),
      link: actor.isOwner && actor.can('hr', 'edit'),
      // Their own leave is someone else's to decide, unless they are the owner.
      decideLeave: actor.can('hr', 'approve') && (row.user_id !== actor.userId || actor.isOwner), addLeave: actor.can('hr', 'create'),
    },
  };
}

export async function createEmployee(sql: Sql, deps: Deps, actor: Actor, input: EmployeeInput) {
  assertCan(actor, 'hr', 'create');
  const e = cleanEmployee(input, kenyaDate(deps.now()));
  if (e.status === 'left') throw badRequest('INVALID_EMPLOYEE', 'Add the employee first; mark them as left afterwards');
  // Pay is its own permission: someone who can't set salaries can't slip one in with a new record.
  const pay = input.pay === undefined || input.pay === null ? null : cleanPay(input.pay);
  if (pay && !actor.can('payroll', 'create')) throw forbidden('Your role can add people but not set their pay. Ask someone who runs payroll.');
  let number = optionalText(input.number, 20, 'Employee number');
  if (number && !EMPLOYEE_NUMBER.test(number)) throw badRequest('INVALID_EMPLOYEE', 'An employee number uses letters, digits, dashes and slashes, like EMP-0007');
  // One at a time per company, so two people adding at once never get the same number.
  await sql.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 16))`, [actor.companyId]);
  number ??= await nextEmployeeNumber(sql);
  const id = deps.newId();
  try {
    await sql.query(
      `insert into employees (id, company_id, employee_number, full_name, id_type, id_number, date_of_birth, phone, email, next_of_kin_name, next_of_kin_phone,
                              next_of_kin_relation, job_title, division, start_date, contract_type, end_date, kra_pin, nssf_number, shif_number, pay_method,
                              bank_name, bank_branch, bank_account, mpesa_phone, status, created_by)
       values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::date, $8, $9, $10, $11, $12, $13, $14, $15::date, $16, $17::date, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27::uuid)`,
      [id, actor.companyId, number, e.name, e.idType, e.idNumber, e.dateOfBirth, e.phone, e.email, e.kinName, e.kinPhone, e.kinRelation, e.jobTitle, e.division,
        e.startDate, e.contractType, e.endDate, e.kraPin, e.nssfNumber, e.shifNumber, e.payMethod, e.bankName, e.bankBranch, e.bankAccount, e.mpesaPhone, e.status, actor.userId],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_EMPLOYEE', 'Another employee already has that employee number or KRA PIN');
    throw err;
  }
  if (pay) await writePay(sql, actor, id, pay);
  await audit(sql, actor, 'employee.created', 'employee', id, { number, paySet: Boolean(pay) });
  return getEmployee(sql, deps, actor, id);
}

export async function updateEmployee(sql: Sql, deps: Deps, actor: Actor, id: string, input: EmployeeInput) {
  assertCan(actor, 'hr', 'edit');
  const before = await employeeRow(sql, id);
  if (input?.pay !== undefined) throw badRequest('INVALID_EMPLOYEE', 'Pay is changed on its own, not with the record');
  const e = cleanEmployee(input, kenyaDate(deps.now()));
  // Nobody leaves holding company equipment, unless the owner says so and why (services/equipment.ts).
  if (e.status === 'left' && before.status !== 'left') await assertLeaverClear(sql, actor, id, input.equipmentOverride);
  try {
    await sql.query(
      `update employees set full_name = $2, id_type = $3, id_number = $4, date_of_birth = $5::date, phone = $6, email = $7, next_of_kin_name = $8,
              next_of_kin_phone = $9, next_of_kin_relation = $10, job_title = $11, division = $12, start_date = $13::date, contract_type = $14,
              end_date = $15::date, kra_pin = $16, nssf_number = $17, shif_number = $18, pay_method = $19, bank_name = $20, bank_branch = $21,
              bank_account = $22, mpesa_phone = $23, status = $24, left_on = $25::date, left_reason = $26, updated_at = $27::timestamptz
        where id = $1::uuid`,
      [id, e.name, e.idType, e.idNumber, e.dateOfBirth, e.phone, e.email, e.kinName, e.kinPhone, e.kinRelation, e.jobTitle, e.division, e.startDate, e.contractType,
        e.endDate, e.kraPin, e.nssfNumber, e.shifNumber, e.payMethod, e.bankName, e.bankBranch, e.bankAccount, e.mpesaPhone, e.status, e.leftOn, e.leftReason, deps.now().toISOString()],
    );
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('DUPLICATE_EMPLOYEE', 'Another employee already has that KRA PIN');
    throw err;
  }
  // Where pay is sent is the detail a fraudster would change: say in the audit log that it changed, never what to.
  const payoutChanged = before.pay_method !== e.payMethod || before.bank_account !== e.bankAccount || before.mpesa_phone !== e.mpesaPhone || before.bank_name !== e.bankName;
  await audit(sql, actor, before.status !== e.status ? `employee.${e.status}` : 'employee.updated', 'employee', id, { number: before.employee_number, payoutChanged });
  return getEmployee(sql, deps, actor, id);
}

async function writePay(sql: Sql, actor: Actor, employeeId: string, pay: ReturnType<typeof cleanPay>) {
  await sql.query(
    // personal_relief is the column code from before 0025 reads ("false for a second job"): kept in step.
    `insert into employee_pay (employee_id, company_id, basic_salary_minor, allowances, deductions, personal_relief, updated_by, resident, employment_type,
                               disability_cert_number, disability_cert_expires, post_retirement_medical_minor, mortgage_interest_minor, relief_note)
     values ($1::uuid, $2::uuid, $3::bigint, $4::jsonb, $5::jsonb, $6, $7::uuid, $8, $9, $10, $11::date, $12::bigint, $13::bigint, $14)
     on conflict (employee_id) do update set basic_salary_minor = excluded.basic_salary_minor, allowances = excluded.allowances,
       deductions = excluded.deductions, personal_relief = excluded.personal_relief, updated_by = excluded.updated_by, updated_at = now(),
       resident = excluded.resident, employment_type = excluded.employment_type, disability_cert_number = excluded.disability_cert_number,
       disability_cert_expires = excluded.disability_cert_expires, post_retirement_medical_minor = excluded.post_retirement_medical_minor,
       mortgage_interest_minor = excluded.mortgage_interest_minor, relief_note = excluded.relief_note`,
    [employeeId, actor.companyId, pay.basic, JSON.stringify(pay.allowances), JSON.stringify(pay.deductions), pay.employmentType === 'primary', actor.userId,
      pay.resident, pay.employmentType, pay.certificate?.number ?? null, pay.certificate?.expires ?? null, pay.postRetirementMedical, pay.mortgageInterest, pay.reliefNote],
  );
}

/** Set or change what an employee is paid. Needs payroll:create (and hr:view, to reach the record). */
export async function setEmployeePay(sql: Sql, deps: Deps, actor: Actor, id: string, input: PayInput) {
  assertCan(actor, 'payroll', 'create');
  assertCan(actor, 'hr', 'view');
  const row = await employeeRow(sql, id);
  // Nobody sets their own pay, except the owner, who has nobody above them.
  if (row.user_id === actor.userId && !actor.isOwner) throw forbidden('You can’t change your own pay. Ask someone else who runs payroll, or the owner.');
  if (row.status === 'left') throw conflict('EMPLOYEE_LEFT', `${row.full_name} has left, so their pay can’t be changed`);
  const pay = cleanPay(input);
  const before = await getPay(sql, id);
  await writePay(sql, actor, id, pay);
  // What lowers or raises someone's tax (residence, a second job, an exemption, amounts deducted before tax):
  // the audit log says that it changed, never what to. A disability certificate is health data.
  const taxDetailsChanged = Boolean(before) && (before!.resident !== pay.resident || before!.employmentType !== pay.employmentType
    || (before!.disabilityCertificate?.number ?? null) !== (pay.certificate?.number ?? null) || (before!.disabilityCertificate?.expires ?? null) !== (pay.certificate?.expires ?? null)
    || before!.postRetirementMedical !== pay.postRetirementMedical || before!.mortgageInterest !== pay.mortgageInterest);
  // The amounts stay out of the audit log, which more people can read than can read salaries.
  await audit(sql, actor, 'employee.pay_changed', 'employee', id, { number: row.employee_number, taxDetailsChanged });
  return getEmployee(sql, deps, actor, id);
}

/**
 * Link an employee to the Axyon account they sign in with (or unlink), so they can see their own record.
 * Owner only: the link decides whose pay and leave are "your own", which nobody but the owner may change
 * or decide. If anyone else could unlink their own record, change their pay and link it again, that rule
 * would mean nothing. The database checks this too.
 */
export async function linkEmployeeAccount(sql: Sql, deps: Deps, actor: Actor, id: string, input: { userId?: string | null }) {
  assertCan(actor, 'hr', 'edit');
  if (!actor.isOwner) throw forbidden('Only the owner links or unlinks someone’s sign-in, because it decides whose pay is their own. Ask the owner.');
  // The linked account sees this employee's pay and payslips, so linking also needs payroll view.
  if (input?.userId) assertCan(actor, 'payroll', 'view');
  const row = await employeeRow(sql, id);
  const userId = input?.userId ?? null;
  if (userId !== null) {
    if (!isUuid(userId)) throw badRequest('INVALID_ACCOUNT', 'Choose one of the company’s people');
    const { rows } = await sql.query(`select 1 from memberships m join users u on u.id = m.user_id where m.user_id = $1::uuid and m.status = 'active' and not u.is_agent`, [userId]);
    if (!rows[0]) throw badRequest('INVALID_ACCOUNT', 'Choose one of the company’s people. Invite them from Settings first.');
  }
  try {
    await sql.query(`update employees set user_id = $2::uuid, updated_at = $3::timestamptz where id = $1::uuid`, [id, userId, deps.now().toISOString()]);
  } catch (err) {
    if (pgCode(err) === '23505') throw conflict('ACCOUNT_IN_USE', 'That account is already linked to another employee');
    throw err;
  }
  await audit(sql, actor, userId ? 'employee.account_linked' : 'employee.account_unlinked', 'employee', id, { number: row.employee_number });
  return getEmployee(sql, deps, actor, id);
}

/* ------------------------------------------------------------------ leave */

const ruleFor = (code: unknown): LeaveRule => {
  const rule = KENYA_LEAVE_RULES.find((r) => r.code === code);
  if (!rule) throw badRequest('INVALID_LEAVE', 'Choose a kind of leave');
  return rule;
};

interface LeaveRow {
  id: string; employee_id: string; employee_name: string; employee_number: string; leave_type: string; start_date: string; end_date: string;
  days: string; reason: string | null; status: string; requested_by: string; decided_by_name: string | null; decided_at: string | null; decision_note: string | null; created_at: string;
  employee_user_id: string | null;
}
const LEAVE_COLUMNS = `l.id, l.employee_id, e.full_name as employee_name, e.employee_number, l.leave_type, l.start_date::text as start_date, l.end_date::text as end_date,
  l.days::text as days, l.reason, l.status, l.requested_by, (select u.display_name from users u where u.id = l.decided_by) as decided_by_name,
  l.decided_at::text as decided_at, l.decision_note, l.created_at::text as created_at, e.user_id as employee_user_id`;
const presentLeave = (r: LeaveRow) => ({
  id: r.id, employeeId: r.employee_id, employee: r.employee_name, employeeNumber: r.employee_number, type: r.leave_type,
  typeName: KENYA_LEAVE_RULES.find((x) => x.code === r.leave_type)?.name ?? r.leave_type, startDate: r.start_date, endDate: r.end_date,
  days: Number(r.days), reason: r.reason, status: r.status, decidedBy: r.decided_by_name, decidedAt: r.decided_at, decisionNote: r.decision_note, createdAt: r.created_at,
});

/** Balances for this calendar year, and the employee's requests. Annual leave builds up month by month. */
async function leaveFor(sql: Sql, deps: Deps, employee: Pick<EmployeeRow, 'id' | 'start_date'>) {
  const today = kenyaDate(deps.now());
  const year = today.slice(0, 4);
  const { rows } = await sql.query<LeaveRow>(
    `select ${LEAVE_COLUMNS} from leave_requests l join employees e on e.id = l.employee_id where l.employee_id = $1::uuid order by l.start_date desc limit 200`,
    [employee.id],
  );
  const inYear = rows.filter((r) => r.start_date.slice(0, 4) === year);
  const balances = KENYA_LEAVE_RULES.map((rule) => {
    const mine = inYear.filter((r) => r.leave_type === rule.code);
    const taken = mine.filter((r) => r.status === 'approved').reduce((t, r) => t + Number(r.days), 0);
    const pending = mine.filter((r) => r.status === 'pending').reduce((t, r) => t + Number(r.days), 0);
    const earned = rule.accruesMonthly ? annualLeaveAccrued(employee.start_date, today, rule) : rule.daysPerYear;
    return { type: rule.code, name: rule.name, unit: rule.unit, statutory: rule.statutory, basis: rule.basis, perYear: rule.daysPerYear, earned, taken, pending, left: Math.round((earned - taken) * 100) / 100 };
  });
  return { year, balances, requests: rows.map(presentLeave) };
}

/** The most days the leave list covers in one request, from `from` to `to` (the people visual shows six weeks). */
export const LEAVE_WINDOW_DAYS = 190;

/**
 * Leave requests, waiting ones first. With `from` and `to` (both, ISO dates), only the requests
 * that touch those days: what the people visual draws, without the whole history.
 */
export async function listLeave(sql: Sql, actor: Actor, status?: string, window: { from?: string; to?: string } = {}) {
  assertCan(actor, 'hr', 'view');
  const filter = status && ['pending', 'approved', 'declined', 'cancelled'].includes(status) ? status : null;
  let from: string | null = null;
  let to: string | null = null;
  if (window.from !== undefined || window.to !== undefined) {
    from = assertDate(window.from, 'From');
    to = assertDate(window.to, 'To');
    if (to < from) throw badRequest('INVALID_DATE', 'To must be on or after From');
    if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > (LEAVE_WINDOW_DAYS - 1) * 86_400_000) {
      throw badRequest('INVALID_DATE', `Show at most ${LEAVE_WINDOW_DAYS} days of leave at a time`);
    }
  }
  const { rows } = await sql.query<LeaveRow>(
    `select ${LEAVE_COLUMNS} from leave_requests l join employees e on e.id = l.employee_id
      where ($1::text is null or l.status = $1)
        and ($2::date is null or l.end_date >= $2::date) and ($3::date is null or l.start_date <= $3::date)
      order by (l.status = 'pending') desc, l.start_date desc limit 500`,
    [filter, from, to],
  );
  // Nobody decides their own leave but the owner (decideLeave and the database): the page shows the
  // buttons only where this person may use them.
  const decides = (r: LeaveRow) => actor.can('hr', 'approve') && (r.employee_user_id !== actor.userId || actor.isOwner);
  return {
    requests: rows.map((r) => ({ ...presentLeave(r), canDecide: decides(r) })),
    can: { decide: actor.can('hr', 'approve'), add: actor.can('hr', 'create') },
    leaveTypes: KENYA_LEAVE_RULES,
  };
}

async function addLeave(sql: Sql, deps: Deps, actor: Actor, employee: EmployeeRow, input: { type?: string; startDate?: string; endDate?: string; reason?: string | null }) {
  if (employee.status === 'left') throw conflict('EMPLOYEE_LEFT', `${employee.full_name} has left the company`);
  const rule = ruleFor(input?.type);
  const start = assertDate(input?.startDate, 'First day of leave');
  const end = assertDate(input?.endDate, 'Last day of leave');
  if (end < start) throw badRequest('INVALID_DATE', 'Leave must end on or after the day it starts');
  if (start < employee.start_date) throw badRequest('INVALID_DATE', 'Leave can’t start before the employee did');
  const days = leaveDays(start, end, rule.unit);
  if (days === 0) throw badRequest('INVALID_LEAVE', 'Nobody works on those dates (weekends or public holidays), so no leave is needed');
  const reason = optionalText(input?.reason, 500, 'Reason');
  await sql.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 17))`, [employee.id]);
  const { rows: clash } = await sql.query(
    `select 1 from leave_requests where employee_id = $1::uuid and status in ('pending', 'approved') and start_date <= $3::date and end_date >= $2::date limit 1`,
    [employee.id, start, end],
  );
  if (clash[0]) throw conflict('LEAVE_OVERLAP', 'There is already leave asked for or approved on some of those days');
  // Never more than the year allows. Annual leave may be taken before it is all earned (the approver sees how much is earned).
  const { rows: used } = await sql.query<{ d: string }>(
    `select coalesce(sum(days), 0)::text as d from leave_requests where employee_id = $1::uuid and leave_type = $2 and status in ('pending', 'approved')
        and extract(year from start_date) = $3::int`,
    [employee.id, rule.code, Number(start.slice(0, 4))],
  );
  const already = Number(used[0]!.d);
  if (already + days > rule.daysPerYear) {
    throw badRequest('LEAVE_OVER_LIMIT', `${rule.name} is ${rule.daysPerYear} days a year. ${already} are already taken or asked for, so ${Math.max(rule.daysPerYear - already, 0)} are left.`);
  }
  const id = deps.newId();
  await sql.query(
    `insert into leave_requests (id, company_id, employee_id, leave_type, start_date, end_date, days, reason, requested_by, created_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6::date, $7::numeric, $8, $9::uuid, $10::timestamptz)`,
    [id, actor.companyId, employee.id, rule.code, start, end, days, reason, actor.userId, deps.now().toISOString()],
  );
  await audit(sql, actor, 'leave.requested', 'leave_request', id, { number: employee.employee_number, type: rule.code, days });
  return { id, days };
}

/** HR records leave for an employee. */
export async function requestLeaveFor(sql: Sql, deps: Deps, actor: Actor, input: { employeeId?: string; type?: string; startDate?: string; endDate?: string; reason?: string | null }) {
  assertCan(actor, 'hr', 'create');
  const employee = await employeeRow(sql, String(input?.employeeId ?? ''));
  return addLeave(sql, deps, actor, employee, input);
}

export async function decideLeave(sql: Sql, deps: Deps, actor: Actor, id: string, input: { decision?: string; note?: string | null }) {
  assertCan(actor, 'hr', 'approve');
  if (!isUuid(id)) throw notFound('That leave request');
  const decision = input?.decision;
  if (decision !== 'approve' && decision !== 'decline') throw badRequest('INVALID_DECISION', 'Approve or decline');
  const note = optionalText(input?.note, 500, 'Note');
  const { rows } = await sql.query<{ status: string; employee_number: string; user_id: string | null }>(
    `select l.status, e.employee_number, e.user_id from leave_requests l join employees e on e.id = l.employee_id where l.id = $1::uuid for update of l`,
    [id],
  );
  const r = rows[0];
  if (!r) throw notFound('That leave request');
  if (r.status !== 'pending') throw conflict('ALREADY_DECIDED', `That request is already ${r.status}`);
  // Nobody approves their own leave, except the owner, who has nobody above them.
  if (r.user_id === actor.userId && !actor.isOwner) throw forbidden('You can’t decide your own leave. Ask someone else who approves leave.');
  await sql.query(
    `update leave_requests set status = $2, decided_by = $3::uuid, decided_at = $4::timestamptz, decision_note = $5 where id = $1::uuid`,
    [id, decision === 'approve' ? 'approved' : 'declined', actor.userId, deps.now().toISOString(), note],
  );
  await audit(sql, actor, decision === 'approve' ? 'leave.approved' : 'leave.declined', 'leave_request', id, { number: r.employee_number });
  return { id, status: decision === 'approve' ? 'approved' : 'declined' };
}

/* ----------------------------------------------------------- self-service */

/** The signed-in person's own employee record here. No role is needed: the link is the permission. */
async function ownRow(sql: Sql, actor: Actor): Promise<EmployeeRow> {
  const { rows } = await sql.query<EmployeeRow>(`select ${EMPLOYEE_COLUMNS} from employees e where e.user_id = $1::uuid`, [actor.userId]);
  if (!rows[0]) throw notFound('Your employee record');
  return rows[0];
}

export async function myRecord(sql: Sql, deps: Deps, actor: Actor) {
  const row = await ownRow(sql, actor);
  const { rows: slips } = await sql.query<{ id: string; period: string; pay_date: string; gross_minor: string; net_minor: string }>(
    `select id, period, pay_date::text as pay_date, gross_minor::text as gross_minor, net_minor::text as net_minor
       from pay_run_lines where employee_id = $1::uuid and released order by period desc limit 60`,
    [row.id],
  );
  return {
    employee: present(row),
    pay: await getPay(sql, row.id),
    leave: await leaveFor(sql, deps, row),
    payslips: slips.map((s) => ({ id: s.id, period: s.period, payDate: s.pay_date, gross: Number(s.gross_minor), net: Number(s.net_minor) })),
    leaveTypes: KENYA_LEAVE_RULES,
  };
}

export async function requestMyLeave(sql: Sql, deps: Deps, actor: Actor, input: { type?: string; startDate?: string; endDate?: string; reason?: string | null }) {
  const row = await ownRow(sql, actor);
  return addLeave(sql, deps, actor, row, input);
}

export async function cancelMyLeave(sql: Sql, deps: Deps, actor: Actor, id: string) {
  const row = await ownRow(sql, actor);
  if (!isUuid(id)) throw notFound('That leave request');
  const { rows } = await sql.query<{ status: string }>(`select status from leave_requests where id = $1::uuid and employee_id = $2::uuid`, [id, row.id]);
  if (!rows[0]) throw notFound('That leave request');
  // Only while it is still waiting; the database refuses anything else for an employee's own request.
  const done = rows[0].status === 'pending'
    ? await sql.query(`update leave_requests set status = 'cancelled' where id = $1::uuid and status = 'pending' returning id`, [id])
    : { rows: [] };
  if (!done.rows[0]) throw conflict('ALREADY_DECIDED', `That request is already ${rows[0].status}. Ask HR to change it.`);
  await audit(sql, actor, 'leave.cancelled', 'leave_request', id, { number: row.employee_number });
  return { id, status: 'cancelled' };
}

/** Whether to show "My record" in the menu: true when this account is linked to an employee. */
export async function hasOwnRecord(sql: Sql, actor: Actor): Promise<boolean> {
  return (await sql.query(`select 1 from employees where user_id = $1::uuid`, [actor.userId])).rows.length > 0;
}
