import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { assertCan, type Actor } from './permissions.js';
import { assertAmount, isUuid, optionalText } from './validate.js';

// Approval limits: the amounts above which a second person must check a transaction. Changing one
// is itself a control (Ian, 17 Dec 2026, Approvals AP-014): a person allowed to propose (controls:edit,
// the Accountant and the owner by default) proposes a new amount with a reason, and it takes effect
// only when a second person allowed to co-sign (controls:approve, the owner by default) agrees. Nobody
// co-signs their own. Where the company's owner is the only person who can co-sign, the owner's own
// change applies at once and is marked, everywhere it shows, as made by one person. Every step is in
// the audit log; the database refuses a limit that no co-signed change stands behind (migration 0024).

// The keys, in the database's two check constraints (approval_limits and approval_limit_changes,
// migration 0029a) and here, are exactly these seven. Wave 1 added stock adjustments (0028) and what
// counts as an asset rather than a small item (0029). 23 Dec 2026 (AP-017): petty cash joins them,
// and three keys are reserved for wave 2.
export const LIMIT_KEYS = ['journal', 'stock_adjustment', 'asset_capitalisation', 'petty_cash', 'purchase_order', 'bank_charge_kept', 'fx_writeoff', 'agent_proposal'] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
/**
 * Axyon's starting amounts, in cents:
 *   - a manual journal of KES 250,000 or more needs a second person;
 *   - a stock count's differences over KES 10,000 need someone other than the counter;
 *   - anything costing more than KES 5,000 is an asset, and the rest a small item (Ian, 17 Dec 2026);
 *   - a petty cash voucher above KES 5,000 needs someone else's approval (as it has since 0015);
 *   - a charge of up to KES 500 that the bank kept out of a payment needs no second person (0060);
 *   - wave 2, not in use yet: an exchange difference of up to KES 5,000 written off without one. Purchase orders have no
 *     starting amount yet (null): the part that switches that limit on sets one;
 *   - wave 3, not in use yet (0065): the most an AI agent may put in one proposal, KES 250,000.
 */
export const DEFAULT_LIMITS = {
  journal: 25_000_000, stock_adjustment: 1_000_000, asset_capitalisation: 500_000, petty_cash: 500_000,
  purchase_order: null, bank_charge_kept: 50_000, fx_writeoff: 500_000,
  agent_proposal: 25_000_000,
} as const satisfies Record<LimitKey, number | null>;
/**
 * Keys the database takes and nothing uses yet. They are not on the Approval limits page and can't
 * be proposed through the API (limitsInUse). The part that first uses one takes it out of
 * this list, and gives `purchase_order` its starting amount.
 */
export const RESERVED_LIMIT_KEYS: readonly LimitKey[] = ['purchase_order', 'fx_writeoff', 'agent_proposal'];
/** The highest limit a company may set: KES 100 million. Zero means every journal waits for a second person. */
const MAX_LIMIT = 10_000_000_000;

/** Axyon's starting amount for a limit. A key with none yet is not in use, and asking for it is a mistake in the code. */
export function defaultLimit(key: LimitKey): number {
  const amount: number | null = DEFAULT_LIMITS[key];
  if (amount === null) throw new Error(`The ${key} limit has no starting amount yet`);
  return amount;
}

/** The company's current limit for `key`: its own, once a change has been co-signed, or Axyon's. */
export async function approvalLimit(sql: Sql, key: LimitKey): Promise<number> {
  const { rows } = await sql.query<{ a: string }>(`select amount_minor::text as a from approval_limits where key = $1`, [key]);
  return rows[0] ? Number(rows[0].a) : defaultLimit(key);
}

/**
 * Limits this company has a use for: the journal limit, the asset limit (0029) and the petty cash
 * limit (0029a) always; the stock adjustment limit once the company holds goods (0028). Never a
 * reserved key.
 */
async function limitsInUse(sql: Sql): Promise<LimitKey[]> {
  const { rows } = await sql.query<{ on: boolean }>(`select coalesce((select enabled from stock_settings), false) as on`);
  return LIMIT_KEYS.filter((k) => !RESERVED_LIMIT_KEYS.includes(k) && (k !== 'stock_adjustment' || rows[0]!.on));
}

const canSee = (a: Actor) => a.can('controls', 'edit') || a.can('controls', 'approve') || a.can('journals', 'view') || a.can('journals', 'create');

