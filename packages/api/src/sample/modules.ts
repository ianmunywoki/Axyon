import { randomUUID } from 'node:crypto';
import { payrollRulesFor, startingVat } from '@axyon/ledger';
import type { Sql } from '../db.js';
import { audit, ledgerFor } from '../services/books.js';
import { createClaim, decideClaim, payClaim } from '../services/claims.js';
import { convertLead, createActivity, createDeal, createDealQuote, createLead, dealQuoteDraft, listStages, moveDeal, updateLead } from '../services/crm.js';
import { recordReceipt } from '../services/invoicing.js';
import { monthEnd, setStep } from '../services/month-end.js';
import { reversePayment } from '../services/money-in.js';
import { createEmployee, decideLeave, linkEmployeeAccount, requestLeaveFor, requestMyLeave, updateEmployee, type EmployeeInput } from '../services/people.js';
import { addPayRunItem, approvePayRun, createPayRun, recordPayrollPayment } from '../services/payroll.js';
import { assertCan, type Actor } from '../services/permissions.js';
import { countCash, createBox, createVoucher, decideCount, decideVoucher, getBox, getPolicy, postReversal, topUp } from '../services/pettycash.js';
import { addComment, billTime, createProject, createTask, createTime, updateProject, type TaskInput } from '../services/projects.js';
import { createSchedule } from '../services/recurring.js';
import { postJournal } from '../services/reports.js';
import { addDays } from '../services/validate.js';
import { addAttachmentSamples } from './attachments.js';
import {
  actIn, bankRef, clientPicker, clientsOf, countFor, datesFrom, ensureStaff, expectedPayment, lockedThrough, mpesaCode, openDates, withBooksReopened, type SeedContext,
} from './kit.js';

// The eight newer modules' sample data (development only). Each top-up runs only while its module
// has nothing for the company yet, acts as the owner through the same services as the API, and brings
// in a sample staff member where a rule needs a second person. Dates count from the seed's today.

export async function addModuleSamples(ctx: SeedContext): Promise<string[]> {
  const added: string[] = [];
  if (await addPeople(ctx)) added.push('people, leave and payroll');
  if (await addPipeline(ctx)) added.push('leads, deals and follow-ups');
  if (await addProjects(ctx)) added.push('projects, tasks and time');
  if (await addPettyCash(ctx)) added.push('a petty cash box');
  if (await addClaims(ctx)) added.push('expense claims');
  if (await addMoneyIn(ctx)) added.push('payments received, one of them reversed');
  if (await addRecurring(ctx)) added.push('repeating invoices');
  if (await addMonthEnd(ctx)) added.push('last month’s month-end checklist, part done');
  if (await addAttachmentSamples(ctx)) added.push('files on a task comment, a deal note and a project');
  return added;
}

type Fn<T> = (sql: Sql, actor: Actor) => Promise<T>;

// ------------------------------------------------------------------- people

/**
 * Eight staff across RADD's divisions (the owner as Managing Director, linked to their own sign-in),
 * leave in every state, and three pay runs: the two months before this one approved by the owner and
 * paid, and this month's as a draft with one-off items. The HR officer prepares payroll and decides
 * leave; the owner approves payroll (whoever prepares a run never approves it).
 */
