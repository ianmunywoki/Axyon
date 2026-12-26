import { chargesVat, type VatCode } from '@axyon/ledger';

export const STATUS: Record<string, { label: string; tone: 'neutral' | 'success' | 'warning' | 'critical' | 'axis' }> = {
  issued: { label: 'Unpaid', tone: 'neutral' },
  part_paid: { label: 'Part paid', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  void: { label: 'Void', tone: 'critical' },
  credited: { label: 'Credited', tone: 'neutral' },
};

export const QUOTE_STATUS: Record<string, { label: string; tone: 'neutral' | 'success' | 'warning' | 'critical' | 'axis' }> = {
  open: { label: 'Open', tone: 'neutral' },
  accepted: { label: 'Accepted', tone: 'success' },
  declined: { label: 'Declined', tone: 'critical' },
  expired: { label: 'Expired', tone: 'warning' },
  converted: { label: 'Invoiced', tone: 'axis' },
};

// Status columns sort by what needs attention first, not A to Z.
const INVOICE_RANK: Record<string, number> = { part_paid: 0, issued: 1, paid: 2, credited: 3, void: 4 };
export const invoiceStatusRank = (status: string, overdue: boolean) => (overdue ? 0 : 10) + (INVOICE_RANK[status] ?? 9);
export const QUOTE_RANK: Record<string, number> = { open: 0, accepted: 1, converted: 2, declined: 3, expired: 4 };
export const billStatusRank = (b: { status: string; overdue: boolean }) => (b.status === 'paid' ? 2 : b.overdue ? 0 : 1);

export const CHANNELS = { mpesa: 'M-Pesa', bank: 'Bank transfer', wise: 'Wise', paystack: 'Paystack', credit: 'Client’s credit' } as const;
/** Short names, for the sheet's choices and tight columns. */
export const CHANNEL_SHORT = { mpesa: 'M-Pesa', bank: 'Bank', wise: 'Wise', paystack: 'Paystack' } as const;
/** What each way of paying calls its reference. */
export const REFERENCE_LABEL = { mpesa: 'M-Pesa code', bank: 'Bank reference', wise: 'Wise reference', paystack: 'Paystack reference' } as const;

export const VAT_OPTIONS = [
  { value: 'standard', label: 'Standard 16%' },
  { value: 'reduced', label: 'Reduced 8%' },
  { value: 'zero', label: 'Zero-rated' },
  { value: 'exempt', label: 'Exempt' },
] as const;

/**
 * The VAT choices for what a company sells. One that isn't registered is offered none that adds VAT, and its
 * lines without VAT are called just that: what the law calls them is for its accountant. `keep` is a code
 * something already has, so that a form never changes it without a word.
 */
export function vatOptions(registered: boolean, keep?: VatCode): { value: VatCode; label: string }[] {
  if (registered) return [...VAT_OPTIONS];
  return VAT_OPTIONS.filter((o) => !chargesVat(o.value) || o.value === keep).map((o) => (o.value === 'exempt' ? { ...o, label: 'No VAT' } : o));
}

export const REVENUE_ACCOUNTS = [
  { value: '4000', label: 'Managed services and retainers' },
  { value: '4010', label: 'Projects and milestones' },
  { value: '4020', label: 'Time and materials' },
  { value: '4030', label: 'Licences and hardware resale' },
  { value: '4040', label: 'Training' },
] as const;

export const DIVISIONS = ['Digital', 'Technology', 'Automation & AI', 'Cybersecurity', 'Managed Services'] as const;

export const MATCH: Record<string, string> = {
  full: 'Paid in full.',
  full_less_wht: 'Paid in full, less 5% withholding tax. Collect the client’s withholding tax certificate.',
  full_less_wht_and_whvat: 'Paid in full, less 5% withholding tax and 2% withholding VAT. Collect both certificates.',
  full_less_whvat: 'Paid in full, less 2% withholding VAT. Collect the client’s certificate.',
  partial: 'Part payment recorded.',
};

export const TERMS = [
  { value: 0, label: 'Due on receipt' },
  { value: 7, label: '7 days' },
  { value: 14, label: '14 days' },
  { value: 30, label: '30 days' },
  { value: 45, label: '45 days' },
  { value: 60, label: '60 days' },
  { value: 90, label: '90 days' },
] as const;

export const termsLabel = (days: number) => TERMS.find((t) => t.value === days)?.label ?? `${days} days`;

/** Kenya first; the rest are the countries Kenyan service firms most often bill. Any ISO code is accepted. */
export const COUNTRIES = [
  ['KE', 'Kenya'], ['UG', 'Uganda'], ['TZ', 'Tanzania'], ['RW', 'Rwanda'], ['ET', 'Ethiopia'], ['SS', 'South Sudan'],
  ['NG', 'Nigeria'], ['ZA', 'South Africa'], ['GB', 'United Kingdom'], ['US', 'United States'], ['AE', 'United Arab Emirates'],
  ['DE', 'Germany'], ['NL', 'Netherlands'], ['FR', 'France'], ['IN', 'India'], ['CN', 'China'],
] as const;

export const countryName = (code: string) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;

export const WHT_CATEGORIES = [
  { value: 'none', label: 'No withholding', hint: 'Goods, rent and most suppliers' },
  { value: 'professional', label: 'Professional or consultancy fees', hint: '5% for Kenyan residents' },
  { value: 'management', label: 'Management fees', hint: '2% for Kenyan residents (draft, check)' },
  { value: 'training', label: 'Training fees', hint: 'Withheld at the training rate' },
] as const;
export const whtLabel = (v: string) => WHT_CATEGORIES.find((w) => w.value === v)?.label ?? v;
