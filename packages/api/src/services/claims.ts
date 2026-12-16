import { expenseClaimPaymentEntry, LedgerError } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { addMovement, assertCashFor, assertOpen, attachReceipt, expenseAccount, notFuture, openBox } from './pettycash.js';
import type { Actor } from './permissions.js';
import { assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// Staff expense claims. Anyone in the company can claim back what they paid for the company and
// see their own claims. People who may see claims (claims:view) see everyone's; people who may
// approve them (claims:approve) approve, turn down and pay. Row-level security enforces the same.
// Paying posts the expenses and the payment together, from the bank, M-Pesa or a petty cash box.

const CHANNELS = ['bank', 'mpesa', 'petty_cash'] as const;
type Channel = (typeof CHANNELS)[number];

interface StoredLine { date: string; description: string; account: string; amount: number; receiptId: string | null }

interface ClaimRow {
  id: string; number: string; claimant_id: string; claimant: string; title: string; lines: StoredLine[]; total: string;
  status: 'submitted' | 'approved' | 'rejected' | 'paid'; decided_by: string | null; decided_by_name: string | null; decided_at: string | null;
  reject_reason: string | null; payment_date: string | null; channel: Channel | null; box: string | null; reference: string | null;
  paid_by_name: string | null; created_at: string;
}

const CLAIM_SELECT = `select c.id, c.number, c.claimant_id, u.display_name as claimant, c.title, c.lines, c.total_minor::text as total, c.status,
         c.decided_by, d.display_name as decided_by_name, c.decided_at::text as decided_at, c.reject_reason, c.payment_date::text as payment_date,
         c.channel, b.name as box, c.reference, p.display_name as paid_by_name, c.created_at::text as created_at
    from expense_claims c
    join users u on u.id = c.claimant_id
    left join users d on d.id = c.decided_by
    left join users p on p.id = c.paid_by
    left join petty_cash_boxes b on b.id = c.box_id`;

const toClaim = (r: ClaimRow, actor: Actor) => ({
  id: r.id,
  number: r.number,
  claimant: r.claimant,
  claimantId: r.claimant_id,
  mine: r.claimant_id === actor.userId,
  // Whether this person may approve or turn it down: never their own, unless they are the company's
  // owner (holding the Owner role is not enough). The page shows the buttons from this.
  canDecide: actor.can('claims', 'approve') && (r.claimant_id !== actor.userId || actor.isOwner),
  title: r.title,
  lines: r.lines,
  total: Number(r.total),
  status: r.status,
  submittedAt: r.created_at,
  decidedBy: r.decided_by_name,
  decidedAt: r.decided_at,
  rejectReason: r.reject_reason,
  paidOn: r.payment_date,
  paidFrom: r.channel,
  box: r.box,
  reference: r.reference,
  paidBy: r.paid_by_name,
});
export type Claim = ReturnType<typeof toClaim>;

/** Everyone's claims: for people who may see or approve claims. */
const seesAll = (actor: Actor) => actor.can('claims', 'view') || actor.can('claims', 'approve');

async function claimRow(sql: Sql, actor: Actor, id: string, forUpdate = false): Promise<ClaimRow> {
  if (!isUuid(id)) throw notFound('Claim');
  // Row-level security already hides other people's claims from someone who may not see them; the
  // API says the same thing, so a claim's existence is never given away.
  const { rows } = await sql.query<ClaimRow>(`${CLAIM_SELECT} where c.id = $1::uuid${forUpdate ? ' for update of c' : ''}`, [id]);
  const r = rows[0];
  if (!r || (r.claimant_id !== actor.userId && !seesAll(actor))) throw notFound('Claim');
  return r;
}

/** The expense accounts a claim can go to. Every member may read this short list. */
export async function claimAccounts(sql: Sql) {
  const { rows } = await sql.query<{ code: string; name: string }>(
    `select code, name from accounts where type = 'expense' and not is_contra and is_active order by code`,
  );
  return rows;
}

export interface ClaimInput {
  title?: unknown;
  lines?: unknown;
}

/** Submit a claim for what you paid yourself. Lines need a date, what it was for, an account and the amount. */
export async function createClaim(sql: Sql, deps: Deps, actor: Actor, input: ClaimInput) {
  const raw = input?.lines;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) throw badRequest('INVALID_LINES', 'Add between 1 and 50 lines');
  const ledger = await ledgerFor(sql, actor.companyId);
  const today = kenyaDate(deps.now());
  const pending: (Omit<StoredLine, 'receiptId'> & { receipt: unknown })[] = raw.map((l: unknown, i) => {
    if (!l || typeof l !== 'object') throw badRequest('INVALID_LINES', `Line ${i + 1} is not valid`);
    const line = l as Record<string, unknown>;
    const date = assertDate(line.date, `Line ${i + 1} date`);
    if (date > today) throw badRequest('INVALID_DATE', `Line ${i + 1}: the date can’t be in the future`);
    const description = typeof line.description === 'string' ? line.description.trim() : '';
    if (!description || description.length > 300) throw badRequest('INVALID_LINES', `Line ${i + 1}: say what it was for`);
    return { date, description, account: expenseAccount(ledger, line.account, `Line ${i + 1}`), amount: assertAmount(line.amount, `Line ${i + 1} amount`), receipt: line.receiptId };
  });
  const total = pending.reduce((t, l) => t + l.amount, 0);
  if (total > 1_000_000_000_000) throw badRequest('INVALID_AMOUNT', 'That total is too large');
  const title = optionalText(input?.title, 200, 'Title') ?? pending[0]!.description.slice(0, 200);

  await lockCompany(sql, actor.companyId);
  const lines: StoredLine[] = [];
  for (const l of pending) lines.push({ date: l.date, description: l.description, account: l.account, amount: l.amount, receiptId: await attachReceipt(sql, actor, l.receipt, 'claim') });
  const year = Number(today.slice(0, 4));
  // Counted in their own table: a claimant can't see other people's claims to count them.
  const { rows: n } = await sql.query<{ last: number }>(
    `insert into expense_claim_counters (company_id, year, last) values ($1::uuid, $2::int, 1)
     on conflict (company_id, year) do update set last = expense_claim_counters.last + 1 returning last`,
    [actor.companyId, year],
  );
  const number = `CLM-${year}-${String(n[0]!.last).padStart(4, '0')}`;
  const id = deps.newId();
  await sql.query(
    `insert into expense_claims (id, company_id, number, claimant_id, title, lines, total_minor) values ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6::jsonb, $7::bigint)`,
    [id, actor.companyId, number, actor.userId, title, JSON.stringify(lines), total],
  );
  await audit(sql, actor, 'claim.submitted', 'expense_claim', id, { number, total, lines: lines.length });
  return toClaim(await claimRow(sql, actor, id), actor);
}

