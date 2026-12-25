import type { Sql } from '../db.js';
import { forbidden, notFound } from '../errors.js';

export const MODULES = ['invoices', 'clients', 'payments', 'reports', 'journals', 'settings', 'users', 'bills', 'pettycash', 'claims', 'hr', 'payroll', 'crm', 'projects', 'controls',
  // The bank side of the books (migration 0027).
  'banking',
  // Seeing bank and M-Pesa statements and their lines (migration 0044a): apart from `banking`, because a
  // line can show a salary or who paid (AP-025). Importing and mapping need it as well as `banking`.
  'statements',
  // Recording a Paystack payout by hand (migration 0046): apart from `banking`, whose "edit" comes with
  // sight of statement lines, which this work doesn't need (AP-026, least privilege).
  'payouts',
  // Goods and stock, and purchase orders (migration 0028). Live only once the company holds goods.
  'inventory', 'purchasing',
  // Fixed assets, equipment and vehicles (migration 0029).
  'assets',
  // The help desk: clients' requests (migration 0044).
  'desk',
  // Documents: the company library, every file one can see, and how long files are kept (migration 0050).
  'documents',
  // Rules: "when this happens, tell these people" (migration 0066). A rule never does more than its author may.
  'automation',
  // AI agents: seeing them and what they read, and switching them off (migration 0072).
  'agents'] as const;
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
      // The bank side of the books (Gate 2): seeing the money accounts and statement lines, bringing statements
      // in, and saying how a bank's file is read (matching lines comes with its part). Marking a period as checked against the bank (approve)
      // stays with the owner, and so does adding or changing a money account.
      ['banking', 'view'], ['banking', 'create'], ['banking', 'edit'], ['statements', 'view'],
      // Recording a Paystack payout by hand; someone else approves it.
      ['payouts', 'create'],
      // Stock and purchase orders, to see what the books hold (17 Dec 2026, brief W1-D).
      ['inventory', 'view'], ['purchasing', 'view'],
      // The asset register: capitalising, depreciation and asking to dispose. Approving a disposal stays with the owner.
      ['assets', 'view'], ['assets', 'create'], ['assets', 'edit'],
      ['documents', 'view'], ['documents', 'create'],
      // Pay runs, payslips and salaries, to check the payroll journals and file the returns (Ian, 23 Dec
      // 2026, AP-017: given back, view only). Not hr: the Accountant reads pay runs, never people's
      // records. Not the export of the PAYE, SHIF and NSSF files, which stays with the owner.
      ['payroll', 'view'],
      // Making rules of their own, and seeing everyone's.
      ['automation', 'view'], ['automation', 'create'],
      ['agents', 'view'],
    ],
  },
  // Sales invoices only (accounts receivable): quotes, invoices, clients, and billing a project's time.
  // Crediting an invoice and recording money in stay with the Accountant, so one person can't both
  // take a payment and write the invoice off.
  {
    name: 'Billing',
    grants: [['invoices', 'view'], ['invoices', 'create'], ['clients', 'view'], ['clients', 'create'], ['payments', 'view'], ['projects', 'view'], ['documents', 'view'], ['documents', 'create']],
  },
  // Supplier bills only (accounts payable): record bills and add suppliers. Paying stays with the owner.
  // Raises purchase orders and sees stock levels to know what to order; approving orders stays with the owner.
  { name: 'Purchases', grants: [['bills', 'view'], ['bills', 'create'], ['purchasing', 'view'], ['purchasing', 'create'], ['inventory', 'view']] },
  // The store: receives goods against orders, moves stock and counts it. No approvals and no prices.
  { name: 'Storekeeper', grants: [['inventory', 'view'], ['inventory', 'create']] },
  // People records and leave, and preparing payroll. Approving a pay run stays with the owner.
  {
    name: 'HR',
    grants: [['hr', 'view'], ['hr', 'create'], ['hr', 'edit'], ['hr', 'approve'], ['payroll', 'view'], ['payroll', 'create']],
  },
  // Delivery: projects, tasks and everyone's time, starting a project from a won deal, and seeing clients' requests. No money.
  {
    name: 'Project manager',
    grants: [['projects', 'view'], ['projects', 'create'], ['projects', 'edit'], ['clients', 'view'], ['crm', 'view'], ['desk', 'view'], ['documents', 'view'], ['documents', 'create'], ['automation', 'view'], ['automation', 'create']],
  },
  // Answers clients' requests: raises, assigns, replies and closes them, and sees whose they are. No money.
  { name: 'Support agent', grants: [['desk', 'view'], ['desk', 'create'], ['desk', 'edit'], ['clients', 'view'], ['documents', 'view'], ['documents', 'create']] },
  // Leads, deals and follow-ups, and turning a qualified lead into a client. No invoices, money or books.
  { name: 'Sales', grants: [['crm', 'view'], ['crm', 'create'], ['crm', 'edit'], ['clients', 'view'], ['clients', 'create'], ['documents', 'view'], ['documents', 'create']] },
  // Read-only books for an auditor, adviser or investor. No pipeline, projects, people or pay, and so no
  // bank statement lines, which show both (AP-025): the money accounts by name and last four digits.
  {
    name: 'Viewer',
    grants: [['invoices', 'view'], ['clients', 'view'], ['payments', 'view'], ['bills', 'view'], ['pettycash', 'view'], ['claims', 'view'], ['journals', 'view'], ['reports', 'view'], ['banking', 'view'],
      ['inventory', 'view'], ['assets', 'view'], ['documents', 'view']],
  },
  // No permissions: a seat for an employee who only sees their own record, payslips and leave.
  { name: 'Employee', grants: [] },
];

