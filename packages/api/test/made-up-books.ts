import { randomUUID } from 'node:crypto';
import { History, random } from '../../ledger/test/histories.js';

type Q = (sql: string, params?: unknown[]) => Promise<unknown>;
/**
 * A made-up history (packages/ledger/test/histories.ts), put in a company's books in place of what is there,
 * past every guard: `q` must keep to one connection. Clients and divisions as the lines have them.
 */
export async function putHistory(q: Q, companyId: string, userId: string, seed: number): Promise<number> {
  const r = random(seed);
  const h = new History(r);
  for (let i = r.int(5, 70); i > 0; i--) h.step();
  await q(`set session_replication_role = replica`);
  await q(`delete from journal_lines where company_id = $1`, [companyId]);
  await q(`delete from journal_entries where company_id = $1`, [companyId]);
  await q(`insert into accounts (company_id, code, name, type, statement_line) values ($1, '1011', 'Second bank', 'asset', 'Cash and cash equivalents') on conflict do nothing`, [companyId]);
  await q(`insert into money_accounts (company_id, kind, name, ledger_account) values ($1, 'bank', 'Second bank', '1011') on conflict do nothing`, [companyId]);
  const ids = new Map(h.l.journal.map((e) => [e.id, randomUUID()]));
  await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, reversal_of)
           select x.id, $1, x.seq, x.day, x.memo, x.type, x.source, x.document, $2, x.of from jsonb_to_recordset($3::jsonb) as x(id uuid, seq int, day date, memo text, type text, source text, document text, of uuid)`,
  [companyId, userId, JSON.stringify(h.l.journal.map((e) => ({ id: ids.get(e.id), seq: e.seq, day: e.date, memo: e.memo, type: e.source.type, source: e.source.id, document: e.source.documentId ?? null, of: e.reversalOf ? ids.get(e.reversalOf) : null })))]);
  await q(`insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, person, memo)
           select x.id, $1, x.n, x.account, x.dr, x.cr, x.division, x.client, x.person, x.memo from jsonb_to_recordset($2::jsonb) as x(id uuid, n int, account text, dr bigint, cr bigint, division text, client text, person text, memo text)`,
  [companyId, JSON.stringify(h.l.journal.flatMap((e) => e.lines.map((l, i) => ({ id: ids.get(e.id), n: i + 1, account: l.account, dr: l.debit, cr: l.credit, division: l.dimensions.division ?? null, client: l.dimensions.client ?? null, person: l.dimensions.person ?? null, memo: l.memo ?? null }))))]);
  await q(`set session_replication_role = origin`);
  return h.l.journal.length;
}
