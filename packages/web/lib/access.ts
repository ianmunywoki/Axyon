// Who sees what in the web app, in one place: every page's rule, the rail, the command bar's
// searches, and the plain-English words for each role. The API enforces the same rules on its own
// (services/permissions.ts and row-level security); packages/api/test/access-matrix.test.ts checks
// that every page shown here loads for exactly the roles the API lets in, so the two can't drift.

/** "module:action". `brand:edit` is the owner and their brand manager; `roles:edit` the owner alone; `people:me` is a person linked to their own employee record; `desk:see` someone who sees every request or has one of their own. */
export type Can = (perm: string) => boolean;
/** A permission, or a test of several. No rule: anyone in the company. */
export type Rule = string | ((can: Can) => boolean);

export const allows = (rule: Rule | undefined, can: Can) => (rule === undefined ? true : typeof rule === 'string' ? can(rule) : rule(can));

/** Every page in a company, by key: its address under /c/<company> and who may open it. */
export const PAGES = {
  home: { path: '' },
  invoices: { path: '/invoices', perm: 'invoices:view' },
  newInvoice: { path: '/invoices/new', perm: 'invoices:create' },
  services: { path: '/invoices/services', perm: 'invoices:view' },
  quotes: { path: '/quotes', perm: 'invoices:view' },
  newQuote: { path: '/quotes/new', perm: 'invoices:create' },
  moneyIn: { path: '/money-in', perm: 'payments:view' },
  // Bank and M-Pesa statements (Gate 2, G2-10).
  statements: { path: '/money-in/statements', perm: 'statements:view' },
  importStatement: { path: '/money-in/statements/import', perm: (can) => can('statements:view') && can('banking:create') },
  // What Paystack holds and has paid out (Gate 2, G2-04).
  payouts: { path: '/money-in/payouts', perm: 'payments:view' },
  recurring: { path: '/recurring', perm: 'invoices:view' },
  bills: { path: '/spend', perm: 'bills:view' },
  newBill: { path: '/spend/bills/new', perm: 'bills:create' },
  suppliers: { path: '/spend/suppliers', perm: 'bills:view' },
  newSupplier: { path: '/spend/suppliers/new', perm: 'bills:create' },
  pettyCash: { path: '/spend/petty-cash', perm: 'pettycash:view' },
  // Goods and stock, and purchase orders: only where the company holds goods (the API then counts
  // these grants; until then nobody has them, so none of these pages or rail items show).
  purchaseOrders: { path: '/spend/orders', perm: 'purchasing:view' },
  newPurchaseOrder: { path: '/spend/orders/new', perm: 'purchasing:create' },
  stock: { path: '/stock', perm: 'inventory:view' },
  newStockItem: { path: '/stock/items/new', perm: 'inventory:edit' },
  stockReceive: { path: '/stock/receive', perm: 'inventory:create' },
  stockCounts: { path: '/stock/counts', perm: 'inventory:view' },
  stockMovements: { path: '/stock/movements', perm: 'inventory:view' },
  stockLocations: { path: '/stock/locations', perm: 'inventory:view' },
  claims: { path: '/claims' },
  clients: { path: '/clients', perm: 'clients:view' },
  newClient: { path: '/clients/new', perm: 'clients:create' },
  employees: { path: '/people', perm: 'hr:view' },
  newEmployee: { path: '/people/new', perm: 'hr:create' },
  leave: { path: '/people/leave', perm: 'hr:view' },
  payroll: { path: '/people/payroll', perm: 'payroll:view' },
  myRecord: { path: '/people/me', perm: 'people:me' },
  pipeline: { path: '/pipeline', perm: 'crm:view' },
  leads: { path: '/pipeline/leads', perm: 'crm:view' },
  stages: { path: '/pipeline/stages', perm: 'crm:admin' },
  projects: { path: '/projects', perm: 'projects:view' },
  newProject: { path: '/projects/new', perm: 'projects:create' },
  tasks: { path: '/tasks' },
  timesheet: { path: '/timesheet' },
  reports: { path: '/reports', perm: 'reports:view' },
  profitAndLoss: { path: '/reports/profit-and-loss', perm: 'reports:view' },
  balanceSheet: { path: '/reports/balance-sheet', perm: 'reports:view' },
  cashFlow: { path: '/reports/cash-flow', perm: 'reports:view' },
  agedReceivables: { path: '/reports/aged-receivables', perm: 'reports:view' },
  vat: { path: '/reports/vat', perm: 'reports:view' },
  withholding: { path: '/reports/withholding', perm: 'reports:view' },
  trialBalance: { path: '/reports/trial-balance', perm: 'reports:view' },
  monthEnd: { path: '/reports/month-end', perm: 'reports:view' },
  journals: { path: '/reports/journals', perm: 'journals:view' },
  newJournal: { path: '/reports/journals/new', perm: 'journals:create' },
  settingsSecurity: { path: '/settings/security' },
  settingsKeyboard: { path: '/settings/keyboard' },
  settingsCompany: { path: '/settings/company' },
  settingsLook: { path: '/settings/look' },
  settingsTeam: { path: '/settings/people', perm: 'users:view' },
  settingsRoles: { path: '/settings/roles', perm: 'roles:edit' },
  settingsLimits: { path: '/settings/limits', perm: (can) => can('controls:edit') || can('controls:approve') || can('journals:view') || can('journals:create') },
  settingsImport: { path: '/settings/import', perm: 'settings:edit' },
  settingsLetterhead: { path: '/settings/letterhead' },
  settingsPayments: { path: '/settings/payments' },
  // Where the company holds its money. Seeing the accounts is a grant; adding and changing them is the company's owner alone.
  settingsMoneyAccounts: { path: '/settings/money-accounts', perm: (can) => can('payments:view') || can('banking:view') },
  // The eTIMS connection is the company owner's alone (`roles:edit` is how the web knows the owner).
  settingsEtims: { path: '/settings/etims', perm: 'roles:edit' },
  // The mail server Axyon sends through, and the log of what it sent: the owner's alone too.
  settingsEmail: { path: '/settings/email', perm: 'roles:edit' },
  // The help desk's working hours, targets and support plans.
  settingsDesk: { path: '/settings/help-desk', perm: 'desk:admin' },
  // US dollars and the day's rates: changed by the owner, read by whoever sees invoices, money in, the bank or journals.
  settingsCurrencies: { path: '/settings/currencies', perm: (can) => can('invoices:view') || can('payments:view') || can('banking:view') || can('journals:view') },
  // Rules: one's own with automation:create, everyone's with automation:view. The three others lead to the same list.
  settingsRules: { path: '/settings/rules', perm: (can) => can('automation:view') || can('automation:create') || can('automation:edit') || can('automation:admin') },
  newRule: { path: '/settings/rules/new', perm: 'automation:create' },
  // AI agents: whoever may see them. Making one is the company owner's alone (`roles:edit` is how the web knows the owner).
  settingsAgents: { path: '/settings/agents', perm: 'agents:view' },
  newAgent: { path: '/settings/agents/new', perm: 'roles:edit' },
  etimsQueue: { path: '/invoices/etims', perm: 'invoices:view' },
  assets: { path: '/assets', perm: 'assets:view' },
  // Making an asset starts from a bill line, so it needs sight of bills as well.
  newAsset: { path: '/assets/new', perm: (can) => can('assets:create') && can('bills:view') },
  equipment: { path: '/assets/equipment', perm: 'assets:view' },
  vehicles: { path: '/assets/vehicles', perm: 'assets:view' },
  depreciation: { path: '/assets/depreciation', perm: 'assets:view' },
  assetTax: { path: '/assets/tax', perm: 'assets:view' },
  // The help desk: everyone's requests with desk:view, or one's own (`desk:see`, below).
  helpDesk: { path: '/help-desk', perm: 'desk:see' },
  newRequest: { path: '/help-desk/new', perm: 'desk:create' },
  helpArticles: { path: '/help-desk/articles', perm: 'desk:view' },
  newArticle: { path: '/help-desk/articles/new', perm: 'desk:edit' },
  savedReplies: { path: '/help-desk/replies', perm: (can) => can('desk:create') || can('desk:edit') },
  // Every file one can see; the company's own library; and how long files are kept.
  documents: { path: '/documents', perm: 'documents:view' },
  library: { path: '/documents/library', perm: 'documents:view' },
  keepingFiles: { path: '/documents/keeping', perm: 'documents:admin' },
  serviceReports: { path: '/help-desk/reports', perm: 'desk:view' },
} satisfies Record<string, { path: string; perm?: Rule }>;

