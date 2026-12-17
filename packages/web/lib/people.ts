/** People and payroll: what the API sends, and the words the pages use for it. */

export interface PayItem { label: string; amount: number }
export interface PayDeduction extends PayItem { kind: 'helb' | 'advance' | 'other' }

export interface Employee {
  id: string; number: string; name: string; idType: 'national_id' | 'passport'; idNumber: string | null; dateOfBirth: string | null;
  phone: string | null; email: string | null; nextOfKin: { name: string | null; phone: string | null; relation: string | null };
  jobTitle: string | null; division: string | null; startDate: string; contractType: 'permanent' | 'fixed_term' | 'casual'; endDate: string | null;
  kraPin: string | null; nssfNumber: string | null; shifNumber: string | null;
  payMethod: 'bank' | 'mpesa' | null; bankName: string | null; bankBranch: string | null; bankAccount: string | null; mpesaPhone: string | null;
  status: 'active' | 'on_leave' | 'left'; leftOn: string | null; leftReason: string | null; account: { userId: string; email: string | null } | null;
}

export interface EmployeePay {
  basicSalary: number; allowances: PayItem[]; deductions: PayDeduction[]; personalRelief: boolean; updatedAt: string;
  /** Resident in Kenya for tax: only residents get personal and insurance relief. */
  resident: boolean;
  /** Their main job, or a second job (taxed as KRA's P10 return taxes a secondary employee). */
  employmentType: 'primary' | 'secondary';
  /** KRA's income tax exemption certificate for a person with a disability. */
  disabilityCertificate: { number: string; expires: string } | null;
  /** Monthly amounts that lower the tax, up to the limits below. Not taken from pay. */
  postRetirementMedical: number; mortgageInterest: number;
  reliefNote: string | null;
}
/** The most each amount lowers taxable pay in a month, and what a certificate exempts (rule pack KE-PAYROLL-2026.03). Shown as hints: the API applies the rule pack's own figures. */
export const TAX_LIMITS = { postRetirementMedical: 15_000_00, mortgageInterest: 30_000_00, disabilityExemption: 150_000_00 } as const;
/** Whether a certificate still counts for a month (YYYY-MM): it must be valid to the month's last day. */
export function certificateCovers(expires: string, month: string): boolean {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  return expires >= last;
}

export interface LeaveType { code: string; name: string; daysPerYear: number; unit: 'working' | 'calendar'; statutory: boolean; basis: string }
export interface LeaveBalance { type: string; name: string; unit: 'working' | 'calendar'; statutory: boolean; basis: string; perYear: number; earned: number; taken: number; pending: number; left: number }
export interface LeaveRequest {
  id: string; employeeId: string; employee: string; employeeNumber: string; type: string; typeName: string; startDate: string; endDate: string; days: number;
  reason: string | null; status: 'pending' | 'approved' | 'declined' | 'cancelled'; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
  /** From the leave list only: false on the viewer's own request, which someone else decides. */
  canDecide?: boolean;
}
export interface LeaveSummary { year: string; balances: LeaveBalance[]; requests: LeaveRequest[] }

export interface EmployeeList {
  employees: { id: string; number: string; name: string; jobTitle: string | null; division: string | null; status: Employee['status']; contractType: Employee['contractType']; startDate: string; endDate: string | null; linked: boolean; paySet?: boolean }[];
  can: { add: boolean; edit: boolean; seePay: boolean; setPay: boolean };
}
export interface EmployeeDetail {
  employee: Employee; pay: EmployeePay | null; payHidden: boolean; leave: LeaveSummary;
  can: { edit: boolean; setPay: boolean; link: boolean; decideLeave: boolean; addLeave: boolean };
}
export interface PeopleOptions { divisions: string[]; members: { userId: string; name: string; email: string; role: string }[]; leaveTypes: LeaveType[] }
export interface MyRecord { employee: Employee; pay: EmployeePay | null; leave: LeaveSummary; payslips: { id: string; period: string; payDate: string; gross: number; net: number }[]; leaveTypes: LeaveType[] }

