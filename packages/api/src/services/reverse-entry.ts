import type { EntryInput } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ledgerFor, mirrorLines, postEntry } from './books.js';
import type { Actor } from './permissions.js';

/**
 * Post the mirror image of an entry: every debit a credit and the other way round, with the same
 * dimensions and the same foreign amount (mirrorLines), recorded as its reversal (the ledger reverses an entry once). `date` is the entry's own
 * day unless the caller has a rule that says otherwise. Answers the reversing entry's id.
 */
export async function reverseEntry(sql: Sql, deps: Deps, actor: Actor, ledger: Awaited<ReturnType<typeof ledgerFor>>, o: { entryId: string; date: string; memo: string; sourceId: string; documentId?: string }): Promise<string> {
  const entry: EntryInput = { date: o.date, memo: o.memo.slice(0, 500), lines: await mirrorLines(sql, o.entryId), source: { type: 'reversal', id: o.sourceId, ...(o.documentId ? { documentId: o.documentId } : {}) }, preparedBy: actor.userId };
  return postEntry(sql, deps, ledger, actor, entry, { reversalOf: o.entryId });
}