/**
 * What the owner can give a role in Settings › Roles: every grant Axyon checks, and nothing else.
 * `admin` is offered only where it means one thing (the pipeline's stages); it also covers every
 * other action of its module, as `can` reads it. Petty cash's `admin` used to set the voucher limit;
 * that limit is co-signed now, so the grant was retired (Ian, 24 Dec 2026, AP-025 item 3; migration
 * 0056 turned it into the four plain grants on every role that held it).
 */
export const EDITABLE_GRANTS: Record<Module, readonly Action[]> = {
  invoices: ['view', 'create', 'edit'],
  // Approve: money-in decisions somebody else asked for (G2-06).
  payments: ['view', 'create', 'edit', 'approve'],
  clients: ['view', 'create', 'edit'],
  bills: ['view', 'create', 'edit', 'approve'],
  pettycash: ['view', 'create', 'edit', 'approve'],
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
  // Create: importing statements; edit: how a bank's file is read, and withdrawing one (G2-10); approve: approving
  // a Paystack payout someone else recorded (G2-04). Checking against the bank comes with G2-14.
  banking: ['view', 'create', 'edit', 'approve'],
  statements: ['view'],
  payouts: ['create'],
  inventory: ['view', 'create', 'edit', 'approve'],
  purchasing: ['view', 'create', 'approve'],
  assets: ['view', 'create', 'edit', 'approve'],
  // As the design sets them (4.3). `approve` (publishing help articles, SD-3) and `admin` (hours, targets
  // and plans, SD-2) are checked once those parts are built; until then `admin` is all of the others.
  desk: ['view', 'create', 'edit', 'approve', 'admin'],
  // As the design sets them (5.4). `approve` (signing for the company) is checked once DOC-3 is built.
  documents: ['view', 'create', 'edit', 'approve', 'admin'],
  // View: everyone's rules; create: one's own; edit: anyone's, which then becomes one's own; admin: pausing every rule.
  automation: ['view', 'create', 'edit', 'admin'],
  // View: the agents, their tokens and what they read; admin: switching off, stopping, revoking. Making one, and letting it do more, is the owner's.
  agents: ['view', 'admin'],
};

/** Grants that open nothing without another one, from a different area. The role editor ticks it too. */
export const GRANT_NEEDS: Record<string, string> = { 'banking:create': 'statements:view', 'banking:edit': 'statements:view', 'payouts:create': 'payments:view' };

/** Held by standard roles but checked nowhere yet. Kept as they are when the owner edits a role. */
export const RESERVED_GRANTS = ['invoices:export', 'bills:export', 'reports:export', 'claims:create', 'claims:edit'];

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
  { id: 'approve-own-money-in', needs: ['payments:create', 'payments:approve'], level: 'stopped', words: 'Says what money in was for and approves it. Axyon stops anyone approving their own.' },
  { id: 'reverse-money-in', needs: ['payments:create', 'payments:edit'], level: 'watch', words: 'Records money in and reverses it.' },
  { id: 'credit-and-receive', needs: ['invoices:edit', 'payments:create'], level: 'watch', words: 'Records a client’s payment and can credit the client’s invoice.' },
  { id: 'close-own-books', needs: ['journals:create', 'reports:approve'], level: 'watch', words: 'Posts journals and locks the books after them.' },
  { id: 'cosign-own-limits', needs: ['controls:edit', 'controls:approve'], level: 'stopped', words: 'Proposes and co-signs changes to approval limits. Axyon stops anyone co-signing their own.' },
  { id: 'approve-own-orders', needs: ['purchasing:create', 'purchasing:approve'], level: 'stopped', words: 'Raises purchase orders and approves them. Axyon stops anyone approving an order they raised.' },
  { id: 'approve-own-counts', needs: ['inventory:create', 'inventory:approve'], level: 'watch', words: 'Counts stock and approves the differences. Axyon stops it above the stock adjustment limit, not below.' },
  { id: 'order-and-receive', needs: ['purchasing:create', 'inventory:create'], level: 'watch', words: 'Orders goods and records them as received.' },
  { id: 'dispose-own-assets', needs: ['assets:edit', 'assets:approve'], level: 'stopped', words: 'Asks to sell or write off assets and approves it. Axyon stops anyone approving their own.' },
  { id: 'add-own-assets', needs: ['assets:create', 'assets:approve'], level: 'stopped', words: 'Asks to add an asset with no bill and approves it. Axyon stops anyone approving their own.' },
  { id: 'publish-own-articles', needs: ['desk:edit', 'desk:approve'], level: 'watch', words: 'Writes help articles and publishes them to clients.' },
  { id: 'approve-own-payouts', needs: ['payouts:create', 'banking:approve'], level: 'stopped', words: 'Records Paystack payouts by hand and approves them. Axyon stops anyone approving their own.' },
  { id: 'prepare-and-sign', needs: ['documents:create', 'documents:approve'], level: 'watch', words: 'Prepares contracts and signs them for the company.' },
  { id: 'manage-people', needs: ['users:edit'], level: 'privileged', words: 'Changes who can do what: give it to as few people as possible.' },
  { id: 'run-the-agents', needs: ['agents:admin'], level: 'privileged', words: 'Switches off and stops AI agents, and revokes their tokens.' },
  { id: 'invite-people', needs: ['users:create'], level: 'privileged', words: 'Brings new people into the company.' },
  { id: 'company-settings', needs: ['settings:edit'], level: 'privileged', words: 'Changes company details and brings in data, opening balances included.' },
];