async function addPeople(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'employees')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const act = actIn(ctx);
  const own = <T>(fn: Fn<T>) => act(owner.id, fn);
  const hr = await ensureStaff(ctx, 'hr');
  const kevin = await ensureStaff(ctx, 'kevin');
  const mercy = await ensureStaff(ctx, 'mercy');

  const thisMonth = d.month(0);
  const kin = (name: string, phone: string, relation: string) => ({ name, phone, relation });
  const pay = (basic: number, allowances: [string, number][] = [], deductions: [string, number, 'helb' | 'advance' | 'other'][] = []) => ({
    basicSalary: basic * 100,
    allowances: allowances.map(([label, amount]) => ({ label, amount: amount * 100 })),
    deductions: deductions.map(([label, amount, kind]) => ({ label, amount: amount * 100, kind })),
  });
  const staff: Record<string, EmployeeInput> = {
    ian: {
      name: owner.name, jobTitle: 'Managing Director', startDate: '2019-03-01', contractType: 'permanent', email: owner.email,
      kraPin: 'A000000001K', nssfNumber: '2008451137', shifNumber: '4881093702', payMethod: 'bank', bankName: 'KCB Bank', bankBranch: 'Upper Hill', bankAccount: '0000 0000 0001',
      pay: pay(380_000, [['House allowance', 50_000], ['Airtime', 5_000]]),
    },
    njeri: {
      name: 'Njeri Kamau', jobTitle: 'HR and Administration Officer', startDate: '2021-06-01', contractType: 'permanent', idNumber: '00000001', dateOfBirth: '1990-04-17',
      phone: '+254 700 000 001', email: 'njeri.kamau@sample.axyon.test', nextOfKin: kin('Joseph Kamau', '+254 700 000 002', 'Husband'),
      kraPin: 'A000000002N', nssfNumber: '2011847265', shifNumber: '4902117384', payMethod: 'bank', bankName: 'Equity Bank', bankBranch: 'Westlands', bankAccount: '0000 0000 0002',
      pay: pay(115_000, [['House allowance', 15_000], ['Transport', 5_000]]),
    },
    kevin: {
      name: 'Kevin Ochieng', jobTitle: 'Service Desk Engineer', division: 'Managed Services', startDate: '2022-09-05', contractType: 'permanent', idNumber: '00000002', dateOfBirth: '1997-11-02',
      phone: '+254 700 000 003', email: 'kevin.ochieng@sample.axyon.test', nextOfKin: kin('Pamela Achieng', '+254 700 000 004', 'Mother'),
      kraPin: 'A000000003Q', nssfNumber: '2019473826', shifNumber: '4917738215', payMethod: 'mpesa', mpesaPhone: '+254 700 000 003',
      pay: pay(72_000, [['Transport', 6_000]], [['HELB loan repayment', 2_500, 'helb']]),
    },
    mercy: {
      name: 'Mercy Chebet', jobTitle: 'Cybersecurity Analyst', division: 'Cybersecurity', startDate: '2023-02-13', contractType: 'permanent', idNumber: '00000003', dateOfBirth: '1995-08-21',
      phone: '+254 700 000 005', email: 'mercy.chebet@sample.axyon.test', nextOfKin: kin('Kiprono Chebet', '+254 700 000 006', 'Brother'),
      kraPin: 'A000000004M', nssfNumber: '2016628493', shifNumber: '4925501863', payMethod: 'bank', bankName: 'NCBA Bank', bankBranch: 'Upper Hill', bankAccount: '0000 0000 0003',
      pay: pay(165_000, [['Airtime', 3_000]]),
    },
    collins: {
      name: 'Collins Kiprotich', jobTitle: 'Automation Engineer', division: 'Automation & AI', startDate: '2022-01-10', contractType: 'permanent', idNumber: '00000004', dateOfBirth: '1993-02-09',
      phone: '+254 700 000 007', nextOfKin: kin('Faithful Jerop', '+254 700 000 008', 'Wife'),
      kraPin: 'A000000005P', nssfNumber: '2014482657', shifNumber: '4908862475', payMethod: 'bank', bankName: 'KCB Bank', bankBranch: 'Moi Avenue', bankAccount: '0000 0000 0004',
      pay: pay(210_000, [['House allowance', 20_000]]),
    },
    wairimu: {
      name: 'Wairimu Njoroge', jobTitle: 'Digital Designer', division: 'Digital', startDate: d.monthStart(d.month(-5)), contractType: 'fixed_term',
      endDate: addDays(d.monthStart(d.month(7)), -1), idNumber: '00000005', dateOfBirth: '1999-05-30', phone: '+254 700 000 009',
      nextOfKin: kin('Ann Njoroge', '+254 700 000 010', 'Mother'),
      kraPin: 'A000000006R', nssfNumber: '2027719054', shifNumber: '4933370128', payMethod: 'mpesa', mpesaPhone: '+254 700 000 009',
      pay: pay(88_000),
    },
    samuel: {
      // Joined this month, part-way through: this month's pay run pays him for the days since.
      name: 'Samuel Mutua', jobTitle: 'Systems Engineer', division: 'Technology', startDate: d.min(d.weekdayOn(`${thisMonth}-09`), today), contractType: 'permanent',
      idNumber: '00000006', dateOfBirth: '1996-12-14', phone: '+254 700 000 011', nextOfKin: kin('Esther Mwende', '+254 700 000 012', 'Sister'),
      kraPin: 'A000000007T', nssfNumber: '2021366748', shifNumber: '4940018256', payMethod: 'bank', bankName: 'Co-operative Bank', bankBranch: 'Ngong Road', bankAccount: '0000 0000 0005',
      pay: pay(140_000, [['Transport', 6_000]]),
    },
    brenda: {
      name: 'Brenda Atieno', jobTitle: 'Junior Web Developer', division: 'Digital', startDate: '2024-01-08', contractType: 'permanent', idNumber: '00000007', dateOfBirth: '2000-07-03',
      phone: '+254 700 000 013', nextOfKin: kin('George Otieno', '+254 700 000 014', 'Father'),
      kraPin: 'A000000008U', nssfNumber: '2030148876', shifNumber: '4951124407', payMethod: 'mpesa', mpesaPhone: '+254 700 000 013',
      pay: pay(48_000),
    },
  };
  const id: Record<string, string> = {};
  for (const [key, input] of Object.entries(staff)) id[key] = (await own((sql, a) => createEmployee(sql, deps, a, input))).employee.id;

  // Brenda left in the middle of last month.
  const { pay: _pay, ...brenda } = staff.brenda!;
  await own((sql, a) => updateEmployee(sql, deps, a, id.brenda!, { ...brenda, status: 'left', leftOn: d.weekdayBy(`${d.month(-1)}-14`), leftReason: 'Resigned to join a fintech in Mombasa' }));

  // Self-service: the owner, the HR officer and two staff see their own record, leave and payslips.
  for (const [key, userId] of [['ian', owner.id], ['njeri', hr], ['kevin', kevin], ['mercy', mercy]] as const) {
    await own((sql, a) => linkEmployeeAccount(sql, deps, a, id[key]!, { userId }));
  }

  // ------------------------------------------------------------------ leave
  const week = (monday: string, from: number, to: number) => ({ startDate: addDays(monday, from), endDate: addDays(monday, to) });
  const hrDo = <T>(fn: Fn<T>) => act(hr, fn);
  // Past leave, approved: by HR, and the HR officer's own by the owner.
  const collinsLeave = await hrDo((sql, a) => requestLeaveFor(sql, deps, a, { employeeId: id.collins!, type: 'annual', ...week(d.monday(d.back(49)), 0, 4), reason: 'Family time in Eldoret' }));
  await hrDo((sql, a) => decideLeave(sql, deps, a, collinsLeave.id, { decision: 'approve', note: 'Enjoy the break' }));
  const kevinSick = await act(kevin, (sql, a) => requestMyLeave(sql, deps, a, { type: 'sick', ...week(d.monday(d.back(23)), 1, 2), reason: 'Flu. Doctor’s note given to HR.' }));
  await hrDo((sql, a) => decideLeave(sql, deps, a, kevinSick.id, { decision: 'approve', note: null }));
  const njeriLeave = await hrDo((sql, a) => requestMyLeave(sql, deps, a, { type: 'annual', ...week(d.monday(d.back(35)), 2, 4), reason: 'Graduation in the family' }));
  await own((sql, a) => decideLeave(sql, deps, a, njeriLeave.id, { decision: 'approve', note: null }));
  // On leave this week.
  const mercyLeave = await hrDo((sql, a) => requestLeaveFor(sql, deps, a, { employeeId: id.mercy!, type: 'annual', ...week(d.monday(today), 0, 4), reason: 'Annual leave' }));
  await hrDo((sql, a) => decideLeave(sql, deps, a, mercyLeave.id, { decision: 'approve', note: 'Kevin covers the security alerts this week' }));
  // Two requests waiting for HR.
  await act(kevin, (sql, a) => requestMyLeave(sql, deps, a, { type: 'annual', ...week(d.monday(d.ahead(14)), 0, 2), reason: 'Family visit in Kisumu' }));
  await hrDo((sql, a) => requestLeaveFor(sql, deps, a, { employeeId: id.wairimu!, type: 'annual', ...week(d.monday(d.ahead(21)), 1, 4), reason: 'Upcountry for a wedding' }));

  // -------------------------------------------------------------- payroll
  const hasPack = (ym: string) => {
    try {
      payrollRulesFor(d.monthEnd(ym));
      return true;
    } catch {
      return false;
    }
  };
  const paid = [d.month(-2), d.month(-1)].filter(hasPack);
  // The books are locked through two months ago in the sample company: open them back to the start of
  // the first month paid, replace its hand-booked salaries and post its payroll, and lock them again to
  // the same day. Both are audited.
  // Whatever happens below, the books are locked again to the same day (a rerun skips this module,
  // so it could never put the lock back). Only for a company the seed made itself, and never in
  // production (withBooksReopened): for any other company those months' payroll is left out.
  const payPast = async () => {
    const PAID_REF: Record<string, string> = { net_pay: 'Salaries', paye: 'PAYE', nssf: 'NSSF', shif: 'SHIF', housing_levy: 'Housing levy', nita: 'NITA', helb: 'HELB' };
    for (const period of paid) {
      await replaceSalaryJournals(ctx, period);
      const draft = await hrDo((sql, a) => createPayRun(sql, deps, a, { period }));
      const run = await own((sql, a) => approvePayRun(sql, deps, a, draft.run.id, { version: draft.run.version }));
      for (const o of run.owed) {
        const due = addDays(d.monthEnd(period), 9);
        const date = o.kind === 'net_pay' ? run.run.payDate : d.min(due, today);
        await own((sql, a) => recordPayrollPayment(sql, deps, a, run.run.id, { kind: o.kind, date, channel: 'bank', reference: `${PAID_REF[o.kind]} ${bankRef(deps)}`, amount: o.left }));
      }
    }
  };
  if (paid[0]) await withBooksReopened(ctx, d.monthStart(paid[0]), 'Adding sample payroll for the months already locked (development seed)', 'payroll for the last two months', payPast);

  // This month's run, still a draft, with one-off items added by HR.
  if (hasPack(thisMonth)) {
    const draft = await hrDo((sql, a) => createPayRun(sql, deps, a, { period: thisMonth }));
    await hrDo((sql, a) => addPayRunItem(sql, deps, a, draft.run.id, { employeeId: id.collins!, kind: 'bonus', label: 'Performance bonus: Baraka booking launch', amount: 3_000_000 }));
    await hrDo((sql, a) => addPayRunItem(sql, deps, a, draft.run.id, { employeeId: id.kevin!, kind: 'overtime', label: 'Overtime: weekend server move at Kilima', amount: 850_000 }));
    await hrDo((sql, a) => addPayRunItem(sql, deps, a, draft.run.id, { employeeId: id.wairimu!, kind: 'advance', label: 'Salary advance taken back', amount: 1_000_000 }));
  }
  return true;
}

