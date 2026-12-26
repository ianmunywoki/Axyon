'use client';

import {
  ArrowLeftRight, BarChart3, BookCheck, Building2, ChartColumn, Clock, Contact, CreditCard, FileBadge, FileImage, FilePen, FilePlus2, FileUp,
  FileSignature, FileText, House, Keyboard, Landmark, List, NotebookPen, Palette, Receipt, ReceiptText, Scale, Search, Settings, ShieldCheck,
  SquareKanban, Stamp, Store, UserCog, UserPlus, Users, Wallet, type LucideIcon,
} from 'lucide-react';
import { Armchair, CalendarClock, CalendarDays, Car, ClipboardCheck, ClipboardList, Coins, FolderKanban, HandCoins, ListChecks, MapPin, Package, PackageCheck, PackagePlus, Repeat, UserRound, UserRoundPlus } from 'lucide-react';
import { BookOpen, BookPlus, Files, LayoutTemplate, Library, LifeBuoy, LockKeyhole, MessageSquarePlus, MessageSquareQuote } from 'lucide-react';
import { File as FileGeneric, FileSpreadsheet, Globe, Mail, Presentation, Rows3 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useCompany } from '@/components/Shell';
import { PAGES, pageRule, type PageKey, SEARCH_ORDER, SEARCH_SOURCES, searchSources, type SearchSource } from '@/lib/access';
import { api, type BillSummary, type ClientSummary, type InvoiceSummary, type QuoteSummary, type SupplierSummary } from '@/lib/api';
import type { Deal, LeadSummary } from '@/lib/crm';
import { ageWords, STATUS_WORDS as REQUEST_STATUS, type RequestSummary } from '@/lib/desk';
import type { Project, Task } from '@/lib/projects';
import { fromHref, fromText, type FileKind, type FoundFile } from '@/lib/attachments';
import { formatMoney, todayIso } from '@/lib/money';
import { confirmLeave, pageHeld } from '@/lib/leaveGuard';
import { addRecent, liveRecents, mergeById, parseRecents, type RecentRef, serializeRecents, stripOldRecents } from '@/lib/recents';
import { onSessionEnd } from '@/lib/session';

/* ------------------------------------------------------------------ public */

const OPEN_EVENT = 'axyon:command-bar';
const SHORTCUTS_KEY = 'axyon.shortcuts';

/** Open the command bar from anywhere in the company app, such as a search button in the rail. */
export function openCommandBar() {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT));
}

/** "⌘K" on Apple devices, "Ctrl K" elsewhere. For tooltips and labels; call it in the browser. */
export function commandBarShortcut(): string {
  return isMac() ? '⌘K' : 'Ctrl K';
}

/**
 * Turn the single-letter shortcuts ("/", "G then I", "N then I") on or off for this device.
 * WCAG 2.1.4 asks that character-key shortcuts can be switched off; ⌘K / Ctrl K always works.
 */
export function setCharacterShortcuts(on: boolean) {
  try {
    if (on) localStorage.removeItem(SHORTCUTS_KEY);
    else localStorage.setItem(SHORTCUTS_KEY, 'off');
  } catch {
    /* storage blocked */
  }
}