export type PageKey = keyof typeof PAGES;
/** Pages with a rule, which therefore need words for someone they are closed to (checked by access.test.ts). */
export const guardedPages = () => (Object.keys(PAGES) as PageKey[]).filter((k) => pageRule(k) !== undefined);
export const pageRule = (key: PageKey): Rule | undefined => (PAGES[key] as { perm?: Rule }).perm;
export const canOpen = (key: PageKey, can: Can) => allows(pageRule(key), can);

/** What each page is called, and what someone who may not open it is told they can't do. Pages open to everyone have none. */
const REFUSED: Partial<Record<PageKey, [title: string, cannot: string]>> = {
  newRequest: ['New request', 'raise requests'],
  helpArticles: ['Help articles', 'read help articles'], newArticle: ['New article', 'write help articles'], savedReplies: ['Saved replies', 'keep saved replies'], serviceReports: ['Service reports', 'see service reports'],
  invoices: ['Invoices', 'see invoices'], newInvoice: ['New invoice', 'make invoices'], services: ['Services', 'see the services list'],
  quotes: ['Quotes', 'see quotes'], newQuote: ['New quote', 'make quotes'], moneyIn: ['Money in', 'see money received'],
  payouts: ['Paystack payouts', 'see money received'],
  statements: ['Statements', 'see bank and M-Pesa statements'], importStatement: ['Import a statement', 'import statements'],
  recurring: ['Repeating invoices', 'see repeating invoices'], etimsQueue: ['eTIMS', 'see what is sent to KRA'],
  documents: ['Files', 'see the list of files'], library: ['Library', 'see the company library'], keepingFiles: ['Keeping files', 'decide how long files are kept'],
  bills: ['Bills', 'see bills'], newBill: ['Record a bill', 'record bills'], suppliers: ['Suppliers', 'see suppliers'],
  newSupplier: ['New supplier', 'add suppliers'], pettyCash: ['Petty cash', 'see petty cash'],
  purchaseOrders: ['Purchase orders', 'see purchase orders'], newPurchaseOrder: ['New purchase order', 'raise purchase orders'],
  stock: ['Stock', 'see stock'], newStockItem: ['New item', 'add stock items'], stockReceive: ['Receive goods', 'receive goods'],
  stockCounts: ['Stock counts', 'see stock counts'], stockMovements: ['Movements', 'see stock movements'], stockLocations: ['Locations', 'see stock locations'],
  clients: ['Clients', 'see clients'], newClient: ['New client', 'add clients'],
  employees: ['Employees', 'see employee records'], newEmployee: ['New employee', 'add employees'], leave: ['Leave', 'see the team’s leave'], payroll: ['Payroll', 'see payroll'],
  pipeline: ['Pipeline', 'see the pipeline'], leads: ['Leads', 'see leads'], stages: ['Pipeline stages', 'change the pipeline’s stages'],
  projects: ['Projects', 'see every project'], newProject: ['New project', 'add projects'],
  reports: ['Reports', 'see reports'], profitAndLoss: ['Profit and loss', 'see reports'], balanceSheet: ['Balance sheet', 'see reports'], cashFlow: ['Cash flow', 'see reports'],
  agedReceivables: ['Money owed by age', 'see reports'], vat: ['VAT summary', 'see reports'], withholding: ['Withholding tax', 'see reports'],
  trialBalance: ['Trial balance', 'see reports'], monthEnd: ['Month-end close', 'see the month-end checklist'],
  journals: ['Journals', 'see journals'], newJournal: ['New journal', 'post journals'],
  settingsTeam: ['People', 'see who is on the team'], settingsRoles: ['Roles', 'change what each role can do'], settingsLimits: ['Approval limits', 'see approval limits'],
  settingsAgents: ['AI agents', 'see the company’s AI agents'], newAgent: ['New agent', 'set up AI agents'],
  settingsImport: ['Bring in data', 'bring in data'], settingsEtims: ['eTIMS (KRA)', 'connect eTIMS'], settingsMoneyAccounts: ['Money accounts', 'see the company’s money accounts'], settingsEmail: ['Email', 'set up the company’s email'], settingsDesk: ['Help desk', 'set up the help desk'], settingsCurrencies: ['Currencies', 'see currencies and exchange rates'], settingsRules: ['Rules', 'see rules'], newRule: ['New rule', 'make rules'],
  assets: ['Assets', 'see the asset register'], newAsset: ['New asset', 'add assets'], equipment: ['Small items', 'see small items'], vehicles: ['Vehicles', 'see vehicles'],
  depreciation: ['Depreciation', 'see depreciation'], assetTax: ['Tax view', 'see the asset register'],
};
/** Where "Your role can't" would not be the whole truth. */
const REFUSED_IN_FULL: Partial<Record<PageKey, { title: string; message: string }>> = {
  helpDesk: { title: 'My requests', message: 'Your role does not show clients’ requests, and none is assigned to you.' },
};
/** Pages that already lead someone elsewhere or explain themselves. */
const SPEAKS_FOR_ITSELF: PageKey[] = ['home', 'myRecord'];