/** Accounts a pay run posts its cost to: salaries, employer NSSF, employer housing levy, NITA. */
const PAYROLL_COSTS = new Set(['6000', '6010', '6015', '6020']);
const SALARY_JOURNAL = 'Salaries and running costs, ';

/**
 * The sample company's older months booked salaries by hand, in one journal with the running costs
 * ("Salaries and running costs, <month>"). Before a pay run posts such a month, that journal is
 * reversed (a reversing entry linked to it, on its own date, "Replaced by the pay run") and its other
 * running costs are posted again without the salaries, so salaries are counted once: by the pay run.
 * Only the seed's own journals are touched, never one a person posted.
 */
async function replaceSalaryJournals(ctx: SeedContext, period: string): Promise<void> {
  const { deps, owner } = ctx;
  const d = datesFrom(ctx.today);
  const own = <T>(fn: Fn<T>) => actIn(ctx)(owner.id, fn);
  const { rows: journals } = await ctx.pg.query<{ id: string; entry_date: string; memo: string }>(
    `select e.id, e.entry_date::text as entry_date, e.memo from journal_entries e
      where e.company_id = $1::uuid and e.source_type = 'journal' and e.memo ~ $2 and e.entry_date between $3::date and $4::date
        and exists (select 1 from journal_lines l where l.entry_id = e.id and l.account_code = '6000' and l.debit_minor > 0)
        and not exists (select 1 from journal_entries r where r.reversal_of = e.id)
      order by e.entry_date, e.seq`,
    // The seed's exact memo ("Salaries and running costs, March 2026"), not any memo that starts the same way.
    [ctx.companyId, `^${SALARY_JOURNAL}[A-Z][a-z]+ [0-9]{4}$`, d.monthStart(period), d.monthEnd(period)],
  );
  for (const j of journals) {
    const { rows: lines } = await ctx.pg.query<{ account: string; debit: string; credit: string; division: string | null }>(
      `select account_code as account, debit_minor::text as debit, credit_minor::text as credit, division from journal_lines where entry_id = $1::uuid order by line_no`,
      [j.id],
    );
    // What was paid out for salaries comes off the bank line; everything else is posted again as it was.
    let salaries = lines.filter((l) => PAYROLL_COSTS.has(l.account)).reduce((t, l) => t + Number(l.debit) - Number(l.credit), 0);
    const kept = lines.filter((l) => !PAYROLL_COSTS.has(l.account)).map((l) => {
      let credit = Number(l.credit);
      if (l.account === '1010' && salaries > 0 && credit > 0) {
        const less = Math.min(credit, salaries);
        credit -= less;
        salaries -= less;
      }
      return { account: l.account, debit: Number(l.debit), credit, division: l.division };
    }).filter((l) => l.debit > 0 || l.credit > 0);
    // Not the shape the seed wrote (salaries not paid from the bank): left as it is.
    if (salaries !== 0) continue;
    const reason = 'Replaced by the pay run';
    await own(async (sql, a) => {
      assertCan(a, 'journals', 'create');
      const reversal = await postReversal(sql, deps, await ledgerFor(sql, a.companyId), a, j.id, j.entry_date, reason);
      await audit(sql, a, 'journal.reversed', 'journal_entry', j.id, { reversal, date: j.entry_date, memo: j.memo, reason });
    });
    if (!kept.some((l) => l.account !== '1010')) continue;
    await own((sql, a) => postJournal(sql, deps, a, {
      date: j.entry_date,
      memo: `${j.memo.replace(SALARY_JOURNAL, 'Running costs, ')} (salaries now from the pay run)`,
      lines: kept.map((l) => ({ account: l.account, ...(l.debit ? { debit: l.debit } : { credit: l.credit }), ...(l.division ? { division: l.division } : {}) })),
    }));
  }
}

// ----------------------------------------------------------------- pipeline

/**
 * Fourteen leads in every status, twelve deals on every stage (two won, two lost), and follow-ups:
 * some done, three due today and two overdue, all the owner's. One won deal's lead became a client
 * and a quote was started from it.
 */