/** Whether the single-letter shortcuts are on for this device (on unless switched off). */
export function characterShortcutsOn() {
  try {
    return localStorage.getItem(SHORTCUTS_KEY) !== 'off';
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------- model */

type Kind = 'invoice' | 'quote' | 'bill' | 'client' | 'supplier' | 'deal' | 'lead' | 'project' | 'task' | 'person' | 'request';
type Source = SearchSource;
type Tone = 'critical' | 'success' | 'warning';
type Range = [number, number];
type Slot = 'title' | number | null; // where a match is shown: the main text, a detail segment, or nowhere (keywords)

interface Seg { text: string; prefix?: string; tone?: Tone }
interface Field {
  lower: string;
  mode: 'code' | 'name' | 'pin';
  weight: number;
  slot: Slot;
  markable: boolean;
  tailAt: number; // where the trailing digits start, or -1
  compact: string; // without spaces, dashes, dots and slashes
  pos: number[]; // index in `lower` of each compact character
  starts: number[]; // word starts
  initials: string;
}
interface Entry { kind: Kind; id: string; title: string; detail: Seg[]; fields: Field[]; date: string; href: string }
interface Command { key: string; group: 'go' | 'create'; title: string; context: string; icon: LucideIcon; href: string; fields: Field[]; keys?: [string, string]; primary?: boolean }
interface Row {
  key: string;
  icon: LucideIcon;
  title: string;
  titleRanges?: Range[];
  detail: Seg[];
  detailHit?: { slot: number; ranges: Range[] };
  keys?: [string, string];
  href: string;
  /** Opening it adds it to "Recently opened" (kind and id only). */
  recent?: RecentRef;
}
interface Group { id: string; label: string; rows: Row[] }

// What is searched, and who may search it, is decided in lib/access.ts (checked against the API by
// the access matrix test): a list the person may not open is never fetched.
const SOURCE_KIND: Record<Source, Kind> = {
  invoices: 'invoice', quotes: 'quote', bills: 'bill', clients: 'client', suppliers: 'supplier', deals: 'deal', leads: 'lead', projects: 'project', tasks: 'task', people: 'person', requests: 'request',
};
const SOURCES = Object.fromEntries(SEARCH_ORDER.map((s) => [s, {
  kind: SOURCE_KIND[s],
  label: SEARCH_SOURCES[s].label,
  url: (c: string) => `/v1/companies/${c}${SEARCH_SOURCES[s].api}`,
}])) as Record<Source, { kind: Kind; label: string; url: (companyId: string) => string }>;
const SOURCE_ORDER: Source[] = SEARCH_ORDER;
const KIND_ICON: Record<Kind, LucideIcon> = {
  invoice: FileText, quote: FileSignature, bill: ReceiptText, client: Building2, supplier: Store, deal: SquareKanban, lead: Contact, project: FolderKanban, task: ListChecks, person: UserRound, request: LifeBuoy,
};
const KIND_PATH: Record<Kind, string> = {
  invoice: 'invoices', quote: 'quotes', bill: 'spend/bills', client: 'clients', supplier: 'spend/suppliers', deal: 'pipeline/deals', lead: 'pipeline/leads', project: 'projects', task: 'tasks', person: 'people', request: 'help-desk',
};
const hrefFor = (companyId: string, kind: Kind, id: string) => `/c/${companyId}/${KIND_PATH[kind]}/${encodeURIComponent(id)}`;

const PER_GROUP = 6;
const RECENT_SHOWN = 5;
/** The invoices list stops at this many (newest first); past it, a search also asks the server. */
const INVOICE_CAP = 500;
const STALE_MS = 5 * 60_000;
const SEQUENCE_MS = 1200;

/* ------------------------------------------------------------ the commands */

interface CommandDef { title: string; context: string; icon: LucideIcon; path: string; perm?: string | ((can: (perm: string) => boolean) => boolean); words?: string[]; keys?: [string, string]; primary?: boolean }

/** A page's address and its rule, from lib/access.ts, so a command is offered exactly when the page opens. */
const page = (key: PageKey, query = '') => ({ path: `${PAGES[key].path}${query}`, perm: pageRule(key) });

const GO: CommandDef[] = [
  { title: 'Home', context: 'Today at a glance', icon: House, path: '', words: ['dashboard', 'overview', 'start'], keys: ['G', 'H'], primary: true },
  { title: 'Invoices', context: 'Sales', icon: FileText, path: '/invoices', perm: 'invoices:view', words: ['sales', 'billing', 'receivables', 'unpaid', 'overdue'], keys: ['G', 'I'], primary: true },
  { title: 'Quotes', context: 'Sales', icon: FileSignature, path: '/quotes', perm: 'invoices:view', words: ['estimates', 'quotations', 'proposals', 'sales'], keys: ['G', 'Q'], primary: true },
  { title: 'Money in', context: 'Sales', icon: Wallet, path: '/money-in', perm: 'payments:view', words: ['payments', 'received', 'receipts', 'paid', 'm-pesa', 'mpesa', 'bank', 'wise', 'sales'], keys: ['G', 'M'], primary: true },
  { title: 'Statements', context: 'Sales · Money in', icon: Landmark, ...page('statements'), words: ['bank statement', 'mpesa statement', 'm-pesa', 'reconcile', 'reconciliation', 'bank lines', 'balance'] },
  { title: 'Paystack payouts', context: 'Sales · Money in', icon: Landmark, path: '/money-in/payouts', perm: 'payments:view', words: ['settlement', 'settlements', 'paystack', 'payout', 'fees', 'disputes', 'chargeback', 'money in'] },
  { title: 'Services list', context: 'Sales', icon: List, path: '/invoices/services', perm: 'invoices:view', words: ['catalogue', 'products', 'prices', 'items'] },
  { title: 'Bills', context: 'Spend', icon: ReceiptText, path: '/spend', perm: 'bills:view', words: ['spend', 'expenses', 'payables', 'purchases', 'to pay'], keys: ['G', 'B'], primary: true },
  { title: 'Suppliers', context: 'Spend', icon: Store, path: '/spend/suppliers', perm: 'bills:view', words: ['vendors', 'spend'], keys: ['G', 'S'], primary: true },
  { title: 'Repeating invoices', context: 'Sales', icon: Repeat, ...page('recurring'), words: ['recurring', 'repeat', 'subscriptions', 'monthly', 'retainer', 'sales'] },
  { title: 'Petty cash', context: 'Spend', icon: Coins, ...page('pettyCash'), words: ['cash box', 'vouchers', 'float', 'top up', 'count', 'spend'] },
  // Goods: offered only where the company holds them (nobody has these rights otherwise).
  { title: 'Purchase orders', context: 'Spend', icon: ClipboardList, ...page('purchaseOrders'), words: ['orders', 'po', 'lpo', 'buying', 'goods on order', 'three-way match', 'spend'] },
  { title: 'Stock', context: 'Goods and what is on hand', icon: Package, ...page('stock'), words: ['inventory', 'goods', 'items', 'products', 'on hand', 'reorder', 'days of stock'], primary: true },
  { title: 'Receive goods', context: 'Stock', icon: PackageCheck, ...page('stockReceive'), words: ['goods received', 'grn', 'delivery', 'receiving', 'stock'] },
  { title: 'Stock counts', context: 'Stock', icon: ClipboardCheck, ...page('stockCounts'), words: ['stocktake', 'stock take', 'count', 'adjustment', 'write off', 'damaged', 'stock'] },
  { title: 'Stock movements', context: 'Stock', icon: ArrowLeftRight, ...page('stockMovements'), words: ['transfers', 'moved', 'received', 'sold', 'history', 'stock'] },
  { title: 'Stock locations', context: 'Stock', icon: MapPin, ...page('stockLocations'), words: ['stores', 'shops', 'warehouse', 'van', 'site', 'stock'] },
  { title: 'Clients', context: 'Everyone you bill', icon: Users, path: '/clients', perm: 'clients:view', words: ['customers', 'contacts'], keys: ['G', 'C'], primary: true },
  { title: 'Help desk', context: 'Clients’ requests', icon: LifeBuoy, ...page('helpDesk'), words: ['requests', 'my requests', 'tickets', 'support', 'issues', 'problems', 'service desk'], primary: true },
  { title: 'Help articles', context: 'Help desk', icon: BookOpen, ...page('helpArticles'), words: ['knowledge base', 'guides', 'how to', 'faq', 'articles', 'documentation'] },
  { title: 'Saved replies', context: 'Help desk', icon: MessageSquareQuote, ...page('savedReplies'), words: ['canned replies', 'templates', 'responses', 'snippets', 'macros'] },
  { title: 'Documents', context: 'Every file you can see', icon: Files, ...page('documents'), words: ['files', 'attachments', 'papers', 'uploads', 'all files'], primary: true },
  { title: 'Library', context: 'Documents', icon: Library, ...page('library'), words: ['company files', 'policies', 'folders', 'shared files', 'documents'] },
  { title: 'Templates', context: 'Documents', icon: LayoutTemplate, ...page('templates'), words: ['proposals', 'contracts', 'agreements', 'nda', 'letters', 'documents'] },
  { title: 'Keeping files', context: 'Documents', icon: LockKeyhole, ...page('keepingFiles'), words: ['retention', 'how long', 'legal hold', 'years', 'records', 'documents'] },
  { title: 'Service reports', context: 'Help desk', icon: ClipboardList, ...page('serviceReports'), words: ['monthly report', 'sla report', 'targets met', 'hours used', 'ratings', 'support report'] },
  { title: 'People', context: 'Employees', icon: Contact, ...page('employees'), words: ['employees', 'staff', 'hr', 'team', 'records'], primary: true },
  { title: 'Leave', context: 'People', icon: CalendarDays, ...page('leave'), words: ['holiday', 'annual leave', 'sick leave', 'time off', 'absence', 'hr'] },
  { title: 'Payroll', context: 'People', icon: Coins, ...page('payroll'), words: ['pay runs', 'salaries', 'wages', 'paye', 'shif', 'nssf', 'payslips', 'housing levy'] },
  { title: 'My record', context: 'People', icon: UserRound, ...page('myRecord'), words: ['my payslips', 'my leave', 'payslip', 'my details', 'me'] },
  { title: 'Claims', context: 'Expense claims', icon: HandCoins, ...page('claims'), words: ['my claims', 'expenses', 'reimbursement', 'refund', 'receipts'] },
  { title: 'Pipeline', context: 'Deals by stage', icon: SquareKanban, path: '/pipeline', perm: 'crm:view', words: ['crm', 'deals', 'opportunities', 'sales pipeline', 'forecast', 'won', 'lost'], keys: ['G', 'P'], primary: true },
  { title: 'Leads', context: 'Pipeline', icon: Contact, path: '/pipeline/leads', perm: 'crm:view', words: ['crm', 'prospects', 'enquiries', 'contacts', 'follow-ups'] },
  { title: 'Projects', context: 'Tasks, time and budgets', icon: FolderKanban, path: '/projects', perm: 'projects:view', words: ['jobs', 'engagements', 'budget', 'work'], primary: true },
  { title: 'My tasks', context: 'Projects', icon: ListChecks, path: '/tasks', words: ['to do', 'todo', 'to-do', 'due today', 'overdue', 'assigned'] },
  { title: 'Timesheet', context: 'Projects', icon: CalendarClock, path: '/timesheet', words: ['time', 'hours', 'log time', 'week', 'time sheet'] },
  { title: 'Assets', context: 'The asset register', icon: Armchair, ...page('assets'), words: ['fixed assets', 'asset register', 'equipment', 'laptops', 'furniture', 'depreciation'], primary: true },
  { title: 'Small items', context: 'Assets', icon: Armchair, ...page('equipment'), words: ['equipment', 'small items', 'custody', 'who holds', 'headsets', 'monitors', 'assets'] },
  { title: 'Vehicles', context: 'Assets', icon: Car, ...page('vehicles'), words: ['cars', 'fleet', 'fuel', 'mileage', 'trips', 'logbook', 'insurance', 'inspection', 'assets'] },
  { title: 'Depreciation', context: 'Assets', icon: Armchair, ...page('depreciation'), words: ['depreciation run', 'month end', 'wear and tear', 'capital allowances', 'assets'] },
  { title: 'Tax view of assets', context: 'Assets', icon: Landmark, ...page('assetTax'), words: ['capital allowances', 'wear and tear', 'second schedule', 'tax', 'kra', 'assets'] },
  { title: 'Reports', context: 'All reports', icon: BarChart3, path: '/reports', perm: 'reports:view', words: ['accounts', 'books'], keys: ['G', 'R'], primary: true },
  { title: 'Build a report', context: 'Reports', icon: Rows3, ...page('buildReport'), words: ['report builder', 'custom report', 'my reports', 'saved reports', 'sales by client', 'costs by month', 'hours by person'] },
  { title: 'Profit and loss', context: 'Reports', icon: ChartColumn, path: '/reports/profit-and-loss', perm: 'reports:view', words: ['p&l', 'pnl', 'income statement', 'profit', 'revenue', 'reports'] },
  { title: 'Balance sheet', context: 'Reports', icon: Scale, path: '/reports/balance-sheet', perm: 'reports:view', words: ['assets', 'liabilities', 'equity', 'net assets', 'reports'] },
  { title: 'Cash flow', context: 'Reports', icon: ArrowLeftRight, path: '/reports/cash-flow', perm: 'reports:view', words: ['bank', 'm-pesa', 'mpesa', 'paystack', 'cash', 'reports'] },
  { title: 'Money owed by age', context: 'Reports', icon: Clock, path: '/reports/aged-receivables', perm: 'reports:view', words: ['aged receivables', 'debtors', 'ageing', 'aging', 'overdue', 'reports'] },
  { title: 'VAT summary', context: 'Reports · Tax', icon: Stamp, path: '/reports/vat', perm: 'reports:view', words: ['tax', 'kra', 'itax', 'vat return', 'reports'] },
  { title: 'Withholding certificates', context: 'Reports · Tax', icon: FileBadge, path: '/reports/withholding', perm: 'reports:view', words: ['wht', 'withholding tax', 'tax', 'kra', 'certificates', 'reports'] },
  { title: 'Trial balance', context: 'Reports', icon: BookCheck, path: '/reports/trial-balance', perm: 'reports:view', words: ['tb', 'ledger', 'accounts', 'lock the month', 'reports'] },
  { title: 'Journals', context: 'Reports', icon: NotebookPen, path: '/reports/journals', perm: 'journals:view', words: ['journal entries', 'manual journals', 'approvals', 'reports'] },
  { title: 'Month-end close', context: 'Reports', icon: BookCheck, ...page('monthEnd'), words: ['close the month', 'month end', 'checklist', 'lock', 'reports'] },
  { title: 'Settings', context: 'Company, people and security', icon: Settings, path: '/settings', words: ['preferences', 'settings'], primary: true },
  { title: 'Sign-in and security', context: 'Settings', icon: ShieldCheck, path: '/settings/security', words: ['password', '2-step', 'two-step', '2fa', 'mfa', 'sessions', 'settings'] },
  { title: 'Keyboard shortcuts', context: 'Settings', icon: Keyboard, path: '/settings/keyboard', words: ['shortcuts', 'keys', 'hotkeys', 'keyboard', 'settings'] },
  // Settings pages that are there to change something are offered only to people who can change
  // it. Anyone can still read them from Settings.
  { title: 'Company details and tax', context: 'Settings', icon: Landmark, path: '/settings/company', perm: 'settings:edit', words: ['kra pin', 'vat registration', 'address', 'company', 'settings'] },
  { title: 'Company look', context: 'Settings', icon: Palette, path: '/settings/look', perm: 'brand:edit', words: ['brand', 'logo', 'colours', 'colors', 'theme', 'pattern', 'settings'] },
  { title: 'People', context: 'Settings', icon: UserCog, path: '/settings/people', perm: 'users:view', words: ['team', 'users', 'members', 'invite', 'roles', 'settings'] },
  { title: 'Letterhead', context: 'Settings', icon: FileImage, path: '/settings/letterhead', perm: 'brand:edit', words: ['stationery', 'header', 'documents', 'settings'] },
  { title: 'Online payments', context: 'Settings', icon: CreditCard, path: '/settings/payments', perm: 'settings:edit', words: ['m-pesa', 'mpesa', 'paystack', 'payment links', 'settings'] },
  { title: 'Money accounts', context: 'Settings', icon: Wallet, ...page('settingsMoneyAccounts'), words: ['bank account', 'bank', 'm-pesa', 'mpesa', 'till', 'paybill', 'wise', 'paystack', 'money accounts', 'settings'] },
  { title: 'eTIMS (KRA)', context: 'Settings', icon: CreditCard, ...page('settingsEtims'), words: ['etims', 'kra', 'tax invoice', 'oscu', 'control unit', 'settings'] },
  { title: 'Currencies', context: 'Settings', icon: Globe, path: '/settings/currencies', perm: 'roles:edit', words: ['usd', 'us dollars', 'exchange rate', 'forex', 'foreign currency', 'central bank rate', 'settings'] },
  { title: 'Email', context: 'Settings', icon: Mail, ...page('settingsEmail'), words: ['email', 'mail server', 'smtp', 'sent messages', 'sender', 'settings'] },
  { title: 'eTIMS queue', context: 'Sales', icon: CreditCard, ...page('etimsQueue'), words: ['etims', 'kra', 'sent to kra', 'waiting', 'retry'] },
  { title: 'Help desk hours, targets and plans', context: 'Settings', icon: LifeBuoy, ...page('settingsDesk'), words: ['support plans', 'sla', 'targets', 'working hours', 'response time', 'retainer', 'settings'] },
  { title: 'Approval limits', context: 'Settings', icon: ShieldCheck, ...page('settingsLimits'), words: ['limits', 'second person', 'co-sign', 'journal limit', 'stock adjustment', 'small items', 'settings'] },
  { title: 'Bring in data', context: 'Settings', icon: FileUp, path: '/settings/import', perm: 'settings:edit', words: ['import', 'csv', 'opening balances', 'unpaid invoices', 'migrate', 'upload', 'next invoice number', 'settings'] },
];

const CREATE: CommandDef[] = [
  { title: 'New invoice', context: 'Sales', icon: FilePlus2, path: '/invoices/new', perm: 'invoices:create', words: ['create invoice', 'add invoice', 'bill a client', 'invoice'], keys: ['N', 'I'] },
  { title: 'Record a payment', context: 'Sales · Money in', icon: Wallet, path: '/money-in?record=1', perm: 'payments:create', words: ['payment received', 'receive payment', 'client paid', 'm-pesa', 'mpesa', 'bank transfer', 'receipt', 'money in'], keys: ['N', 'P'] },
  { title: 'Import a statement', context: 'Sales · Statements', icon: FileUp, ...page('importStatement'), words: ['bank statement', 'csv', 'upload statement', 'm-pesa statement', 'mpesa'] },
  { title: 'New quote', context: 'Sales', icon: FilePen, path: '/quotes/new', perm: 'invoices:create', words: ['create quote', 'estimate', 'quotation', 'proposal'], keys: ['N', 'Q'] },
  { title: 'New client', context: 'Clients', icon: UserPlus, path: '/clients/new', perm: 'clients:create', words: ['add client', 'create client', 'customer'], keys: ['N', 'C'] },
  { title: 'New lead', context: 'Pipeline', icon: Contact, path: '/pipeline/leads?new=1', perm: 'crm:create', words: ['add lead', 'prospect', 'enquiry', 'crm'], keys: ['N', 'L'] },
  { title: 'New deal', context: 'Pipeline', icon: SquareKanban, path: '/pipeline?new=1', perm: 'crm:create', words: ['add deal', 'opportunity', 'crm'] },
  { title: 'Record a bill', context: 'Spend', icon: Receipt, path: '/spend/bills/new', perm: 'bills:create', words: ['new bill', 'add bill', 'enter bill', 'expense'], keys: ['N', 'B'] },
  { title: 'New supplier', context: 'Spend', icon: Store, path: '/spend/suppliers/new', perm: 'bills:create', words: ['add supplier', 'vendor'], keys: ['N', 'S'] },
  { title: 'New purchase order', context: 'Spend', icon: ClipboardList, ...page('newPurchaseOrder'), words: ['raise an order', 'order goods', 'po', 'lpo', 'buy'] },
  { title: 'New item', context: 'Stock', icon: PackagePlus, ...page('newStockItem'), words: ['add item', 'add goods', 'product', 'sku', 'stock'] },
  { title: 'New asset', context: 'Assets', icon: Armchair, ...page('newAsset'), words: ['add asset', 'make this an asset', 'capitalise', 'equipment', 'register'] },
  { title: 'Make a document', context: 'Documents', icon: FilePen, ...page('newDocument'), words: ['new document', 'write a proposal', 'new contract', 'new nda', 'new letter', 'from a template'] },
  { title: 'New request', context: 'Help desk', icon: MessageSquarePlus, ...page('newRequest'), words: ['raise a request', 'log a ticket', 'new ticket', 'support', 'report a problem', 'issue'] },
  { title: 'New help article', context: 'Help desk', icon: BookPlus, ...page('newArticle'), words: ['write an article', 'knowledge base', 'guide', 'how to'] },
  { title: 'New project', context: 'Projects', icon: FolderKanban, path: '/projects/new', perm: 'projects:create', words: ['add project', 'create project', 'job'] },
  { title: 'New employee', context: 'People', icon: UserRoundPlus, ...page('newEmployee'), words: ['add employee', 'hire', 'new staff', 'onboard'] },
  { title: 'New claim', context: 'Expense claims', icon: HandCoins, ...page('claims', '?new=1'), words: ['claim expenses', 'expense claim', 'reimburse', 'receipt'] },
  { title: 'New journal', context: 'Reports', icon: NotebookPen, path: '/reports/journals/new', perm: 'journals:create', words: ['journal entry', 'manual journal', 'adjustment'], keys: ['N', 'J'] },
];

/** The one-key shortcuts, for Settings › Keyboard shortcuts: keys, what they open, and who may use them. */
export const CHARACTER_SHORTCUTS: { keys: [string, string]; title: string; perm?: string }[] = [...GO, ...CREATE]
  .filter((d): d is CommandDef & { keys: [string, string] } => !!d.keys)
  .map((d) => ({ keys: d.keys, title: d.title, ...(typeof d.perm === 'string' ? { perm: d.perm } : {}) }));

function buildCommands(companyId: string, can: (perm: string) => boolean): Command[] {
  const base = `/c/${companyId}`;
  const make = (group: Command['group']) => (d: CommandDef): Command => ({
    key: `${group}:${d.path}`,
    group,
    title: d.title,
    context: d.context,
    icon: d.icon,
    href: `${base}${d.path}`,
    keys: d.keys,
    primary: d.primary,
    fields: [field(d.title, 'name', 1, 'title', true), ...(d.words ?? []).map((w) => field(w, 'name', 0.82, null))],
  });
  const ok = (d: CommandDef) => !d.perm || (typeof d.perm === 'string' ? can(d.perm) : d.perm(can));
  return [...GO.filter(ok).map(make('go')), ...CREATE.filter(ok).map(make('create'))];
}

/* -------------------------------------------------------------- the search */

const SEP = /[^\p{L}\p{N}]/u;
const COMPACT_SKIP = /[\s\-/.]/;
const SMALL_WORDS = new Set(['a', 'and', 'by', 'of', 'the', 'to']);

function field(text: string, mode: Field['mode'], weight: number, slot: Slot, initials = false): Field {
  const lower = text.toLowerCase();
  const tail = /\d+$/.exec(lower);
  let compact = '';
  const pos: number[] = [];
  const starts: number[] = [];
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]!;
    if (!COMPACT_SKIP.test(ch)) {
      compact += ch;
      pos.push(i);
    }
    if (!SEP.test(ch) && (i === 0 || SEP.test(lower[i - 1]!))) starts.push(i);
  }
  const words = lower.split(SEP).filter((w) => w && !SMALL_WORDS.has(w));
  return {
    lower,
    mode,
    weight,
    slot,
    // A few characters change length when lower-cased; then match ranges would point at the wrong letters.
    markable: lower.length === text.length,
    tailAt: tail ? tail.index : -1,
    compact,
    pos,
    starts,
    initials: initials ? words.map((w) => w[0]).join('') : '',
  };
}

