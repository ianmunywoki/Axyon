/** The browser's client for the Axyon API. Same origin, cookie session, JSON only. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Axyon could not be reached. Check your connection and try again.');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new ApiError(res.status, err.code ?? 'ERROR', err.message ?? 'Something went wrong. Try again.');
  }
  return data as T;
}

/** Where to send someone whose session is missing or half-finished. */
export function signInRedirect(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 401) return null;
  return err.code === 'MFA_REQUIRED' ? '/sign-in/verify' : '/sign-in';
}

export interface Me {
  id: string;
  email: string;
  name: string;
  companies: { id: string; legalName: string }[];
}

export type VatCode = 'standard' | 'reduced' | 'zero' | 'exempt';

export interface InvoiceSummary {
  id: string;
  number: string;
  client: string;
  clientId: string | null;
  clientCode: string | null;
  issueDate: string;
  dueDate: string;
  status: 'issued' | 'part_paid' | 'paid' | 'void';
  gross: number;
  outstanding: number;
  daysOverdue: number;
}

export interface InvoiceLine {
  description: string;
  quantity?: number;
  rate?: number;
  net: number;
  vat: VatCode;
  revenueAccount: string;
  dimensions?: Record<string, string>;
}

export interface Receipt {
  id: string;
  date: string;
  channel: 'bank' | 'mpesa' | 'paystack';
  reference: string | null;
  amount: number;
  withheldIncomeTax: number;
  withheldVat: number;
  match: string;
}

export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LetterheadRef {
  id: string;
  version: number;
  margins: { first: Margins; next: Margins };
  hasNext: boolean;
}

export interface ClientOnInvoice {
  id: string;
  code: string;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  address: string | null;
  contactName: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
}

export interface InvoiceDetail {
  id: string;
  number: string;
  client: string;
  clientDetails: ClientOnInvoice | null;
  /** The company's details as printed when issued. */
  issuer: (Partial<CompanyDetails> & { documentFooter?: string | null }) | null;
  issueDate: string;
  dueDate: string;
  termsDays: number | null;
  poNumber: string | null;
  notes: string | null;
  status: 'issued' | 'part_paid' | 'paid' | 'void';
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  outstanding: number;
  expected: { incomeTax: number; vat: number; receive: number } | null;
  letterhead: LetterheadRef | null;
  journalEntryId: string;
  receipts?: Receipt[];
}

export interface Client {
  id: string;
  code: string;
  joinedYear: number;
  name: string;
  country: string;
  kraPin: string | null;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  contactName: string | null;
  paymentTermsDays: number;
  defaultDivision: string | null;
  withholdsIncomeTax: boolean;
  withholdsVat: boolean;
  notes: string | null;
  archived: boolean;
  createdAt: string;
}

export interface ClientSummary extends Client {
  owed: number;
  overdue: number;
  invoiceCount: number;
  lastInvoiceDate: string | null;
}

export interface ClientDetail {
  client: Client;
  invoices: { id: string; number: string; issueDate: string; dueDate: string; status: string; gross: number; outstanding: number; overdue: boolean }[];
  payments?: { id: string; invoiceId: string; invoiceNumber: string; date: string; channel: string; reference: string | null; amount: number; withheldIncomeTax: number; withheldVat: number }[];
  totals: { invoiced: number; received?: number; withheld?: number; owed: number; overdue: number };
}

export interface CatalogueItem {
  id: string;
  name: string;
  description: string | null;
  unit: string | null;
  unitPrice: number;
  vat: VatCode;
  revenueAccount: string;
  division: string | null;
  active: boolean;
}

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  contra: boolean;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  adjustments: number;
  unadjusted: number;
  compare: number | null;
  review: { by: string; at: string; note: string | null; stale: boolean } | null;
}

export interface ReportNote {
  tone: 'warning' | 'critical' | 'info';
  account?: string;
  text: string;
  invoices?: { id: string; number: string }[];
}

export interface TrialBalance {
  from: string;
  to: string;
  compare: { from: string; to: string } | null;
  lines: TrialBalanceRow[];
  totals: {
    closingDebit: number; closingCredit: number; openingDebit: number; openingCredit: number; periodDebit: number; periodCredit: number;
    unadjustedDebit: number; unadjustedCredit: number; adjustmentsDebit: number; adjustmentsCredit: number; compareDebit: number | null; compareCredit: number | null;
  };
  balanced: boolean;
  notes: ReportNote[];
  lockedThrough: string | null;
  reviewedCount: number;
  canReview: boolean;
  canLock: boolean;
}