/**
 * Claims to list. "mine": your own (everyone). "waiting": submitted, for people who may approve.
 * "all": everyone's, for people who may see or approve claims.
 */
export async function listClaims(sql: Sql, actor: Actor, scope: string | undefined) {
  const s = scope ?? 'mine';
  if (s !== 'mine' && s !== 'waiting' && s !== 'all') throw badRequest('INVALID_SCOPE', 'Show mine, waiting or all');
  if (s === 'waiting' && !actor.can('claims', 'approve')) throw forbidden('Only people allowed to approve claims can see the ones waiting.');
  if (s === 'all' && !seesAll(actor)) throw forbidden('Your role does not allow you to see other people’s claims.');
  const where = s === 'mine' ? `c.claimant_id = $1::uuid` : s === 'waiting' ? `c.status in ('submitted', 'approved') and $1::uuid is not null` : `$1::uuid is not null`;
  const { rows } = await sql.query<ClaimRow>(`${CLAIM_SELECT} where ${where} order by c.created_at desc limit 500`, [actor.userId]);
  return rows.map((r) => toClaim(r, actor));
}

export async function getClaim(sql: Sql, actor: Actor, id: string) {
  const r = await claimRow(sql, actor, id);
  const { rows: names } = await sql.query<{ code: string; name: string }>(`select code, name from accounts where code = any($1::text[])`, [r.lines.map((l) => l.account)]);
  const name = new Map(names.map((x) => [x.code, x.name]));
  const c = toClaim(r, actor);
  return { ...c, lines: c.lines.map((l) => ({ ...l, accountName: name.get(l.account) ?? l.account })) };
}