/**
 * A page this person may not open, said at once and in place of the page: its name and one plain
 * sentence. Null when they may. The API refuses the same things on its own; this only spares them an
 * empty page, or a form they fill in for nothing. `path` is the address under /c/<company>.
 */
export function refusedPage(path: string, can: Can, holdsGoods: boolean): { title: string; message: string } | null {
  const key = (Object.keys(PAGES) as PageKey[]).find((k) => PAGES[k].path === path);
  if (!key || SPEAKS_FOR_ITSELF.includes(key) || canOpen(key, can)) return null;
  // People leads those who may not see the team to payroll, or to their own record.
  if (key === 'employees' && (canOpen('payroll', can) || canOpen('myRecord', can))) return null;
  if (REFUSED_IN_FULL[key]) return REFUSED_IN_FULL[key];
  const [title, cannot] = REFUSED[key]!;
  if (!holdsGoods && GOODS_AREAS.some((m) => pageRule(key) === `${m}:view` || pageRule(key) === `${m}:create` || pageRule(key) === `${m}:edit`)) {
    return { title, message: 'This company doesn’t sell or hold goods, so it has no stock or purchase orders. The owner can change that in Settings › Company details and tax.' };
  }
  return { title, message: `Your role can’t ${cannot}. Ask your company admin if you need to.` };
}

