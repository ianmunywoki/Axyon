import { LedgerError } from './errors.js';
import { MAX_FOREIGN } from './fx.js';
import { assertMinor, sum, type Minor } from './money.js';
import type { Account, DimensionKey, Dimensions, EntryInput, ForeignAmount, PostedEntry, PostedLine } from './types.js';

export interface LedgerOptions {
  companyId: string;
  accounts: readonly Account[];
  /**
   * Manual journals with a total at or above this amount need a second person to approve them.
   * Postings generated from approved documents (invoices, bills, payroll) are approved at document level.
   */
  approvalThreshold?: Minor;
  now?: () => string;
  newId?: () => string;
}

export interface BalanceQuery {
  from?: string;
  to?: string;
  dimensions?: Partial<Dimensions>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string, label = 'date'): void {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new LedgerError('INVALID_DATE', `${label} must be an ISO date (YYYY-MM-DD), got "${value}"`);
  }
}

/** A foreign account's line says how much of that currency it moves; a KES account's never does. Asked only of accounts given a currency. */
function assertForeign(account: Account, fx: ForeignAmount | undefined, line: number): void {
  if (fx) assertMinor(fx.amount, `line ${line} foreign amount`);
  if (fx && (fx.amount < 0 || fx.amount > MAX_FOREIGN)) throw new LedgerError('INVALID_AMOUNT', `Line ${line}: that foreign amount can't be used`);
  if (account.currency === undefined) return;
  if (account.currency === 'KES' ? fx !== undefined : fx?.currency !== account.currency) {
    throw new LedgerError('FOREIGN_AMOUNT', account.currency === 'KES'
      ? `Line ${line}: ${account.code} ${account.name} holds shillings only`
      : `Line ${line}: ${account.code} ${account.name} holds ${account.currency}, so the line needs its ${account.currency} amount`);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * The double-entry ledger for one company.
 *
 * Rules it enforces on every posting:
 * - at least two lines, each a positive debit or a positive credit, never both;
 * - every account exists and is active;
 * - total debits equal total credits;
 * - the date is after the locked period;
 * - large manual journals are approved by someone other than the preparer.
 *
 * Posted entries are frozen and never edited or deleted. Mistakes are corrected with reverse().
 */
export class Ledger {
  readonly companyId: string;
  private readonly accounts = new Map<string, Account>();
  private readonly entries: PostedEntry[] = [];
  private readonly byId = new Map<string, PostedEntry>();
  private readonly reversedBy = new Map<string, string>();
  private lockedThrough: string | undefined;
  private readonly approvalThreshold: Minor;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: LedgerOptions) {
    this.companyId = options.companyId;
    for (const account of options.accounts) {
      if (this.accounts.has(account.code)) {
        throw new LedgerError('INVALID_LINE', `Duplicate account code ${account.code}`);
      }
      this.accounts.set(account.code, account);
    }
    this.approvalThreshold = options.approvalThreshold ?? Number.MAX_SAFE_INTEGER;
    this.now = options.now ?? (() => new Date().toISOString());
    let counter = 0;
    this.newId = options.newId ?? (() => `je_${this.companyId}_${++counter}`);
  }

  account(code: string): Account {
    const account = this.accounts.get(code);
    if (!account) throw new LedgerError('UNKNOWN_ACCOUNT', `Account ${code} does not exist`);
    return account;
  }

  get chart(): readonly Account[] {
    return [...this.accounts.values()].sort((a, b) => a.code.localeCompare(b.code));
  }

  get journal(): readonly PostedEntry[] {
    return this.entries;
  }

  entry(id: string): PostedEntry {
    const found = this.byId.get(id);
    if (!found) throw new LedgerError('NOT_FOUND', `Entry ${id} not found`);
    return found;
  }

  isReversed(id: string): boolean {
    return this.reversedBy.has(id);
  }

  get periodLockedThrough(): string | undefined {
    return this.lockedThrough;
  }

  /** Lock all dates up to and including `date`. Locks only move forward. */
  lockThrough(date: string): void {
    assertDate(date);
    if (this.lockedThrough && date < this.lockedThrough) {
      throw new LedgerError('PERIOD_LOCKED', `Periods are already locked through ${this.lockedThrough}`);
    }
    this.lockedThrough = date;
  }

  /**
   * Validate an entry against every ledger rule without recording it. A database-backed ledger
   * calls this, then writes the returned lines in the same transaction.
   */
  check(input: EntryInput): { lines: PostedLine[]; source: PostedEntry['source'] } {
    const lines = this.validate(input);
    const source = input.source ?? { type: 'journal' as const, id: this.newId() };

    if (source.type === 'journal') {
      const total = sum(lines.map((l) => l.debit));
      if (total >= this.approvalThreshold && !input.approvedBy) {
        throw new LedgerError(
          'APPROVAL_REQUIRED',
          `Manual journals of ${total} minor units or more need a second person to approve them`,
        );
      }
    }
    if (input.approvedBy && input.approvedBy === input.preparedBy) {
      throw new LedgerError('SELF_APPROVAL', 'Nobody can approve their own journal');
    }
    return { lines, source };
  }

  /** `loaded`: only for a ledger rebuilt from the database, where a reversal is already linked to its original. */
  post(input: EntryInput, loaded: { reversalOf?: string } = {}): PostedEntry {
    const { lines, source } = this.check(input);
    return this.append({
      date: input.date,
      memo: input.memo,
      lines,
      source,
      preparedBy: input.preparedBy,
      ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
      ...(loaded.reversalOf ? { reversalOf: loaded.reversalOf } : {}),
    });
  }

  /** Correct a posted entry by posting its mirror image. Both stay in the journal. */
  reverse(entryId: string, options: { date: string; by: string; reason: string; approvedBy?: string }): PostedEntry {
    const original = this.entry(entryId);
    if (original.reversalOf) {
      throw new LedgerError('CANNOT_REVERSE_REVERSAL', 'A reversal cannot itself be reversed; post a new entry instead');
    }
    if (this.reversedBy.has(entryId)) {
      throw new LedgerError('ALREADY_REVERSED', `Entry ${entryId} was already reversed`);
    }
    const input: EntryInput = {
      date: options.date,
      memo: `Reversal of ${original.id}: ${options.reason}`,
      preparedBy: options.by,
      ...(options.approvedBy ? { approvedBy: options.approvedBy } : {}),
      lines: original.lines.map((l) => ({
        account: l.account,
        debit: l.credit,
        credit: l.debit,
        dimensions: l.dimensions,
        ...(l.fx ? { fx: l.fx } : {}),
      })),
    };
    const lines = this.validate(input);
    if (options.approvedBy && options.approvedBy === options.by) {
      throw new LedgerError('SELF_APPROVAL', 'Nobody can approve their own reversal');
    }
    const posted = this.append({
      date: input.date,
      memo: input.memo,
      lines,
      source: { type: 'reversal', id: this.newId(), documentId: original.source.documentId ?? original.source.id },
      preparedBy: options.by,
      ...(options.approvedBy ? { approvedBy: options.approvedBy } : {}),
      reversalOf: original.id,
    });
    this.reversedBy.set(original.id, posted.id);
    return posted;
  }

  /** Debits minus credits for an account, optionally within dates and dimension filters. */
  balance(code: string, query: BalanceQuery = {}): Minor {
    this.account(code);
    let total = 0;
    for (const entry of this.entries) {
      if (query.from && entry.date < query.from) continue;
      if (query.to && entry.date > query.to) continue;
      for (const line of entry.lines) {
        if (line.account !== code) continue;
        if (!matchesDimensions(line.dimensions, query.dimensions)) continue;
        total += line.debit - line.credit;
      }
    }
    return total;
  }

  private validate(input: EntryInput): PostedLine[] {
    assertDate(input.date);
    if (this.lockedThrough && input.date <= this.lockedThrough) {
      throw new LedgerError(
        'PERIOD_LOCKED',
        `The books are locked through ${this.lockedThrough}; post to a later date or reverse in an open period`,
      );
    }
    if (!input.preparedBy) throw new LedgerError('INVALID_LINE', 'Every entry needs the person who prepared it');
    if (!input.lines || input.lines.length < 2) {
      throw new LedgerError('TOO_FEW_LINES', 'An entry needs at least two lines');
    }

    const lines: PostedLine[] = input.lines.map((line, i) => {
      const account = this.account(line.account);
      if (account.active === false) {
        throw new LedgerError('INACTIVE_ACCOUNT', `Account ${account.code} is inactive`);
      }
      const debit = line.debit ?? 0;
      const credit = line.credit ?? 0;
      assertMinor(debit, `line ${i + 1} debit`);
      assertMinor(credit, `line ${i + 1} credit`);
      if (debit < 0 || credit < 0) {
        throw new LedgerError('INVALID_LINE', `Line ${i + 1}: amounts cannot be negative`);
      }
      if ((debit > 0) === (credit > 0)) {
        throw new LedgerError('INVALID_LINE', `Line ${i + 1}: enter either a debit or a credit`);
      }
      assertForeign(account, line.fx, i + 1);
      return { account: account.code, debit, credit, dimensions: { ...(line.dimensions ?? {}) }, ...(line.memo ? { memo: line.memo } : {}), ...(line.fx ? { fx: { ...line.fx } } : {}) };
    });

    const debits = sum(lines.map((l) => l.debit));
    const credits = sum(lines.map((l) => l.credit));
    if (debits !== credits) {
      throw new LedgerError('UNBALANCED', `Debits (${debits}) and credits (${credits}) must be equal`);
    }
    return lines;
  }

  private append(fields: Omit<PostedEntry, 'id' | 'seq' | 'postedAt'>): PostedEntry {
    const posted: PostedEntry = deepFreeze({
      id: this.newId(),
      seq: this.entries.length + 1,
      postedAt: this.now(),
      ...fields,
    });
    this.entries.push(posted);
    this.byId.set(posted.id, posted);
    return posted;
  }
}

export function matchesDimensions(line: Dimensions, filter?: Partial<Dimensions>): boolean {
  if (!filter) return true;
  for (const [key, value] of Object.entries(filter) as [DimensionKey, string | undefined][]) {
    if (value !== undefined && line[key] !== value) return false;
  }
  return true;
}