interface Query { raw: string; compact: string; words: string[]; digits: boolean; prefixNum: { letters: string; num: string } | null }

function parseQuery(text: string): Query | null {
  const raw = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!raw) return null;
  const m = /^([a-z]{1,5})[\s-]*(\d+)$/.exec(raw); // "inv 14", "cl-3"
  return {
    raw,
    compact: Array.from(raw).filter((c) => !COMPACT_SKIP.test(c)).join(''),
    words: raw.split(' '),
    digits: /^\d+$/.test(raw),
    prefixNum: m ? { letters: m[1]!, num: m[2]! } : null,
  };
}

type Match = [number, Range[]];

/** Document numbers, client codes, supplier references: "0014" and "inv 14" find INV-2026-0014. */
function matchCode(q: Query, f: Field): Match | null {
  const { lower } = f;
  const n = q.raw.length;
  const len = lower.length;
  if (lower === q.raw) return [100, [[0, len]]];
  if (q.compact.length >= 2 && f.compact === q.compact) return [98, [[0, len]]];
  const tail = f.tailAt >= 0 ? lower.slice(f.tailAt) : '';
  const pre = q.prefixNum;
  if (tail && q.digits) {
    if (tail === q.raw) return [96, [[f.tailAt, len]]];
    if (Number(tail) === Number(q.raw)) return [94, [[f.tailAt, len]]];
  }
  if (tail && pre && lower.startsWith(pre.letters) && Number(tail) === Number(pre.num)) return [92, [[0, pre.letters.length], [f.tailAt, len]]];
  if (lower.startsWith(q.raw)) return [88, [[0, n]]];
  if (q.compact.length >= 2 && f.compact.startsWith(q.compact)) return [84, [[0, f.pos[q.compact.length - 1]! + 1]]];
  if (n >= 3 && lower.endsWith(q.raw)) return [82, [[len - n, len]]];
  if (tail && q.digits && n >= 2 && tail.endsWith(q.raw)) return [80, [[len - n, len]]];
  if (tail && pre && lower.startsWith(pre.letters) && tail.endsWith(pre.num)) return [72, [[0, pre.letters.length], [len - pre.num.length, len]]];
  if (n >= 2) {
    const i = lower.indexOf(q.raw);
    if (i >= 0) return [q.digits ? 40 : 50, [[i, i + n]]];
  }
  return null;
}