/** The main menu. Each item goes to the first page under it this person may open, and shows only if there is one. */
export const RAIL = [
  { key: 'home', label: 'Home', pages: ['home'], exact: true },
  { key: 'sales', label: 'Sales', pages: ['invoices', 'moneyIn', 'statements'], also: ['/quotes', '/credit-notes', '/money-in', '/recurring'] },
  { key: 'spend', label: 'Spend', pages: ['bills', 'pettyCash', 'purchaseOrders'], also: ['/spend'] },
  { key: 'stock', label: 'Stock', pages: ['stock', 'stockReceive'] },
  { key: 'clients', label: 'Clients', pages: ['clients'] },
  // Someone who doesn't see every request has only those assigned to them or raised by them.
  { key: 'desk', label: 'Help desk', pages: ['helpDesk', 'newRequest'], labelUnless: { perm: 'desk:view', label: 'My requests' } },
  { key: 'people', label: 'People', pages: ['employees', 'payroll', 'myRecord'] },
  { key: 'pipeline', label: 'Pipeline', pages: ['pipeline'] },
  // Everyone has their own tasks and time; people who see projects land on the projects list.
  { key: 'projects', label: 'Projects', pages: ['projects', 'tasks'], also: ['/tasks', '/timesheet'], labelWithout: { projects: 'My tasks' } },
  { key: 'assets', label: 'Assets', pages: ['assets'] },
  { key: 'documents', label: 'Documents', pages: ['documents'] },
  { key: 'reports', label: 'Reports', pages: ['reports'] },
] as const satisfies readonly { key: string; label: string; pages: readonly PageKey[]; exact?: boolean; also?: readonly string[]; labelWithout?: Partial<Record<PageKey, string>>; labelUnless?: { perm: string; label: string } }[];

export type RailKey = (typeof RAIL)[number]['key'];

