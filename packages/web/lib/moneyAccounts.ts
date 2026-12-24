// Settings › Money accounts: where the company holds its money (services/money-accounts.ts).

export type MoneyKind = 'bank' | 'mpesa' | 'paystack' | 'wise';
export interface MoneyAccount { id: string; kind: MoneyKind; name: string; ledgerAccount: string; lastFour: string | null; archived: boolean; standard: boolean }
export interface MoneyAccounts { items: MoneyAccount[]; canEdit: boolean }

/** Bank and M-Pesa can have several; Paystack (cards) and Wise are one each. */
export const ADDABLE: readonly MoneyKind[] = ['bank', 'mpesa'];
export const KIND: Record<MoneyKind, { label: string; example: string; digits: string }> = {
  bank: { label: 'Bank account', example: 'Equity current', digits: 'account number' },
  mpesa: { label: 'M-Pesa till or paybill', example: 'Front desk till', digits: 'till or paybill number' },
  paystack: { label: 'Card payments, through Paystack', example: 'Paystack', digits: 'account number' },
  wise: { label: 'Wise account', example: 'Wise', digits: 'account number' },
};

/** What Axyon uses a standard account for by itself; for an added one, how money gets there. */
export function usedFor(a: Pick<MoneyAccount, 'kind' | 'standard'>): string {
  if (!a.standard) return 'Has its own line in the reports. Move money in and out of it with a journal.';
  if (a.kind === 'bank') return 'Bank transfers from clients, and bills and salaries paid by bank.';
  if (a.kind === 'mpesa') return 'M-Pesa from clients, and bills and salaries paid by M-Pesa.';
  return a.kind === 'paystack' ? 'Card payments wait here until Paystack pays them out.' : 'Money from clients that arrives through Wise.';
}