async function addPipeline(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'crm_leads')) > 0 || (await countFor(ctx, 'crm_deals')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const own = <T>(fn: Fn<T>) => actIn(ctx)(owner.id, fn);
  // The deals name the company's own clients: with none yet, this waits, as projects and repeating invoices do.
  const clients = await clientsOf(ctx);
  if (clients.length === 0) return false;
  const pick = clientPicker(clients);

  const stages = (await own((sql, a) => listStages(sql, deps, a))).filter((s) => !s.archived);
  const open = stages.filter((s) => s.outcome === 'open').sort((a, b) => a.position - b.position);
  const won = stages.find((s) => s.outcome === 'won')!;
  const lost = stages.find((s) => s.outcome === 'lost')!;
  const stage = (i: number) => open[Math.min(i, open.length - 1)]!;

  type L = { company: string; person: string; email: string; phone: string; source: string; status: string; division: string; notes?: string; reason?: string };
  const leads: Record<string, L> = {
    savanna: { company: 'Savanna Courier Services', person: 'Peter Wekesa', email: 'peter@savannacourier.example', phone: '+254 700 000 015', source: 'referral', status: 'new', division: 'Technology', notes: 'Referred by Grace at Kilima Logistics.' },
    mvuli: { company: 'Mvuli Insurance Agency', person: 'Lucy Nduta', email: 'lucy@mvuli.example', phone: '+254 700 000 016', source: 'website', status: 'new', division: 'Cybersecurity' },
    ngong: { company: 'Ngong Road Motors', person: 'James Karanja', email: 'james@ngongroadmotors.example', phone: '+254 700 000 017', source: 'linkedin', status: 'new', division: 'Digital' },
    kahawa: { company: 'Kahawa Roasters Ltd', person: 'Joseph Mwangi', email: 'joseph@kahawaroasters.example', phone: '+254 700 000 018', source: 'linkedin', status: 'contacted', division: 'Digital' },
    ruiru: { company: 'Ruiru Plastics Ltd', person: 'Anne Wangari', email: 'anne@ruiruplastics.example', phone: '+254 700 000 019', source: 'event', status: 'contacted', division: 'Automation & AI', notes: 'Met at the Kenya Manufacturers expo.' },
    lamu: { company: 'Lamu Bay Resort', person: 'Hassan Omar', email: 'hassan@lamubay.example', phone: '+254 700 000 020', source: 'referral', status: 'contacted', division: 'Managed Services' },
    mara: { company: 'Mara Safari Camps', person: 'Naserian Sankale', email: 'naserian@marasafaricamps.example', phone: '+254 700 000 021', source: 'event', status: 'contacted', division: 'Digital' },
    elimu: { company: 'Elimu Bora Academy', person: 'Rose Kerubo', email: 'rose@elimubora.example', phone: '+254 700 000 022', source: 'website', status: 'qualified', division: 'Cybersecurity' },
    nuru: { company: 'Nuru Pharmacy Ltd', person: 'Paul Kibet', email: 'paul@nurupharmacy.example', phone: '+254 700 000 023', source: 'referral', status: 'qualified', division: 'Automation & AI', notes: 'Six branches in Nakuru and Eldoret.' },
    tembo: { company: 'Tembo Hardware Supplies', person: 'Ali Juma', email: 'ali@tembohardware.example', phone: '+254 700 000 024', source: 'event', status: 'qualified', division: 'Automation & AI' },
    kisima: { company: 'Kisima Water Engineers', person: 'Lilian Chepkoech', email: 'lilian@kisimawater.example', phone: '+254 700 000 025', source: 'linkedin', status: 'qualified', division: 'Technology' },
    jamii: { company: 'Jamii Sacco', person: 'Moses Otieno', email: 'moses@jamiisacco.example', phone: '+254 700 000 026', source: 'referral', status: 'qualified', division: 'Cybersecurity' },
    bahari: { company: 'Bahari Fish Exporters', person: 'Salim Mwinyi', email: 'salim@baharifish.example', phone: '+254 700 000 027', source: 'other', status: 'disqualified', division: 'Managed Services', reason: 'Wants hardware only, which we don’t sell' },
    upande: { company: 'Upande Media', person: 'Kelvin Muriuki', email: 'kelvin@upandemedia.example', phone: '+254 700 000 028', source: 'website', status: 'disqualified', division: 'Digital', reason: 'A student project with no budget' },
  };
  const lead: Record<string, string> = {};
  for (const [key, l] of Object.entries(leads)) {
    const made = await own((sql, a) => createLead(sql, deps, a, {
      companyName: l.company, personName: l.person, email: l.email, phone: l.phone, source: l.source,
      status: l.status === 'disqualified' ? 'contacted' : l.status, division: l.division, notes: l.notes ?? null, allowDuplicate: true,
    }));
    lead[key] = made.lead.id;
    if (l.status === 'disqualified') await own((sql, a) => updateLead(sql, a, made.lead.id, { status: 'disqualified', disqualifiedReason: l.reason }));
  }

  type D = { title: string; lead?: string; client?: string; value: number; close: string; stage: number; division: string; notes?: string };
  const kes = (v: number) => v * 100;
  const deal = (x: D) => own((sql, a) => createDeal(sql, deps, a, {
    title: x.title, value: kes(x.value), expectedClose: x.close, stageId: stage(x.stage).id, division: x.division, notes: x.notes ?? null,
    ...(x.lead ? { leadId: lead[x.lead] } : { clientId: x.client }),
  }));
  await deal({ title: 'Parcel tracking portal for three branches', lead: 'savanna', value: 1_800_000, close: d.ahead(110), stage: 0, division: 'Technology' });
  const ngong = await deal({ title: 'Showroom website and car listings', lead: 'ngong', value: 450_000, close: d.ahead(85), stage: 0, division: 'Digital' });
  await deal({ title: 'Managed IT for 40 staff, 12 months', lead: 'lamu', value: 1_260_000, close: d.ahead(60), stage: 1, division: 'Managed Services' });
  const elimu = await deal({ title: 'Student data protection review', lead: 'elimu', value: 650_000, close: d.ahead(45), stage: 1, division: 'Cybersecurity' });
  const tembo = await deal({ title: 'Stock automation with M-Pesa reconciliation', lead: 'tembo', value: 2_400_000, close: d.ahead(30), stage: 2, division: 'Automation & AI' });
  const jamii = await deal({ title: 'Security monitoring, 12 months', lead: 'jamii', value: 4_500_000, close: d.ahead(75), stage: 2, division: 'Cybersecurity' });
  const kisima = await deal({ title: 'Water telemetry dashboards', lead: 'kisima', value: 3_200_000, close: d.ahead(20), stage: 3, division: 'Technology' });
  const nyota = await deal({ title: 'Penetration test and fixes', client: pick('nyota', 1).id, value: 1_500_000, close: d.ahead(12), stage: 3, division: 'Cybersecurity' });

  // Won: a new client from a qualified lead, with a quote started from the deal; and more work from a client.
  const nuru = await deal({ title: 'Branch stock and prescription automation', lead: 'nuru', value: 2_750_000, close: d.back(4), stage: 3, division: 'Automation & AI' });
  const { rows: pins } = await ctx.pg.query<{ kra_pin: string }>(`select kra_pin from clients where company_id = $1::uuid and kra_pin is not null`, [ctx.companyId]);
  const used = new Set(pins.map((p) => p.kra_pin));
  const kraPin = ['P000000009K', 'P000000010L', 'P000000011M', 'P000000012N'].find((p) => !used.has(p))!;
  await own((sql, a) => convertLead(sql, deps, a, lead.nuru!, { kraPin, paymentTermsDays: 30, withholdsIncomeTax: true, address: 'Kenyatta Avenue, Nakuru' }));
  await own((sql, a) => moveDeal(sql, deps, a, nuru.id, { stageId: won.id }));
  const draft = await own((sql, a) => dealQuoteDraft(sql, deps, a, nuru.id));
  await own((sql, a) => createDealQuote(sql, deps, a, nuru.id, { issueDate: d.back(1), validDays: 30, lines: draft.lines }));
  const simba = await deal({ title: 'IT Care for the new Naivasha branch, 12 users', client: pick('simba', 2).id, value: 648_000, close: d.back(9), stage: 3, division: 'Managed Services' });
  await own((sql, a) => moveDeal(sql, deps, a, simba.id, { stageId: won.id }));

  // Lost, with the reasons.
  const kahawa = await deal({ title: 'Brand website with an online shop', lead: 'kahawa', value: 380_000, close: d.back(11), stage: 2, division: 'Digital' });
  await own((sql, a) => moveDeal(sql, deps, a, kahawa.id, { stageId: lost.id, lostReason: 'Chose a cheaper freelancer' }));
  const harbour = await deal({ title: 'Cloud migration of the freight systems', client: pick('harbour', 3).id, value: 2_100_000, close: d.back(18), stage: 3, division: 'Technology' });
  await own((sql, a) => moveDeal(sql, deps, a, harbour.id, { stageId: lost.id, lostReason: 'Budget moved to their next financial year' }));

  // Follow-ups and notes.
  const activity = (input: Record<string, unknown>) => own((sql, a) => createActivity(sql, deps, a, input));
  await activity({ kind: 'call', subject: 'Intro call: tracking for three branches', leadId: lead.savanna, notes: 'Uses spreadsheets today. Wants customers to track parcels by SMS.' });
  await activity({ kind: 'meeting', subject: 'Demo of stock automation at their Industrial Area store', dealId: tembo.id, dueDate: d.back(6), done: true });
  await activity({ kind: 'note', subject: 'Asked for references from another water company', dealId: kisima.id });
  await activity({ kind: 'follow_up', subject: 'Send the revised proposal', dealId: kisima.id, dueDate: today });
  await activity({ kind: 'follow_up', subject: 'Call Lucy about the security review', leadId: lead.mvuli, dueDate: today });
  await activity({ kind: 'follow_up', subject: 'Confirm the demo slot', dealId: jamii.id, dueDate: today });
  await activity({ kind: 'follow_up', subject: 'Chase the signed scope', dealId: elimu.id, dueDate: d.back(3) });
  await activity({ kind: 'follow_up', subject: 'Follow up on the site visit', leadId: lead.lamu, dueDate: d.back(1) });
  await activity({ kind: 'meeting', subject: 'Agree the test window with Peter Kamau', dealId: nyota.id, dueDate: d.ahead(4) });

  // Every deal above was made today. So that the pipeline shows deal age, some have sat in their
  // stage for weeks (two with no next step, so gone cold), and one is past its expected close.
  const since = async (id: string, days: number) => {
    const at = `${d.back(days)}T09:00:00+03:00`;
    await ctx.pg.query(
      `update crm_deals set stage_since = $3::timestamptz, created_at = least(created_at, $3::timestamptz) where id = $1::uuid and company_id = $2::uuid`,
      [id, ctx.companyId, at],
    );
  };
  await since(ngong.id, 52);
  await since(tembo.id, 41);
  await since(jamii.id, 34);
  await since(elimu.id, 12);
  await ctx.pg.query(`update crm_deals set expected_close = $3::date where id = $1::uuid and company_id = $2::uuid`, [nyota.id, ctx.companyId, d.back(6)]);
  return true;
}