interface ChangeRow {
  id: string; key: LimitKey; from_minor: string; to_minor: string; reason: string; status: string; sole_signer: boolean;
  proposed_by: string; proposed_by_name: string | null; proposed_at: string;
  decided_by: string | null; decided_by_name: string | null; decided_at: string | null; decision_note: string | null;
}

const CHANGE_SELECT = `select c.id, c.key, c.from_minor::text, c.to_minor::text, c.reason, c.status, c.sole_signer,
    c.proposed_by, p.display_name as proposed_by_name, c.proposed_at::text as proposed_at,
    c.decided_by, d.display_name as decided_by_name, c.decided_at::text as decided_at, c.decision_note
  from approval_limit_changes c left join users p on p.id = c.proposed_by left join users d on d.id = c.decided_by`;

function changeOut(r: ChangeRow, actor: Actor) {
  const mine = r.proposed_by === actor.userId;
  return {
    id: r.id, key: r.key, from: Number(r.from_minor), to: Number(r.to_minor), reason: r.reason, status: r.status, soleSigner: r.sole_signer,
    proposedBy: r.proposed_by_name ?? 'Someone who has left', proposedAt: r.proposed_at,
    decidedBy: r.decided_by ? (r.decided_by_name ?? 'Someone who has left') : null, decidedAt: r.decided_at, note: r.decision_note,
    mine,
    canDecide: r.status === 'pending' && !mine && actor.can('controls', 'approve'),
    canWithdraw: r.status === 'pending' && mine,
  };
}

/** Who else may co-sign: active people (AI agents can't sign in), other than `userId`, whose role holds controls:approve. */
async function otherCosigners(sql: Sql, userId: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `select count(distinct m.user_id)::int as n
       from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.scope = 'all' join users u on u.id = m.user_id
      where m.status = 'active' and m.user_id <> $1::uuid and not u.is_agent and rp.module = 'controls' and rp.action in ('approve', 'admin')`,
    [userId],
  );
  return rows[0]!.n;
}

/** The limits, the change waiting (if any) and the last changes, for anyone who works with journals or limits. */
export async function listLimits(sql: Sql, actor: Actor) {
  if (!canSee(actor)) throw forbidden('Your role does not allow you to see approval limits. Ask your company admin.');
  const limits = [];
  for (const key of await limitsInUse(sql)) limits.push({ key, amount: await approvalLimit(sql, key), recommended: defaultLimit(key) });
  // Only limits in use: a change to a reserved key can't be written (0029a), and one that somehow exists is not shown.
  const inUse = (await limitsInUse(sql)) as readonly string[];
  const { rows } = await sql.query<ChangeRow>(`${CHANGE_SELECT} where c.key = any($1::text[]) order by c.proposed_at desc limit 25`, [inUse]);
  const changes = rows.map((r) => changeOut(r, actor));
  return {
    limits,
    pending: changes.filter((c) => c.status === 'pending'),
    history: changes.filter((c) => c.status !== 'pending'),
    canPropose: actor.can('controls', 'edit'),
    canCosign: actor.can('controls', 'approve'),
  };
}

/** Propose a new amount, with a reason. It waits for a second person, unless the owner alone can co-sign. */
export async function proposeLimit(sql: Sql, deps: Deps, actor: Actor, key: string, input: { amount?: unknown; reason?: unknown }) {
  assertCan(actor, 'controls', 'edit');
  if (!((await limitsInUse(sql)) as readonly string[]).includes(key)) throw notFound('Approval limit');
  const k = key as LimitKey;
  const to = assertAmount(input?.amount, 'The new limit', true);
  if (to > MAX_LIMIT) throw badRequest('INVALID_AMOUNT', 'Keep the limit at KES 100 million or less');
  const reason = optionalText(input?.reason, 300, 'Reason');
  if (!reason || reason.length < 3) throw badRequest('INVALID_REASON', 'Say why the limit should change');
  await lockCompany(sql, actor.companyId);
  const from = await approvalLimit(sql, k);
  if (to === from) throw badRequest('NO_CHANGE', 'That is the limit already');
  const { rows: waiting } = await sql.query(`select 1 from approval_limit_changes where key = $1 and status = 'pending'`, [k]);
  if (waiting[0]) throw conflict('CHANGE_WAITING', 'A change to this limit is already waiting for a second person. Decide or withdraw it first.');

  // The owner alone, with nobody else able to co-sign: it applies now, marked as made by one person.
  const sole = actor.isOwner && actor.can('controls', 'approve') && (await otherCosigners(sql, actor.userId)) === 0;
  const id = deps.newId();
  await sql.query(
    `insert into approval_limit_changes (id, company_id, key, from_minor, to_minor, reason, proposed_by, proposed_at, status, sole_signer, decided_by, decided_at)
     values ($1::uuid, $2::uuid, $3, $4::bigint, $5::bigint, $6, $7::uuid, now(), $8, $9::boolean, $10::uuid, case when $9::boolean then now() end)`,
    [id, actor.companyId, k, from, to, reason, actor.userId, sole ? 'applied' : 'pending', sole, sole ? actor.userId : null],
  );
  if (sole) {
    await applyLimit(sql, actor, k, to);
    await audit(sql, actor, 'limit.change_applied', 'approval_limit', id, { key: k, from, to, reason, soleSigner: true });
  } else {
    await audit(sql, actor, 'limit.change_proposed', 'approval_limit', id, { key: k, from, to, reason });
  }
  return listLimits(sql, actor);
}

