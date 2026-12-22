import type { Sql } from '../db.js';
import { forbidden, notFound } from '../errors.js';

export const MODULES = ['invoices', 'clients', 'payments', 'reports', 'journals', 'settings', 'users', 'bills', 'pettycash', 'claims', 'hr', 'payroll', 'crm', 'projects', 'controls', 'banking'] as const;
export type Module = (typeof MODULES)[number];
export const ACTIONS = ['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin'] as const;
export type Action = (typeof ACTIONS)[number];

type Grant = [Module, Action];

/**
 * The roles every new company starts with, set to common practice for business software (Xero,
 * QuickBooks, Odoo, BambooHR) and to the security frameworks RADD follows (docs/DECISIONS.md,
 * 2026-12-17): each role gets only what its job needs (least privilege: NIST SP 800-53 AC-6,
 * ISO 27001 A.5.15 and A.8.3, CIS Controls 6.8); whoever records something is not the person who
 * approves or pays it (separation of duties: AC-5, ISO 27001 A.5.3, SOC 2 CC6.3); people's records
 * and pay stay with HR and the owner (Kenya Data Protection Act 2019, minimisation); and managing
 * roles, people and settings stays with the owner (privileged access: ISO 27001 A.8.2).
 *
 * The owner can change every role but Owner, and add their own (services/roles.ts). These are the
 * starting points, and what "Reset to recommended" puts back. Grants Axyon doesn't check yet
 * (RESERVED_GRANTS) are kept where earlier versions gave them, so a future export lands with the
 * same people.
 */
export const SYSTEM_ROLES: { name: string; grants: Grant[] }[] = [
  { name: 'Owner', grants: MODULES.flatMap((m) => ACTIONS.map((a): Grant => [m, a])) },
  // The books: sales, money in, spend, petty cash, claims, journals and month-end. Approving journals,
  // paying bills, reversing money in, closing a month and anything about people's pay stay with the owner.
  {
    name: 'Accountant',
    grants: [
      ['invoices', 'view'], ['invoices', 'create'], ['invoices', 'edit'], ['invoices', 'export'],
      ['clients', 'view'], ['clients', 'create'], ['clients', 'edit'],
      ['payments', 'view'], ['payments', 'create'],
      ['bills', 'view'], ['bills', 'create'], ['bills', 'edit'], ['bills', 'export'],
      ['pettycash', 'view'], ['pettycash', 'create'], ['pettycash', 'edit'], ['pettycash', 'approve'],
      ['claims', 'view'], ['claims', 'create'], ['claims', 'edit'], ['claims', 'approve'],
      ['journals', 'view'], ['journals', 'create'],
      ['reports', 'view'], ['reports', 'edit'], ['reports', 'export'],
      // To bill a project's time. Starting projects is the project manager's.
      ['projects', 'view'],
      // Proposing a change to an approval limit; a second person (the owner by default) co-signs it.
      ['controls', 'edit'],
      // The bank side of the books (Gate 2): seeing the money accounts now; bringing in statements and
      // matching them as those parts arrive. Marking a period as checked against the bank (approve)
      // stays with the owner, and so does adding or changing a money account.
      ['banking', 'view'], ['banking', 'create'], ['banking', 'edit'],
    ],
  },
  // Sales invoices only (accounts receivable): quotes, invoices, clients, and billing a project's time.
  // Crediting an invoice and recording money in stay with the Accountant, so one person can't both
  // take a payment and write the invoice off.
  {
    name: 'Billing',
    grants: [['invoices', 'view'], ['invoices', 'create'], ['clients', 'view'], ['clients', 'create'], ['payments', 'view'], ['projects', 'view']],
  },
  // Supplier bills only (accounts payable): record bills and add suppliers. Paying stays with the owner.
  { name: 'Purchases', grants: [['bills', 'view'], ['bills', 'create']] },
  // People records and leave, and preparing payroll. Approving a pay run stays with the owner.
  {
    name: 'HR',
    grants: [['hr', 'view'], ['hr', 'create'], ['hr', 'edit'], ['hr', 'approve'], ['payroll', 'view'], ['payroll', 'create']],
  },
  // Delivery: projects, tasks and everyone's time, starting a project from a won deal. No money.
  {
    name: 'Project manager',
    grants: [['projects', 'view'], ['projects', 'create'], ['projects', 'edit'], ['clients', 'view'], ['crm', 'view']],
  },
  // Leads, deals and follow-ups, and turning a qualified lead into a client. No invoices, money or books.
  { name: 'Sales', grants: [['crm', 'view'], ['crm', 'create'], ['crm', 'edit'], ['clients', 'view'], ['clients', 'create']] },
  // Read-only books for an auditor, adviser or investor. No pipeline, projects, people or pay.
  {
    name: 'Viewer',
    grants: [['invoices', 'view'], ['clients', 'view'], ['payments', 'view'], ['bills', 'view'], ['pettycash', 'view'], ['claims', 'view'], ['journals', 'view'], ['reports', 'view'], ['banking', 'view']],
  },
  // No permissions: a seat for an employee who only sees their own record, payslips and leave.
  { name: 'Employee', grants: [] },
];