// ----------------------------------------------------------------- projects

/**
 * Five projects for the company's clients (time and materials, fixed price and not billable; active,
 * planned and done), tasks with checklists and comments, four weeks of time, and part of the time
 * and materials project's time on a draft invoice.
 */
async function addProjects(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'projects')) > 0) return false;
  const clients = await clientsOf(ctx);
  if (clients.length === 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const act = actIn(ctx);
  const own = <T>(fn: Fn<T>) => act(owner.id, fn);
  const pick = clientPicker(clients);
  const kevin = await ensureStaff(ctx, 'kevin');
  const mercy = await ensureStaff(ctx, 'mercy');

  const project = (input: Parameters<typeof createProject>[3]) => own((sql, a) => createProject(sql, deps, a, input));
  const kilima = await project({
    name: 'Fleet tracking integration', clientId: pick('kilima', 0).id, division: 'Technology', billingType: 'time_and_materials', status: 'active',
    budget: 120_000_000, rate: 1_000_000, personRates: { [owner.id]: 1_500_000 }, startDate: d.back(35), endDate: d.ahead(40),
    description: 'Connect Kilima’s vehicle trackers to their dispatch system, with trip history and a driver app.',
  });
  const baraka = await project({
    name: 'Patient booking, phase 2', clientId: pick('baraka', 1).id, division: 'Automation & AI', billingType: 'fixed_price', status: 'active',
    budget: 250_000_000, startDate: d.back(28), endDate: d.ahead(45), description: 'Online booking for two more clinics, with SMS reminders.',
  });
  const nyota = await project({
    name: 'ISO 27001 readiness', clientId: pick('nyota', 2).id, division: 'Cybersecurity', billingType: 'fixed_price', status: 'planned',
    budget: 300_000_000, startDate: d.ahead(14), endDate: d.ahead(120), description: 'Gap assessment, policies and an internal audit before certification.',
  });
  const jua = await project({
    name: 'Website rebuild', clientId: pick('jua', 3).id, division: 'Digital', billingType: 'fixed_price', status: 'active',
    budget: 350_000_000, startDate: d.back(150), endDate: d.back(75), description: 'New website with a solar savings calculator.',
  });
  const mto = await project({
    name: 'Warranty support, Kisumu office network', clientId: pick('mto', 4).id, division: 'Managed Services', billingType: 'not_billable', status: 'active',
    startDate: d.back(60), description: 'Fixes under the network installation warranty. Not billed.',
  });

  const task = (input: TaskInput) => own((sql, a) => createTask(sql, deps, a, input));
  const steps = (...items: [string, boolean][]) => items.map(([text, done]) => ({ text, done }));
  const api = await task({ projectId: kilima.id, title: 'Build the trip-history API', assigneeId: owner.id, dueDate: today, priority: 'high', status: 'in_progress',
    checklist: steps(['Agree the endpoints with Grace', true], ['Write the queries', false], ['Load test with 90 days of trips', false]) });
  const mapIds = await task({ projectId: kilima.id, title: 'Map vehicle IDs to the tracker feed', assigneeId: kevin, dueDate: d.back(8), status: 'done',
    checklist: steps(['Export the vehicle list', true], ['Match the tracker IDs', true], ['Check the odd ones with Grace', true]) });
  const driverApp = await task({ projectId: kilima.id, title: 'Driver app sign-in with an M-Pesa number', assigneeId: kevin, dueDate: d.ahead(7), status: 'in_progress',
    checklist: steps(['One-time code by SMS', true], ['Test on Airtel numbers', false]) });
  await task({ projectId: kilima.id, title: 'Send the weekly status report to Kilima', assigneeId: owner.id, dueDate: d.back(2) });
  const sms = await task({ projectId: baraka.id, title: 'Write the SMS reminder texts in Swahili and English', assigneeId: owner.id, dueDate: today,
    checklist: steps(['Booking confirmed', true], ['Reminder a day before', false], ['Missed appointment', false]) });
  const calendar = await task({ projectId: baraka.id, title: 'Connect the booking form to the clinic calendar', assigneeId: kevin, dueDate: d.ahead(3), status: 'in_progress' });
  await task({ projectId: baraka.id, title: 'User acceptance testing with clinic staff', assigneeId: owner.id, dueDate: d.ahead(12), status: 'waiting',
    description: 'Waiting for the clinics to name two receptionists to test with.' });
  const workshop = await task({ projectId: nyota.id, title: 'Gap assessment workshop', assigneeId: mercy, dueDate: d.ahead(16), priority: 'high',
    checklist: steps(['Send the agenda', false], ['Book the boardroom', false], ['Collect the current policies', false]) });
  await task({ projectId: nyota.id, title: 'Draft the information security policy', assigneeId: mercy, dueDate: d.ahead(25) });
  const homepage = await task({ projectId: jua.id, title: 'Build the solar savings calculator', assigneeId: owner.id, dueDate: d.back(95), status: 'done' });
  await task({ projectId: jua.id, title: 'Launch and hand over to Jua’s team', assigneeId: owner.id, dueDate: d.back(78), status: 'done',
    checklist: steps(['Point the domain', true], ['Train two editors', true], ['Hand over passwords in person', true]) });
  const sw = await task({ projectId: mto.id, title: 'Replace the failed switch at the Kisumu office', assigneeId: kevin, dueDate: d.back(10), status: 'done', priority: 'urgent' });
  await task({ projectId: mto.id, title: 'Renew the Kisumu firewall licence', assigneeId: owner.id, dueDate: d.back(3), priority: 'high' });
  const backup = await task({ projectId: mto.id, title: 'Quarterly backup restore test', assigneeId: mercy, dueDate: d.back(1) });

  await own((sql, a) => addComment(sql, deps, a, api.id, { body: 'Grace wants 90 days of history, not 30. Check what the queries cost before we promise it.' }));
  await act(kevin, (sql, a) => addComment(sql, deps, a, driverApp.id, { body: 'Codes arrive fine on Safaricom. Testing Airtel next.' }));
  await own((sql, a) => addComment(sql, deps, a, driverApp.id, { body: 'Good. Keep the code valid for five minutes, not ten.' }));
  await act(mercy, (sql, a) => addComment(sql, deps, a, backup.id, { body: 'Restoring the finance share took 40 minutes. Writing it up.' }));
  await own((sql, a) => addComment(sql, deps, a, workshop.id, { body: 'Peter Kamau confirmed the date. Ask for their risk register beforehand.' }));

  // Four weeks of time, Monday to Friday. Each person logs their own.
  const days: string[] = [];
  for (let n = 27; n >= 0; n--) {
    const day = d.back(n);
    const w = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (w !== 0 && w !== 6) days.push(day);
  }
  const hours = [2.5, 3, 4, 1.5, 3.5, 2, 5, 3];
  const log = (userId: string, projectId: string, taskId: string | null, date: string, h: number, note: string | null = null) =>
    act(userId, (sql, a) => createTime(sql, deps, a, { projectId, taskId, date, hours: h, note }));
  for (const [i, day] of days.entries()) {
    if (i % 2 === 0) await log(owner.id, kilima.id, api.id, day, hours[i % hours.length]!);
    await log(kevin, kilima.id, day < d.back(8) ? mapIds.id : driverApp.id, day, hours[(i + 3) % hours.length]!);
    if (i % 3 === 0) await log(kevin, baraka.id, calendar.id, day, 2);
    if (i % 4 === 1) await log(owner.id, baraka.id, sms.id, day, 1.5);
    if (i % 5 === 2) await log(kevin, mto.id, sw.id, day, 3, 'On site in Kisumu');
  }
  await log(mercy, mto.id, backup.id, d.weekdayBy(d.back(2)), 2.5, 'Restore test of the finance share');
  for (const n of [110, 104, 97, 90]) await log(owner.id, jua.id, homepage.id, d.weekdayBy(d.back(n)), 6);

  // The first two weeks of the fleet tracking time go on a draft invoice.
  const { rows: older } = await ctx.pg.query<{ id: string }>(
    `select id from time_entries where company_id = $1::uuid and project_id = $2::uuid and billable and time_bill_id is null and entry_date <= $3::date order by entry_date`,
    [ctx.companyId, kilima.id, d.back(14)],
  );
  if (older.length) await own((sql, a) => billTime(sql, deps, a, kilima.id, { entryIds: older.map((r) => r.id), groupBy: 'task' }));

  await own((sql, a) => updateProject(sql, a, jua.id, { status: 'done' }));
  return true;
}