async function applyLimit(sql: Sql, actor: Actor, key: LimitKey, to: number) {
  await sql.query(
    `insert into approval_limits (company_id, key, amount_minor, updated_at) values ($1::uuid, $2, $3::bigint, now())
     on conflict (company_id, key) do update set amount_minor = excluded.amount_minor, updated_at = excluded.updated_at`,
    [actor.companyId, key, to],
  );
}

async function changeFor(sql: Sql, id: string) {
  if (!isUuid(id)) throw notFound('Change');
  const { rows } = await sql.query<ChangeRow>(`${CHANGE_SELECT} where c.id = $1::uuid for update of c`, [id]);
  if (!rows[0]) throw notFound('Change');
  return rows[0];
}

/** A second person co-signs (the change applies) or declines it. Never one's own. */
export async function decideLimitChange(sql: Sql, actor: Actor, id: string, input: { approve?: unknown; note?: unknown }) {
  assertCan(actor, 'controls', 'approve');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Co-sign or decline');
  const note = optionalText(input.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const c = await changeFor(sql, id);
  if (!((await limitsInUse(sql)) as readonly string[]).includes(c.key)) throw notFound('Limit change');
  if (c.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This change has already been decided');
  if (c.proposed_by === actor.userId) throw forbidden('You proposed this change, so someone else must co-sign it.');
  // Co-signing applies the change to the limit it was proposed against; declining always works
  // (review of PR 38, L1). The limit can't move while a change waits, but check rather than trust.
  if (input.approve && (await approvalLimit(sql, c.key)) !== Number(c.from_minor)) {
    throw conflict('LIMIT_MOVED', 'The limit has changed since this was proposed. Decline it and ask for a fresh proposal.');
  }
  const status = input.approve ? 'applied' : 'declined';
  await sql.query(
    `update approval_limit_changes set status = $2, decided_by = $3::uuid, decided_at = now(), decision_note = $4 where id = $1::uuid`,
    [id, status, actor.userId, note],
  );
  if (input.approve) await applyLimit(sql, actor, c.key, Number(c.to_minor));
  await audit(sql, actor, input.approve ? 'limit.change_applied' : 'limit.change_declined', 'approval_limit', id, {
    key: c.key, from: Number(c.from_minor), to: Number(c.to_minor), proposedBy: c.proposed_by, note,
  });
  return listLimits(sql, actor);
}

/** The person who proposed a change takes it back before anyone decides. */
export async function withdrawLimitChange(sql: Sql, actor: Actor, id: string) {
  await lockCompany(sql, actor.companyId);
  const c = await changeFor(sql, id);
  if (c.proposed_by !== actor.userId) throw forbidden('Only the person who proposed a change can withdraw it.');
  if (c.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This change has already been decided');
  await sql.query(`update approval_limit_changes set status = 'withdrawn', decided_by = $2::uuid, decided_at = now() where id = $1::uuid`, [id, actor.userId]);
  await audit(sql, actor, 'limit.change_withdrawn', 'approval_limit', id, { key: c.key, to: Number(c.to_minor) });
  return listLimits(sql, actor);
}

/** For Home: changes waiting for this person's co-signature. */
export async function limitChangesWaiting(sql: Sql, actor: Actor): Promise<number> {
  if (!actor.can('controls', 'approve')) return 0;
  const { rows } = await sql.query<{ n: number }>(
    `select count(*)::int as n from approval_limit_changes where status = 'pending' and proposed_by <> $1::uuid`,
    [actor.userId],
  );
  return rows[0]!.n;
}