/** Names: the whole name first, then the start of any word, then anywhere. */
function matchName(q: Query, f: Field): Match | null {
  const { lower } = f;
  const n = q.raw.length;
  if (lower === q.raw) return [100, [[0, n]]];
  if (lower.startsWith(q.raw)) return [90, [[0, n]]];
  for (const s of f.starts) if (s > 0 && lower.startsWith(q.raw, s)) return [78, [[s, s + n]]];
  if (q.words.length > 1) {
    const ranges: Range[] = [];
    for (const w of q.words) {
      const s = f.starts.find((st) => lower.startsWith(w, st));
      if (s === undefined) break;
      ranges.push([s, s + w.length]);
    }
    if (ranges.length === q.words.length) return [70, ranges];
  }
  if (f.initials && n >= 2 && !q.raw.includes(' ') && f.initials.startsWith(q.raw)) return [n === f.initials.length ? 68 : 60, []];
  if (n >= 2) {
    const i = lower.indexOf(q.raw);
    if (i >= 0) return [45, [[i, i + n]]];
  }
  return null;
}

/** KRA PINs: whole, from the start, or (with four characters or more) anywhere. */
function matchPin(q: Query, f: Field): Match | null {
  const n = q.raw.length;
  if (f.lower === q.raw) return [100, [[0, n]]];
  if (n >= 3 && f.lower.startsWith(q.raw)) return [86, [[0, n]]];
  if (n >= 4) {
    const i = f.lower.indexOf(q.raw);
    if (i >= 0) return [48, [[i, i + n]]];
  }
  return null;
}

interface Hit { score: number; slot: Slot; ranges: Range[] }

