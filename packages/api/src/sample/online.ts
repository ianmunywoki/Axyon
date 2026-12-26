import type { Deps } from '../deps.js';
import { newToken } from '../security/crypto.js';
import { keyContext, keyMark } from '../services/payment-keys.js';

interface Admin { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> }

/**
 * Made-up keys, live and open, put in as the database's administrator: for the local demo, whose "Paystack" is a
 * page of its own, and for tests that need money to have come in. A person can't do this: they go through the
 * switch, with a code for each step (services/payment-keys.ts). The keys are not anybody's.
 */
export async function connectPretendPaystack(pg: Admin, deps: Deps, companyId: string, ownerId: string, opts: { secret?: string; signing?: string | null; mpesa?: boolean } = {}): Promise<string> {
  const id = deps.newId();
  const secret = opts.secret ?? `sk_live_pretend${companyId.replace(/-/g, '')}`; // gitleaks:allow (made up)
  const signing = opts.signing === undefined ? 'whsec_pretendsigningsecret' : opts.signing; // gitleaks:allow (made up)
  await pg.query(`insert into payment_settings (company_id, hook_id, updated_by) values ($1::uuid, $2, $3::uuid) on conflict (company_id) do nothing`, [companyId, newToken().slice(0, 32), ownerId]);
  await pg.query(
    `insert into payment_keys (id, company_id, mode, secret_sealed, signing_sealed, last4, key_mark, signing_mark, address, added_by)
     values ($1::uuid, $2::uuid, 'live', $3, $4, $5, $6::bytea, $7::bytea, $8, $9::uuid)`,
    [id, companyId, deps.box.seal(secret, keyContext(companyId, id, 'secret')), signing ? deps.box.seal(signing, keyContext(companyId, id, 'signing')) : null, secret.slice(-4), keyMark(deps, secret), signing ? keyMark(deps, signing) : null, deps.publicUrl, ownerId]);
  await pg.query(
    `update payment_settings set paystack_on = true, paystack_live_since = now(), paystack_live_by = $2::uuid, paystack_live_key = $3::uuid, paystack_open_since = now(), paystack_open_by = $2::uuid,
            paystack_payout_account = coalesce(paystack_payout_account, (select m.id from money_accounts m where m.company_id = $1::uuid and m.kind = 'bank' and m.archived_at is null order by m.ledger_account limit 1)),
            mpesa_live_since = case when $4::boolean then now() else mpesa_live_since end
      where company_id = $1::uuid`, [companyId, ownerId, id, !!opts.mpesa]);
  return id;
}