/** The rail for this person: label, address (relative to the company) and the paths it stays lit for. */
export function railItems(can: Can): { key: RailKey; label: string; path: string; exact: boolean; also: string[] }[] {
  const out: { key: RailKey; label: string; path: string; exact: boolean; also: string[] }[] = [];
  for (const item of RAIL) {
    const first = item.pages.find((p) => canOpen(p, can));
    if (!first) continue;
    const without = 'labelWithout' in item ? (item.labelWithout as Partial<Record<PageKey, string>>) : {};
    const missing = item.pages.find((p) => !canOpen(p, can) && without[p]);
    out.push({
      key: item.key,
      label: missing ? without[missing]! : 'labelUnless' in item && !can(item.labelUnless.perm) ? item.labelUnless.label : item.label,
      path: PAGES[first].path,
      exact: 'exact' in item ? Boolean(item.exact) : false,
      also: 'also' in item ? [...item.also] : [],
    });
  }
  return out;
}

/**
 * What the command bar searches, and who may search it: each is a list the API already cuts to the
 * person (tasks: their own, unless they see projects). A list the person may not open is never fetched.
 */
export const SEARCH_SOURCES = {
  invoices: { perm: 'invoices:view', label: 'Invoices', api: '/invoices?limit=500' },
  quotes: { perm: 'invoices:view', label: 'Quotes', api: '/quotes' },
  deals: { perm: 'crm:view', label: 'Deals', api: '/crm/pipeline' },
  leads: { perm: 'crm:view', label: 'Leads', api: '/crm/leads' },
  projects: { perm: 'projects:view', label: 'Projects', api: '/projects' },
  tasks: { perm: undefined, label: 'Tasks', api: '/tasks?open=true' },
  requests: { perm: 'desk:see', label: 'Requests', api: '/desk/requests' },
  bills: { perm: 'bills:view', label: 'Bills', api: '/bills' },
  clients: { perm: 'clients:view', label: 'Clients', api: '/clients?archived=true&limit=500' },
  people: { perm: 'hr:view', label: 'People', api: '/people/employees' },
  suppliers: { perm: 'bills:view', label: 'Suppliers', api: '/suppliers' },
} as const satisfies Record<string, { perm: string | undefined; label: string; api: string }>;

export type SearchSource = keyof typeof SEARCH_SOURCES;
export const SEARCH_ORDER = Object.keys(SEARCH_SOURCES) as SearchSource[];
export const searchSources = (can: Can): SearchSource[] => SEARCH_ORDER.filter((s) => allows(SEARCH_SOURCES[s].perm, can));

// ----------------------------------------------------------- role words