/**
 * What the owner can give a role in Settings › Roles: every grant Axyon checks, and nothing else.
 * `admin` is offered only where it means one thing (petty cash's limit, the pipeline's stages); it
 * also covers every other action of its module, as `can` reads it.
 */
export const EDITABLE_GRANTS: Record<Module, readonly Action[]> = {
  invoices: ['view', 'create', 'edit'],
  payments: ['view', 'create', 'edit'],
  clients: ['view', 'create', 'edit'],
  bills: ['view', 'create', 'edit', 'approve'],
  pettycash: ['view', 'create', 'edit', 'approve', 'admin'],
  claims: ['view', 'approve'],
  crm: ['view', 'create', 'edit', 'admin'],
  projects: ['view', 'create', 'edit'],
  hr: ['view', 'create', 'edit', 'approve'],
  payroll: ['view', 'create', 'approve', 'export'],
  reports: ['view', 'edit', 'approve'],
  journals: ['view', 'create', 'approve'],
  settings: ['edit'],
  users: ['view', 'create', 'edit', 'delete'],
  controls: ['edit', 'approve'],
  // Importing and matching statements, and checking against the bank, are offered as they are built.
  banking: ['view'],
};

/** Held by standard roles but checked nowhere yet. Kept as they are when the owner edits a role. */
export const RESERVED_GRANTS = ['invoices:export', 'bills:export', 'reports:export', 'claims:create', 'claims:edit', 'banking:create', 'banking:edit'];

/**
 * Pairs of grants that let one person do both sides of a job (separation of duties). `stopped`: Axyon
 * still refuses the second step on a record the same person did the first on, so the pair is safe on
 * any one record. `watch`: nothing stops it record by record, so the owner should know who holds it.
 */