// --------------------------------------------------------------- petty cash

/**
 * The office box, kept by the accountant, with a KES 20,000 float: a month of vouchers (one over the
 * approval limit approved by the owner, one still waiting), a top-up back to the float, and a cash
 * count KES 150 short, booked once the owner agreed.
 */
async function addPettyCash(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'petty_cash_boxes')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const act = actIn(ctx);
  const own = <T>(fn: Fn<T>) => act(owner.id, fn);
  const keeper = await ensureStaff(ctx, 'accountant');
  const asKeeper = <T>(fn: Fn<T>) => act(keeper, fn);
  const open = await openDates(ctx);
  const start = open(d.back(30));
  const on = (n: number) => open(d.min(addDays(start, n), today));

  const float = 2_000_000;
  const box = await own((sql, a) => createBox(sql, deps, a, { name: 'Office', custodianId: keeper, float }));
  const { approvalThreshold } = await own((sql, a) => getPolicy(sql, a));
  await asKeeper((sql, a) => topUp(sql, deps, a, box.id, { date: on(0), channel: 'bank', amount: float, reference: bankRef(deps) }));
  const voucher = (n: number, payee: string, description: string, account: string, amount: number, extra: Record<string, unknown> = {}) =>
    asKeeper((sql, a) => createVoucher(sql, deps, a, box.id, { date: on(n), payee, description, account, amount, ...extra }));
  const vatRegistered = await own(async (_sql, a) => a.vatRegistered);
  await voucher(1, 'Naivas Supermarket', 'Tea, milk and sugar for the office', '6040', 185_000);
  await voucher(3, 'Bolt', 'Taxi to Kilima Logistics, Mombasa Road', '5040', 120_000);
  await voucher(6, 'Safaricom', 'Airtime for the service desk phone', '6120', 100_000);
  await voucher(8, 'Java House, Westlands', 'Lunch meeting with Nuru Pharmacy', '6410', 464_000, { vat: vatRegistered ? 64_000 : 0, etimsInvoiceNumber: 'KRAMW0112260008841', supplierPin: 'P000000013Q' });
  const plumber = await voucher(11, 'Mama Lucy Plumbing Works', 'Fix the kitchen sink and replace the tap', '6500', Math.max(650_000, approvalThreshold + 150_000));
  if (plumber.status === 'awaiting_approval') await own((sql, a) => decideVoucher(sql, deps, a, plumber.id, { approve: true }));
  const refill = (await own((sql, a) => getBox(sql, a, box.id))).toTopUp;
  if (refill > 0) await asKeeper((sql, a) => topUp(sql, deps, a, box.id, { date: on(14), channel: 'mpesa', amount: refill, reference: mpesaCode(deps) }));
  await voucher(16, 'Bolt', 'Taxi to Baraka Health Clinics, Kasarani', '5040', 95_000);
  await voucher(19, 'Naivas Supermarket', 'Tea, coffee and drinking water', '6040', 165_000);
  await voucher(22, 'Kevin Ochieng', 'Matatu fares for the Kisumu site visit', '6400', 80_000);
  // Counted KES 150 short; the keeper's count waits for the owner, who books it.
  const counted = (await own((sql, a) => getBox(sql, a, box.id))).balance - 15_000;
  const count = await asKeeper((sql, a) => countCash(sql, deps, a, box.id, { date: on(25), counted, reason: 'KES 150 short: change not collected after the matatu fares' }));
  if (count.status === 'awaiting_approval') await own((sql, a) => decideCount(sql, deps, a, count.id, { approve: true }));
  // Over the approval limit, waiting for the owner.
  await voucher(27, 'Fundi Electricals', 'Rewire the server room sockets', '6500', Math.max(780_000, approvalThreshold + 280_000));
  return true;
}

