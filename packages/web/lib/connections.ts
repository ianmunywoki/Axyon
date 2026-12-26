// What the API sends about records joined across modules (services/connections.ts). A part is left
// out, not sent empty, when the person's role may not see it: "undefined" means "not yours to see",
// an empty list means "nothing yet".

export interface LinkedInvoice { id: string; number: string; issueDate: string; dueDate: string; status: string; gross: number; outstanding: number; overdue: boolean }
export interface LinkedPayment { id: string; number: string | null; date: string; channel: string; amount: number; /** None for money kept as the client's credit. */ invoiceId: string | null; invoiceNumber: string | null; /** Their credit used on the invoice: shown, and in no total. */ fromCredit?: boolean }
export interface LinkedDeal { id: string; title: string; value: number; stage: string; probability: number; expectedClose: string | null; closedAt: string | null }

export interface ClientConnections {
  deals?: { open: { count: number; value: number; items: LinkedDeal[] }; won: { count: number; value: number; items: LinkedDeal[] } };
  activity?: {
    count: number;
    open: number;
    items: { id: string; kind: string; subject: string; dueDate: string | null; done: boolean; doneAt: string | null; owner: string; dealId: string | null; leadId: string | null; on: string | null; late: boolean }[];
  };
  projects?: { count: number; open: number; items: { id: string; code: string; name: string; status: string; endDate: string | null }[] };
  quotes?: { count: number; open: number; items: { id: string; number: string; issueDate: string; expiryDate: string; status: string; gross: number }[] };
  invoices?: { count: number; owed: number; overdue: number; items: LinkedInvoice[] };
  recurring?: { count: number; active: number; items: { id: string; frequency: string; status: string; nextDate: string | null; made: number }[] };
  payments?: { count: number; total: number; items: LinkedPayment[] };
}

export interface ProjectConnections {
  client: { id: string; name: string | null; code: string | null } | null;
  time: { hours: number; notBillable: number; unbilled: number; onDraft: number; invoiced: number };
  deal?: { id: string; title: string; value: number; stage: string; outcome: 'open' | 'won' | 'lost'; closedAt: string | null };
  invoices?: { count: number; invoiced: number; owed: number; items: (LinkedInvoice & { source: 'time' | 'quote' })[] };
  payments?: { count: number; total: number; items: LinkedPayment[] };
}

export interface EmployeeConnections {
  linked: boolean;
  account?: { userId: string; name: string; email: string; role: string; active: boolean };
  tasks?: { count: number; late: number; items: { id: string; title: string; dueDate: string | null; priority: string; status: string; projectId: string | null; projectCode: string | null; late: boolean }[] };
  time?: { userId: string; month: string; hours: number; billable: number; byProject: { projectId: string; code: string; name: string; hours: number; billable: number }[] };
  claims?: { count: number; open: number; items: { id: string; number: string; title: string; total: number; status: string; date: string }[] };
}

/** A list page's address, filtered to one client (lib/clientFilter.ts reads ?client=). */
export const forClient = (path: string, clientId: string) => `${path}?client=${encodeURIComponent(clientId)}`;
