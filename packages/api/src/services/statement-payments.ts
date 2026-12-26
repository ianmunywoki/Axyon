import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import { pgCode } from '../db.js';
import type { Deps } from '../deps.js';
import { runJobBody, type DueItem, type JobResult, type JobSpec, type RunBudget } from '../worker.js';
import { releaseRefs } from './arrivals.js';
import { lockCompany } from './books.js';
import type { MoneyKind } from './money-accounts.js';

// Money in that a statement shows and the books don't hold (part G2-12; docs/DECISIONS.md, "Bank
// matching"): each line becomes a payment waiting in To confirm, tied to its line. Axyon makes it, with
// no person set, or somebody who has said that the money is none of what the books hold. It carries the
// amount, the day, the account and a clean reference, and never the bank's words or who paid: people who
// may confirm payments may not all see statements (AP-025). The database holds each rule again.

/** Axyon's own reference for money from a line, so that one line can never make two live payments. Never shown. */
export const lineReference = (lineId: string) => `STM${lineId.replace(/-/g, '').toUpperCase()}`;

/** Lines made into payments in one transaction: a long statement never holds the company's other work for long. */
const BATCH = 100;
/** How many days apart the two sides of a move between our own accounts can be. */
const TRANSFER_DAYS = 5;

export interface LineToWait { id: string; amount: string; day: string; code: string | null; clash: string | null }

/**
 * Lines as payments could be made from them. `held`: why Axyon leaves one for a person who sees statements.
 *   books     the same amount is in the books near that day, unmatched
 *   code      a payment holds its reference already, for the same amount
 *   transfer  the same amount left another of our accounts within a few days
 *   opening   it is from before the opening balances, which hold it already
 */
const LINES = `
  select l.id, l.amount_minor::text as amount, l.line_date::text as day, l.state,
         case when h.id is null then c.code end as code,
         -- Two payments can't hold one M-Pesa or Wise code: the later one waits naming the first. Banks use a reference again.
         case when m.kind in ('mpesa', 'wise') then h.id end as clash,
         case when o.opening_date is not null and l.line_date < o.opening_date then 'opening'
              when h.id is not null and h.amount_minor = l.amount_minor and (m.kind <> 'bank' or h.elsewhere) then 'code'
              when exists (select 1 from statement_twins(l.money_account_id, l.line_date, l.amount_minor, null)) then 'books'
              when exists (select 1 from statement_lines x where x.company_id = l.company_id and x.money_account_id <> l.money_account_id and x.amount_minor = -l.amount_minor and x.state = 'open'
                              and x.line_date between l.line_date - ${TRANSFER_DAYS} and l.line_date + ${TRANSFER_DAYS}) then 'transfer' end as held
    from statement_lines l join money_accounts m on m.id = l.money_account_id
    left join lateral (select b.opening_date from import_batches b where b.kind = 'opening_balances' and b.journal_entry_id is not null and b.reversed_at is null order by b.created_at desc limit 1) o on true
    cross join lateral (select coalesce(statement_reference(l.bank_id), case when m.kind = 'bank' then statement_reference(l.reference) end) as code, case m.kind when 'bank' then 'bank:' || m.id else m.kind end as scope) c
    left join lateral (
      select a.id, a.amount_minor, x.elsewhere from (
        select coalesce(p.duplicate_of, p.id) as id, false as elsewhere from arrival_refs f join arrivals p on p.id = f.arrival_id where f.scope = c.scope and f.reference = c.code and f.released_at is null
        union all select code_held_elsewhere(l.company_id, c.scope, c.code, null), true) x join arrivals a on a.id = x.id
       where c.code is not null order by x.elsewhere limit 1) h on true`;