export interface AccountTransactions {
  account: { code: string; name: string; type: string };
  from: string;
  to: string;
  opening: number;
  closing: number;
  transactions: {
    entryId: string; seq: number; date: string; memo: string; entryMemo: string; source: string; adjusting: boolean;
    invoice: { id: string; number: string } | null; client: { code: string; name: string } | null; division: string | null;
    debit: number; credit: number; balance: number;
  }[];
  truncated: boolean;
}

export interface JournalRequest {
  id: string;
  date: string;
  memo: string;
  lines: { account: string; name: string; debit?: number; credit?: number; dimensions?: { division?: string } }[];
  total: number;
  reason: 'control_account' | 'over_limit';
  status: 'pending' | 'approved' | 'rejected';
  preparedBy: string;
  preparedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  canDecide: boolean;
}

export interface ProfitAndLoss {
  from: string;
  to: string;
  basis: 'accrual' | 'cash';
  division: string | null;
  compare: { from: string; to: string } | null;
  sections: { key: string; label: string; accounts: { code: string; name: string; amount: number; compare: number | null }[]; total: number; compareTotal: number | null }[];
  totals: { revenue: number; grossProfit: number; operatingProfit: number; profitBeforeTax: number; profitAfterTax: number };
  compareTotals: ProfitAndLoss['totals'] | null;
  byDivision: { key: string; revenue: number; directCost: number; margin: number }[];
}

export interface AgedReceivables {
  asOf: string;
  clients: { clientId: string | null; code: string | null; name: string; total: number; buckets: Record<AgeBucket, number>; invoices: { id: string; number: string; dueDate: string; outstanding: number; bucket: AgeBucket }[] }[];
  totals: Record<AgeBucket, number>;
  total: number;
}
export type AgeBucket = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90plus';

export interface LetterheadInfo {
  id: string;
  version: number;
  sourceName: string | null;
  margins: { first: Margins; next: Margins };
  hasNext: boolean;
  createdAt: string;
  createdBy: string;
}

export interface BrandControl {
  owner: { id?: string; name: string } | null;
  brandManager: { id?: string; name: string } | null;
  canBrand: boolean;
  isOwner: boolean;
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface Look {
  primaryColor: string;
  secondaryColor: string;
  inkColor: string;
  neutralColor: string;
  actionSource: 'primary' | 'secondary' | 'ink';
  actionColor: string;
  warmth: number;
  pattern: 'none' | 'dots';
  documentFooter: string | null;
  documentStyle: 'axyon' | 'letterhead';
  hasLogo: boolean;
  logoVersion: string | null;
}

export interface CompanyDetails {
  legalName: string;
  tradingName: string | null;
  kraPin: string | null;
  vatRegistered: boolean;
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  paymentInstructions: string | null;
  reportingFramework: string;
  baseCurrency: string;
}

export interface OpenInvoice {
  id: string;
  number: string;
  client: string;
  dueDate: string;
  outstanding: number;
  daysToDue: number;
  status: string;
}

export interface Attention {
  kind: 'overdue' | 'due_soon' | 'wht_certificates' | 'vat_return';
  tone: 'critical' | 'warning';
  count?: number;
  amount: number;
  dueDate?: string;
  days?: number;
  month?: string;
  invoices?: { id: string; number: string; client: string; days: number; outstanding: number }[];
}

export interface HomeData {
  today: string;
  company: string;
  canEditSettings: boolean;
  receivables: { total: number; overdue: number; next14: number; later: number; count: number; invoices: OpenInvoice[] } | null;
  attention: Attention[];
  cash: { today: number; forecast: { date: string; balance: number }[]; basis: string } | null;
  flow: { month: string; quotesWon: number | null; invoiced: number; paid: number; owed: number; overdue: number } | null;
  divisions: { month: string; total: number; rows: { name: string; amount: number; lastMonth: number }[] } | null;
  calendar: { date: string; days: number; title: string; kind: string }[];
  recent: ({ type: string; at: string; subjectId: string } & Record<string, unknown>)[];
  setup: { logo: boolean; kraPin: boolean; firstInvoice: boolean; firstPayment: boolean; team: boolean };
}

export interface SessionInfo {
  id: string;
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
  ip: string | null;
  device: string;
}