export interface RulePackNote { id: string; status: string; reviewed: boolean; note: string | null }
export interface PayLine {
  id: string; employeeId: string;
  employee: { number: string; name: string; kraPin: string | null; nssfNumber: string | null; shifNumber: string | null; jobTitle: string | null; division: string | null; payMethod: string | null; payTo: string | null };
  basic: number; gross: number; nssf: number; nssfEmployer: number; shif: number; housingLevy: number; housingLevyEmployer: number; nita: number; taxablePay: number; paye: number; otherDeductions: number; net: number;
  detail: {
    earnings: PayItem[]; deductions: { label: string; kind: string; amount: number }[];
    tax: {
      taxablePay: number; bands: { rate: number; onMinor: number; taxMinor: number }[]; before: number; personalRelief: number; insuranceRelief: number; paye: number; deductionsBeforeTax: number;
      /** From rule pack 2026.03 on; a payslip worked out before it has none of these. */
      resident?: boolean; employment?: 'primary' | 'secondary'; pension?: number; postRetirementMedical?: number; mortgageInterest?: number;
      disabilityExemption?: number; disabilityCertificate?: string | null;
    };
    employer: { nssf: number; housingLevy: number; nita: number };
    /** NSSF Tier II (the employee's and the employer's) paid to the company's own pension scheme instead of to NSSF. */
    nssfToScheme?: number;
    /** The days of the month paid for: basic pay and allowances are for these days only. */
    days?: { from: string; to: string; worked: number; inMonth: number };
  };
}
export interface PayTotals {
  employees: number; gross: number; paye: number; nssfEmployee: number; nssfEmployer: number; shif: number; housingLevyEmployee: number; housingLevyEmployer: number; nita: number; helb: number; advances: number; otherDeductions: number; netPay: number;
  /** The part of the NSSF above that goes to the company's pension scheme (contracted-out Tier II). */
  nssfToScheme: number;
  /** What rounding the housing levy return up to the shilling adds: the employer pays it. */
  housingLevyRounding: number;
}
/** Payroll settings: whether NSSF Tier II goes to the company's own approved pension scheme. */
export interface PayrollSettings { nssfTier2ContractedOut: boolean; pensionSchemeName: string | null; updatedAt: string | null; canChange: boolean }
export interface PayRunDetail {
  run: { id: string; period: string; payDate: string; journalDate: string; status: 'draft' | 'approved' | 'cancelled'; preparedBy: string; approvedBy: string | null; approvedAt: string | null; selfApproved: boolean; version: string };
  rulePack: RulePackNote; totals: PayTotals; lines: PayLine[];
  items: { id: string; employeeId: string; kind: 'overtime' | 'bonus' | 'deduction' | 'advance'; label: string; amount: number }[];
  skipped: { number: string; name: string; why: string }[]; notes: { number: string; name: string; note: string }[];
  owed: { kind: string; name: string; owed: number; paid: number; left: number; dueDate: string | null }[];
  payments: { id: string; kind: string; name: string; date: string; channel: 'bank' | 'mpesa'; reference: string | null; amount: number }[];
  can: { change: boolean; approve: boolean; approveNote: string | null; pay: boolean; export: boolean };
}
/** Where a run's money goes: net pay, what is taken from pay, and what the employer adds (Pay Stack). */
export interface PayParts {
  netPay: number; paye: number; nssf: number; shif: number; housingLevy: number; helb: number; advances: number; otherDeductions: number;
  employer: { nssf: number; housingLevy: number; nita: number };
}
export interface PayRunList {
  today: string; suggestedPeriod: string; rulePack: RulePackNote | null;
  runs: { id: string; period: string; payDate: string; status: 'draft' | 'approved'; employees: number; gross: number; netPay: number; employerCost: number; stillToPay: number; statutoryDue: string; parts: PayParts }[];
  can: { create: boolean; approve: boolean };
}
export interface PayslipData extends PayLine {
  company: { name: string; legalName: string; kraPin: string | null; address: string | null; phone: string | null; email: string | null };
  period: string; payDate: string; draft: boolean; approval: { preparedBy: string | null; approvedBy: string | null; selfApproved: boolean } | null; rulePack: RulePackNote;
}

export const CONTRACTS = { permanent: 'Permanent', fixed_term: 'Fixed term', casual: 'Casual' } as const;
export const EMPLOYEE_STATUS: Record<Employee['status'], { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  active: { label: 'Active', tone: 'success' },
  on_leave: { label: 'On leave', tone: 'warning' },
  left: { label: 'Left', tone: 'neutral' },
};
export const LEAVE_STATUS: Record<LeaveRequest['status'], { label: string; tone: 'success' | 'warning' | 'neutral' | 'critical' }> = {
  pending: { label: 'Waiting', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  declined: { label: 'Declined', tone: 'critical' },
  cancelled: { label: 'Withdrawn', tone: 'neutral' },
};
export const ITEM_KINDS = { overtime: 'Overtime', bonus: 'Bonus', deduction: 'Deduction', advance: 'Advance taken back' } as const;

/** "2026-12" as "December 2026". */
export function monthName(period: string): string {
  return new Date(`${period}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** 1 day, 1.75 days, 4 days. */
export const days = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0$/, '')} day${n === 1 ? '' : 's'}`;