/** Approve or turn down a submitted claim. Never your own, unless you are the owner. */
export async function decideClaim(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; reason?: unknown }) {
  if (!actor.can('claims', 'approve')) throw forbidden('Only people allowed to approve claims can do this. Ask the owner.');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or turn down');
  const reason = input.approve ? null : (typeof input.reason === 'string' ? input.reason.trim() : '');
  if (reason !== null && (reason.length < 3 || reason.length > 300)) throw badRequest('REASON_REQUIRED', 'Say why it is turned down (3 to 300 characters)');
  await lockCompany(sql, actor.companyId);
  const r = await claimRow(sql, actor, id, true);
  if (r.status !== 'submitted') throw conflict('NOT_AWAITING_APPROVAL', `${r.number} is not waiting for approval`);
  if (r.claimant_id === actor.userId && !actor.isOwner) throw forbidden('Someone else must approve your own claim.');
  await sql.query(
    `update expense_claims set status = $2, decided_by = $3::uuid, decided_at = $4::timestamptz, reject_reason = $5 where id = $1::uuid`,
    [id, input.approve ? 'approved' : 'rejected', actor.userId, deps.now().toISOString(), reason],
  );
  await audit(sql, actor, input.approve ? 'claim.approved' : 'claim.rejected', 'expense_claim', id, { number: r.number, total: Number(r.total), ...(reason ? { reason } : {}) });
  return getClaim(sql, actor, id);
}

/**
 * Pay an approved claim: from the bank, M-Pesa or a petty cash box (which must hold enough). Posts
 * the expenses and the payment in one entry on the payment date, which must be in an open period.
 */
export async function payClaim(sql: Sql, deps: Deps, actor: Actor, id: string, input: { date?: unknown; channel?: unknown; boxId?: unknown; reference?: unknown }) {
  if (!actor.can('claims', 'approve')) throw forbidden('Only people allowed to approve claims can pay them. Ask the owner.');
  const date = notFuture(deps, assertDate(input?.date, 'Payment date'), 'A payment');
  const channel = input?.channel as Channel;
  if (!CHANNELS.includes(channel)) throw badRequest('INVALID_CHANNEL', 'Pay from the bank, M-Pesa or petty cash');
  const reference = optionalText(input?.reference, 80, 'Reference');
  await lockCompany(sql, actor.companyId);
  const r = await claimRow(sql, actor, id, true);
  if (r.status === 'paid') throw conflict('ALREADY_PAID', `${r.number} is already paid`);
  if (r.status !== 'approved') throw conflict('NOT_APPROVED', `${r.number} must be approved before it is paid`);
  if (r.lines.some((l) => date < l.date)) throw badRequest('INVALID_DATE', 'The payment can’t be before the dates on the claim');
  const total = Number(r.total);
  const box = channel === 'petty_cash' ? await openBox(sql, input?.boxId) : null;
  if (box) await assertCashFor(sql, box, total);
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpen(ledger, date);
  const approvedBy = r.decided_by && r.decided_by !== actor.userId ? r.decided_by : undefined;
  let entry;
  try {
    entry = expenseClaimPaymentEntry({
      id, number: r.number, date, claimant: r.claimant, from: channel, preparedBy: actor.userId, ...(approvedBy ? { approvedBy } : {}),
      lines: r.lines.map((l) => ({ description: `${l.date} ${l.description}`, account: l.account, amount: l.amount })),
    });
  } catch (err) {
    if (err instanceof LedgerError) throw unprocessable(err.code, err.message);
    throw err;
  }
  const entryId = await postEntry(sql, deps, ledger, actor, entry);
  if (box) await addMovement(sql, actor, { boxId: box.id, date, kind: 'claim', amount: -total, sourceId: id, entryId, memo: `${r.number} paid to ${r.claimant}` });
  await sql.query(
    `update expense_claims set status = 'paid', paid_by = $2::uuid, paid_at = $3::timestamptz, payment_date = $4::date, channel = $5, box_id = $6::uuid,
            reference = $7, journal_entry_id = $8::uuid where id = $1::uuid`,
    [id, actor.userId, deps.now().toISOString(), date, channel, box?.id ?? null, reference, entryId],
  );
  await audit(sql, actor, 'claim.paid', 'expense_claim', id, { number: r.number, total, channel, box: box?.name ?? null, reference });
  return getClaim(sql, actor, id);
}
