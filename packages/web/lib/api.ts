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

export interface InvoiceSummary {
  id: string;
  number: string;
  client: string;
  issueDate: string;
  dueDate: string;
  status: 'issued' | 'part_paid' | 'paid' | 'void';
  gross: number;
}

export interface InvoiceLine {
  description: string;
  net: number;
  vat: 'standard' | 'reduced' | 'zero' | 'exempt';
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

export interface InvoiceDetail extends Omit<InvoiceSummary, 'gross'> {
  lines: InvoiceLine[];
  net: number;
  vat: number;
  gross: number;
  outstanding: number;
  journalEntryId: string;
  receipts?: Receipt[];
}

export interface TrialBalance {
  asOf: string;
  lines: { code: string; name: string; type: string; debit: number; credit: number }[];
  totalDebit: number;
  totalCredit: number;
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
