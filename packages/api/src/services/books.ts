import { Ledger, LedgerError, type Account, type EntryInput, type ForeignAmount, type LineInput, type PostedLine } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { conflict, unprocessable } from '../errors.js';
import type { EventCode } from './events.js';
import type { Actor } from './permissions.js';

// Shared by every service that writes to the books.

/** SQL on journal_entries `e`: not a balance brought forward from earlier records, nor the reversal of one. */
export const NOT_BROUGHT_FORWARD = `e.source_type <> 'opening'
  and (e.reversal_of is null or not exists (select 1 from journal_entries o where o.id = e.reversal_of and o.source_type = 'opening'))`;

/** One posting at a time per company, so sequence and document numbers never collide. */
export async function lockCompany(sql: Sql, companyId: string): Promise<void> {
  await sql.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [companyId]);
}

export async function ledgerFor(sql: Sql, companyId: string): Promise<Ledger> {
  // What each money account holds, so a line on a foreign one needs its foreign amount and a KES one takes none (0059).
  const { rows } = await sql.query<{ code: string; name: string; type: Account['type']; statement_line: string; is_contra: boolean; is_active: boolean; currency: string | null }>(
    `select a.code, a.name, a.type, a.statement_line, a.is_contra, a.is_active, m.currency
       from accounts a left join money_accounts m on m.company_id = a.company_id and m.ledger_account = a.code`,
  );
  const ledger = new Ledger({
    companyId,
    accounts: rows.map((r) => ({ code: r.code, name: r.name, type: r.type, statementLine: r.statement_line, contra: r.is_contra, active: r.is_active, ...(r.currency ? { currency: r.currency } : {}) })),
  });
  const lock = await sql.query<{ locked_through: string }>(`select locked_through::text as locked_through from period_locks`);
  if (lock.rows[0]) ledger.lockThrough(lock.rows[0].locked_through);
  return ledger;
}

function checkEntry(ledger: Ledger, input: EntryInput): { lines: PostedLine[]; source: { type: string; id: string; documentId?: string } } {
  try {
    return ledger.check(input);
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
}

/** Nothing goes through an archived money account (0052 refuses it too): said by name, before anything is written. */
export async function assertAccountsInUse(sql: Sql, codes: string[]): Promise<void> {
  const { rows } = await sql.query<{ name: string }>(`select name from money_accounts where archived_at is not null and ledger_account = any($1::text[]) order by ledger_account limit 1`, [codes]);
  if (rows[0]) throw conflict('ACCOUNT_ARCHIVED', `${rows[0].name} is archived, so nothing can go through it. Bring back ${rows[0].name} first: the company’s owner does that in Settings › Money accounts. Nothing was recorded.`);
}

/** Validate with the ledger engine, then write the entry. The database checks balance and period again. */
export async function postEntry(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, input: EntryInput, opts: { adjusting?: boolean; reversalOf?: string; id?: string; fxValueReason?: string } = {}): Promise<string> {
  const checked = checkEntry(ledger, input);
  await assertAccountsInUse(sql, checked.lines.map((l) => l.account));
  const id = opts.id ?? deps.newId();
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(seq), 0) + 1)::text as next from journal_entries`);
  await sql.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, is_adjusting, reversal_of, fx_value_reason)
     values ($1::uuid, $2::uuid, $3::bigint, $4::date, $5, $6, $7, $8, $9::uuid, $10::uuid, $11, $12::uuid, $13)`,
    [id, actor.companyId, rows[0]!.next, input.date, input.memo, checked.source.type, checked.source.id, checked.source.documentId ?? null, input.preparedBy, input.approvedBy ?? null, opts.adjusting ?? false, opts.reversalOf ?? null, opts.fxValueReason ?? null],
  );
  let n = 0;
  for (const l of checked.lines) {
    const d = l.dimensions;
    await sql.query(
      `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre, memo, fx_currency, fx_amount_minor)
       values ($1::uuid, $2::uuid, $3, $4, $5::bigint, $6::bigint, $7, $8, $9, $10, $11, $12, $13, $14, $15::bigint)`,
      [id, actor.companyId, ++n, l.account, l.debit, l.credit, d.division ?? null, d.client ?? null, d.project ?? null, d.service ?? null, d.person ?? null, d.costCentre ?? null, l.memo ?? null, l.fx?.currency ?? null, l.fx?.amount ?? null],
    );
  }
  return id;
}

/**
 * Many entries at once (an import of up to 5,000 invoices): each is checked with the ledger engine
 * exactly as postEntry does, then all are written in two statements. The database checks balance
 * and period again for every one, and wants each entry's lines in order (0029a). Call with the
 * company lock held.
 */
