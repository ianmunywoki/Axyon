import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/index.js';

// Migration 0009: a subscription that is never charged (a private deployment's own company).
// Proves the migration is safe to apply over existing data, that code from before it keeps working,
// and that the database refuses every state that could block such a company.

const MIGRATION = '0009_no_charge_subscription.sql';
const W = '00000000-0000-4000-8000-000000000001';
const S_TRIAL = '00000000-0000-4000-8000-000000000011';
const S_PAST_DUE = '00000000-0000-4000-8000-000000000012';
const S_CANCELLED = '00000000-0000-4000-8000-000000000013';
const S_FREE = '00000000-0000-4000-8000-000000000021';
const COMPANY = '00000000-0000-4000-8000-0000000000a1';
const USER = '00000000-0000-4000-8000-000000000101';

let db: PGlite;

const subs = async () => (await db.query(`select id, plan, status, trial_ends_at::text as trial_ends_at, no_charge from subscriptions order by id`)).rows;

/** Every migration before 0009, and 0009 itself. Later migrations play no part in this file. */
function split() {
  const all = migrations();
  const at = all.findIndex((m) => m.name === MIGRATION);
  expect(at).toBeGreaterThan(0);
  return { earlier: all.slice(0, at), migration: all[at]! };
}

beforeAll(async () => {
  db = new PGlite();
  // A database as it stood before this migration, holding subscriptions in every state.
  for (const m of split().earlier) await db.exec(m.sql);
  await db.exec(`
    insert into workspaces (id, name) values ('${W}', 'Existing workspace');
    insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at) values
      ('${S_TRIAL}', '${W}', 'growth', 'trialing', 'billing@example.org', '2026-12-31'),
      ('${S_PAST_DUE}', '${W}', 'starter', 'past_due', 'billing@example.org', null),
      ('${S_CANCELLED}', '${W}', 'business', 'cancelled', 'billing@example.org', '2026-01-31');
    insert into users (id, email, display_name) values ('${USER}', 'owner@example.org', 'Owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${COMPANY}', '${W}', '${S_TRIAL}', 'Existing Ltd', '${USER}');
  `);
});

afterAll(async () => {
  await db.close();
});

describe('migration 0009: the no-charge subscription', () => {
  it('applies over existing subscriptions and leaves each exactly as it was, charged as before', async () => {
    const before = (await db.query<Record<string, unknown>>(`select id, plan, status, trial_ends_at::text as trial_ends_at from subscriptions order by id`)).rows;
    expect(before).toHaveLength(3);
    await db.exec(split().migration.sql);
    expect(await subs()).toEqual(before.map((row) => ({ ...row, no_charge: false })));
    // The company on the trial subscription is untouched too.
    expect((await db.query(`select legal_name from companies where subscription_id = $1`, [S_TRIAL])).rows).toEqual([{ legal_name: 'Existing Ltd' }]);
  });

  it('keeps code from before the migration working: an insert that never names the column', async () => {
    const id = '00000000-0000-4000-8000-000000000014';
    await db.query(`insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at) values ($1, $2, 'starter', 'trialing', 'new@example.org', '2027-01-01')`, [id, W]);
    const { rows } = await db.query(`select status, no_charge from subscriptions where id = $1`, [id]);
    expect(rows).toEqual([{ status: 'trialing', no_charge: false }]);
    // A charged subscription still moves between every state, as before.
    for (const status of ['active', 'past_due', 'cancelled', 'trialing']) await db.query(`update subscriptions set status = $2 where id = $1`, [id, status]);
  });

  it('accepts a no-charge subscription only as active, with no trial date', async () => {
    await db.query(`insert into subscriptions (id, workspace_id, plan, status, billing_email, no_charge) values ($1, $2, 'enterprise', 'active', 'owner@example.org', true)`, [S_FREE, W]);
    const refused = /subscriptions_no_charge_stays_active/;
    const insert = (status: string, trial: string | null) =>
      db.query(`insert into subscriptions (workspace_id, plan, status, billing_email, trial_ends_at, no_charge) values ($1, 'enterprise', $2, 'owner@example.org', $3, true)`, [W, status, trial]);
    await expect(insert('trialing', '2027-01-01')).rejects.toThrow(refused);
    await expect(insert('trialing', null)).rejects.toThrow(refused);
    await expect(insert('past_due', null)).rejects.toThrow(refused);
    await expect(insert('cancelled', null)).rejects.toThrow(refused);
    await expect(insert('active', '2027-01-01')).rejects.toThrow(refused);
    // Leaving the status out falls to the default, 'trialing', which is refused too.
    await expect(db.query(`insert into subscriptions (workspace_id, plan, billing_email, no_charge) values ($1, 'enterprise', 'owner@example.org', true)`, [W])).rejects.toThrow(refused);
  });

  it('refuses to let a no-charge subscription expire, fall due, be cancelled or gain a trial date', async () => {
    const refused = /subscriptions_no_charge_stays_active/;
    for (const change of [`status = 'trialing'`, `status = 'past_due'`, `status = 'cancelled'`, `trial_ends_at = '2027-06-30'`]) {
      await expect(db.query(`update subscriptions set ${change} where id = $1`, [S_FREE]), change).rejects.toThrow(refused);
    }
    // Nor can a subscription that has lapsed be marked free without first being made active.
    await expect(db.query(`update subscriptions set no_charge = true where id = $1`, [S_PAST_DUE])).rejects.toThrow(refused);
    const { rows } = await db.query(`select status, trial_ends_at, no_charge from subscriptions where id = $1`, [S_FREE]);
    expect(rows).toEqual([{ status: 'active', trial_ends_at: null, no_charge: true }]);
  });

  it('gives no application role a way to mark a subscription free, or to change one at all', async () => {
    const as = (role: string, sql: string) =>
      db.transaction(async (tx) => {
        await tx.query(`set local role ${role}`);
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [COMPANY, USER]);
        return tx.query(sql);
      });
    for (const role of ['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public']) {
      await expect(as(role, `update subscriptions set no_charge = true, status = 'active', trial_ends_at = null`), role).rejects.toThrow(/permission denied/);
    }
    // A company's own people can read their subscription and see that it is charged.
    const seen = await as('axyon_app', `select no_charge from subscriptions`);
    expect(seen.rows).toEqual([{ no_charge: false }]);
  });
});
