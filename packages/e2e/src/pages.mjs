import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GOODS_MODULES, SYSTEM_ROLES } from '../../api/dist/services/permissions.js';
import { allows, PAGES, railItems } from '../../web/lib/access.ts';
import { ROOT } from './env.mjs';

// The list of pages, read from the code: every page.tsx under packages/web/app. Pages with a fixed
// address take their rule from lib/access.ts. Pages for one record take the rule written here, and
// a real record from the seeded company. A page this file doesn't know stops the run.

const APP = join(ROOT, 'packages/web/app');
export function routes() {
  const out = [];
  const walk = (dir, path) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${path}/${e.name}`);
      else if (e.name === 'page.tsx') out.push(path || '/');
    }
  };
  walk(APP, '');
  return out.sort();
}

/** One record's pages: [rule, the record's id for this person]. No id: this person has none, so it is not opened. */
const RECORDS = {
  '/invoices/[invoiceId]': ['invoices:view', (i) => i.invoice],
  '/invoices/[invoiceId]/print': ['invoices:view', (i) => i.invoice],
  '/quotes/[quoteId]': ['invoices:view', (i) => i.quote],
  '/quotes/[quoteId]/print': ['invoices:view', (i) => i.quote],
  '/credit-notes/[noteId]': ['invoices:view', (i) => i.creditNote],
  '/credit-notes/[noteId]/print': ['invoices:view', (i) => i.creditNote],
  '/money-in/[receiptId]': ['payments:view', (i) => i.receipt],
  '/money-in/[receiptId]/print': ['payments:view', (i) => i.receipt],
  '/money-in/statements/[importId]': ['statements:view', (i) => i.statement],
  '/money-in/statements/match/[accountId]': ['statements:view', (i) => i.statementAccount],
  '/recurring/[scheduleId]': ['invoices:view', (i) => i.schedule],
  '/clients/[clientId]': ['clients:view', (i) => i.client],
  '/spend/bills/[billId]': ['bills:view', (i) => i.bill],
  '/spend/suppliers/[supplierId]': ['bills:view', (i) => i.supplier],
  '/spend/orders/[orderId]': ['purchasing:view', (i) => i.order],
  '/stock/items/[itemId]': ['inventory:view', (i) => i.item],
  '/stock/counts/[countId]': ['inventory:view', (i) => i.count],
  '/pipeline/deals/[dealId]': ['crm:view', (i) => i.deal],
  '/pipeline/leads/[leadId]': ['crm:view', (i) => i.lead],
  '/projects/[projectId]': ['projects:view', (i) => i.project],
  '/tasks/[taskId]': [undefined, (i) => i.ownTask],
  '/people/[employeeId]': ['hr:view', (i) => i.employee],
  '/people/payroll/[runId]': ['payroll:view', (i) => i.run],
  '/people/payroll/[runId]/payslips/[lineId]': ['payroll:view', (i) => i.run && i.line && [i.run, i.line]],
  '/people/me/payslips/[lineId]': ['people:me', (i) => i.ownLine],
  '/help-desk/[requestId]': ['desk:see', (i) => i.request],
  '/help-desk/articles/[articleId]': ['desk:view', (i) => i.article],
  '/help-desk/reports/[clientId]/[month]': ['desk:view', (i) => i.report],
  '/documents/templates/[templateId]': ['documents:view', (i) => i.template],
  '/assets/[assetId]': ['assets:view', (i) => i.asset],
  '/assets/[assetId]/label': ['assets:view', (i) => i.asset],
};
/** Someone else's record at an address everyone has: only people with this rule may see it. */
const OTHERS = [
  ['/tasks/[taskId]', 'projects:view', (i) => i.othersTask, 'someone else’s task'],
  ['/people/me/payslips/[lineId]', () => false, (i) => i.line, 'someone else’s payslip'],
];
/** Settings on its own opens Company look. */
const FIXED = { '/settings': undefined };
/** Pages outside a company, opened signed out (publicPages in click.mjs). */
export const PUBLIC = ['/', '/d/[token]', '/join/[token]', '/pay/demo', '/pay/return', '/rate/[token]', '/sign-in', '/sign-in/setup', '/sign-in/verify', '/signup'];

const byPath = new Map(Object.entries(PAGES).map(([key, p]) => [p.path, { key, rule: p.perm }]));

/** Every company page: where it is, who may open it. Stops on a page nobody has written down. */
export function companyPages() {
  const out = [];
  const unknown = [];
  for (const r of routes()) {
    if (PUBLIC.includes(r)) continue;
    const path = r.replace('/c/[companyId]', '');
    if (r.startsWith('/c/[companyId]') && byPath.has(path)) out.push({ path, rule: byPath.get(path).rule, url: () => path });
    else if (path in FIXED) out.push({ path, rule: FIXED[path], url: () => path });
    else if (RECORDS[path]) out.push(record(path, ...RECORDS[path]));
    else unknown.push(r);
  }
  for (const [path, rule, id, note] of OTHERS) out.push({ ...record(path, rule, id), note });
  if (unknown.length) throw new Error(`Pages the click-through doesn’t know: ${unknown.join(', ')}. Add them to packages/e2e/src/pages.mjs.`);
  const missing = [...byPath.keys()].filter((p) => !out.some((o) => o.path === p));
  if (missing.length) throw new Error(`lib/access.ts lists pages that don’t exist: ${missing.join(', ')}`);
  return out;
}
const record = (path, rule, id) => ({
  path, rule,
  url: (ids) => {
    const found = id(ids);
    if (!found) return null;
    const parts = [found].flat();
    return path.replace(/\[\w+\]/g, () => parts.shift());
  },
});

/** Pages that change when the company holds goods: the ones the second pass opens. */
export const GOODS_PAGES = /^$|^\/(stock|spend|invoices|quotes|settings\/(company|limits|roles|import|people)|reports)(\/|$)/;

/** What this person can do, as the web app works it out, but from the standard roles in the code. */
export function canOf(role, { goods, linked, desk }) {
  const grants = new Set(SYSTEM_ROLES.find((r) => r.name === role).grants.map(([m, a]) => `${m}:${a}`).filter((g) => goods || !GOODS_MODULES.has(g.split(':')[0])));
  const isOwner = role === 'Owner';
  return (p) => (p === 'brand:edit' || p === 'roles:edit' ? isOwner : p === 'people:me' ? linked : p === 'desk:see' ? desk : grants.has(p) || grants.has(`${p.split(':')[0]}:admin`));
}
export { allows };

export const railOf = (can) => railItems(can).map((i) => ({ label: i.label, path: i.path }));

const open = (key, can) => allows(PAGES[key].perm, can);
/** The tabs each group of pages shows, by the name of the group, from lib/access.ts. */
export function tabsOf(name, can) {
  const keys = {
    Sales: ['quotes', 'invoices', 'moneyIn', 'statements', 'recurring'],
    Spend: ['bills', 'purchaseOrders', 'suppliers', 'pettyCash'],
    Stock: ['stock', 'stockReceive', 'stockCounts', 'stockMovements', 'stockLocations'],
    People: ['employees', 'leave', 'payroll', 'myRecord'],
    Projects: ['projects', 'tasks', 'timesheet'],
    Documents: ['documents', 'library', 'templates', 'keepingFiles'],
    Assets: ['assets', 'equipment', 'vehicles', 'depreciation', 'assetTax'],
    'Help desk': ['helpDesk', 'helpArticles', 'savedReplies', 'serviceReports'],
    Settings: ['settingsSecurity', 'settingsKeyboard', 'settingsCompany', 'settingsLook', 'settingsTeam', 'settingsRoles', 'settingsLimits', 'settingsImport', 'settingsLetterhead', 'settingsMoneyAccounts', 'settingsCurrencies', 'settingsPayments', 'settingsEtims', 'settingsEmail', 'settingsDesk'],
  }[name];
  // Only the owner is shown Currencies while the company has no dollars, and the sample companies have none (settings/layout.tsx).
  return keys?.filter((k) => open(k, can) && (k !== 'settingsCurrencies' || can('roles:edit'))).map((k) => PAGES[k].path);
}

export const moduleOf = (path) => {
  const top = path.split('/')[1] ?? '';
  return { '': 'Home', 'help-desk': 'Help desk', invoices: 'Sales', quotes: 'Sales', 'credit-notes': 'Sales', 'money-in': 'Sales', recurring: 'Sales', spend: 'Spend', claims: 'Claims', tasks: 'Projects', timesheet: 'Projects' }[top] ?? top[0].toUpperCase() + top.slice(1);
};

/** Real records to open, found by the Owner; each person's own come from their own session. */
export async function findIds(owner, sessions, base) {
  const get = async (s, p) => (await s.req('GET', `${base}${p}`)).body;
  const need = (v, what) => {
    if (!v) throw new Error(`The seeded company has no ${what} to open`);
    return v;
  };
  const invoices = await get(owner, '/invoices');
  let creditNote;
  for (const i of invoices) if (!creditNote) creditNote = (await get(owner, `/invoices/${i.id}`)).creditNotes[0]?.id;
  const { runs } = await get(owner, '/payroll/runs');
  const run = need(runs.find((r) => r.status !== 'draft') ?? runs[0], 'pay run');
  const { lines } = await get(owner, `/payroll/runs/${run.id}`);
  const goods = async (p, k) => (await get(owner, p))?.[k]?.[0]?.id;
  const tasks = await get(owner, '/tasks');
  const { employees } = await get(owner, '/people/employees');
  const kevin = employees.find((e) => e.name === 'Kevin Ochieng') ?? employees[0];
  // Last month, which the sample company's support plan covers whatever day this runs.
  const lastMonth = new Date(Date.now() + 3 * 3_600_000);
  lastMonth.setUTCDate(0);
  const month = lastMonth.toISOString().slice(0, 7);
  const shared = {
    report: [need((await get(owner, `/desk/reports?month=${month}`)).rows[0], 'service report').clientId, month],
    invoice: need(invoices.find((i) => i.status === 'paid') ?? invoices[0], 'invoice').id,
    quote: need((await get(owner, '/quotes'))[0], 'quote').id,
    creditNote: need(creditNote, 'credit note'),
    receipt: need((await get(owner, '/payments')).items[0], 'payment').id,
    statement: need((await get(owner, '/statements')).imports[0], 'bank statement').id,
    statementAccount: need((await get(owner, '/statements')).imports[0], 'account with a bank statement').accountId,
    schedule: need((await get(owner, '/recurring-invoices'))[0], 'repeating invoice').id,
    client: invoices[0].clientId,
    bill: need((await get(owner, '/bills'))[0], 'bill').id,
    supplier: need((await get(owner, '/suppliers'))[0], 'supplier').id,
    deal: need((await get(owner, '/crm/pipeline')).deals[0], 'deal').id,
    lead: need((await get(owner, '/crm/leads'))[0], 'lead').id,
    project: need((await get(owner, '/projects'))[0], 'project').id,
    asset: need((await get(owner, '/assets')).assets[0], 'asset').id,
    employee: kevin.id,
    template: need((await get(owner, '/doc-templates')).templates[0], 'template').id,
    run: run.id,
    line: need(lines.find((l) => l.employeeId === kevin.id), 'payslip').id,
    order: await goods('/purchase-orders', 'orders'),
    item: await goods('/stock/items', 'items'),
    count: await goods('/stock/counts', 'counts'),
    // A published one: whoever sees the help desk may open it.
    article: need((await get(owner, '/desk/articles')).articles.find((a) => a.status === 'published'), 'published help article').id,
  };
  const byRole = {};
  for (const [role, s] of Object.entries(sessions)) {
    const me = await s.ok('GET', '/v1/me');
    const mine = await get(s, '/tasks');
    const linked = (await get(s, '/people/me/linked')).linked;
    // Every request with desk:view, or one's own: whoever has none has no help desk.
    const desk = (await get(s, '/desk/mine')).any;
    const record = linked ? await get(s, '/people/me') : null;
    byRole[role] = {
      ...shared, linked, desk,
      request: desk ? need((await get(s, '/desk/requests')).requests[0], `request for ${role}`).id : undefined,
      ownTask: need(mine.find((t) => t.assigneeId === me.id), `task for ${role}`).id,
      othersTask: need(tasks.find((t) => t.assigneeId && t.assigneeId !== me.id && !t.title.startsWith('Check the')), 'task').id,
      ownLine: record?.payslips?.[0]?.id,
    };
  }
  return byRole;
}