// ------------------------------------------------------------------- claims

/** Staff expense claims: paid, approved, waiting and turned down. Nobody decides their own. */
async function addClaims(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'expense_claims')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const act = actIn(ctx);
  const open = await openDates(ctx);
  const accountant = await ensureStaff(ctx, 'accountant');
  const hr = await ensureStaff(ctx, 'hr');
  const kevin = await ensureStaff(ctx, 'kevin');
  const mercy = await ensureStaff(ctx, 'mercy');

  const claim = (userId: string, title: string, lines: [number, string, string, number][]) =>
    act(userId, (sql, a) => createClaim(sql, deps, a, { title, lines: lines.map(([back, description, account, amount]) => ({ date: d.back(back), description, account, amount })) }));
  const decide = (userId: string, id: string, approve: boolean, reason?: string) => act(userId, (sql, a) => decideClaim(sql, deps, a, id, { approve, ...(reason ? { reason } : {}) }));

  const visit = await claim(kevin, 'Client visit to Kilima Logistics', [[20, 'Uber to Mombasa Road and back', '5040', 145_000], [20, 'Lunch on site', '6410', 85_000]]);
  await decide(accountant, visit.id, true);
  await act(owner.id, (sql, a) => payClaim(sql, deps, a, visit.id, { date: open(d.back(15)), channel: 'mpesa', reference: mpesaCode(deps) }));

  const meetup = await claim(mercy, 'Cybersecurity meet-up registration', [[24, 'Registration, Nairobi security meet-up', '6040', 450_000]]);
  await decide(owner.id, meetup.id, true);
  await act(accountant, (sql, a) => payClaim(sql, deps, a, meetup.id, { date: open(d.back(18)), channel: 'bank', reference: bankRef(deps) }));

  // Approved a while ago and still not paid: the claim that has waited longest for its money.
  const cartridges = await claim(hr, 'Printer cartridges for the office', [[17, 'Two black cartridges, Text Book Centre', '6500', 320_000]]);
  await decide(accountant, cartridges.id, true);

  const data = await claim(kevin, 'Mobile data for weekend remote support', [[2, 'Safaricom data bundle', '6120', 100_000]]);
  const taxi = await claim(mercy, 'Taxi home after the late incident call', [[1, 'Bolt, Upper Hill to Rongai', '5040', 180_000]]);

  const phone = await claim(accountant, 'Phone screen repair', [[9, 'Screen replaced at a Moi Avenue shop', '6500', 650_000]]);
  await decide(owner.id, phone.id, false, 'A personal phone: the company doesn’t cover repairs. Ask about the phone allowance instead.');

  // Every claim above was sent today. Each was really sent the day after its last expense, so the
  // claims page shows how long people have waited for their money.
  const sent = (id: string, days: number) =>
    ctx.pg.query(`update expense_claims set created_at = $3::timestamptz where id = $1::uuid and company_id = $2::uuid`, [id, ctx.companyId, `${d.back(days)}T17:00:00+03:00`]);
  await sent(visit.id, 19);
  await sent(meetup.id, 23);
  await sent(cartridges.id, 16);
  await sent(data.id, 1);
  await sent(taxi.id, 0);
  await sent(phone.id, 8);
  return true;
}