function score(q: Query, fields: Field[]): Hit | null {
  let best: Hit | null = null;
  let shown: Hit | null = null; // the best match that can be emphasised on screen
  for (const f of fields) {
    const m = f.mode === 'code' ? matchCode(q, f) : f.mode === 'pin' ? matchPin(q, f) : matchName(q, f);
    if (!m) continue;
    const hit = { score: m[0] * f.weight, slot: f.slot, ranges: f.markable ? m[1] : [] };
    if (!best || hit.score > best.score) best = hit;
    if (f.slot !== null && hit.ranges.length && (!shown || hit.score > shown.score)) shown = hit;
  }
  // A keyword can rank a row ("invoice" → New invoice) while the letters still show in its title.
  return best && best.slot === null && shown ? { ...best, slot: shown.slot, ranges: shown.ranges } : best;
}

/* --------------------------------------------- data: shaped once, per company */

const DAY = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
function shortDate(iso: string, today: string) {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(iso.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }), timeZone: 'UTC' });
}

function invoiceStatus(i: InvoiceSummary, today: string): Seg {
  if (i.status === 'void') return { text: 'Void' };
  if (i.status === 'credited') return { text: 'Credited' };
  if (i.status === 'paid') return { text: 'Paid', tone: 'success' };
  const part = i.status === 'part_paid';
  if (i.daysOverdue > 0) return { text: `${part ? 'Part paid, ' : ''}${plural(i.daysOverdue, 'day')} late`, tone: 'critical' };
  return { text: `${part ? 'Part paid, due' : 'Due'} ${shortDate(i.dueDate, today)}` };
}

function quoteStatus(q: QuoteSummary, today: string): Seg {
  if (q.status === 'accepted') return { text: 'Accepted, not invoiced yet', tone: 'success' };
  if (q.status === 'converted') return { text: 'Invoiced', tone: 'success' };
  if (q.status === 'declined') return { text: 'Declined' };
  if (q.status === 'expired') return { text: 'Expired' };
  const left = daysBetween(today, q.expiryDate);
  if (left < 0) return { text: 'Expired' };
  if (left === 0) return { text: 'Expires today', tone: 'warning' };
  if (left <= 5) return { text: `Expires in ${plural(left, 'day')}`, tone: 'warning' };
  return { text: `Open until ${shortDate(q.expiryDate, today)}` };
}

function billStatus(b: BillSummary, today: string): Seg {
  if (b.status === 'paid') return { text: 'Paid', tone: 'success' };
  if (b.overdue) return { text: `${plural(Math.max(1, daysBetween(b.dueDate, today)), 'day')} late`, tone: 'critical' };
  return { text: `Due ${shortDate(b.dueDate, today)}` };
}

const LEAD_STATUS: Record<string, string> = { new: 'New lead', contacted: 'Contacted', qualified: 'Qualified', disqualified: 'Disqualified' };
const PROJECT_STATUS_WORDS: Record<string, string> = { planned: 'Planned', active: 'Active', on_hold: 'On hold', done: 'Done', cancelled: 'Cancelled' };

function shape(source: Source, rows: unknown, companyId: string, today: string): Entry[] {
  // Three lists come wrapped in an object (deals with their stages, people and requests with what the viewer may do).
  if (!Array.isArray(rows) && !(rows && typeof rows === 'object' && (source === 'deals' || source === 'people' || source === 'requests'))) return [];
  const kind = SOURCES[source].kind;
  const href = (id: string) => hrefFor(companyId, kind, id);
  /** Add a detail segment and return its index, so a match in it can be emphasised. */
  const add = (detail: Seg[], seg: Seg) => detail.push(seg) - 1;
  switch (source) {
    case 'invoices':
      return (rows as InvoiceSummary[]).map((i) => ({
        kind, id: i.id, title: i.number, date: i.issueDate, href: href(i.id),
        detail: [{ text: i.client }, { text: formatMoney(i.gross) }, invoiceStatus(i, today)],
        fields: [field(i.number, 'code', 1, 'title'), field(i.client, 'name', 0.92, 0)],
      }));
    case 'quotes':
      return (rows as QuoteSummary[]).map((q) => ({
        kind, id: q.id, title: q.number, date: q.issueDate, href: href(q.id),
        detail: [{ text: q.client }, { text: formatMoney(q.gross) }, quoteStatus(q, today)],
        fields: [field(q.number, 'code', 1, 'title'), field(q.client, 'name', 0.92, 0)],
      }));
    case 'bills':
      return (rows as BillSummary[]).map((b) => {
        const detail: Seg[] = [{ text: b.supplier }];
        const fields = [field(b.number, 'code', 1, 'title'), field(b.supplier, 'name', 0.92, 0)];
        if (b.supplierReference) fields.push(field(b.supplierReference, 'code', 0.97, add(detail, { prefix: 'Ref ', text: b.supplierReference })));
        detail.push({ text: formatMoney(b.gross) }, billStatus(b, today));
        return { kind, id: b.id, title: b.number, date: b.billDate, href: href(b.id), detail, fields };
      });
    case 'clients':
      return (rows as ClientSummary[]).map((c) => {
        const detail: Seg[] = [{ text: c.code }];
        const fields = [field(c.name, 'name', 1, 'title'), field(c.code, 'code', 1, 0)];
        const pin = c.kraPin ?? c.taxId;
        if (pin) fields.push(field(pin, 'pin', 1, add(detail, { text: pin })));
        if (c.overdue > 0) detail.push({ text: `${formatMoney(c.overdue)} overdue`, tone: 'critical' });
        else if (c.owed > 0) detail.push({ text: `${formatMoney(c.owed)} owed` });
        if (c.archived) detail.push({ text: 'Archived' });
        return { kind, id: c.id, title: c.name, date: c.lastInvoiceDate ?? c.createdAt?.slice(0, 10) ?? '', href: href(c.id), detail, fields };
      });
    case 'deals': {
      const list = (rows as unknown as { deals?: Deal[] }).deals ?? [];
      return list.map((d) => ({
        kind, id: d.id, title: d.title, date: d.expectedClose ?? d.createdAt.slice(0, 10), href: href(d.id),
        detail: [{ text: d.with }, { text: formatMoney(d.value) }, { text: d.stage.name, ...(d.stage.outcome === 'won' ? { tone: 'success' as const } : {}) }],
        fields: [field(d.title, 'name', 1, 'title'), field(d.with, 'name', 0.92, 0)],
      }));
    }
    case 'leads':
      return (rows as LeadSummary[]).map((l) => {
        const detail: Seg[] = [{ text: LEAD_STATUS[l.status] ?? l.status }];
        const fields = [field(l.name, 'name', 1, 'title')];
        for (const other of [l.personName, l.companyName]) if (other && other !== l.name) fields.push(field(other, 'name', 0.9, null));
        if (l.client?.name) detail.push({ text: `Client ${l.client.name}` });
        return { kind, id: l.id, title: l.name, date: l.createdAt.slice(0, 10), href: href(l.id), detail, fields };
      });
    case 'projects':
      return (rows as Project[]).map((p) => {
        const detail: Seg[] = [{ text: p.code }];
        const fields = [field(p.name, 'name', 1, 'title'), field(p.code, 'code', 1, 0)];
        if (p.clientName) fields.push(field(p.clientName, 'name', 0.9, add(detail, { text: p.clientName })));
        detail.push({ text: PROJECT_STATUS_WORDS[p.status] ?? p.status });
        return { kind, id: p.id, title: p.name, date: p.startDate ?? '', href: href(p.id), detail, fields };
      });
    case 'tasks':
      return (rows as Task[]).map((t) => {
        const detail: Seg[] = [{ text: t.projectCode ?? 'Personal' }];
        const fields = [field(t.title, 'name', 1, 'title')];
        if (t.projectCode) fields.push(field(t.projectCode, 'code', 0.9, 0));
        if (t.dueDate) detail.push(t.dueDate < today ? { text: `Late, due ${shortDate(t.dueDate, today)}`, tone: 'critical' } : { text: `Due ${shortDate(t.dueDate, today)}` });
        if (t.assigneeName) detail.push({ text: t.assigneeName });
        return { kind, id: t.id, title: t.title, date: t.dueDate ?? '', href: href(t.id), detail, fields };
      });
    case 'requests':
      return ((rows as { requests?: RequestSummary[] }).requests ?? []).map((r) => {
        const detail: Seg[] = [{ text: r.number }];
        const fields = [field(r.subject, 'name', 1, 'title'), field(r.number, 'code', 1, 0)];
        if (r.client) fields.push(field(r.client.name ?? '', 'name', 0.92, add(detail, { text: r.client.name ?? '' })));
        detail.push({ text: `${REQUEST_STATUS[r.status].label}, opened ${ageWords(r.openedAt, Date.now())}` });
        return { kind, id: r.id, title: r.subject, date: r.openedAt.slice(0, 10), href: href(r.id), detail, fields };
      });
    case 'people': {
      const list = (rows as unknown as { employees?: { id: string; number: string; name: string; jobTitle: string | null; status: string }[] }).employees ?? [];
      return list.map((e) => {
        const detail: Seg[] = [{ text: e.number }];
        if (e.jobTitle) detail.push({ text: e.jobTitle });
        if (e.status === 'left') detail.push({ text: 'Left' });
        return { kind, id: e.id, title: e.name, date: '', href: href(e.id), detail, fields: [field(e.name, 'name', 1, 'title'), field(e.number, 'code', 1, 0)] };
      });
    }
    case 'suppliers':
      return (rows as SupplierSummary[]).map((s) => {
        const detail: Seg[] = [{ text: s.code }];
        const fields = [field(s.name, 'name', 1, 'title'), field(s.code, 'code', 1, 0)];
        const pin = s.kraPin ?? s.taxId;
        if (pin) fields.push(field(pin, 'pin', 1, add(detail, { text: pin })));
        if (s.owed > 0) detail.push({ text: `${formatMoney(s.owed)} to pay` });
        if (s.archived) detail.push({ text: 'Archived' });
        return { kind, id: s.id, title: s.name, date: '', href: href(s.id), detail, fields };
      });
  }
}

