import { Ledger, LedgerError, type Account, type EntryInput, type PostedLine } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { unprocessable } from '../errors.js';
import type { Actor } from './permissions.js';

// Shared by every service that writes to the books.

/** One posting at a time per company, so sequence and document numbers never collide. */
export async function lockCompany(sql: Sql, companyId: string): Promise<void> {
  await sql.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [companyId]);
}

export async function ledgerFor(sql: Sql, companyId: string): Promise<Ledger> {
  const { rows } = await sql.query<{ code: string; name: string; type: Account['type']; statement_line: string; is_contra: boolean; is_active: boolean }>(
    `select code, name, type, statement_line, is_contra, is_active from accounts`,
  );
  const ledger = new Ledger({
    companyId,
    accounts: rows.map((r) => ({ code: r.code, name: r.name, type: r.type, statementLine: r.statement_line, contra: r.is_contra, active: r.is_active })),
  });
  const lock = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (lock.rows[0]) ledger.lockThrough(lock.rows[0].locked_through);
  return ledger;
}

/** Validate with the ledger engine, then write the entry. The database checks balance and period again. */
export async function postEntry(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, input: EntryInput, opts: { adjusting?: boolean; reversalOf?: string } = {}): Promise<string> {
  let checked: { lines: PostedLine[]; source: { type: string; id: string; documentId?: string } };
  try {
    checked = ledger.check(input);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const id = deps.newId();
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(seq), 0) + 1)::text as next from journal_entries`);
  await sql.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, is_adjusting, reversal_of)
     values ($1::uuid, $2::uuid, $3::bigint, $4::date, $5, $6, $7, $8, $9::uuid, $10::uuid, $11, $12::uuid)`,
    [id, actor.companyId, rows[0]!.next, input.date, input.memo, checked.source.type, checked.source.id, checked.source.documentId ?? null, input.preparedBy, input.approvedBy ?? null, opts.adjusting ?? false, opts.reversalOf ?? null],
  );
  let n = 0;
  for (const l of checked.lines) {
    const d = l.dimensions;
    await sql.query(
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre, memo)
       values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6::bigint, $7, $8, $9, $10, $11, $12, $13)`,
      [id, actor.companyId, ++n, l.account, l.debit, l.credit, d.division ?? null, d.client ?? null, d.project ?? null, d.service ?? null, d.person ?? null, d.costCentre ?? null, l.memo ?? null],
    );
  }
  return id;
}

export async function audit(sql: Sql, actor: Actor, action: string, targetType: string, targetId: string, detail: Record<string, unknown>, event?: string) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb)`,
    [actor.companyId, actor.userId, action, targetType, targetId, JSON.stringify(detail)],
  );
  if (event) {
    await sql.query(
      `insert into activity_events (company_id, type, subject_type, subject_id, payload) values ($1::uuid, $2, $3, $4, $5::jsonb)`,
      [actor.companyId, event, targetType, targetId, JSON.stringify(detail)],
    );
  }
}