// ----------------------------------------------------------------- money in

/**
 * Payments received over the last two weeks or so, each with a reference and its own numbered receipt,
 * on invoices that aren't overdue (older ones first). The first was typed in wrongly, reversed with a
 * reason and recorded again. Runs while the company has no reversed payment.
 */
async function addMoneyIn(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'receipts', 'reversed_at is not null')) > 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const own = <T>(fn: Fn<T>) => actIn(ctx)(owner.id, fn);
  const open = await openDates(ctx);
  const { rows } = await ctx.pg.query<{ id: string; issue_date: string }>(
    `select i.id, i.issue_date::text as issue_date from invoices i
      where i.company_id = $1::uuid and i.status = 'issued' and i.credited_minor = 0 and i.currency = 'KES' and i.issue_date < $2::date
        and not exists (select 1 from receipts r where r.invoice_id = i.id and r.reversed_at is null)
      order by (i.due_date < $2::date), i.issue_date, i.number limit 5`,
    [ctx.companyId, today],
  );
  if (rows.length === 0) return false;
  const picks = [...rows].sort((a, b) => a.issue_date.localeCompare(b.issue_date));
  const daysBack = [13, 10, 7, 4, 2];
  for (const [i, inv] of picks.entries()) {
    const date = open(d.max(d.back(daysBack[i] ?? 1), inv.issue_date));
    const amount = await expectedPayment(ctx, inv.id);
    const channel = i % 2 === 0 ? 'mpesa' : 'bank';
    const reference = channel === 'mpesa' ? mpesaCode(deps) : bankRef(deps);
    const pay = (value: number) => own((sql, a) => recordReceipt(sql, deps, a, inv.id, { date, channel, amount: value, reference, requestKey: randomUUID() }));
    if (i === 0 && amount > 1_000_000) {
      const wrong = await pay(amount - 900_000);
      await own((sql, a) => reversePayment(sql, deps, a, wrong.receiptId, { reason: 'Amount typed wrongly (KES 9,000 short). Recorded again with the right amount.' }));
    }
    await pay(amount);
  }
  return true;
}

// ---------------------------------------------------------------- recurring

/** Two repeating invoices: a monthly one with this month's draft ready to check, and a quarterly one starting next month. */
async function addRecurring(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'recurring_invoices')) > 0) return false;
  const clients = await clientsOf(ctx);
  if (clients.length === 0) return false;
  const { deps, owner, today } = ctx;
  const d = datesFrom(today);
  const pick = clientPicker(clients);
  const accountant = await ensureStaff(ctx, 'accountant');
  await actIn(ctx)(accountant, (sql, a) => createSchedule(sql, deps, a, {
    clientId: pick('kijani', 0).id, frequency: 'monthly', dayOfMonth: 1, startDate: d.monthStart(d.month(0)),
    lines: [{ description: 'Managed security monitoring, monthly', quantity: 1, rate: 2_400_000, vat: startingVat(a.vatRegistered), account: '4000', division: 'Cybersecurity' }],
    notes: 'Monitoring of firewalls, email and laptops, as in the accepted quote.',
  }));
  await actIn(ctx)(owner.id, (sql, a) => createSchedule(sql, deps, a, {
    clientId: pick('amani', 1).id, frequency: 'quarterly', dayOfMonth: 15, startDate: d.monthStart(d.month(1)), times: 4,
    lines: [{ description: 'Phishing simulation and staff refresher, quarterly', quantity: 1, rate: 5_400_000, vat: startingVat(a.vatRegistered), account: '4040', division: 'Cybersecurity' }],
  }));
  return true;
}

// ---------------------------------------------------------------- month-end

/** Last month's close, started by the accountant: four steps ticked, one skipped with a reason, two still open. Not closed. */
async function addMonthEnd(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'month_end_steps')) > 0) return false;
  const { deps, today } = ctx;
  const d = datesFrom(today);
  const month = d.month(-1);
  const lock = await lockedThrough(ctx);
  if (lock && lock >= d.monthEnd(month)) return false;
  const accountant = await ensureStaff(ctx, 'accountant');
  const acc = <T>(fn: Fn<T>) => actIn(ctx)(accountant, fn);
  const state = await acc((sql, a) => monthEnd(sql, deps, a, month));
  const cash = (state.steps.find((s) => s.key === 'bank_mpesa')!.live as { accounts: { code: string; balance: number }[] }).accounts;
  const balance = (code: string) => cash.find((c) => c.code === code)?.balance ?? 0;
  await acc((sql, a) => setStep(sql, deps, a, month, 'unpaid_invoices', { state: 'done', note: 'Went through the list. Mto Water chased by phone.' }));
  await acc((sql, a) => setStep(sql, deps, a, month, 'bills_entered', { state: 'done', note: 'All supplier bills for the month are in.' }));
  await acc((sql, a) => setStep(sql, deps, a, month, 'bank_mpesa', { state: 'done', figures: { bank: balance('1010'), mpesa: balance('1020') }, note: 'Agrees to the KCB and M-Pesa statements' }));
  await acc((sql, a) => setStep(sql, deps, a, month, 'payroll', { state: 'done', note: 'Pay run approved and posted.' }));
  await acc((sql, a) => setStep(sql, deps, a, month, 'withholding', { state: 'skipped', note: 'Nyota and Mto haven’t sent their certificates yet. Chasing them this week.' }));
  return true;
}
