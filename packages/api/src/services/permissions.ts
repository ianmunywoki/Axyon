import type { Sql } from '../db.js';
import { forbidden, notFound } from '../errors.js';

export const MODULES = ['invoices', 'clients', 'payments', 'reports', 'journals', 'settings', 'users', 'bills', 'pettycash', 'claims', 'hr', 'payroll', 'crm', 'projects'] as const;
export type Module = (typeof MODULES)[number];
export const ACTIONS = ['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin'] as const;
export type Action = (typeof ACTIONS)[number];

type Grant = [Module, Action];

/** The roles every new company starts with. A company admin can add and edit roles later. */
export const SYSTEM_ROLES: { name: string; grants: Grant[] }[] = [
  { name: 'Owner', grants: MODULES.flatMap((m) => ACTIONS.map((a): Grant => [m, a])) },
  {
    name: 'Accountant',
    grants: [
      ['invoices', 'view'], ['invoices', 'create'], ['invoices', 'edit'], ['invoices', 'export'],
      ['clients', 'view'], ['clients', 'create'], ['clients', 'edit'],
      ['payments', 'view'], ['payments', 'create'],
      ['reports', 'view'], ['reports', 'edit'], ['reports', 'export'],
      ['journals', 'view'], ['journals', 'create'],
      ['bills', 'view'], ['bills', 'create'], ['bills', 'edit'], ['bills', 'export'],
      ['pettycash', 'view'], ['pettycash', 'create'], ['pettycash', 'edit'], ['pettycash', 'approve'],
      ['claims', 'view'], ['claims', 'create'], ['claims', 'edit'], ['claims', 'approve'],
      // To post and check the payroll journals. Not hr: the Accountant reads pay runs, never people records.
      ['payroll', 'view'],
      ['crm', 'view'],
      ['projects', 'view'], ['projects', 'create'],
    ],
  },
  {
    name: 'Viewer',
    grants: [['invoices', 'view'], ['clients', 'view'], ['payments', 'view'], ['reports', 'view'], ['bills', 'view'], ['pettycash', 'view'], ['claims', 'view'], ['crm', 'view'], ['projects', 'view']],
  },
  // People records and leave, and preparing payroll. Approving a pay run stays with the Owner.
  {
    name: 'HR',
    grants: [['hr', 'view'], ['hr', 'create'], ['hr', 'edit'], ['hr', 'approve'], ['payroll', 'view'], ['payroll', 'create']],
  },
  // No permissions: a seat for an employee who only sees their own record, payslips and leave.
  { name: 'Employee', grants: [] },
  // Leads, deals and follow-ups, and turning a qualified lead into a client. No invoices, money or books.
  { name: 'Sales', grants: [['crm', 'view'], ['crm', 'create'], ['crm', 'edit'], ['clients', 'view'], ['clients', 'create']] },
];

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
