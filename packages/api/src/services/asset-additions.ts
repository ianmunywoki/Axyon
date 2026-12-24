import { unbilledAssetEntry } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { capitalisationLimit, categoryFor, cleanDetails, getAsset, insertAsset, ledgerCall, nextTags, reasonText, tooSmall, type AssetDetailsInput, type Condition } from './assets.js';
import { audit, ledgerFor, lockCompany, postEntry } from './books.js';
import { assertCan, type Actor } from './permissions.js';
import { addDays, assertAmount, assertDate, isUuid, kenyaDate, optionalText } from './validate.js';

// An asset with no bill behind it (migration 0063). Two kinds, beside the one from before Axyon
// (createOpeningAsset, the owner alone, against opening balance equity):
//
//   owner  the owners put it into the company: Dr the asset, Cr 3050 Capital introduced by the owners,
//          at what it was worth the day it came in;
//   paid   paid for from a bank, M-Pesa or Wise account with no bill: Dr the asset, Cr that account.
//
// Both touch what the journal rule keeps for a second person (money, or equity), so the company's
// owner records one alone and anyone else asks: someone else who may approve assets decides, and only
// then is anything posted or registered. A request is never edited: withdraw it and ask again. The
// database holds the same (guard_asset_addition, journal_rule_asset, check_asset_addition).

const KINDS = ['owner', 'paid'] as const;
type Kind = (typeof KINDS)[number];
/** Money accounts something can be paid straight out of. Paystack only collects; petty cash has its vouchers. */
const PAYS = ['bank', 'mpesa', 'wise'];

interface Row {
  id: string; kind: Kind; name: string; category_id: string; category: string; asset_account: string; category_archived: boolean; cost: string; residual: string; acquired_on: string; entry_date: string;
  money_account_id: string | null; money_account: string | null; money_code: string | null; money_archived: boolean | null; reference: string | null; reason: string;
  details: { tag?: string; serialNumber?: string; location?: string; condition?: Condition; warrantyEnd?: string; insuranceEnd?: string; notes?: string };
  status: 'pending' | 'approved' | 'declined' | 'withdrawn'; requested_by: string; requested_by_name: string | null; requested_at: string;
  decided_by_name: string | null; decided_at: string | null; decision_note: string | null; asset_id: string | null;
}
const SELECT = `select a.id, a.kind, a.name, a.category_id, c.name as category, c.asset_account, c.archived_at is not null as category_archived, a.cost_minor::text as cost, a.residual_minor::text as residual,
    a.acquired_on::text as acquired_on, a.entry_date::text as entry_date, a.money_account_id, m.name as money_account, m.ledger_account as money_code, m.archived_at is not null as money_archived,
    a.reference, a.reason, a.details, a.status, a.requested_by, p.display_name as requested_by_name, to_json(a.requested_at)#>>'{}' as requested_at,
    q.display_name as decided_by_name, to_json(a.decided_at)#>>'{}' as decided_at, a.decision_note, a.asset_id
  from asset_additions a join asset_categories c on c.id = a.category_id left join money_accounts m on m.id = a.money_account_id
  left join users p on p.id = a.requested_by left join users q on q.id = a.decided_by`;

function out(r: Row, actor: Actor) {
  const mine = r.requested_by === actor.userId;
  return {
    id: r.id, kind: r.kind, name: r.name, category: r.category, cost: Number(r.cost), residual: Number(r.residual), acquiredOn: r.acquired_on, entryDate: r.entry_date,
    paidFrom: r.money_account, reference: r.reference, reason: r.reason, serialNumber: r.details.serialNumber ?? null, status: r.status,
    requestedBy: r.requested_by_name ?? 'Someone who has left', requestedAt: r.requested_at, decidedBy: r.decided_by_name, decidedAt: r.decided_at, note: r.decision_note,
    assetId: r.asset_id, mine,
    canDecide: r.status === 'pending' && actor.can('assets', 'approve') && (!mine || actor.isOwner),
    canWithdraw: r.status === 'pending' && mine,
  };
}

async function additionRow(sql: Sql, id: string): Promise<Row> {
  if (!isUuid(id)) throw notFound('Asset');
  await sql.query(`select 1 from asset_additions where id = $1::uuid for update`, [id]);
  const { rows } = await sql.query<Row>(`${SELECT} where a.id = $1::uuid`, [id]);
  if (!rows[0]) throw notFound('Asset');
  return rows[0];
}

