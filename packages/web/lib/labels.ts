export const STATUS: Record<string, { label: string; tone: 'neutral' | 'success' | 'warning' | 'critical' }> = {
  issued: { label: 'Unpaid', tone: 'neutral' },
  part_paid: { label: 'Part paid', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  void: { label: 'Void', tone: 'critical' },
};

export const CHANNELS = { mpesa: 'M-Pesa', bank: 'Bank transfer', paystack: 'Paystack' } as const;

export const VAT_OPTIONS = [
  { value: 'standard', label: 'Standard 16%' },
  { value: 'reduced', label: 'Reduced 8%' },
  { value: 'zero', label: 'Zero-rated' },
  { value: 'exempt', label: 'Exempt' },
] as const;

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