export async function postEntries(sql: Sql, deps: Deps, ledger: Ledger, actor: Actor, inputs: EntryInput[]): Promise<string[]> {
  if (inputs.length === 0) return [];
  const checked = inputs.map((input) => ({ input, ...checkEntry(ledger, input), id: deps.newId() }));
  await assertAccountsInUse(sql, [...new Set(checked.flatMap((c) => c.lines.map((l) => l.account)))]);
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(seq), 0) + 1)::text as next from journal_entries`);
  const first = Number(rows[0]!.next);
  const entries = checked.map((c, i) => ({
    id: c.id, seq: first + i, entry_date: c.input.date, memo: c.input.memo, source_type: c.source.type, source_id: c.source.id,
    document_id: c.source.documentId ?? null, prepared_by: c.input.preparedBy, approved_by: c.input.approvedBy ?? null,
  }));
  await sql.query(
    `insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, approved_by, is_adjusting)
     select x.id, $2::uuid, x.seq, x.entry_date, x.memo, x.source_type, x.source_id, x.document_id, x.prepared_by, x.approved_by, false
       from jsonb_to_recordset($1::jsonb) as x(id uuid, seq bigint, entry_date date, memo text, source_type text, source_id text, document_id text, prepared_by uuid, approved_by uuid)
      order by x.seq`,
    [JSON.stringify(entries), actor.companyId],
  );
  const lines = checked.flatMap((c) => c.lines.map((l, n) => ({
    entry_id: c.id, line_no: n + 1, account_code: l.account, debit_minor: l.debit, credit_minor: l.credit,
    division: l.dimensions.division ?? null, client: l.dimensions.client ?? null, project: l.dimensions.project ?? null, service: l.dimensions.service ?? null,
    person: l.dimensions.person ?? null, cost_centre: l.dimensions.costCentre ?? null, memo: l.memo ?? null,
    fx_currency: l.fx?.currency ?? null, fx_amount_minor: l.fx?.amount ?? null,
  })));
  await sql.query(
    `insert into journal_lines (entry_id, company_id, line_no, account_code, debit_minor, credit_minor, division, client, project, service, person, cost_centre, memo, fx_currency, fx_amount_minor)
     select x.entry_id, $2::uuid, x.line_no, x.account_code, x.debit_minor, x.credit_minor, x.division, x.client, x.project, x.service, x.person, x.cost_centre, x.memo, x.fx_currency, x.fx_amount_minor
       from jsonb_to_recordset($1::jsonb) as x(entry_id uuid, line_no int, account_code text, debit_minor bigint, credit_minor bigint, division text, client text,
                                               project text, service text, person text, cost_centre text, memo text, fx_currency text, fx_amount_minor bigint)
      order by x.entry_id, x.line_no`,
    [JSON.stringify(lines), actor.companyId],
  );
  return checked.map((c) => c.id);
}

/**
 * The lines that undo an entry: each side swapped, with the same tags and the same foreign amount. The
 * one place a reversal's lines are made, whoever reverses (a payment, a voucher, a depreciation run,
 * the opening balances, a journal), so none can leave the foreign amount behind.
 */
export async function mirrorLines(sql: Sql, entryId: string): Promise<LineInput[]> {
  const { rows } = await sql.query<{
    account_code: string; debit: string; credit: string; division: string | null; client: string | null; project: string | null; service: string | null;
    person: string | null; cost_centre: string | null; fx_currency: ForeignAmount['currency'] | null; fx_amount: string | null;
  }>(
    `select account_code, debit_minor::text as debit, credit_minor::text as credit, division, client, project, service, person, cost_centre,
            fx_currency, fx_amount_minor::text as fx_amount
       from journal_lines where entry_id = $1::uuid order by line_no`,
    [entryId],
  );
  return rows.map((l) => ({
    account: l.account_code,
    ...(Number(l.debit) > 0 ? { credit: Number(l.debit) } : { debit: Number(l.credit) }),
    dimensions: {
      ...(l.division ? { division: l.division } : {}), ...(l.client ? { client: l.client } : {}), ...(l.project ? { project: l.project } : {}),
      ...(l.service ? { service: l.service } : {}), ...(l.person ? { person: l.person } : {}), ...(l.cost_centre ? { costCentre: l.cost_centre } : {}),
    },
    ...(l.fx_currency ? { fx: { currency: l.fx_currency, amount: Number(l.fx_amount) } } : {}),
  }));
}

export async function audit(sql: Sql, actor: Actor, action: string, targetType: string, targetId: string, detail: Record<string, unknown>, event?: EventCode) {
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