/** The conflicts a set of grants holds. `admin` on a module counts as every action in it. */
export function conflictsOf(grants: Iterable<string>) {
  const held = new Set(grants);
  const has = (g: string) => held.has(g) || held.has(`${g.split(':')[0]}:admin`);
  return DUTY_CONFLICTS.filter((c) => c.needs.every(has)).map(({ id, level, words }) => ({ id, level, words }));
}

/** The modules that wait for the company to hold goods (stock_settings.enabled). */
export const GOODS_MODULES: ReadonlySet<string> = new Set(['inventory', 'purchasing']);

export interface Actor {
  userId: string;
  companyId: string;
  can(module: Module, action: Action): boolean;
  granted: string[];
  /** The person who registered the company. */
  isOwner: boolean;
  /** Owner or the brand manager they appointed: the only people who can change the brand. */
  canBrand: boolean;
  /** Whether the company sells or holds goods. Until it does, stock and purchase order grants count for nothing. */
  holdsGoods: boolean;
}

/**
 * Load what this person may do in the current company (already set for row-level security).
 * Someone who is not an active member gets "not found", so company IDs cannot be probed.
 */
export async function loadActor(sql: Sql, companyId: string, userId: string): Promise<Actor> {
  // Only grants over all records count. A grant scoped to a person's own records, their team or
  // their division is not enforced anywhere yet, so it counts for nothing rather than for everything
  // (fail closed). app_can() in the database reads grants the same way (migrations 0021 and 0065):
  // a membership past its end counts as none. An AI agent is nobody here: it works in a database role and on
  // routes of its own (0072), so for it every route of a company is "not found".
  const { rows } = await sql.query<{ module: string | null; action: string | null; is_agent: boolean }>(
    `select rp.module, rp.action, m.is_agent
       from memberships m
       left join role_permissions rp on rp.role_id = m.role_id and rp.scope = 'all'
      where m.user_id = $1::uuid and m.status = 'active' and (m.expires_at is null or m.expires_at > now())`,
    [userId],
  );
  if (rows.length === 0 || rows[0]!.is_agent) throw notFound('Company');
  const granted = new Set(rows.filter((r) => r.module).map((r) => `${r.module}:${r.action}`));
  const { rows: company } = await sql.query<{ owner_user_id: string | null; brand_manager_id: string | null; holds_goods: boolean }>(
    `select owner_user_id, brand_manager_id, coalesce((select s.enabled from stock_settings s where s.company_id = companies.id), false) as holds_goods from companies`,
  );
  // Stock and purchase orders are live only once the company says it sells or holds goods (0028):
  // until then those grants count for nothing, and nothing about stock shows.
  if (!company[0]?.holds_goods) for (const g of [...granted]) if (GOODS_MODULES.has(g.split(':')[0]!)) granted.delete(g);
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
    holdsGoods: company[0]?.holds_goods ?? false,
    can: (m, a) => granted.has(`${m}:${a}`) || granted.has(`${m}:admin`),
  };
}

/** Logo, colours, letterhead and document design: owner or appointed brand manager only. */
export function assertCanBrand(actor: Actor): void {
  if (!actor.canBrand) {
    throw forbidden('Only the company owner, or the brand manager they appoint, can change the company brand.');
  }
}

/** Why a stock or purchase order page is refused while the company holds no goods: not a matter of anyone's role. */
export const NO_GOODS = 'This company doesn’t sell or hold goods, so it has no stock or purchase orders. The owner can change that in Settings › Company details and tax.';

export function assertCan(actor: Actor, module: Module, action: Action): void {
  if (actor.can(module, action)) return;
  if (GOODS_MODULES.has(module) && !actor.holdsGoods) throw forbidden(NO_GOODS);
  forbiddenFor(module, action);
}

function forbiddenFor(module: Module, action: Action): never {
  throw forbidden(`Your role does not allow you to ${action} ${module}. Ask your company admin.`);
}
