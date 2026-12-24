import type { EntryInput, LineInput } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ledgerFor, postEntry } from './books.js';
import type { Actor } from './permissions.js';

/**
 * Post the mirror image of an entry: every debit a credit and the other way round, with the same
 * dimensions, recorded as its reversal (the ledger reverses an entry once). `date` is the entry's own
 * day unless the caller has a rule that says otherwise. Answers the reversing entry's id.
 */
export async function reverseEntry(sql: Sql, deps: Deps, actor: Actor, ledger: Awaited<ReturnType<typeof ledgerFor>>, o: { entryId: string; date: string; memo: string; sourceId: string; documentId?: string }): Promise<string> {
  const { rows } = await sql.query<{ account_code: string; debit_minor: string; credit_minor: string; division: string | null; client: string | null; project: string | null; service: string | null; person: string | null; cost_centre: string | null }>(
    `select account_code, debit_minor::text as debit_minor, credit_minor::text as credit_minor, division, client, project, service, person, cost_centre
       from journal_lines where entry_id = $1::uuid order by line_no`, [o.entryId]);
  const lines: LineInput[] = rows.map((l) => ({
    account: l.account_code,
    ...(Number(l.debit_minor) > 0 ? { credit: Number(l.debit_minor) } : { debit: Number(l.credit_minor) }),
    dimensions: {
      ...(l.division ? { division: l.division } : {}),
      ...(l.client ? { client: l.client } : {}),
      ...(l.project ? { project: l.project } : {}),
      ...(l.service ? { service: l.service } : {}),
      ...(l.person ? { person: l.person } : {}),
      ...(l.cost_centre ? { costCentre: l.cost_centre } : {}),
    },
  }));
  const entry: EntryInput = { date: o.date, memo: o.memo.slice(0, 500), lines, source: { type: 'reversal', id: o.sourceId, ...(o.documentId ? { documentId: o.documentId } : {}) }, preparedBy: actor.userId };
  return postEntry(sql, deps, ledger, actor, entry, { reversalOf: o.entryId });
}