/*
 * One store per person and company, kept for the browser session. Nothing is shared between
 * companies (or between people on one computer): every read and write goes through this key.
 */
interface Snapshot {
  entries: Partial<Record<Source, Entry[]>>;
  loading: Source[];
  failed: Source[];
  /** Lists that stopped at their limit. */
  cut: Source[];
}
interface Store { snap: Snapshot; fetchedAt: number; listeners: Set<() => void>; gen: number }
const EMPTY: Snapshot = { entries: {}, loading: [], failed: [], cut: [] };
const stores = new Map<string, Store>();

function storeFor(key: string): Store {
  let s = stores.get(key);
  if (!s) stores.set(key, (s = { snap: EMPTY, fetchedAt: 0, listeners: new Set(), gen: 0 }));
  return s;
}

// When the session ends (sign-out in any tab, or the API saying the session is gone), nothing
// fetched for it stays in this tab's memory. A list still on its way is dropped when it lands.
if (typeof window !== 'undefined') {
  onSessionEnd(() => {
    for (const [key, s] of stores) {
      s.gen += 1;
      s.snap = EMPTY;
      s.fetchedAt = 0;
      if (s.listeners.size) for (const l of s.listeners) l();
      else stores.delete(key);
    }
  });
}

/** Fetch every list this person may see, in parallel; each one shows up as soon as it lands. */
function load(key: string, companyId: string, sources: Source[]) {
  const s = storeFor(key);
  const stale = Date.now() - s.fetchedAt > STALE_MS;
  const want = sources.filter((src) => !s.snap.loading.includes(src) && (stale || !s.snap.entries[src]));
  if (want.length === 0) return;
  if (stale) s.fetchedAt = Date.now();
  const today = todayIso();
  const gen = s.gen;
  const update = (fn: (snap: Snapshot) => Snapshot) => {
    if (s.gen !== gen) return; // the session ended while this was on its way
    s.snap = fn(s.snap);
    for (const l of s.listeners) l();
  };
  update((snap) => ({ ...snap, loading: [...snap.loading, ...want], failed: snap.failed.filter((f) => !want.includes(f)) }));
  for (const src of want) {
    api<unknown>(SOURCES[src].url(companyId))
      .then((rows) => update((snap) => ({
        ...snap,
        entries: { ...snap.entries, [src]: shape(src, rows, companyId, today) },
        loading: snap.loading.filter((l) => l !== src),
        cut: [...snap.cut.filter((c) => c !== src), ...(src === 'invoices' && Array.isArray(rows) && rows.length >= INVOICE_CAP ? [src] : [])],
      })))
      .catch(() => update((snap) => ({ ...snap, loading: snap.loading.filter((l) => l !== src), failed: [...snap.failed, src] })));
  }
}

/* ---------------------------------------------------------------- recents */

// Kept per company on this computer as kind and id only (lib/recents.ts), and cleared when the
// session ends in any way.
const recentKey = (companyId: string) => `axyon.recent.${companyId}`;

function readRecent(companyId: string, userId: string): RecentRef[] {
  try {
    return parseRecents(localStorage.getItem(recentKey(companyId)), userId);
  } catch {
    return [];
  }
}

function pushRecent(companyId: string, userId: string, r: RecentRef) {
  try {
    localStorage.setItem(recentKey(companyId), serializeRecents(userId, addRecent(readRecent(companyId, userId), r)));
  } catch {
    /* storage blocked or full */
  }
}

// Recents written before only ids were kept carried names, amounts and PINs: keep the ids only.
if (typeof window !== 'undefined') {
  try {
    stripOldRecents(localStorage);
  } catch {
    /* storage blocked */
  }
}

/* ---------------------------------------------------------------- results */

function entryRow(e: Entry, hit: Hit | null, key = `${e.kind}:${e.id}`): Row {
  return {
    key,
    icon: KIND_ICON[e.kind],
    title: e.title,
    titleRanges: hit?.slot === 'title' ? hit.ranges : undefined,
    detail: e.detail,
    detailHit: hit && typeof hit.slot === 'number' ? { slot: hit.slot, ranges: hit.ranges } : undefined,
    href: e.href,
    recent: { kind: e.kind, id: e.id },
  };
}

function commandRow(c: Command, hit: Hit | null, hints: boolean): Row {
  return {
    key: c.key,
    icon: c.icon,
    title: c.title,
    titleRanges: hit?.slot === 'title' ? hit.ranges : undefined,
    detail: [{ text: c.context }],
    keys: hints ? c.keys : undefined,
    href: c.href,
  };
}

function search(text: string, commands: Command[], snap: Snapshot, sources: Source[], recent: RecentRef[], hints: boolean): Group[] {
  const q = parseQuery(text);
  if (!q) {
    const groups: Group[] = [];
    // Only kinds the person may still see, once their list has loaded and still holds the item:
    // the words shown come from the server, never from storage.
    const lists: Partial<Record<Kind, Entry[]>> = {};
    for (const src of sources) {
      const list = snap.entries[src];
      if (list) lists[SOURCES[src].kind] = list;
    }
    const rows = liveRecents(recent, lists, RECENT_SHOWN).map((e) => entryRow(e, null, `recent:${e.kind}:${e.id}`));
    if (rows.length) groups.push({ id: 'recent', label: 'Recently opened', rows });
    groups.push({ id: 'go', label: 'Go to', rows: commands.filter((c) => c.group === 'go' && c.primary).map((c) => commandRow(c, null, hints)) });
    const create = commands.filter((c) => c.group === 'create');
    if (create.length) groups.push({ id: 'create', label: 'Create', rows: create.map((c) => commandRow(c, null, hints)) });
    return groups;
  }

  const ranked: { group: Group; best: number; order: number }[] = [];
  (['go', 'create'] as const).forEach((g, order) => {
    const hits = commands
      .filter((c) => c.group === g)
      .map((c) => ({ c, hit: score(q, c.fields) }))
      .filter((x): x is { c: Command; hit: Hit } => x.hit !== null)
      .sort((a, b) => b.hit.score - a.hit.score)
      .slice(0, PER_GROUP);
    if (hits.length) ranked.push({ group: { id: g, label: g === 'go' ? 'Go to' : 'Create', rows: hits.map((x) => commandRow(x.c, x.hit, hints)) }, best: hits[0]!.hit.score, order });
  });
  SOURCE_ORDER.forEach((src, i) => {
    const list = sources.includes(src) ? snap.entries[src] : undefined;
    if (!list) return;
    const hits: { e: Entry; hit: Hit }[] = [];
    for (const e of list) {
      const hit = score(q, e.fields);
      if (hit) hits.push({ e, hit });
    }
    if (!hits.length) return;
    hits.sort((a, b) => b.hit.score - a.hit.score || (a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : 0) || a.e.title.localeCompare(b.e.title));
    ranked.push({ group: { id: src, label: SOURCES[src].label, rows: hits.slice(0, PER_GROUP).map((x) => entryRow(x.e, x.hit)) }, best: hits[0]!.hit.score, order: 2 + i });
  });
  // The group with the strongest match comes first, so Enter does the likely thing.
  return ranked.sort((a, b) => b.best - a.best || a.order - b.order).map((r) => r.group);
}

