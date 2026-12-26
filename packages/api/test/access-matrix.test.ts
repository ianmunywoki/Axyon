import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, registeredRoutes, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { allows, type Can, PAGES, type PageKey, railItems, SEARCH_SOURCES, searchSources, type SearchSource } from '@/lib/access';

// The access matrix: every role against every company route (a route the app registers without a row
// here fails the coverage test), page, rail item and command-bar search.
// Expectations come from SYSTEM_ROLES (the API's source of truth) and the web's lib/access.ts, never
// from what the server happens to answer, so a change on either side that lets the two drift fails
// here. The same table is written out in docs/DECISIONS.md (17 Dec 2026).

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-17T08:00:00Z');
/** The app's clock: a minute later for each role, so the company's uploads a minute are never what refuses a request. */
let clockMs = nowMs;
/** An id that exists nowhere: an allowed request gets 404 or 400 for it, never 403. */
const X = '00000000-0000-4000-8000-000000000000';
let pg: PGlite;
let app: FastifyInstance;
/** The route each request of the coverage check reached, by the row number it carried. */
const reached = new Map<string, string>();

/**
 * The same data in a fresh database. PGlite 0.3.7 never gives back the memory a statement used, and this
 * table asks so much that it reaches the 2 GB a WebAssembly program may have. 0.3.16 does give it back
 * (branch axyon/memory): this can go once that is in.
 */
async function freshDatabase() {
  const data = await pg.dumpDataDir('none');
  await pg.close();
  pg = new PGlite({ loadDataDir: data });
  await pg.waitReady;
}