export const DUTY_CONFLICTS: { id: string; needs: string[]; level: 'stopped' | 'watch' | 'privileged'; words: string }[] = [
  { id: 'pay-own-bills', needs: ['bills:create', 'bills:approve'], level: 'stopped', words: 'Records bills and records paying them. Axyon stops anyone paying a bill they recorded.' },
  { id: 'approve-own-journals', needs: ['journals:create', 'journals:approve'], level: 'stopped', words: 'Posts journals and approves them. Axyon stops anyone approving their own.' },
  { id: 'approve-own-vouchers', needs: ['pettycash:create', 'pettycash:approve'], level: 'stopped', words: 'Writes petty cash vouchers and approves them. Axyon stops anyone approving their own.' },
  { id: 'approve-own-payroll', needs: ['payroll:create', 'payroll:approve'], level: 'watch', words: 'Sets people’s pay and approves pay runs. Axyon stops anyone approving a run they prepared, but not a run that pays a change they made.' },
  { id: 'reverse-money-in', needs: ['payments:create', 'payments:edit'], level: 'watch', words: 'Records money in and reverses it.' },
  { id: 'credit-and-receive', needs: ['invoices:edit', 'payments:create'], level: 'watch', words: 'Records a client’s payment and can credit the client’s invoice.' },
  { id: 'close-own-books', needs: ['journals:create', 'reports:approve'], level: 'watch', words: 'Posts journals and locks the books after them.' },
  { id: 'cosign-own-limits', needs: ['controls:edit', 'controls:approve'], level: 'stopped', words: 'Proposes and co-signs changes to approval limits. Axyon stops anyone co-signing their own.' },
  { id: 'manage-people', needs: ['users:edit'], level: 'privileged', words: 'Changes who can do what: give it to as few people as possible.' },
  { id: 'invite-people', needs: ['users:create'], level: 'privileged', words: 'Brings new people into the company.' },
  { id: 'company-settings', needs: ['settings:edit'], level: 'privileged', words: 'Changes company details and brings in data, opening balances included.' },
];

/** The conflicts a set of grants holds. `admin` on a module counts as every action in it. */
export function conflictsOf(grants: Iterable<string>) {
  const held = new Set(grants);
  const has = (g: string) => held.has(g) || held.has(`${g.split(':')[0]}:admin`);
  return DUTY_CONFLICTS.filter((c) => c.needs.every(has)).map(({ id, level, words }) => ({ id, level, words }));
}

export interface Actor {
  userId: string;
  companyId: string;
  can(module: Module, action: Action): boolean;
  granted: string[];
  /** The person who registered the company. */
  isOwner: boolean;
  /** Owner or the brand manager they appointed: the only people who can change the brand. */
  canBrand: boolean;
}

/**
 * Load what this person may do in the current company (already set for row-level security).
 * Someone who is not an active member gets "not found", so company IDs cannot be probed.
 */
export async function loadActor(sql: Sql, companyId: string, userId: string): Promise<Actor> {
  // Only grants over all records count. A grant scoped to a person's own records, their team or
  // their division is not enforced anywhere yet, so it counts for nothing rather than for everything
  // (fail closed). app_can() in the database reads grants the same way (migration 0021).
  const { rows } = await sql.query<{ module: string | null; action: string | null }>(
    `select rp.module, rp.action
       from memberships m
       left join role_permissions rp on rp.role_id = m.role_id and rp.scope = 'all'
      where m.user_id = $1::uuid and m.status = 'active'`,
    [userId],
  );
  if (rows.length === 0) throw notFound('Company');
  const granted = new Set(rows.filter((r) => r.module).map((r) => `${r.module}:${r.action}`));
  const { rows: company } = await sql.query<{ owner_user_id: string | null; brand_manager_id: string | null }>(
    `select owner_user_id, brand_manager_id from companies`,
  );
  const isOwner = company[0]?.owner_user_id === userId;
  const canBrand = isOwner || company[0]?.brand_manager_id === userId;
  if (canBrand) granted.add('brand:edit');
  // Changing what roles can do: the owner alone (services/roles.ts).
  if (isOwner) granted.add('roles:edit');
  return {
    userId,
    companyId,
    granted: [...granted].sort(),
    isOwner,
    canBrand,
    can: (m, a) => granted.has(`${m}:${a}`) || granted.has(`${m}:admin`),
  };
}

/** Logo, colours, letterhead and document design: owner or appointed brand manager only. */
export function assertCanBrand(actor: Actor): void {
  if (!actor.canBrand) {
    throw forbidden('Only the company owner, or the brand manager they appoint, can change the company brand.');
  }
}

export function assertCan(actor: Actor, module: Module, action: Action): void {
  if (!actor.can(module, action)) forbiddenFor(module, action);
}

function forbiddenFor(module: Module, action: Action): never {
  throw forbidden(`Your role does not allow you to ${action} ${module}. Ask your company admin.`);
}