export interface LineStanding extends LineToWait { state: string; held: 'books' | 'code' | 'transfer' | 'opening' | null }
/** One line as it stands now, for somebody deciding about it. */
export async function lineStanding(sql: Sql, lineId: string): Promise<LineStanding | null> {
  const { rows } = await sql.query<LineStanding>(`${LINES} where l.id = $1::uuid`, [lineId]);
  return rows[0] ?? null;
}
/** Why each of these lines is left for a person, for the page. */
export async function heldLines(sql: Sql, lineIds: string[]): Promise<Map<string, LineStanding['held']>> {
  if (!lineIds.length) return new Map();
  const { rows } = await sql.query<LineStanding>(`${LINES} where l.id = any($1::uuid[]) and l.amount_minor > 0`, [lineIds]);
  return new Map(rows.map((r) => [r.id, r.held]));
}

/**
 * Make a waiting payment from each line, with its match, in this transaction. `person`: who said that the
 * money is none of what the books hold; null for Axyon. Two lines with one code are not made together: the
 * caller comes back for the second, which then names the first.
 */
export async function makeWaiting(sql: Sql, deps: Deps, companyId: string, account: { id: string; kind: MoneyKind }, lines: LineToWait[], person: string | null): Promise<{ lineId: string; arrivalId: string }[]> {
  const codes = new Set<string>();
  const now = lines.filter((l) => !l.code || (!codes.has(l.code) && codes.add(l.code))).map((l) => ({ ...l, arrival: deps.newId(), match: deps.newId(), own: lineReference(l.id) }));
  if (!now.length) return [];
  const j = JSON.stringify(now);
  const from = `from jsonb_to_recordset($1::jsonb) as x(id uuid, amount bigint, day date, code text, clash uuid, arrival uuid, match uuid, own text)`;
  await sql.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, clash_arrival_id) select x.arrival, $2::uuid, $3::uuid, x.amount, x.day, 'to_confirm', 'statement', x.clash ${from}`, [j, companyId, account.id]);
  await sql.query(
    `insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) select $2::uuid, r.arrival, r.scope, r.reference, 'statement', $5::uuid from (
       select x.arrival, 'bank:' || $3 as scope, x.own as reference ${from} union all select x.arrival, $4, x.code ${from} where x.code is not null) r`,
    [j, companyId, account.id, account.kind === 'bank' ? `bank:${account.id}` : account.kind, person]);
  await sql.query(`insert into statement_matches (id, company_id, money_account_id, door) select x.match, $2::uuid, $3::uuid, 'arrived' ${from}`, [j, companyId, account.id]);
  await sql.query(`insert into statement_match_lines (match_id, company_id, money_account_id, statement_line_id) select x.match, $2::uuid, $3::uuid, x.id ${from}`, [j, companyId, account.id]);
  await sql.query(`insert into statement_match_moves (match_id, company_id, money_account_id, arrival_id) select x.match, $2::uuid, $3::uuid, x.arrival ${from}`, [j, companyId, account.id]);
  await showAtBank(sql, companyId, now.map((l) => ({ arrivalId: l.arrival, lineId: l.id })));
  // A payment's timeline is for people who may record payments; somebody who only matches lines leaves their name on the match and in the audit log.
  if (person === null) {
    await sql.query(`insert into document_events (company_id, doc_type, doc_id, kind, detail) select $2::uuid, 'arrival', x.arrival, 'arrived', jsonb_build_object('amount', x.amount, 'channel', $3::text, 'case', 'statement') ${from}`, [j, companyId, account.kind]);
  }
  return now.map((l) => ({ lineId: l.id, arrivalId: l.arrival }));
}

/** What the bank showed, written beside a payment. Who imported it, and that it is so, are the database's. */
export async function showAtBank(sql: Sql, companyId: string, rows: { arrivalId: string; lineId: string }[]): Promise<void> {
  await sql.query(
    `insert into arrival_evidence (company_id, arrival_id, kind, rank, statement_line_id) select $2::uuid, x.a, 'statement', 2, x.l from jsonb_to_recordset($1::jsonb) as x(a uuid, l uuid)`,
    [JSON.stringify(rows.map((r) => ({ a: r.arrivalId, l: r.lineId }))), companyId]);
}

/** A waiting payment whose line went: with its statement, or to another match. Its match is over already. */
export async function letGo(sql: Sql, deps: Deps, person: string, arrivalId: string, reason: 'statement_withdrawn' | 'matched_elsewhere'): Promise<void> {
  const now = deps.now().toISOString();
  await sql.query(
    `update arrivals set state = 'set_aside', set_aside_reason = $2, set_aside_by = $3::uuid, set_aside_at = now(), confirm_key = $4::uuid, confirm_digest = $5::bytea, updated_at = $6::timestamptz where id = $1::uuid`,
    [arrivalId, reason, person, deps.newId(), createHash('sha256').update(`${arrivalId}:${reason}`).digest(), now]);
  await releaseRefs(sql, arrivalId, person, now);
}

/**
 * Look over one account's lines: every line of money in that nothing answers for, and that nothing in the
 * books or on our other accounts could be, becomes a waiting payment. In short steps, each under the
 * company's lock. Returns how many it made.
 */
export async function lookOver(deps: Deps, companyId: string, accountId: string, budget?: RunBudget): Promise<number> {
  const inCompany = <T>(fn: (sql: Sql) => Promise<T>) => deps.db.run('axyon_app', { companyId }, fn);
  const started = deps.now().toISOString();
  let made = 0;
  for (;;) {
    if (budget?.expired()) return made;
    const n = await inCompany(async (sql) => {
      await lockCompany(sql, companyId);
      const { rows: a } = await sql.query<{ id: string; kind: MoneyKind }>(`select id, kind from money_accounts where id = $1::uuid and kind <> 'paystack' and currency = 'KES'`, [accountId]);
      if (!a[0]) return 0;
      const { rows } = await sql.query<LineStanding>(`select * from (${LINES} where l.money_account_id = $1::uuid and l.state = 'open' and l.amount_minor > 0) q where q.held is null order by q.day, q.id limit ${BATCH}`, [accountId]);
      const done = await makeWaiting(sql, deps, companyId, a[0], rows, null);
      if (done.length) {
        await sql.query(`insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, null, 'statement.payments_waiting', 'money_account', $2, $3::jsonb)`, [companyId, accountId, JSON.stringify({ count: done.length })]);
      }
      return done.length;
    });
    made += n;
    if (n === 0) break;
  }
  await inCompany((sql) => sql.query(
    `insert into statement_passes (company_id, money_account_id, wanted_at, done_at) values ($1::uuid, $2::uuid, $3::timestamptz, $3::timestamptz)
     on conflict (company_id, money_account_id) do update set done_at = $3::timestamptz, failures = 0, failed_at = null`, [companyId, accountId, started]));
  return made;
}

/** Most accounts one run looks over. */
const PASS_LIMIT = 200;
/** Every minute: accounts whose lines are due a look, after an import, a match that ended, or an hour. */
export const statementPaymentsJob: JobSpec = {
  name: 'statements.look',
  everySeconds: 60,
  due: async (sql, deps): Promise<DueItem[]> => {
    const { rows } = await sql.query<{ company_id: string; money_account_id: string }>(`select company_id, money_account_id from due_statement_passes($1::timestamptz, $2::int)`, [deps.now().toISOString(), PASS_LIMIT]);
    return rows.map((r) => ({ companyId: r.company_id, item: r.money_account_id }));
  },
  handle: async (deps, companyId, items, inCompany, budget) => {
    let changed = 0;
    let errors = 0;
    for (const id of items) {
      if (budget.expired()) break;
      try {
        changed += await lookOver(deps, companyId, id, budget);
      } catch (err) {
        // Somebody typed the same payment a moment ago: the next look sees it.
        if (pgCode(err) === '23505') continue;
        errors += 1;
        // It waits longer each time, and behind the others, so that one account never holds the rest up.
        await inCompany((sql) => sql.query(`update statement_passes set failures = failures + 1, failed_at = $2::timestamptz where money_account_id = $1::uuid`, [id, deps.now().toISOString()]));
      }
    }
    return { changed, errors };
  },
};
/** One pass, without the worker's claim (tests). */
export const lookOverAll = (deps: Deps): Promise<JobResult> => runJobBody(deps, statementPaymentsJob);