/** Assets with no bill that were asked for, newest first; and what the form needs to ask for one. */
export async function listAdditions(sql: Sql, actor: Actor) {
  assertCan(actor, 'assets', 'view');
  const { rows } = await sql.query<Row>(`${SELECT} order by a.status = 'pending' desc, a.requested_at desc limit 200`);
  const add = actor.can('assets', 'create');
  const { rows: accounts } = add
    ? await sql.query<{ id: string; name: string }>(`select id, name from money_accounts where archived_at is null and kind = any($1::text[]) and currency = 'KES' order by ledger_account`, [PAYS])
    : { rows: [] };
  const { rows: lock } = await sql.query<{ d: string }>(`select locked_through::text as d from period_locks`);
  return {
    additions: rows.map((r) => out(r, actor)),
    /** Accounts it can be paid from: names only. */
    accounts,
    limit: await capitalisationLimit(sql),
    /** The first day still open in the books, or null when nothing is locked. */
    openFrom: lock[0] ? addDays(lock[0].d, 1) : null,
    /** Recorded straight away (the company's owner), or sent for someone else's approval. */
    alone: actor.isOwner && actor.can('assets', 'approve'),
    can: { add },
  };
}

function assertOpenFor(locked: string | null | undefined, date: string) {
  if (locked && date <= locked) {
    throw unprocessable('PERIOD_LOCKED', `The books are locked through ${locked}. Give a later date for it to go into the books: the day it was acquired stays as it is.`);
  }
}

/** Record an asset with no bill, or ask for one: see the top of this file for which. */
export async function requestAddition(sql: Sql, deps: Deps, actor: Actor, input: AssetDetailsInput & {
  kind?: unknown; categoryId?: unknown; cost?: unknown; acquiredOn?: unknown; entryDate?: unknown; moneyAccountId?: unknown; reference?: unknown; reason?: unknown;
}) {
  assertCan(actor, 'assets', 'create');
  const kind = input?.kind as Kind;
  if (!KINDS.includes(kind)) throw badRequest('INVALID_KIND', 'Say whether the owners brought it in, or the company paid for it');
  const d = cleanDetails(input);
  const cost = assertAmount(input.cost, 'Cost');
  if (d.residual >= cost) throw badRequest('INVALID_AMOUNT', 'The residual value is less than the cost');
  const acquiredOn = assertDate(input.acquiredOn, kind === 'owner' ? 'The date it came in' : 'The date it was bought');
  const entryDate = input.entryDate === undefined || input.entryDate === null || input.entryDate === '' ? acquiredOn : assertDate(input.entryDate, 'The date it goes into the books');
  const today = kenyaDate(deps.now());
  if (acquiredOn > today || entryDate > today) throw badRequest('INVALID_DATE', 'The date can’t be in the future');
  if (entryDate < acquiredOn) throw badRequest('INVALID_DATE', 'It can’t go into the books before the company had it');
  const reference = optionalText(input.reference, 100, 'Reference');
  const reason = reasonText(input.reason, kind === 'owner' ? 'who brought it in and how its worth was set' : 'why there is no bill');

  await lockCompany(sql, actor.companyId);
  const limit = await capitalisationLimit(sql);
  if (cost <= limit) throw tooSmall(cost, limit);
  const category = await categoryFor(sql, deps, actor, input.categoryId);
  let account: string | null = null;
  if (kind === 'paid') {
    const { rows } = isUuid(input.moneyAccountId)
      ? await sql.query<{ id: string }>(`select id from money_accounts where id = $1::uuid and archived_at is null and kind = any($2::text[]) and currency = 'KES'`, [input.moneyAccountId, PAYS])
      : { rows: [] };
    if (!rows[0]) throw badRequest('MONEY_ACCOUNT_REQUIRED', 'Choose the bank, M-Pesa or Wise account it was paid from');
    account = rows[0].id;
  } else if (input.moneyAccountId) {
    throw badRequest('INVALID_MONEY_ACCOUNT', 'Something the owners brought in is not paid for from an account');
  }
  assertOpenFor((await ledgerFor(sql, actor.companyId)).periodLockedThrough, entryDate);

  const id = deps.newId();
  const details = Object.fromEntries(Object.entries({
    tag: d.tag, serialNumber: d.serialNumber, location: d.location, condition: d.condition, warrantyEnd: d.warrantyEnd, insuranceEnd: d.insuranceEnd, notes: d.notes,
  }).filter(([, v]) => v !== null && v !== undefined));
  await sql.query(
    `insert into asset_additions (id, company_id, kind, name, category_id, cost_minor, residual_minor, acquired_on, entry_date, money_account_id, reference, reason, details, requested_by)
     values ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::bigint, $7::bigint, $8::date, $9::date, $10::uuid, $11, $12, $13::jsonb, $14::uuid)`,
    [id, actor.companyId, kind, d.name, category.id, cost, d.residual, acquiredOn, entryDate, account, reference, reason, JSON.stringify(details), actor.userId],
  );
  // The company's owner has nobody above them: recorded and approved in one step, marked by the one name.
  if (actor.isOwner && actor.can('assets', 'approve')) return approve(sql, deps, actor, await additionRow(sql, id), null);
  await audit(sql, actor, 'asset.addition_requested', 'asset_addition', id, { name: d.name, kind, cost, acquiredOn, entryDate, reason });
  return { asset: null, addition: out(await additionRow(sql, id), actor) };
}

