export type LedgerErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_DATE'
  | 'UNKNOWN_ACCOUNT'
  | 'INACTIVE_ACCOUNT'
  | 'TOO_FEW_LINES'
  | 'INVALID_LINE'
  | 'UNBALANCED'
  | 'PERIOD_LOCKED'
  | 'APPROVAL_REQUIRED'
  | 'SELF_APPROVAL'
  | 'NOT_FOUND'
  | 'ALREADY_REVERSED'
  | 'CANNOT_REVERSE_REVERSAL'
  | 'NO_RULE_PACK'
  | 'SETTLEMENT_MISMATCH'
  | 'INVALID_DOCUMENT'
  | 'INVALID_VAT'
  | 'VAT_NEEDS_ETIMS'
  | 'INVALID_SOURCE'
  | 'NOTHING_TO_BOOK'
  // Foreign money (fx.ts)
  | 'FOREIGN_AMOUNT'
  // Fixed assets
  | 'INVALID_LIFE'
  | 'INVALID_RATE'
  | 'UNKNOWN_CLASS';

/** Every rejection carries a stable code so the UI and API can explain it plainly. */
export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}