/* ----------------------------------------------------------------- files */

const FILE_ICON: Record<FileKind, LucideIcon> = {
  image: FileImage, pdf: FileText, word: FileText, excel: FileSpreadsheet, powerpoint: Presentation, csv: FileSpreadsheet, text: FileGeneric, email: Mail,
};

/** Files whose name holds what was typed (found on the server), each opening the page it hangs on. */
function filesGroup(companyId: string, files: FoundFile[], typed: string): Group | null {
  const q = typed.toLowerCase();
  const rows = files.flatMap((f): Row[] => {
    const href = fromHref(companyId, f.from);
    if (!href) return [];
    const at = f.name.toLowerCase().indexOf(q);
    return [{ key: `file:${f.id}`, icon: FILE_ICON[f.kind] ?? FileGeneric, title: f.name, titleRanges: at >= 0 ? [[at, at + q.length]] : undefined, detail: [{ text: fromText(f.from) }], href }];
  });
  return rows.length ? { id: 'files', label: 'Files', rows } : null;
}

/* ------------------------------------------------------------- the browser */

function isMac() {
  if (typeof navigator === 'undefined') return false;
  const p = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '';
  return /mac|iphone|ipad|ipod/i.test(p);
}

const NOT_TEXT = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit']);
function isTyping(t: EventTarget | null) {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  if (t instanceof HTMLInputElement) return !NOT_TEXT.has(t.type);
  return Boolean(t.closest('[role="textbox"], [role="combobox"], [contenteditable="true"], [contenteditable=""]'));
}

const otherDialogOpen = (mine: HTMLDialogElement | null) => Array.from(document.querySelectorAll('dialog[open]')).some((d) => d !== mine);

/* -------------------------------------------------------------- component */

/**
 * The command bar: ⌘K / Ctrl K, or "/" outside a text field. Jump to a page, create something,
 * or find a document or person by number, code, KRA PIN or name. Opens without animation.
 * Mount once inside the company Shell.
 */