/** Post it and put it in the register. The caller has checked who may, and holds the company lock. */
async function approve(sql: Sql, deps: Deps, actor: Actor, r: Row, note: string | null) {
  const cost = Number(r.cost);
  const limit = await capitalisationLimit(sql);
  if (cost <= limit) throw tooSmall(cost, limit);
  if (r.category_archived) throw conflict('CATEGORY_ARCHIVED', `The category ${r.category} is no longer in use. Decline this, and ask again with another.`);
  if (r.kind === 'paid' && (r.money_archived || !r.money_code)) throw conflict('ACCOUNT_ARCHIVED', `${r.money_account} is archived. Decline this, and ask again with another account.`);
  const ledger = await ledgerFor(sql, actor.companyId);
  assertOpenFor(ledger.periodLockedThrough, r.entry_date);
  const entryId = await postEntry(sql, deps, ledger, actor, ledgerCall(() => unbilledAssetEntry({
    id: r.id, date: r.entry_date, name: r.name, cost, account: r.asset_account, from: r.kind === 'owner' ? { kind: 'owner' } : { kind: 'paid', account: r.money_code! },
    reference: r.reference, preparedBy: r.requested_by, ...(r.requested_by !== actor.userId ? { approvedBy: actor.userId } : {}),
  })));
  const assetId = deps.newId();
  const x = r.details;
  const tag = x.tag ?? (await nextTags(sql, 1))[0]!;
  await insertAsset(sql, actor, {
    id: assetId, tag, categoryId: r.category_id, cost, acquiredOn: r.acquired_on, origin: r.kind, supplierId: null, billId: null, billLine: null, accumulated: 0, through: null, entryId,
    details: {
      name: r.name, tag: x.tag ?? null, serialNumber: x.serialNumber ?? null, location: x.location ?? null, condition: x.condition ?? 'good',
      warrantyEnd: x.warrantyEnd ?? null, insuranceEnd: x.insuranceEnd ?? null, notes: x.notes ?? null, residual: Number(r.residual),
    },
  });
  await sql.query(
    `update asset_additions set status = 'approved', decided_by = $2::uuid, decided_at = now(), decision_note = $3, asset_id = $4::uuid, journal_entry_id = $5::uuid where id = $1::uuid`,
    [r.id, actor.userId, note, assetId, entryId],
  );
  await audit(sql, actor, 'asset.added_without_bill', 'asset', assetId, {
    tag, name: r.name, kind: r.kind, cost, acquiredOn: r.acquired_on, entryDate: r.entry_date, paidFrom: r.money_account, reason: r.reason, requestedBy: r.requested_by,
  }, 'asset.added');
  return { asset: await getAsset(sql, deps, actor, assetId), addition: out(await additionRow(sql, r.id), actor) };
}

/** Approve or decline an asset somebody asked for. Never your own, unless you are the company's owner. */
export async function decideAddition(sql: Sql, deps: Deps, actor: Actor, id: string, input: { approve?: unknown; note?: unknown }) {
  assertCan(actor, 'assets', 'approve');
  if (typeof input?.approve !== 'boolean') throw badRequest('INVALID_DECISION', 'Approve or decline');
  const note = optionalText(input.note, 300, 'Note');
  await lockCompany(sql, actor.companyId);
  const r = await additionRow(sql, id);
  if (r.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This has already been decided');
  if (r.requested_by === actor.userId && !actor.isOwner) throw forbidden('You asked for this asset, so someone else must approve it.');
  if (input.approve) return approve(sql, deps, actor, r, note);
  if (!note || note.length < 3) throw badRequest('REASON_REQUIRED', 'Say why it is declined');
  await sql.query(`update asset_additions set status = 'declined', decided_by = $2::uuid, decided_at = now(), decision_note = $3 where id = $1::uuid`, [id, actor.userId, note]);
  await audit(sql, actor, 'asset.addition_declined', 'asset_addition', id, { name: r.name, note, requestedBy: r.requested_by });
  return { asset: null, addition: out(await additionRow(sql, id), actor) };
}

/** The person who asked takes it back before anyone decides. */
export async function withdrawAddition(sql: Sql, actor: Actor, id: string) {
  assertCan(actor, 'assets', 'create');
  await lockCompany(sql, actor.companyId);
  const r = await additionRow(sql, id);
  if (r.requested_by !== actor.userId) throw forbidden('Only the person who asked can withdraw it.');
  if (r.status !== 'pending') throw conflict('ALREADY_DECIDED', 'This has already been decided');
  await sql.query(`update asset_additions set status = 'withdrawn', decided_by = $2::uuid, decided_at = now() where id = $1::uuid`, [id, actor.userId]);
  await audit(sql, actor, 'asset.addition_withdrawn', 'asset_addition', id, { name: r.name });
  return { asset: null, addition: out(await additionRow(sql, id), actor) };
}