/** What each permission lets someone do, in the words a business owner uses. `admin` covers every action of its module. */
const WORDS: Record<string, { area: string; actions: Partial<Record<'view' | 'create' | 'edit' | 'approve' | 'export' | 'delete' | 'admin', string>> }> = {
  invoices: { area: 'Sales', actions: { view: 'See quotes, invoices and repeating invoices', create: 'Make quotes and invoices, and send them', edit: 'Credit invoices, record a client’s answer, and pause or end repeating invoices' } },
  payments: { area: 'Money in', actions: { view: 'See money received', create: 'Record payments from clients', edit: 'Reverse a payment recorded by mistake, or undo what one was put against', approve: 'Approve money in that someone else asked about: other income, a loan, a transfer, a bank’s charge' } },
  clients: { area: 'Clients', actions: { view: 'See clients, their people and their files', create: 'Add clients and their people', edit: 'Change and archive clients and their people, and add files to clients' } },
  bills: { area: 'Spend', actions: { view: 'See bills and suppliers', create: 'Record bills and add suppliers', edit: 'Change suppliers', approve: 'Record paying a bill' } },
  pettycash: { area: 'Petty cash', actions: { view: 'See petty cash', create: 'Write vouchers, top up and count cash', edit: 'Change boxes and void vouchers', approve: 'Approve vouchers and counts someone else made' } },
  claims: { area: 'Everyone’s claims', actions: { view: 'See everyone’s expense claims', approve: 'Approve and pay expense claims' } },
  crm: { area: 'Pipeline', actions: { view: 'See leads, deals and follow-ups', create: 'Add leads, deals and follow-ups', edit: 'Move deals and turn leads into clients', admin: 'Change the pipeline’s stages' } },
  projects: { area: 'Projects', actions: { view: 'See every project, task and timesheet', create: 'Add projects and give out tasks', edit: 'Change projects, and anyone’s tasks and time' } },
  desk: { area: 'Help desk', actions: { view: 'See every request from clients, with its messages, staff notes and files, and read help articles', create: 'Raise requests, reply to clients, write staff notes, log time and keep saved replies', edit: 'Assign, change, merge and close requests, remove messages, share saved replies, and write help articles', approve: 'Publish help articles to clients, and issue service reports', admin: 'Set working hours, reply targets and support plans, and whether clients are asked how it went' } },
  documents: { area: 'Documents', actions: { view: 'See the company library, and in one list every file on records they can see', create: 'Add files to the library', edit: 'Make folders in the library, and move and remove its files', approve: 'Sign documents for the company', admin: 'Set how long files are kept, and put files on hold' } },
  hr: { area: 'People', actions: { view: 'See employee records and leave', create: 'Add employees and record leave', edit: 'Change employee records', approve: 'Approve or decline leave' } },
  payroll: { area: 'Payroll', actions: { view: 'See pay runs and salaries', create: 'Prepare pay runs and set pay', approve: 'Approve pay runs and record paying them', export: 'Download the PAYE, SHIF and NSSF files' } },
  reports: { area: 'Reports', actions: { view: 'Open the reports and the month-end checklist', edit: 'Tick off accounts and month-end steps', approve: 'Lock the books and close a month' } },
  journals: { area: 'Journals', actions: { view: 'See journals', create: 'Post journals', approve: 'Approve a journal someone else posted, and correct exchange rates' } },
  settings: { area: 'Company settings', actions: { edit: 'Change company details, and bring in data' } },
  users: { area: 'Team', actions: { view: 'See who is on the team', create: 'Invite people', edit: 'Change people’s roles', delete: 'Remove people' } },
  assets: { area: 'Assets', actions: { view: 'See the asset register, small items, vehicles and who holds what', create: 'Add assets and small items, and log fuel and trips', edit: 'Change assets, hand equipment out and take it back, run depreciation, and ask to dispose of an asset', approve: 'Approve a disposal someone else asked for' } },
  controls: { area: 'Approval limits', actions: { edit: 'Propose a change to an approval limit', approve: 'Co-sign someone else’s change to an approval limit' } },
  automation: { area: 'Rules', actions: { view: 'See every rule, who it tells and its runs', create: 'Make rules of their own, which tell colleagues when something happens', edit: 'Change and switch off anyone’s rules', admin: 'Pause every rule at once' } },
  agents: { area: 'AI agents', actions: { view: 'See the company’s AI agents, their tokens and what they read', admin: 'Switch off and stop AI agents, and revoke their tokens' } },
  banking: { area: 'Bank and money accounts', actions: { view: 'See the company’s bank, M-Pesa, Paystack and Wise accounts, by name and last four digits', create: 'Import bank and M-Pesa statements', edit: 'Say how a bank’s file is read, and withdraw a statement', approve: 'Approve a Paystack payout someone else recorded, and settle one that doesn’t agree' } },
  payouts: { area: 'Paystack payouts', actions: { create: 'Record a Paystack payout by hand, for someone else to approve' } },
  statements: { area: 'Bank statements', actions: { view: 'See bank statement lines, which can show salaries and who paid' } },
  inventory: { area: 'Stock', actions: { view: 'See goods and how many are where', create: 'Receive goods, move stock and count it', edit: 'Add and change goods, their prices and locations', approve: 'Approve stock counts and adjustments' } },
  purchasing: { area: 'Purchase orders', actions: { view: 'See purchase orders and their prices', create: 'Raise and send purchase orders', approve: 'Approve purchase orders someone else raised, and bills that don’t match their order' } },
};

/** Areas that show only once the company says it sells or holds goods (Settings › Company details). */
export const GOODS_AREAS = ['inventory', 'purchasing'];
const ACTION_ORDER = ['view', 'create', 'edit', 'approve', 'export', 'delete', 'admin'] as const;

/**
 * Grants a standard role holds that nothing checks yet: no export of sales, bills or reports is built,
 * anyone may claim expenses, and a claim is never edited. Left out of a role's description, so the
 * page never promises what Axyon can't do (or suggests a role is needed for what everyone may do).
 */
export const RESERVED_GRANTS = ['invoices:export', 'bills:export', 'reports:export', 'claims:create', 'claims:edit'];

/** Everyone has these, whatever their role. */
export const EVERYONE_CAN = [
  'See and move along their own tasks, and log their own time',
  'Claim expenses and follow their own claims',
  'See and answer the clients’ requests assigned to them',
  'See their own employee record, payslips and leave, once the owner links it',
  'See the company equipment they hold, once the owner links their record',
];