class Client {
  cookie?: string;
  async req(method: string, url: string, body?: unknown) {
    const res = await app.inject({
      method: method as 'GET',
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    let parsed: unknown;
    try {
      parsed = res.body ? res.json() : undefined;
    } catch {
      parsed = res.body;
    }
    return { status: res.statusCode, body: parsed as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}

async function signIn(c: Client, email: string, password: string) {
  await c.req('POST', '/v1/auth/login', { email, password });
  const setup = await c.req('POST', '/v1/auth/mfa/setup', {});
  await c.req('POST', '/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
}

async function member(companyId: string, email: string, roleName: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, roleName]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

/** A rule as the API reads it. `owner`: the person who registered the company, whatever their role. */
type ApiRule = 'member' | 'owner' | string | { all: string[] } | { any: string[] } | ((r: Role) => boolean);
interface Role { name: string; grants: Set<string>; isOwner: boolean; linked: boolean; desk?: boolean; c: Client; id: string }
const has = (r: Role, p: string) => r.grants.has(p) || r.grants.has(`${p.split(':')[0]}:admin`);
function expected(rule: ApiRule, r: Role): boolean {
  if (rule === 'member') return true;
  if (rule === 'owner') return r.isOwner;
  if (typeof rule === 'function') return rule(r);
  if (typeof rule === 'string') return has(r, rule);
  if ('all' in rule) return rule.all.every((p) => has(r, p));
  return rule.any.some((p) => has(r, p));
}
/** What the web's `can` answers for this person, as Shell builds it. */
const webCan = (r: Role): Can => (p) => (p === 'brand:edit' || p === 'roles:edit' ? r.isOwner : p === 'people:me' ? r.linked : p === 'desk:see' ? has(r, 'desk:view') || Boolean(r.desk) : has(r, p));

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase({ transaction: (fn) => pg.transaction(fn as never) as never }), new SecretBox(randomBytes(32)), { now: () => new Date(clockMs), passwordParams: FAST }));
  // Which registered route a request reached, whatever it answered (onSend runs for refusals too).
  app.addHook('onSend', async (req) => {
    const row = req.headers['x-matrix-row'];
    if (typeof row === 'string') reached.set(row, `${req.method} ${req.routeOptions.url ?? '(no route)'}`);
  });
  await app.ready();
  // Every migration, on a machine others are using too.
}, 60_000);
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('the access matrix', () => {
  const roles: Role[] = [];
  let base: string;
  let companyId: string;
  const grantsOf = (name: string) => new Set(SYSTEM_ROLES.find((r) => r.name === name)!.grants.map(([m, a]) => `${m}:${a}`));
  // A company's own role, as a company admin would set one up in the database today: projects and a
  // look at clients and the pipeline. One grant is scoped to "own" records, which nothing enforces
  // yet: it must count for nothing (fail closed), not for everything.
  const CUSTOM = ['projects:view', 'projects:create', 'projects:edit', 'clients:view', 'crm:view'];

  beforeAll(async () => {
    const owner = new Client();
    const signup = await owner.req('POST', '/v1/signup', { companyName: 'RADD Limited', plan: 'business', ownerName: 'Ian Owner', email: 'ian@radd.co.ke', password: 'Nairobi rains in November' });
    companyId = signup.body.companyId;
    base = `/v1/companies/${companyId}`;
    await signIn(owner, 'ian@radd.co.ke', 'Nairobi rains in November');
    roles.push({ name: 'Owner', grants: grantsOf('Owner'), isOwner: true, linked: false, c: owner, id: signup.body.userId });
    // The company holds goods, so the stock and purchasing grants are live (they count for nothing until then).
    expect((await owner.req('PUT', `${base}/stock/settings`, { enabled: true })).status).toBe(200);

    await pg.query(`insert into roles (company_id, name) values ($1, 'Project lead')`, [companyId]);
    for (const g of CUSTOM) {
      const [m, a] = g.split(':');
      await pg.query(`insert into role_permissions (company_id, role_id, module, action) select $1, id, $2, $3 from roles where company_id = $1 and name = 'Project lead'`, [companyId, m, a]);
    }
    await pg.query(`insert into role_permissions (company_id, role_id, module, action, scope) select $1, id, 'invoices', 'view', 'own' from roles where company_id = $1 and name = 'Project lead'`, [companyId]);

    const people: [string, string, Set<string>][] = [
      ['Partner', 'Owner', grantsOf('Owner')],
      ['Accountant', 'Accountant', grantsOf('Accountant')],
      ['Viewer', 'Viewer', grantsOf('Viewer')],
      ['HR', 'HR', grantsOf('HR')],
      ['Employee', 'Employee', grantsOf('Employee')],
      ['Sales', 'Sales', grantsOf('Sales')],
      ['Billing', 'Billing', grantsOf('Billing')],
      ['Purchases', 'Purchases', grantsOf('Purchases')],
      ['Storekeeper', 'Storekeeper', grantsOf('Storekeeper')],
      ['Project manager', 'Project manager', grantsOf('Project manager')],
      ['Support agent', 'Support agent', grantsOf('Support agent')],
      ['Project lead', 'Project lead', new Set(CUSTOM)],
    ];
    for (const [name, role, grants] of people) {
      const m = await member(companyId, `${name.toLowerCase().replace(' ', '.')}@radd.co.ke`, role);
      roles.push({ name, grants, isOwner: false, linked: false, c: m.c, id: m.id });
    }
    // The Employee's sign-in is linked to their record, so they have "My record".
    const emp = await owner.req('POST', `${base}/people/employees`, { name: 'Mercy Chebet', startDate: '2026-01-05', kraPin: 'A000000009Z' });
    expect(emp.status).toBe(201);
    const employee = roles.find((r) => r.name === 'Employee')!;
    expect((await owner.req('PUT', `${base}/people/employees/${emp.body.employee.id}/account`, { userId: employee.id })).status).toBe(200);
    employee.linked = true;
    // And one request is assigned to them, so they have "My requests". The database counts requests by its own clock.
    expect((await owner.req('POST', `${base}/desk/requests`, { subject: 'Printer is stuck', assigneeId: employee.id })).status).toBe(201);
    employee.desk = true;
  });

  it('gives each role exactly its grants, and counts a grant scoped to "own" for nothing', async () => {
    for (const r of roles) {
      const res = await r.c.req('GET', `${base}/access`);
      expect(res.status, r.name).toBe(200);
      const got = new Set<string>(res.body.permissions.filter((p: string) => p !== 'brand:edit' && p !== 'roles:edit'));
      // Changing roles: the company's owner alone, not everyone holding the Owner role.
      expect(res.body.permissions.includes('roles:edit'), r.name).toBe(r.isOwner);
      expect([...got].sort(), r.name).toEqual([...r.grants].sort());
    }
    // The database's own check agrees: the "own"-scoped invoices:view lets no invoice through.
    const lead = roles.find((r) => r.name === 'Project lead')!;
    expect((await lead.c.req('GET', `${base}/invoices`)).status).toBe(403);
    const can = await pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_app`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, lead.id]);
      return (await tx.query<{ v: boolean; p: boolean }>(`select app_can('invoices', 'view') as v, app_can('projects', 'view') as p`)).rows[0]!;
    });
    expect(can).toEqual({ v: false, p: true });
  });

  // ---------------------------------------------------------------- API
  // Every company route the app registers, at least once. Writes carry an empty
  // body or an id that doesn't exist, so an allowed call stops at 400 or 404 and changes nothing;
  // a refused one must stop at 403 first, before anything is looked up or checked.
  const ROUTES: [string, string, ApiRule, unknown?][] = [
    // Everyone: Home, their own access, the company's look and details (read only).
    ['GET', '/home', 'member'], ['GET', '/access', 'member'], ['GET', '/settings/look', 'member'], ['GET', '/settings/company', 'member'],
    ['GET', '/settings/brand', 'member'], ['GET', '/settings/letterhead', 'member'], ['GET', '/settings/payments', 'member'], ['GET', '/reports/glimpse', 'member'],
    // Settings and brand.
    ['PUT', '/settings/company', 'settings:edit', { legalName: '' }],
    ['PUT', '/settings/look', 'owner', { primaryColor: 'not a colour' }],
    ['DELETE', '/settings/logo', 'owner'],
    ['PUT', '/settings/brand', 'owner', { brandManagerId: X }],
    ['DELETE', '/settings/letterhead', 'owner'],
    ['PUT', '/settings/payments/paystack', 'owner', { enabled: 'maybe' }],
    ['GET', '/members', { any: ['users:view'] }],
    // Team.
    ['GET', '/team', 'users:view'], ['POST', '/team/invitations', 'users:create', {}], ['DELETE', `/team/invitations/${X}`, 'users:create'],
    ['PUT', `/team/members/${X}`, 'users:edit', {}], ['DELETE', `/team/members/${X}`, 'users:delete'],
    // Clients and the services list.
    ['GET', '/clients', 'clients:view'], ['GET', `/clients/${X}`, 'clients:view'], ['GET', `/clients/${X}/connections`, 'clients:view'],
    ['POST', '/clients', 'clients:create', {}], ['PUT', `/clients/${X}`, 'clients:edit', {}],
    // The people at a client (0030). Choosing the main contact, or what someone gets, needs clients:edit.
    ['GET', `/clients/${X}/contacts`, 'clients:view'], ['POST', `/clients/${X}/contacts`, 'clients:create', {}],
    ['POST', `/clients/${X}/contacts`, { all: ['clients:create', 'clients:edit'] }, { name: 'A', primary: true }],
    ['POST', `/clients/${X}/contacts`, { all: ['clients:create', 'clients:edit'] }, { name: 'A', gets: ['invoices'] }],
    ['PUT', `/clients/${X}/contacts/${X}`, 'clients:edit', {}], ['POST', `/clients/${X}/contacts/${X}/primary`, 'clients:edit'],
    ['POST', `/clients/${X}/contacts/${X}/archive`, 'clients:edit'],
    // Reports people build: opening them, then whatever the report is about.
    ['GET', '/built-reports/catalogue', 'reports:view'], ['GET', '/built-reports/choices?dataset=bills&field=supplier', { all: ['reports:view', 'bills:view'] }],
    ['POST', '/built-reports/run', { all: ['reports:view', 'invoices:view'] }, { dataset: 'invoices', measures: ['count'], period: { preset: 'this_year' } }],
    ['POST', '/built-reports/behind', { all: ['reports:view', 'invoices:view'] }, { report: { dataset: 'invoices', measures: ['count'], period: { preset: 'this_year' } }, keys: [] }],
    ['POST', '/built-reports/export', { all: ['reports:view', 'reports:export', 'invoices:view'] }, { report: { dataset: 'invoices', measures: ['count'], period: { preset: 'this_year' } } }],
    ['GET', '/built-reports', 'reports:view'], ['POST', '/built-reports', { all: ['reports:view', 'invoices:view'] }, { report: { dataset: 'invoices', measures: ['count'], period: { preset: 'this_year' } } }],
    ['GET', `/built-reports/${X}`, 'reports:view'], ['PUT', `/built-reports/${X}`, 'reports:view', {}], ['POST', `/built-reports/${X}/share`, 'reports:view'], ['POST', `/built-reports/${X}/unshare`, 'reports:view'],
    ['POST', `/built-reports/${X}/put-away`, 'reports:view'],
    ['GET', '/catalogue', 'invoices:view'], ['POST', '/catalogue', 'invoices:edit', {}], ['PUT', `/catalogue/${X}`, 'invoices:edit', {}],
    // Sales: invoices, quotes, credit notes, sharing, repeating invoices.
    ['GET', '/invoices', 'invoices:view'], ['GET', '/invoices/summary', 'invoices:view'], ['GET', '/invoices/next-number', 'invoices:view'],
    ['GET', `/invoices/${X}`, 'invoices:view'], ['POST', '/invoices', 'invoices:create', {}],
    // For the invoice editor (0063): where goods are, and a client's trips to bill, which also takes seeing the vehicles.
    ['GET', `/invoices/goods?item=${X}`, 'invoices:create'], ['GET', `/invoices/trips-to-bill?client=${X}`, { all: ['invoices:create', 'assets:view'] }],
    ['POST', `/invoices/${X}/credit-notes`, 'invoices:edit', {}], ['GET', `/credit-notes/${X}`, 'invoices:view'],
    ['GET', '/quotes', 'invoices:view'], ['GET', `/quotes/${X}`, 'invoices:view'], ['POST', '/quotes', 'invoices:create', {}],
    ['POST', `/quotes/${X}/response`, 'invoices:edit', {}], ['POST', `/quotes/${X}/convert`, 'invoices:create', {}],
    ['POST', `/documents/invoice/${X}/link`, 'invoices:create'], ['DELETE', `/documents/invoice/${X}/link`, 'invoices:edit'],
    ['GET', '/recurring-invoices', 'invoices:view'], ['GET', `/recurring-invoices/${X}`, 'invoices:view'], ['POST', '/recurring-invoices', 'invoices:create', {}],
    ['POST', `/recurring-invoices/${X}/pause`, 'invoices:edit'], ['GET', '/recurring-drafts', 'invoices:view'], ['POST', `/recurring-drafts/${X}/skip`, 'invoices:edit'],
    ['POST', `/recurring-drafts/${X}/issue`, 'invoices:create', {}],
    // Money in.
    ['GET', '/payments', 'payments:view'], ['GET', `/receipts/${X}`, 'payments:view'], ['POST', `/invoices/${X}/receipts`, 'payments:create', {}],
    ['POST', `/receipts/${X}/reversal`, 'payments:edit', {}], ['POST', `/receipts/${X}/certificate`, 'payments:create', {}],
    ['GET', '/payments/review', 'payments:view'], ['POST', `/payments/review/${X}/dismiss`, (r) => has(r, 'payments:create') && has(r, 'banking:edit'), {}],
    ['GET', '/arrivals/to-confirm', 'payments:view'], ['GET', `/arrivals/${X}`, 'payments:view'], ['POST', `/arrivals/${X}/plan`, 'payments:create', {}], ['POST', `/arrivals/${X}/confirm`, 'payments:create', {}],
    ['GET', '/arrivals/decided?state=set_aside', 'payments:view'], ['GET', `/arrivals/${X}/choices`, 'payments:create'], ['GET', '/arrivals/decided?state=awaiting_approval', { any: ['payments:view', 'payments:approve'] }],
    ['POST', `/arrivals/${X}/undo/plan`, 'payments:edit', {}], ['POST', `/arrivals/${X}/undo`, 'payments:edit', { reason: 'Wrong invoice' }], ['POST', `/arrivals/${X}/reopen`, 'payments:edit', { reason: 'Not that one' }],
    ['POST', `/arrivals/${X}/set-aside`, { all: ['payments:create', 'banking:edit'] }, { reason: 'test_payment' }],
    ['POST', `/arrivals/${X}/approval`, 'payments:approve', { approve: true, requestKey: X }], ['POST', `/arrivals/${X}/withdraw`, 'payments:create', {}],
    // Spend: suppliers and bills.
    ['GET', '/suppliers', 'bills:view'], ['GET', `/suppliers/${X}`, 'bills:view'], ['POST', '/suppliers', 'bills:create', {}], ['PUT', `/suppliers/${X}`, 'bills:edit', {}],
    ['GET', '/bills', 'bills:view'], ['GET', '/bills/summary', 'bills:view'], ['GET', `/bills/${X}`, 'bills:view'], ['POST', '/bills', 'bills:create', {}],
    ['POST', `/bills/${X}/payment`, 'bills:approve', {}],
    // Petty cash.
    ['GET', '/petty-cash', 'pettycash:view'], ['GET', '/petty-cash/custodians', 'pettycash:view'], ['GET', `/petty-cash/boxes/${X}`, 'pettycash:view'],
    // The petty cash limit is no longer changed here (PUT /petty-cash/policy is gone, 0029a): it is the
    // co-signed approval limit `petty_cash`, under /approval-limits below.
    ['POST', '/petty-cash/boxes', 'pettycash:create', {}], ['PUT', `/petty-cash/boxes/${X}`, 'pettycash:edit', {}],
    ['POST', `/petty-cash/boxes/${X}/vouchers`, 'pettycash:create', {}], ['POST', `/petty-cash/boxes/${X}/top-ups`, 'pettycash:create', {}],
    ['POST', `/petty-cash/boxes/${X}/counts`, 'pettycash:create', {}], ['POST', `/petty-cash/vouchers/${X}/decision`, 'pettycash:approve', {}],
    ['POST', `/petty-cash/vouchers/${X}/void`, 'pettycash:edit', {}], ['POST', `/petty-cash/counts/${X}/decision`, 'pettycash:approve', {}],
    // Claims: your own for everyone; everyone's with claims:view; deciding and paying with claims:approve.
    ['GET', '/claims', 'member'], ['GET', '/claims/accounts', 'member'], ['POST', '/claims', 'member', {}],
    ['GET', '/claims?scope=all', { any: ['claims:view', 'claims:approve'] }], ['GET', '/claims?scope=waiting', 'claims:approve'],
    ['POST', `/claims/${X}/decision`, 'claims:approve', {}], ['POST', `/claims/${X}/payment`, 'claims:approve', {}],
    // People and leave.
    ['GET', '/people/employees', 'hr:view'], ['GET', '/people/options', 'hr:view'], ['GET', `/people/employees/${X}`, 'hr:view'],
    ['GET', `/people/employees/${X}/connections`, 'hr:view'],
    ['POST', '/people/employees', 'hr:create', {}], ['PUT', `/people/employees/${X}`, 'hr:edit', {}],
    ['PUT', `/people/employees/${X}/pay`, { all: ['payroll:create', 'hr:view'] }, {}], ['PUT', `/people/employees/${X}/account`, 'owner', {}],
    ['GET', '/people/leave', 'hr:view'], ['POST', '/people/leave', 'hr:create', {}], ['POST', `/people/leave/${X}/decision`, 'hr:approve', {}],
    ['GET', '/people/me/linked', 'member'],
    // Payroll.
    ['GET', '/payroll/runs', 'payroll:view'], ['GET', `/payroll/runs/${X}`, 'payroll:view'], ['POST', '/payroll/runs', { all: ['payroll:create', 'hr:view'] }, {}],
    ['POST', `/payroll/runs/${X}/recalculate`, { all: ['payroll:create', 'hr:view'] }], ['POST', `/payroll/runs/${X}/items`, { all: ['payroll:create', 'hr:view'] }, {}],
    ['POST', `/payroll/runs/${X}/cancel`, 'payroll:create'], ['POST', `/payroll/runs/${X}/approve`, 'payroll:approve', {}],
    ['POST', `/payroll/runs/${X}/payments`, 'payroll:approve', {}], ['GET', `/payroll/runs/${X}/payslips/${X}`, 'payroll:view'],
    ['GET', `/payroll/runs/${X}/returns/paye`, 'payroll:export'],
    // Payroll settings (NSSF Tier II contracted out): seen with payroll:view, changed by the company's owner alone.
    ['GET', '/payroll/settings', 'payroll:view'], ['PUT', '/payroll/settings', 'owner', {}],
    // Pipeline.
    ['GET', '/crm/people', 'crm:view'], ['GET', '/crm/stages', 'crm:view'], ['GET', '/crm/pipeline', 'crm:view'], ['GET', '/crm/leads', 'crm:view'],
    ['GET', `/crm/leads/${X}`, 'crm:view'], ['GET', `/crm/deals/${X}`, 'crm:view'], ['GET', '/crm/activities/due', 'crm:view'],
    ['POST', '/crm/stages', 'crm:admin', {}], ['PUT', '/crm/stages/order', 'crm:admin', {}],
    ['POST', '/crm/leads', 'crm:create', {}], ['PUT', `/crm/leads/${X}`, 'crm:edit', {}], ['POST', `/crm/leads/${X}/convert`, { all: ['crm:edit', 'clients:create'] }, {}],
    ['POST', '/crm/deals', 'crm:create', {}], ['PUT', `/crm/deals/${X}`, 'crm:edit', {}], ['POST', `/crm/deals/${X}/move`, 'crm:edit', {}],
    ['GET', `/crm/deals/${X}/quote-draft`, { all: ['crm:edit', 'invoices:create'] }], ['POST', `/crm/deals/${X}/quote`, { all: ['crm:edit', 'invoices:create'] }, {}],
    ['POST', `/crm/deals/${X}/project`, { all: ['projects:create', 'crm:view'] }, {}],
    ['POST', '/crm/activities', 'crm:create', {}], ['PUT', `/crm/activities/${X}`, 'crm:edit', {}],
    // Projects; tasks and time are everyone's own.
    ['GET', '/projects', 'projects:view'], ['GET', `/projects/${X}`, 'projects:view'], ['GET', `/projects/${X}/connections`, 'projects:view'],
    ['POST', '/projects', 'projects:create', {}], ['PUT', `/projects/${X}`, 'projects:edit', {}],
    ['POST', `/projects/${X}/time-bills`, { all: ['invoices:create', 'projects:view'] }, {}],
    ['GET', '/projects/options', 'member'], ['GET', '/tasks', 'member'], ['GET', '/tasks/mine', 'member'], ['POST', '/tasks', 'member', {}],
    ['GET', '/timesheet', 'member'], ['GET', `/timesheet?userId=${X}`, 'projects:view'], ['POST', '/time', 'member', {}],
    ['GET', `/time-bills/${X}`, { all: ['invoices:create', 'projects:view'] }], ['DELETE', `/time-bills/${X}`, { all: ['invoices:create', 'projects:view'] }], ['POST', `/time-bills/${X}/invoice`, { all: ['invoices:create', 'projects:view'] }, {}],
    // Reports, the books and journals.
    ['GET', '/reports/trial-balance', 'reports:view'], ['GET', '/reports/profit-and-loss', 'reports:view'], ['GET', '/reports/balance-sheet', 'reports:view'],
    ['GET', '/reports/cash-flow', 'reports:view'], ['GET', '/reports/aged-receivables', 'reports:view'], ['GET', '/reports/vat', 'reports:view'],
    ['GET', '/reports/withholding', 'reports:view'], ['GET', '/reports/accounts/1010', 'reports:view'],
    ['GET', '/accounts', { any: ['journals:view', 'reports:view', 'bills:view'] }],
    ['POST', '/reports/reviews', 'reports:edit', {}], ['POST', '/books/lock', 'reports:approve', {}], ['POST', '/books/unlock', 'owner', {}],
    ['GET', '/journals/requests', 'journals:view'], ['POST', '/journals', 'journals:create', {}], ['POST', `/journals/requests/${X}/decision`, 'journals:approve', {}],
    ['GET', '/month-end/2026-11', 'reports:view'], ['PUT', '/month-end/2026-11/steps/vat', 'reports:edit', {}], ['DELETE', '/month-end/2026-11/steps/vat', 'reports:edit'],
    ['POST', '/month-end/2026-11/close', 'reports:approve'], ['POST', '/month-end/2026-11/reopen', 'owner', {}],
    // Bringing data in: the owner or company-settings admins; opening balances the owner alone.
    ['GET', '/imports', (r) => r.isOwner || has(r, 'settings:edit')],
    ['POST', '/imports/clients/preview', (r) => (r.isOwner || has(r, 'settings:edit')) && has(r, 'clients:create'), {}],
    ['POST', '/imports/opening-balances/reverse', 'owner', {}],
    ['GET', '/imports/templates/clients', (r) => r.isOwner || has(r, 'settings:edit')],
    ['POST', '/imports/clients/confirm', (r) => (r.isOwner || has(r, 'settings:edit')) && has(r, 'clients:create'), {}],

    // Added after the security review of UI round 2 (M3): every route the table missed.
    // Your own record, leave and payslips, through the link: someone not linked gets 404, never 403.
    ['GET', '/people/me', 'member'], ['POST', '/people/me/leave', 'member', {}], ['POST', `/people/me/leave/${X}/cancel`, 'member'],
    ['GET', `/people/me/payslips/${X}`, 'member'],
    ['DELETE', `/payroll/runs/${X}/items/${X}`, { all: ['payroll:create', 'hr:view'] }],
    // The brand's pictures: changed by the owner (or their brand manager), shown to everyone.
    ['PUT', '/settings/logo', 'owner', {}], ['PUT', '/settings/letterhead', 'owner', {}], ['PUT', '/settings/background', 'owner', {}],
    ['DELETE', '/settings/background', 'owner'], ['PUT', '/settings/payments/mpesa', 'owner', {}],
    ['GET', '/logo', 'member'], ['GET', '/background', 'member'], ['GET', `/letterheads/${X}/first`, 'member'],
    // Receipt photos: for a claim, anyone (their own claim); for a petty-cash voucher, pettycash:create.
    ['POST', '/receipt-photos', 'member', { kind: 'claim' }], ['POST', '/receipt-photos', 'pettycash:create', { kind: 'voucher' }],
    ['GET', `/receipt-photos/${X}`, 'member'], ['GET', `/claims/${X}`, 'member'],
    ['PUT', `/crm/stages/${X}`, 'crm:admin', {}], ['GET', '/crm/leads/duplicates?email=a@b.co', 'crm:view'],
    ['GET', '/quotes/next-number', 'invoices:view'], ['POST', `/documents/invoice/${X}/shared`, 'invoices:create', { channel: 'email' }],
    ['POST', `/recurring-invoices/${X}/resume`, 'invoices:edit'], ['POST', `/recurring-invoices/${X}/end`, 'invoices:edit'],
    ['GET', `/recurring-drafts/${X}`, 'invoices:view'],
    // Tasks and time are everyone's own: whether a task or entry is yours is known only once it is found.
    ['GET', `/tasks/${X}`, 'member'], ['PUT', `/tasks/${X}`, 'member', {}], ['POST', `/tasks/${X}/comments`, 'member', { body: 'Hi' }],
    ['PUT', `/time/${X}`, 'member', {}], ['DELETE', `/time/${X}`, 'member'],
    ['GET', '/time/by-person?from=2026-12-01&to=2026-12-07', 'projects:view'],
    // Files follow their record: a task's for whoever sees it; a project's with projects:view (adding,
    // projects:edit); a lead's or deal's with crm:view (adding, crm:create). Search, opening and
    // removing find the file first, so they are everyone's (and 404 when it isn't theirs to see).
    ['POST', '/attachments', 'member', { on: 'task', id: X, name: 'a.txt', data: 'aGk=' }],
    ['POST', '/attachments', { all: ['projects:view', 'projects:edit'] }, { on: 'project', id: X, name: 'a.txt', data: 'aGk=' }],
    ['POST', '/attachments', { all: ['crm:view', 'crm:create'] }, { on: 'deal', id: X, name: 'a.txt', data: 'aGk=' }],
    // A client's files with clients:view (adding, clients:edit); an invoice's or quote's with invoices:view
    // (adding, invoices:create); a bill's or supplier's with bills:view (adding, bills:create) (0030).
    ['GET', `/attachments?on=client&id=${X}`, 'clients:view'], ['POST', '/attachments', { all: ['clients:view', 'clients:edit'] }, { on: 'client', id: X, name: 'a.txt', data: 'aGk=' }],
    ['GET', `/attachments?on=invoice&id=${X}`, 'invoices:view'], ['POST', '/attachments', { all: ['invoices:view', 'invoices:create'] }, { on: 'invoice', id: X, name: 'a.txt', data: 'aGk=' }],
    ['GET', `/attachments?on=quote&id=${X}`, 'invoices:view'], ['POST', '/attachments', { all: ['invoices:view', 'invoices:create'] }, { on: 'quote', id: X, name: 'a.txt', data: 'aGk=' }],
    ['GET', `/attachments?on=bill&id=${X}`, 'bills:view'], ['POST', '/attachments', { all: ['bills:view', 'bills:create'] }, { on: 'bill', id: X, name: 'a.txt', data: 'aGk=' }],
    ['GET', `/attachments?on=supplier&id=${X}`, 'bills:view'], ['POST', '/attachments', { all: ['bills:view', 'bills:create'] }, { on: 'supplier', id: X, name: 'a.txt', data: 'aGk=' }],
    ['GET', `/attachments?on=task&id=${X}`, 'member'], ['GET', `/attachments?on=project&id=${X}`, 'projects:view'],
    ['GET', `/attachments?on=lead&id=${X}`, 'crm:view'], ['GET', `/attachments?on=deal&id=${X}`, 'crm:view'],
    ['GET', '/attachments/search?q=scope', 'member'], ['GET', `/attachments/${X}/file`, 'member'], ['DELETE', `/attachments/${X}`, 'member'],
    // The company's space for files: the owner who registered it, alone (review M1).
    ['GET', '/attachments/space', 'owner'], ['POST', '/attachments/space/free', 'owner'],
    ['PUT', '/attachments/space/daily-share', 'owner', {}],
    // Roles: the company's owner alone (Ian's direction, 17 Dec 2026), not a partner holding the Owner role.
    ['GET', '/roles', 'owner'], ['POST', '/roles', 'owner', {}], ['POST', '/roles/review', 'owner', {}],
    ['PUT', `/roles/${X}`, 'owner', {}], ['POST', `/roles/${X}/reset`, 'owner'], ['DELETE', `/roles/${X}`, 'owner'],
    // Approval limits: proposed with controls:edit, co-signed with controls:approve, seen by whoever works with journals.
    ['GET', '/approval-limits', { any: ['controls:edit', 'controls:approve', 'journals:view', 'journals:create'] }],
    ['POST', '/approval-limits/journal/changes', 'controls:edit', {}], ['POST', `/approval-limits/changes/${X}/decision`, 'controls:approve', {}],
    ['POST', `/approval-limits/changes/${X}/withdraw`, 'member'],
    // eTIMS: the connection is the company owner's alone. KRA's lists, the queue and what KRA returned are seen
    // with the invoices; codes on services are kept with invoices:edit; sending and the manual number need invoices:create.
    ['GET', '/settings/etims', 'owner'], ['PUT', '/settings/etims', 'owner', { mode: 'unknown' }], ['PUT', '/settings/etims/key', 'owner', {}],
    ['POST', '/settings/etims/initialise', 'owner', {}], ['POST', '/settings/etims/test', 'owner', {}],
    // Settings › Email and its log are the owner's; a notice is the member's own (services/messages.ts, notices.ts).
    ['GET', '/settings/email', 'owner'], ['PUT', '/settings/email', 'owner', { mode: 'unknown' }], ['POST', '/settings/email/test', 'owner', {}],
    ['GET', '/settings/email/messages', 'owner'], ['POST', `/settings/email/messages/${X}/send`, 'owner', {}], ['POST', `/settings/email/messages/${X}/cancel`, 'owner', {}],
    ['POST', `/notices/${X}/read`, 'member', {}],
    ['GET', '/etims/codes', 'invoices:view'], ['GET', '/etims/item-classes?q=software', 'invoices:view'],
    ['POST', '/etims/codes/refresh', (r) => r.isOwner || has(r, 'invoices:edit')],
    ['PUT', `/catalogue/${X}/etims`, 'invoices:edit', {}], ['POST', `/catalogue/${X}/etims/register`, 'invoices:edit'],
    ['GET', '/etims/submissions', 'invoices:view'], ['POST', '/etims/send', 'invoices:create'], ['POST', `/etims/submissions/${X}/retry`, 'invoices:create'],
    ['PUT', `/invoices/${X}/etims-number`, 'invoices:create', {}], ['PUT', `/invoices/${X}/etims-rate`, 'invoices:create', {}],
    ['PUT', `/credit-notes/${X}/etims-number`, 'invoices:edit', {}],
    // Money accounts (Gate 2, G2-01): seen with money in or banking; added and changed by the company's owner alone.
    // Currencies (FX-1). A correction asks more than the route does: fx.test.ts.
    ['GET', '/currencies', { any: ['invoices:view', 'payments:view', 'banking:view', 'journals:view'] }], ['GET', '/currencies/USD/rates', { any: ['invoices:view', 'payments:view', 'banking:view', 'journals:view'] }],
    ['PUT', '/currencies/USD', 'owner', { on: 'maybe' }], ['POST', '/currencies/USD/off', 'owner'], ['POST', '/currencies/USD/rates', { any: ['invoices:create', 'payments:create'] }, {}],
    ['GET', '/currencies/USD/balances', { any: ['banking:view', 'reports:view'] }], ['GET', '/currencies/USD/own-value-journals', 'journals:view'],
    ['GET', '/money-accounts', { any: ['payments:view', 'banking:view'] }], ['POST', '/money-accounts', 'owner', {}], ['PUT', `/money-accounts/${X}`, 'owner', {}],
    // Statements (G2-10): seen, imported, and read and withdrawn, each with its own grant.
    ['GET', '/statements', 'statements:view'], ['GET', `/statements/${X}`, 'statements:view'], ['POST', `/statements/${X}/withdraw`, { all: ['banking:edit', 'statements:view'] }, {}],
    ['GET', `/money-accounts/${X}/statement-profile`, 'statements:view'], ['PUT', `/money-accounts/${X}/statement-profile`, { all: ['banking:edit', 'statements:view'] }, {}],
    ['POST', `/money-accounts/${X}/statements/preview`, { all: ['banking:create', 'statements:view'] }, {}], ['POST', `/money-accounts/${X}/statements`, { all: ['banking:create', 'statements:view'] }, {}],
    // Paystack's payouts (Gate 2, G2-04): seen with money in; recorded by hand by whoever keeps the bank side, and approved or decided on by someone else; where they go is the owner's.
    ['GET', '/payouts', 'payments:view'], ['GET', '/payouts/glance', 'payments:view'], ['POST', '/payouts', { all: ['payouts:create', 'payments:view'] }, {}],
    ['POST', `/payouts/${X}/approval`, { all: ['banking:approve', 'payments:view'] }, {}], ['POST', `/payouts/${X}/decline`, { any: ['payouts:create', 'banking:approve'] }, {}],
    ['POST', `/payouts/${X}/decision`, { all: ['banking:approve', 'payments:view'] }, {}],
    ['PUT', '/settings/payments/payout-account', 'owner', {}],
    // Goods and stock (0028). Whether the company holds goods: read by everyone, switched by company-settings admins.
    ['GET', '/stock/settings', 'member'], ['PUT', '/stock/settings', 'settings:edit', { enabled: 'maybe' }],
    ['GET', '/stock/items', 'inventory:view'], ['GET', `/stock/items/${X}`, 'inventory:view'], ['POST', '/stock/items', 'inventory:edit', {}],
    ['PUT', `/stock/items/${X}`, 'inventory:edit', {}],
    ['GET', '/stock/locations', 'inventory:view'], ['POST', '/stock/locations', 'inventory:edit', {}], ['PUT', `/stock/locations/${X}`, 'inventory:edit', {}],
    ['GET', '/stock/movements', 'inventory:view'], ['POST', '/stock/transfers', 'inventory:create', {}],
    // Opening stock: the company's owner alone, like every opening balance.
    ['POST', '/stock/opening', 'owner', {}],
    ['GET', '/stock/counts', 'inventory:view'], ['GET', `/stock/counts/${X}`, 'inventory:view'], ['POST', '/stock/counts', 'inventory:create', {}],
    ['PUT', `/stock/counts/${X}`, 'inventory:create', {}], ['POST', `/stock/counts/${X}/submit`, 'inventory:create'], ['POST', `/stock/counts/${X}/cancel`, 'inventory:create'],
    ['POST', `/stock/counts/${X}/decision`, 'inventory:approve', {}],
    // Receiving is the storekeeper's (quantities only); purchase orders, with their prices, are the buyer's.
    ['GET', '/stock/receiving', 'inventory:create'], ['POST', `/purchase-orders/${X}/receipts`, 'inventory:create', {}],
    ['GET', '/purchase-orders', 'purchasing:view'], ['GET', '/purchase-orders/options', 'purchasing:create'], ['GET', `/purchase-orders/${X}`, 'purchasing:view'],
    ['POST', '/purchase-orders', 'purchasing:create', {}], ['PUT', `/purchase-orders/${X}`, 'purchasing:create', {}],
    ['POST', `/purchase-orders/${X}/approve`, 'purchasing:approve'], ['POST', `/purchase-orders/${X}/send`, 'purchasing:create'],
    ['POST', `/purchase-orders/${X}/cancel`, 'purchasing:create', {}], ['POST', `/purchase-orders/${X}/bill`, { all: ['bills:create', 'purchasing:view'] }, {}],
    ['POST', `/bills/${X}/match-approval`, 'purchasing:approve', {}],
    // Assets: the register, depreciation and the tax view with assets:view; adding needs to see the bill too;
    // an asset from before Axyon is the company owner's alone; a disposal is approved with assets:approve.
    ['GET', '/assets', 'assets:view'], ['GET', '/assets/categories', 'assets:view'],
    ['POST', '/assets/categories', 'assets:edit', {}], ['PUT', `/assets/categories/${X}`, 'assets:edit', {}],
    ['GET', `/assets/bill-lines/${X}/1`, { all: ['assets:create', 'bills:view'] }], ['POST', '/assets', { all: ['assets:create', 'bills:view'] }, {}],
    ['POST', '/assets/opening', (r) => r.isOwner, {}],
    // With no bill (0063): asked for with assets:create, decided with assets:approve.
    ['GET', '/assets/additions', 'assets:view'], ['POST', '/assets/additions', 'assets:create', {}],
    ['POST', `/assets/additions/${X}/decision`, 'assets:approve', {}], ['POST', `/assets/additions/${X}/withdraw`, 'assets:create'],
    ['GET', '/assets/depreciation', 'assets:view'], ['POST', '/assets/depreciation/runs', 'assets:edit', {}],
    ['POST', `/assets/depreciation/runs/${X}/undo`, 'assets:edit', {}],
    ['GET', '/assets/tax', 'assets:view'], ['GET', '/assets/vehicles', 'assets:view'],
    ['GET', `/assets/${X}`, 'assets:view'], ['PUT', `/assets/${X}`, 'assets:edit', {}],
    ['POST', `/assets/${X}/disposals`, 'assets:edit', {}], ['PUT', `/assets/${X}/vehicle`, 'assets:edit', {}],
    ['POST', `/assets/${X}/fuel`, 'assets:create', {}], ['POST', `/assets/${X}/trips`, 'assets:create', {}],
    ['POST', `/asset-disposals/${X}/decision`, 'assets:approve', {}], ['POST', `/asset-disposals/${X}/withdraw`, 'assets:edit'],
    // Small items and custody. Everyone sees what they hold themselves; HR sees an employee's, read only.
    ['GET', '/equipment', 'assets:view'], ['POST', '/equipment', 'assets:create', {}], ['PUT', `/equipment/${X}`, 'assets:edit', {}],
    ['GET', '/custody/people', 'assets:view'], ['GET', '/custody/mine', 'member'],
    ['GET', `/custody/employees/${X}`, { any: ['hr:view', 'assets:view'] }],
    ['POST', '/custody', 'assets:edit', {}], ['POST', `/custody/${X}/return`, 'assets:edit', {}],
    // The help desk (0044). The list: everyone's with desk:view, or one's own, if there is one. One request, its
    // messages and its files are cut to the person by the policy on requests: someone else's is 404, never 403.
    ['GET', '/desk/requests', (r) => has(r, 'desk:view') || Boolean(r.desk)], ['GET', '/desk/mine', 'member'], ['GET', '/desk/people', 'desk:edit'],
    ['GET', `/desk/requests/${X}`, 'member'], ['POST', `/desk/requests/${X}/messages`, 'member', { kind: 'reply', body: 'Hi' }],
    ['GET', `/attachments?on=ticket&id=${X}`, 'member'], ['POST', '/attachments', 'member', { on: 'ticket_message', id: X, name: 'a.txt', data: 'aGk=' }],
    ['POST', '/desk/requests', 'desk:create', {}], ['POST', '/desk/requests', { all: ['desk:create', 'desk:edit'] }, { assigneeId: X }],
    ['POST', '/desk/requests', { all: ['desk:create', 'clients:view'] }, { clientId: X }],
    ['PUT', `/desk/requests/${X}`, 'desk:edit', {}], ['PUT', `/desk/requests/${X}`, { all: ['desk:edit', 'clients:view'] }, { clientId: X }],
    ['POST', `/desk/requests/${X}/status`, 'desk:edit', {}], ['POST', `/desk/requests/${X}/assign`, 'desk:edit', {}], ['POST', `/desk/requests/${X}/merge`, 'desk:edit', {}],
    ['POST', `/desk/requests/${X}/messages/${X}/remove`, 'desk:edit'],
    ['POST', `/desk/requests/${X}/messages/${X}/cancel-email`, 'member'],
    // Hours, targets and support plans (0045).
    ['GET', '/desk/setup', 'desk:view'], ['PUT', '/desk/settings', 'desk:admin', {}], ['PUT', '/desk/targets', 'desk:admin', {}],
    ['GET', '/desk/plans/choices', { all: ['desk:admin', 'clients:view'] }], ['POST', '/desk/plans', { all: ['desk:admin', 'clients:view'] }, {}],
    // Time on a request (0061): one's own by whoever may answer it, which the request decides; somebody else's with projects:edit. And the month's report.
    ['POST', `/desk/requests/${X}/time`, 'member', {}], ['POST', `/desk/requests/${X}/time`, 'projects:edit', { userId: X }],
    ['GET', `/desk/requests/${X}/projects`, { all: ['desk:edit', 'projects:view'] }], ['PUT', `/desk/requests/${X}/project`, { all: ['desk:edit', 'projects:view'] }, {}],
    ['GET', '/desk/reports?month=2026-01', 'desk:view'], ['GET', `/desk/reports/${X}/2026-01`, 'desk:view'], ['POST', `/desk/reports/${X}/2026-01`, { all: ['desk:approve', 'desk:view'] }, {}],
    ['PUT', `/desk/plans/${X}`, 'desk:admin', {}], ['POST', `/desk/plans/${X}/end`, 'desk:admin'],
    // Saved replies and help articles (0049). Publishing goes by who the article is for: clients, desk:approve; staff, desk:edit.
    ['GET', '/desk/canned', { any: ['desk:create', 'desk:edit'] }], ['POST', '/desk/canned', 'desk:create', {}], ['POST', '/desk/canned', { all: ['desk:create', 'desk:edit'] }, { shared: true }],
    ['PUT', `/desk/canned/${X}`, { any: ['desk:create', 'desk:edit'] }, {}], ['PUT', `/desk/canned/${X}`, 'desk:edit', { shared: true }], ['POST', `/desk/canned/${X}/archive`, { any: ['desk:create', 'desk:edit'] }],
    ['GET', `/desk/requests/${X}/canned/${X}`, 'desk:create'],
    ['GET', '/desk/articles', 'desk:view'], ['POST', '/desk/articles', 'desk:edit', {}], ['GET', `/desk/articles/${X}`, 'desk:view'], ['POST', `/desk/articles/${X}/read`, 'desk:view'],
    ['POST', `/desk/articles/${X}/versions`, 'desk:edit', {}], ['GET', `/desk/articles/${X}/versions/${X}`, { any: ['desk:edit', 'desk:approve'] }], ['PUT', `/desk/articles/${X}/audience`, 'desk:edit', {}],
    ['POST', `/desk/articles/${X}/publish`, 'desk:approve', { versionId: X, audience: 'clients' }], ['POST', `/desk/articles/${X}/publish`, 'desk:edit', { versionId: X, audience: 'staff' }],
    ['POST', `/desk/articles/${X}/status`, { any: ['desk:edit', 'desk:approve'] }, {}],
    // Documents (0050). The list and the library; folders by their record's own rules; one file is found first, through its
    // record's rules, so it is 404 and never 403; how long files are kept, and holds, are documents:admin's.
    ['GET', '/files', 'documents:view'], ['GET', '/attachments?on=library', 'documents:view'], ['POST', '/attachments', { all: ['documents:view', 'documents:create'] }, { on: 'library', name: 'a.txt', data: '' }],
    ['POST', '/file-folders', 'documents:edit', { on: 'library' }], ['POST', '/file-folders', { all: ['clients:view', 'clients:edit'] }, { on: 'client', id: X, name: 'A' }],
    ['POST', '/file-folders', { all: ['invoices:view', 'invoices:create'] }, { on: 'invoice', id: X, name: 'A' }], ['POST', '/file-folders', 'member', { on: 'task', id: X, name: 'A' }],
    ['PUT', `/file-folders/${X}`, 'member', {}], ['POST', `/file-folders/${X}/archive`, 'member'],
    ['GET', `/attachments/${X}`, 'member'], ['PUT', `/attachments/${X}/folder`, 'member', {}],
    ['PUT', `/attachments/${X}/keeping`, 'documents:admin', {}], ['PUT', `/attachments/${X}/hold`, 'documents:admin', {}],
    ['POST', `/attachments/${X}/take-back`, 'member'], ['POST', `/attachments/${X}/mistake`, 'owner', {}], ['POST', `/attachments/${X}/remove-name`, 'owner', {}],
    ['GET', '/retention-rules', 'documents:admin'], ['PUT', '/retention-rules/contract', 'documents:admin', {}],
    // Templates, and documents made from them (doc_templates). What a template is filled from is checked against each record's own area: doc-templates.test.ts.
    ['GET', '/doc-templates', 'documents:view'], ['GET', '/doc-templates/fields', 'documents:view'], ['GET', `/doc-templates/${X}`, 'documents:view'], ['GET', '/made-documents', 'documents:view'],
    ['POST', '/doc-templates', 'documents:edit', {}], ['PUT', `/doc-templates/${X}`, 'documents:edit', {}], ['POST', `/doc-templates/${X}/archive`, 'documents:edit'], ['POST', `/doc-templates/${X}/restore`, 'documents:edit'],
    ['POST', `/doc-templates/${X}/review`, 'owner', {}],
    ['POST', '/made-documents/preview', 'documents:create', {}], ['POST', '/made-documents', 'documents:create', {}],
  ];

  it('refuses at the API, with 403 and before anything else, exactly what each role may not do', async () => {
    const wrong: string[] = [];
    for (const r of roles) {
      clockMs += 61_000;
      if (roles.indexOf(r) % 5 === 4) await freshDatabase();
      for (const [method, path, rule, body] of ROUTES) {
        const res = await r.c.req(method, `${base}${path}`, body);
        const allowed = expected(rule, r);
        if (allowed ? res.status === 403 || res.status === 401 || res.status >= 500 : res.status !== 403) {
          wrong.push(`${r.name} ${method} ${path}: ${res.status} (expected ${allowed ? 'allowed' : '403'}) ${allowed ? '' : JSON.stringify(res.body?.error?.code ?? '')}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Every route for every role, one request at a time: the table grew past the default 30 seconds with wave 1.
  }, 180_000);

  /**
   * Company routes left out of the table above, each with the reason. Nothing else may be left out:
   * a new route without a row (and so, perhaps, without a permission check) fails the next test.
   */
  const EXEMPT: Record<string, string> = {};

  it('covers every company route the app registers, or says why not', async () => {
    const company = '/v1/companies/:companyId/';
    // Where each row lands: asked without signing in, so nothing runs past the first check.
    const covered = new Map<string, string>();
    const strays: string[] = [];
    for (const [n, [method, path]] of ROUTES.entries()) {
      await app.inject({ method: method as 'GET', url: `${base}${path}`, headers: { 'x-matrix-row': String(n) } });
      const route = reached.get(String(n)) ?? '(no answer)';
      if (!route.startsWith(`${method} ${company}`)) strays.push(`${method} ${path} reaches ${route}`);
      else covered.set(route, `${method} ${path}`);
    }
    expect(strays, 'rows that reach no company route').toEqual([]);

    const all = registeredRoutes(app).filter((r) => r.url.startsWith(company)).map((r) => `${r.method} ${r.url}`);
    expect(all.length).toBeGreaterThan(150);
    const exempt = Object.keys(EXEMPT).map((k) => k.replace(' /', ` ${company}`));
    const missing = all.filter((r) => !covered.has(r) && !exempt.includes(r));
    expect(missing, 'company routes with no row in ROUTES and no exemption').toEqual([]);
    // An exemption names a real route, one the table doesn't already cover, and says why.
    for (const [k, why] of Object.entries(EXEMPT)) {
      const r = k.replace(' /', ` ${company}`);
      expect(all, k).toContain(r);
      expect(covered.has(r), `${k} is exempt and also in ROUTES`).toBe(false);
      expect(why.length, k).toBeGreaterThan(20);
    }
  });

  // ---------------------------------------------------------------- web
  /** The request each page makes to load (or, for a "new" page, to save). */
  const PAGE_API: Record<PageKey, [string, string, unknown?] | null> = {
    home: ['GET', '/home'], invoices: ['GET', '/invoices'], newInvoice: ['POST', '/invoices', {}], services: ['GET', '/catalogue'],
    quotes: ['GET', '/quotes'], newQuote: ['POST', '/quotes', {}], moneyIn: ['GET', '/payments'], payouts: ['GET', '/payouts'],
    statements: ['GET', '/statements'], importStatement: ['POST', '/money-accounts/{bank}/statements/preview', {}], recurring: ['GET', '/recurring-invoices'],
    bills: ['GET', '/bills'], newBill: ['POST', '/bills', {}], suppliers: ['GET', '/suppliers'], newSupplier: ['POST', '/suppliers', {}],
    pettyCash: ['GET', '/petty-cash'], claims: ['GET', '/claims'], clients: ['GET', '/clients'], newClient: ['POST', '/clients', {}],
    employees: ['GET', '/people/employees'], newEmployee: ['POST', '/people/employees', {}], leave: ['GET', '/people/leave'],
    payroll: ['GET', '/payroll/runs'], myRecord: ['GET', '/people/me'], pipeline: ['GET', '/crm/pipeline'], leads: ['GET', '/crm/leads'],
    stages: ['PUT', '/crm/stages/order', {}], projects: ['GET', '/projects'], newProject: ['POST', '/projects', {}], tasks: ['GET', '/tasks'],
    timesheet: ['GET', '/timesheet'], reports: ['GET', '/reports/trial-balance'], buildReport: ['GET', '/built-reports/catalogue'], profitAndLoss: ['GET', '/reports/profit-and-loss'],
    balanceSheet: ['GET', '/reports/balance-sheet'], cashFlow: ['GET', '/reports/cash-flow'], agedReceivables: ['GET', '/reports/aged-receivables'],
    vat: ['GET', '/reports/vat'], withholding: ['GET', '/reports/withholding'], trialBalance: ['GET', '/reports/trial-balance'],
    monthEnd: ['GET', '/month-end/2026-11'], journals: ['GET', '/journals/requests'], newJournal: ['POST', '/journals', {}],
    settingsSecurity: null, settingsKeyboard: null, settingsCompany: ['GET', '/settings/company'], settingsLook: ['GET', '/settings/look'],
    settingsTeam: ['GET', '/team'], settingsRoles: ['GET', '/roles'], settingsLimits: ['GET', '/approval-limits'], settingsImport: ['GET', '/imports'], settingsLetterhead: ['GET', '/settings/letterhead'],
    settingsPayments: ['GET', '/settings/payments'], settingsMoneyAccounts: ['GET', '/money-accounts'], settingsEtims: ['GET', '/settings/etims'], settingsEmail: ['GET', '/settings/email'], settingsCurrencies: ['GET', '/currencies'], settingsDesk: ['PUT', '/desk/settings', {}], etimsQueue: ['GET', '/etims/submissions'],
    purchaseOrders: ['GET', '/purchase-orders'], newPurchaseOrder: ['POST', '/purchase-orders', {}], stock: ['GET', '/stock/items'],
    newStockItem: ['POST', '/stock/items', {}], stockReceive: ['GET', '/stock/receiving'], stockCounts: ['GET', '/stock/counts'],
    stockMovements: ['GET', '/stock/movements'], stockLocations: ['GET', '/stock/locations'],
    assets: ['GET', '/assets'], newAsset: ['POST', '/assets/additions', {}], equipment: ['GET', '/equipment'], vehicles: ['GET', '/assets/vehicles'],
    depreciation: ['GET', '/assets/depreciation'], assetTax: ['GET', '/assets/tax'],
    helpDesk: ['GET', '/desk/requests'], newRequest: ['POST', '/desk/requests', {}],
    helpArticles: ['GET', '/desk/articles'], newArticle: ['POST', '/desk/articles', {}], savedReplies: ['GET', '/desk/canned'],
    documents: ['GET', '/files'], library: ['GET', '/attachments?on=library'], keepingFiles: ['GET', '/retention-rules'],
    serviceReports: ['GET', '/desk/reports?month=2026-01'],
    templates: ['GET', '/doc-templates'], newDocument: ['POST', '/made-documents/preview', {}],
  };
  const opens = (status: number) => status !== 401 && status !== 403 && status !== 404 && status < 500;

  it('shows each page (and each rail item) to exactly the roles whose requests it can make', async () => {
    const wrong: string[] = [];
    await freshDatabase();
    const bank = (await pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'bank'`, [companyId])).rows[0]!.id;
    for (const r of roles) {
      const can = webCan(r);
      for (const key of Object.keys(PAGES) as PageKey[]) {
        const call = PAGE_API[key];
        const shown = allows((PAGES[key] as { perm?: string }).perm, can);
        if (!call) {
          if (!shown) wrong.push(`${r.name}: ${key} is hidden but needs nothing`);
          continue;
        }
        const res = await r.c.req(call[0], `${base}${call[1].replace('{bank}', bank)}`, call[2]);
        if (shown !== opens(res.status)) wrong.push(`${r.name} ${key}: shown=${shown}, API ${res.status}`);
      }
      // Every rail item lands on a page this person may open; Home and their own work are always there.
      const rail = railItems(can);
      for (const item of rail) {
        const key = (Object.keys(PAGES) as PageKey[]).find((k) => PAGES[k].path === item.path)!;
        if (!allows((PAGES[key] as { perm?: string }).perm, can)) wrong.push(`${r.name}: rail ${item.label} goes to ${item.path}, which is closed`);
      }
      expect(rail.map((i) => i.key), r.name).toEqual(expect.arrayContaining(['home', 'projects']));
    }
    expect(wrong).toEqual([]);
  });

  it('labels the rail by what each role has', () => {
    const rail = (name: string) => railItems(webCan(roles.find((r) => r.name === name)!)).map((i) => `${i.label} ${i.path}`);
    expect(rail('Employee')).toEqual(['Home ', 'My requests /help-desk', 'People /people/me', 'My tasks /tasks']);
    expect(rail('Sales')).toEqual(['Home ', 'Clients /clients', 'Pipeline /pipeline', 'My tasks /tasks', 'Documents /documents']);
    expect(rail('HR')).toEqual(['Home ', 'People /people', 'My tasks /tasks']);
    // No people's records or pipeline for the Accountant (Kenya Data Protection Act minimisation; 17 Dec
    // 2026). Pay runs came back to read on 23 Dec 2026 (AP-017): People opens on Payroll, as it did before.
    expect(rail('Accountant')).toEqual(['Home ', 'Sales /invoices', 'Spend /spend', 'Stock /stock', 'Clients /clients', 'People /people/payroll', 'Projects /projects', 'Assets /assets', 'Documents /documents', 'Reports /reports']);
    expect(rail('Billing')).toEqual(['Home ', 'Sales /invoices', 'Clients /clients', 'Projects /projects', 'Documents /documents']);
    expect(rail('Purchases')).toEqual(['Home ', 'Spend /spend', 'Stock /stock', 'My tasks /tasks']);
    // The storekeeper has the store and nothing of the books.
    expect(rail('Storekeeper')).toEqual(['Home ', 'Stock /stock', 'My tasks /tasks']);
    expect(rail('Support agent')).toEqual(['Home ', 'Clients /clients', 'Help desk /help-desk', 'My tasks /tasks', 'Documents /documents']);
    expect(rail('Project manager')).toEqual(['Home ', 'Clients /clients', 'Help desk /help-desk', 'Pipeline /pipeline', 'Projects /projects', 'Documents /documents']);
    expect(rail('Viewer')).toEqual(['Home ', 'Sales /invoices', 'Spend /spend', 'Stock /stock', 'Clients /clients', 'My tasks /tasks', 'Assets /assets', 'Documents /documents', 'Reports /reports']);
    expect(rail('Project lead')).toEqual(['Home ', 'Clients /clients', 'Pipeline /pipeline', 'Projects /projects']);
  });

  it('holds every self-service scope: your own claims, tasks, time, record and payslips, and nobody else’s', async () => {
    const who = (name: string) => roles.find((r) => r.name === name)!;
    const owner = who('Owner');
    const emp = who('Employee');
    const sales = who('Sales');
    const refused = (status: number) => status === 403 || status === 404;
    // Claims: each makes one; each sees only their own, and can't open the other's or list everyone's.
    const mine = await emp.c.req('POST', `${base}/claims`, { title: 'Bus fare', lines: [{ date: '2026-12-16', description: 'Bus', account: '6400', amount: 300_00 }] });
    const theirs = await sales.c.req('POST', `${base}/claims`, { title: 'Client lunch', lines: [{ date: '2026-12-16', description: 'Lunch', account: '6400', amount: 2_000_00 }] });
    expect([mine.status, theirs.status]).toEqual([201, 201]);
    expect((await emp.c.req('GET', `${base}/claims`)).body.map((c: { id: string }) => c.id)).toEqual([mine.body.id]);
    expect(refused((await emp.c.req('GET', `${base}/claims/${theirs.body.id}`)).status)).toBe(true);
    expect((await emp.c.req('GET', `${base}/claims/${mine.body.id}`)).status).toBe(200);
    expect((await emp.c.req('GET', `${base}/claims?scope=all`)).status).toBe(403);
    expect((await emp.c.req('POST', `${base}/claims/${mine.body.id}/decision`, { approve: true })).status).toBe(403);

    // Tasks and time: each sees and moves along their own; nobody else's, and no one else's week.
    const project = (await owner.c.req('POST', `${base}/projects`, { name: 'Office fit-out', status: 'active' })).body;
    const empTask = (await owner.c.req('POST', `${base}/tasks`, { title: 'Order chairs', projectId: project.id, assigneeId: emp.id })).body;
    const salesTask = (await owner.c.req('POST', `${base}/tasks`, { title: 'Call the landlord', projectId: project.id, assigneeId: sales.id })).body;
    expect((await emp.c.req('GET', `${base}/tasks`)).body.map((t: { id: string }) => t.id)).toEqual([empTask.id]);
    expect(refused((await emp.c.req('GET', `${base}/tasks/${salesTask.id}`)).status)).toBe(true);
    expect((await emp.c.req('PUT', `${base}/tasks/${empTask.id}`, { status: 'in_progress' })).status).toBe(200);
    expect((await emp.c.req('PUT', `${base}/tasks/${empTask.id}`, { title: 'Order sofas' })).status).toBe(403);
    expect(refused((await emp.c.req('PUT', `${base}/tasks/${salesTask.id}`, { status: 'done' })).status)).toBe(true);
    const empTime = await emp.c.req('POST', `${base}/time`, { projectId: project.id, taskId: empTask.id, date: '2026-12-16', hours: 2 });
    const salesTime = await sales.c.req('POST', `${base}/time`, { projectId: project.id, taskId: salesTask.id, date: '2026-12-16', hours: 1 });
    expect([empTime.status, salesTime.status]).toEqual([201, 201]);
    expect((await emp.c.req('POST', `${base}/time`, { projectId: project.id, date: '2026-12-16', hours: 1, userId: sales.id })).status).toBe(403);
    expect(refused((await emp.c.req('DELETE', `${base}/time/${salesTime.body.id}`)).status)).toBe(true);
    expect((await emp.c.req('GET', `${base}/timesheet?userId=${sales.id}`)).status).toBe(403);
    const week = (await emp.c.req('GET', `${base}/timesheet`)).body;
    expect(JSON.stringify(week)).not.toContain(salesTime.body.id);

    // Their own record and payslips: through the link only; never another employee's.
    const me = await emp.c.req('GET', `${base}/people/me`);
    expect(me.status).toBe(200);
    expect(me.body.employee.name).toBe('Mercy Chebet');
    expect((await emp.c.req('GET', `${base}/people/employees/${me.body.employee.id}`)).status).toBe(403);
    expect(refused((await emp.c.req('GET', `${base}/people/me/payslips/${X}`)).status)).toBe(true);
    // Someone not linked has no record of their own to open.
    expect(refused((await sales.c.req('GET', `${base}/people/me`)).status)).toBe(true);
    expect((await sales.c.req('GET', `${base}/people/me/linked`)).body).toEqual({ linked: false });
  });

  it('lets the command bar search only lists the person may open, and each of those loads', async () => {
    const wrong: string[] = [];
    for (const r of roles) {
      const can = webCan(r);
      const mine = searchSources(can);
      for (const s of Object.keys(SEARCH_SOURCES) as SearchSource[]) {
        const res = await r.c.req('GET', `${base}${SEARCH_SOURCES[s].api}`);
        const searched = mine.includes(s);
        if (searched && res.status !== 200) wrong.push(`${r.name} searches ${s}, which answers ${res.status}`);
        if (!searched && res.status !== 403) wrong.push(`${r.name} doesn't search ${s}, but could (${res.status})`);
      }
    }
    expect(wrong).toEqual([]);
    const names = (name: string) => searchSources(webCan(roles.find((r) => r.name === name)!));
    expect(names('Employee')).toEqual(['tasks', 'requests']);
    expect(names('Support agent')).toEqual(['tasks', 'requests', 'clients']);
    expect(names('HR')).toEqual(['tasks', 'people']);
    expect(names('Sales')).toEqual(['deals', 'leads', 'tasks', 'clients']);
    expect(names('Owner')).toEqual(['invoices', 'quotes', 'deals', 'leads', 'projects', 'tasks', 'requests', 'bills', 'clients', 'people', 'suppliers']);
  });
});