export function CommandBar() {
  const { companyId, can, me, permissions } = useCompany();
  const router = useRouter();
  const uid = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const downOnBackdrop = useRef(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null); // null follows the top result
  const [recent, setRecent] = useState<RecentRef[]>([]);
  // Invoices older than the newest 500, found by asking the server for what was typed.
  const [older, setOlder] = useState<{ q: string; entries: Entry[] } | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [hints, setHints] = useState(true);
  const [mac, setMac] = useState(false);

  const storeKey = `${me.id}:${companyId}`;
  const subscribe = useCallback((cb: () => void) => {
    const s = storeFor(storeKey);
    s.listeners.add(cb);
    return () => void s.listeners.delete(cb);
  }, [storeKey]);
  const snap = useSyncExternalStore(subscribe, () => storeFor(storeKey).snap, () => EMPTY);

  // `can` is rebuilt on every Shell render; memoise on what it answers instead.
  // Every permission this person holds: when any changes, so do the commands and the searches.
  const permKey = [...permissions].sort().join(' ');
  const commands = useMemo(() => buildCommands(companyId, can), [companyId, permKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const sources = useMemo(() => searchSources(can), [permKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const show = useCallback(() => {
    if (dialog.current?.open) return;
    returnTo.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    setQuery('');
    setActiveKey(null);
    setRecent(readRecent(companyId, me.id));
    setHints(characterShortcutsOn());
    setOpen(true);
    load(storeKey, companyId, sources);
  }, [companyId, me.id, storeKey, sources]);

  const hide = useCallback(() => dialog.current?.close(), []);

  // showModal before the browser paints, so the bar appears on the same frame as the key press.
  useLayoutEffect(() => {
    const d = dialog.current;
    if (!open || !d) return;
    if (!d.open) d.showModal();
    input.current?.focus();
  }, [open]);

  // A different company or person: close, and start clean.
  useEffect(() => {
    hide();
    setQuery('');
    setOlder(null);
  }, [storeKey, hide]);

  // The session ended: close, and forget what was shown.
  useEffect(() => onSessionEnd(() => {
    hide();
    setQuery('');
    setRecent([]);
    setOlder(null);
  }), [hide]);

  // The invoices list holds only the newest 500. Past that, what is typed is also looked for on the
  // server, so an older invoice is still found (the newest 20 that match).
  const invoicesCut = snap.cut.includes('invoices') && sources.includes('invoices');
  const typed = query.trim();
  useEffect(() => {
    if (!open || !invoicesCut || typed.length < 2) {
      setOlder(null);
      setOlderBusy(false);
      return;
    }
    let live = true;
    setOlderBusy(true);
    const t = setTimeout(() => {
      api<unknown>(`/v1/companies/${companyId}/invoices?q=${encodeURIComponent(typed)}&limit=20`)
        .then((rows) => { if (live) setOlder({ q: typed, entries: shape('invoices', rows, companyId, todayIso()) }); })
        .catch(() => { if (live) setOlder(null); })
        .finally(() => { if (live) setOlderBusy(false); });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [open, invoicesCut, typed, companyId]);
  const searched = useMemo(
    () => (older && invoicesCut && older.q === typed ? { ...snap, entries: { ...snap.entries, invoices: mergeById(snap.entries.invoices ?? [], older.entries) } } : snap),
    [snap, older, invoicesCut, typed],
  );

  // Files are found by name on the server: only those this person can see, newest first.
  const [fileHits, setFileHits] = useState<{ q: string; files: FoundFile[] } | null>(null);
  useEffect(() => {
    if (!open || typed.length < 2) {
      setFileHits(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api<FoundFile[]>(`/v1/companies/${companyId}/attachments/search?q=${encodeURIComponent(typed)}`)
        .then((files) => { if (live) setFileHits({ q: typed, files }); })
        .catch(() => { if (live) setFileHits(null); });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [open, typed, companyId]);

  useEffect(() => setMac(isMac()), []);

  const groups = useMemo(() => {
    if (!open) return [];
    const list = search(query, commands, searched, sources, recent, hints);
    const files = fileHits && fileHits.q === typed ? filesGroup(companyId, fileHits.files, typed) : null;
    return files ? [...list, files] : list;
  }, [open, query, commands, searched, sources, recent, hints, fileHits, typed, companyId]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const found = rows.findIndex((r) => r.key === activeKey);
  const active = found >= 0 ? found : 0;
  // Read by key handlers, so ↓ then ↵ faster than a render still opens the row that was moved to.
  const activeNow = useRef(active);
  useLayoutEffect(() => {
    activeNow.current = active;
  }, [active]);
  const optionId = (i: number) => `${uid}-opt-${i}`;
  const listId = `${uid}-list`;
  const firstLoad = sources.some((s) => snap.loading.includes(s) && !snap.entries[s]);

  // Global keys: ⌘K / Ctrl K anywhere, "/" and two-key jumps when not typing.
  const sequences = useMemo(() => new Map(commands.filter((c) => c.keys).map((c) => [c.keys!.join(' ').toLowerCase(), c.href])), [commands]);
  useEffect(() => {
    const onMac = isMac();
    let lead: { key: string; at: number } | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      // Browser autofill sends key events with no key at all.
      const k = (e.key ?? '').toLowerCase();
      const mod = onMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (k === 'k' && mod && !e.altKey && !e.shiftKey) {
        if (otherDialogOpen(dialog.current)) return;
        e.preventDefault();
        if (dialog.current?.open) hide();
        else show();
        return;
      }
      // Off while the page holds something that leaving would lose (new recovery codes not yet saved).
      if (e.metaKey || e.ctrlKey || e.altKey || dialog.current?.open || isTyping(e.target) || otherDialogOpen(dialog.current) || !characterShortcutsOn() || pageHeld()) {
        lead = null;
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        lead = null;
        show();
        return;
      }
      if (lead && Date.now() - lead.at < SEQUENCE_MS) {
        const href = sequences.get(`${lead.key} ${k}`);
        lead = null;
        if (href) {
          e.preventDefault();
          router.push(href);
        }
        return;
      }
      lead = (k === 'g' || k === 'n') && !e.shiftKey && !e.repeat ? { key: k, at: Date.now() } : null;
    };
    const onOpen = () => show();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, [show, hide, router, sequences]);

  // Keep the highlighted row in view (and its group's name, when it is the first in a group).
  useLayoutEffect(() => {
    const box = listRef.current;
    const el = open ? document.getElementById(optionId(active)) : null;
    if (!box || !el) return;
    if (active === 0) return void (box.scrollTop = 0);
    const label = el.previousElementSibling?.classList.contains('cmdk-label') ? (el.previousElementSibling as HTMLElement) : el;
    const top = label.offsetTop - 6;
    const bottom = el.offsetTop + el.offsetHeight + 6;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
  }, [active, open, rows]); // eslint-disable-line react-hooks/exhaustive-deps

  function onClose() {
    setOpen(false);
    const el = returnTo.current;
    returnTo.current = null;
    if (el?.isConnected) el.focus({ preventScroll: true });
  }

  function run(row: Row, newTab: boolean) {
    if (row.recent) pushRecent(companyId, me.id, row.recent);
    if (newTab) {
      window.open(row.href, '_blank', 'noopener');
      return;
    }
    // Asked first when leaving would lose something (new recovery codes not yet saved).
    if (!confirmLeave()) return;
    hide();
    router.push(row.href);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    const n = rows.length;
    const at = activeNow.current;
    const go = (i: number) => {
      e.preventDefault();
      if (!n) return;
      activeNow.current = (i + n) % n;
      setActiveKey(rows[activeNow.current]!.key);
    };
    switch (e.key) {
      case 'ArrowDown': return go(at + 1);
      case 'ArrowUp': return go(at - 1);
      case 'Home': return e.shiftKey ? undefined : go(0);
      case 'End': return e.shiftKey ? undefined : go(n - 1);
      case 'Enter': {
        e.preventDefault();
        const row = rows[at];
        if (row) run(row, e.metaKey || e.ctrlKey);
        return;
      }
      case 'Escape':
        e.preventDefault();
        hide();
        return;
    }
  }

  // Said aloud too: a partial search is announced, not only shown in the footer.
  const failed = snap.failed.some((s) => sources.includes(s));
  const partly = failed ? '. Some documents didn’t load, so this may not be everything.' : '';
  const status = !query.trim()
    ? (failed ? 'Some documents didn’t load.' : '')
    : rows.length === 0
      ? (firstLoad || olderBusy ? 'Searching…' : `No results${partly || '.'}`)
      : `${rows.length === 1 ? '1 result' : `${rows.length} results`}${partly}`;
  let index = -1;

  return (
    <dialog
      ref={dialog}
      className="cmdk"
      aria-label="Command bar"
      onClose={onClose}
      onPointerDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) hide();
      }}
    >
      {open && (
        <div className="cmdk-panel">
          <div className="cmdk-field">
            <Search size={20} strokeWidth={1.6} aria-hidden />
            <input
              ref={input}
              className="cmdk-input"
              role="combobox"
              aria-expanded={rows.length > 0}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={rows.length ? optionId(active) : undefined}
              aria-label="Go to a page, or find a record"
              aria-describedby={`${uid}-help`}
              placeholder="Go to a page, or find a client, invoice, deal, project or task…"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="go"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveKey(null);
              }}
              onKeyDown={onKeyDown}
            />
          </div>

          <div ref={listRef} className="cmdk-list" id={listId} role="listbox" aria-label="Results">
            {groups.map((g) => (
              <div key={g.id} role="group" aria-labelledby={`${uid}-g-${g.id}`} className="cmdk-group">
                <div className="cmdk-label" id={`${uid}-g-${g.id}`} role="presentation">{g.label}</div>
                {g.rows.map((row) => {
                  const i = ++index;
                  const Icon = row.icon;
                  return (
                    <div
                      key={row.key}
                      id={optionId(i)}
                      role="option"
                      aria-selected={i === active}
                      className="cmdk-row"
                      onPointerMove={() => i !== active && setActiveKey(row.key)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => run(row, e.metaKey || e.ctrlKey)}
                      onAuxClick={(e) => e.button === 1 && run(row, true)}
                    >
                      <Icon className="cmdk-icon" size={18} strokeWidth={1.6} aria-hidden />
                      <span className="cmdk-text">
                        <span className="cmdk-title"><Marked text={row.title} ranges={row.titleRanges} /></span>
                        {row.detail.length > 0 && (
                          <span className="cmdk-detail">
                            {row.detail.map((s, si) => (
                              <span key={si} className={s.tone ? `cmdk-tone-${s.tone}` : undefined}>
                                {si > 0 && <span className="cmdk-sep" aria-hidden> · </span>}
                                {s.prefix}
                                <Marked text={s.text} ranges={row.detailHit?.slot === si ? row.detailHit.ranges : undefined} />
                              </span>
                            ))}
                          </span>
                        )}
                      </span>
                      {row.keys && (
                        <span className="cmdk-keys" aria-hidden>
                          <kbd>{row.keys[0]}</kbd>
                          <kbd>{row.keys[1]}</kbd>
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {rows.length === 0 && (
            <div className="cmdk-empty">
              {firstLoad || olderBusy ? (
                <p>Looking through your documents…</p>
              ) : (
                <>
                  <p>Nothing matches “{query.trim()}”.</p>
                  <p className="cmdk-empty-hint">Try a number such as 0014, a client code, a KRA PIN or the start of a name.</p>
                </>
              )}
            </div>
          )}

          <div className="cmdk-foot" aria-hidden>
            <span><kbd>↑</kbd><kbd>↓</kbd> to move</span>
            <span><kbd>↵</kbd> to open</span>
            <span><kbd>{mac ? '⌘' : 'Ctrl'}</kbd><kbd>↵</kbd> new tab</span>
            <span><kbd>esc</kbd> to close</span>
            <span className="cmdk-status">
              {firstLoad ? (rows.length ? 'Loading documents…' : '') : failed ? 'Some documents didn’t load' : hints ? 'Shortcuts: Settings › Keyboard' : ''}
            </span>
          </div>
          <p id={`${uid}-help`} className="sr-only">
            Use the up and down arrows to move through results, Enter to open one, and Escape to close.
            {hints ? ' One-key shortcuts can be turned off in Settings, Keyboard shortcuts.' : ''}
          </p>
          <div className="sr-only" role="status" aria-live="polite">{status}</div>
        </div>
      )}
    </dialog>
  );
}

/** Text with the matched letters emphasised. */
function Marked({ text, ranges }: { text: string; ranges?: Range[] }) {
  if (!ranges?.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  [...ranges].sort((a, b) => a[0] - b[0]).forEach(([s, e], i) => {
    if (s < at || e <= s) return;
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={i}>{text.slice(s, e)}</mark>);
    at = e;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}