/** Kept for the company's owner alone, whoever else holds the Owner role. */
export const OWNER_ALONE = [
  'Change what each role can do',
  'Change the brand (or appoint a brand manager to)',
  'Set up online payments, and add or change money accounts',
  'Switch US dollars on or off, and enter the first exchange rate or one far from the others',
  'Connect eTIMS to KRA',
  'Set up AI agents, choose what they read and give them tokens',
  'Reopen locked books, and bring in opening balances and assets from before Axyon',
  'Link an employee’s sign-in to their record',
];

/** One line for each standard role, shown wherever a role is chosen. */
export const ROLE_SUMMARY: Record<string, string> = {
  Owner: 'Everything. A few things stay with the company’s owner alone.',
  Accountant: 'The books: sales, money in, the money accounts and bank statements, spend, petty cash, claims, journals, assets and month-end, and proposing limit changes. Adds to the company library, and makes rules. Sees pay runs and salaries, and what AI agents read, not people’s records.',
  Billing: 'Quotes and invoices, and adding clients. Crediting invoices and money in stay with the Accountant. Adds to the company library.',
  Purchases: 'Recording supplier bills and adding suppliers, and raising purchase orders. Paying and approving stay with the owner.',
  Storekeeper: 'Receives goods, moves stock and counts it. No approvals and no prices.',
  HR: 'Employee records and leave, and preparing payroll. Approving pay stays with the owner.',
  'Project manager': 'Projects, tasks and everyone’s time, starting a project from a won deal, and seeing clients’ requests. Adds to the company library, and makes rules. No money.',
  'Support agent': 'Answers clients’ requests and keeps the help articles. Adds to the company library. No money.',
  Sales: 'Leads, deals and follow-ups, and adding clients. Adds to the company library. No invoices, money or books.',
  Viewer: 'Reads the books, the asset register and the company library, for an auditor or adviser. Changes nothing; no bank statement lines, pipeline, people or pay.',
  Employee: 'Only their own record, payslips, leave, tasks, time and claims, and requests assigned to them. A free seat.',
};

/** The order the standard roles are listed in. */
export const ROLE_ORDER = ['Owner', 'Accountant', 'Billing', 'Purchases', 'Storekeeper', 'HR', 'Project manager', 'Support agent', 'Sales', 'Viewer', 'Employee'];

/** The areas and actions the owner can give a role, in the order the role editor shows them, with their words. */
export function grantChoices(editable: Record<string, readonly string[]>): { module: string; area: string; actions: { grant: string; action: string; words: string }[] }[] {
  return Object.entries(WORDS)
    .filter(([m]) => editable[m]?.length)
    .map(([m, w]) => ({
      module: m,
      area: w.area,
      actions: ACTION_ORDER.filter((a) => editable[m]!.includes(a) && w.actions[a]).map((a) => ({ grant: `${m}:${a}`, action: a, words: w.actions[a]! })),
    }));
}

/**
 * What a role can do, from its grants ("module:action"), in plain words: one line per thing it can
 * do, the areas it can't see at all, and whether it holds everything. Unknown modules are ignored.
 */
export function describeRole(grants: readonly string[]): { all: boolean; can: string[]; cannotSee: string[] } {
  const held = new Map<string, Set<string>>();
  for (const g of grants) {
    const [m, a] = g.split(':');
    if (!m || !a || !WORDS[m]) continue;
    if (!held.has(m)) held.set(m, new Set());
    held.get(m)!.add(a);
  }
  const all = Object.keys(WORDS).every((m) => held.get(m)?.has('admin'));
  const can: string[] = [];
  const cannotSee: string[] = [];
  for (const [m, w] of Object.entries(WORDS)) {
    const actions = held.get(m);
    const admin = actions?.has('admin') ?? false;
    const lines = ACTION_ORDER.filter((a) => w.actions[a] && (admin || actions?.has(a))).map((a) => w.actions[a]!);
    if (lines.length) can.push(...lines);
    else if (m !== 'settings' && m !== 'users' && m !== 'controls' && !GOODS_AREAS.includes(m)) cannotSee.push(w.area);
  }
  return { all, can, cannotSee };
}
