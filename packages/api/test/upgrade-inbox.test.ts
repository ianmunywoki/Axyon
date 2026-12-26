import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SecretBox } from '../src/security/crypto.js';
import { onboard, type Kit } from './gate2-kit.js';

/**
 * Migration 0053 on a database that already holds online payments waiting for a person, upgraded the
 * way production is: by the runner, as an ordinary owner role. Every held payment whose amount in
 * shillings is known must end with exactly one arrival, for the amount its provider gave; the others
 * stay as they were; nothing is posted; and the migration stops if any is left out.
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const open: { close: () => Promise<void> }[] = [];
afterAll(async () => {
  for (const x of open) await x.close();
});
async function asOwner<T>(pg: PGlite, fn: () => Promise<T>): Promise<T> {
  await pg.exec('set role axyon_owner');
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}
const files = loadMigrations();
const upgrade = (pg: PGlite, sql?: (s: string) => string) =>
  asOwner(pg, () => applyMigrations(asClient(pg), { files: files.map((f) => (sql && f.name === '0053_inbox.sql' ? { ...f, sql: sql(f.sql) } : f)).filter((f) => f.name <= '0053_inbox.sql'), log: quiet }));
/** The rest, as production has them before the API starts. */
const newest = (pg: PGlite) => asOwner(pg, () => applyMigrations(asClient(pg), { files, log: quiet }));

async function before() {
  const pg = new PGlite();
  await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                 create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
  await asOwner(pg, () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0053'), log: quiet }));
  // Today's API asks when a membership ends (0065): lent, and taken back before the upgrade.
  await pg.exec(`alter table memberships add column expires_at timestamptz, add column is_agent boolean not null default false`);
  const clock = { ms: Date.parse('2026-12-10T08:00:00Z') };
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock.ms), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
  const app = buildApp(deps);
  await app.ready();
  open.push({ close: async () => { await app.close(); await pg.close(); } });
  const o = await onboard({ app, clock, pg } as unknown as Kit, 'ian@held.co.ke', 'Held Ltd');
  const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id;
  // Today's API writes a line's foreign amount (0059) and reads an invoice's trips (0063) and its client's credit (0064), which this older database has no place for: lent for the one invoice.
  await pg.exec(`alter table journal_lines add column fx_currency char(3), add column fx_amount_minor bigint; alter table journal_entries add column fx_value_reason text;
                 create table invoice_trips (invoice_id uuid, line_no integer, trip_id uuid, km numeric, amount_minor bigint, released_at timestamptz); grant select on invoice_trips to axyon_app;
                 create function credit_used_later(uuid) returns boolean language sql as 'select false'; create function credit_counts(uuid) returns boolean language sql as 'select false'; create function credit_left(uuid) returns bigint language sql as 'select 0::bigint'`);
  const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] })).body;
  await pg.exec(`alter table journal_lines drop column fx_currency, drop column fx_amount_minor; alter table journal_entries drop column fx_value_reason; drop table invoice_trips; drop function credit_used_later(uuid), credit_counts(uuid), credit_left(uuid)`);
  await pg.exec(`alter table memberships drop column expires_at, drop column is_agent`);
  // A payment typed by hand under the old rules, holding the code one of the held ones came with.
  const mpesa = (await pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'mpesa'`, [o.companyId])).rows[0]!.id;
  const hand = randomUUID();
  await pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, prepared_by, confirmed_by, confirmed_at, reversed_by, reversed_at) values ($1, $2, $3, 11600, '2026-12-05', 'reversed', 'hand', $4, $4, now(), $4, now())`, [hand, o.companyId, mpesa, o.userId]);
  await pg.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by) values ($1, $2, 'mpesa', 'SKHELD0009', 'typed', $3)`, [o.companyId, hand, o.userId]);
  let n = 0;
  const attempt = async (provider: string, detail: object, code: string | null = null, status = 'needs_review') => {
    n += 1;
    return (await pg.query<{ id: string }>(
      `insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, checkout_id, provider_reference, detail, updated_at) values ($1, $2, $3, $4, 116000, $5, $6, $7, $8::jsonb, '2026-12-08T22:30:00Z') returning id`,
      [o.companyId, inv.id, provider, `AXPheld${String(n).padStart(4, '0')}`, status, provider === 'mpesa' ? `ws_CO_HELD${n}` : null, code, JSON.stringify(detail)])).rows[0]!.id;
  };
  const paystack = (o2: object) => ({ paystack: { currency: 'KES', amount: 58_000, domain: 'live', expected: 116_000, expectedDomain: 'live', ...o2 } });
  const ids = {
    differs: await attempt('paystack', paystack({})),
    test: await attempt('paystack', paystack({ domain: 'test' })),
    usd: await attempt('paystack', paystack({ currency: 'USD' })),
    callback: await attempt('mpesa', { reason: 'amount differs', callbackAmount: 580.5 }, 'SKHELD0001'),
    silent: await attempt('mpesa', { reason: 'paid but not confirmed in time' }),
    asked: await attempt('mpesa', { reason: 'paid but not confirmed in time', queryResult: '0' }),
    disagree: await attempt('mpesa', { reason: 'callback and status query disagree', callbackAmount: 1160 }, 'SKHELD0002'),
    clash: await attempt('mpesa', { reason: 'already recorded' }, 'SKHELD0009'),
    odd: await attempt('mpesa', {}),
    done: await attempt('mpesa', { reason: 'amount differs', callbackAmount: 5 }, 'SKHELD0003', 'dismissed'),
  };
  await pg.query(`insert into payment_events (company_id, provider, event_key, body) values ($1, 'mpesa', 'k1', '{"CheckoutRequestID": "ws_CO_HELD4", "TransactionDate": 20261203235900}')`, [o.companyId]);
  return { pg, o, ids, hand };
}
const books = async (pg: PGlite) => (await pg.query(`select account_code, sum(debit_minor)::text as d, sum(credit_minor)::text as c from journal_lines group by 1 order by 1`)).rows;
const grants = async (pg: PGlite) => (await pg.query(`select r.name, p.module, p.action from role_permissions p join roles r on r.id = p.role_id order by 1, 2, 3`)).rows;

describe('0053 on a database with online payments held for a person', () => {
  it('gives each its arrival for the provider’s amount, posts nothing, and changes nobody’s grants', async () => {
    const { pg, o, ids, hand } = await before();
    const was = [await books(pg), await grants(pg)];
    await upgrade(pg);
    const { rows } = await pg.query<{ id: string; amount: number; review_case: string; on: string; rank: number; clash: string | null; refs: string[] | null }>(
      `select a.attempt_id as id, a.amount_minor::int as amount, a.review_case, a.arrived_on::text as on, a.clash_arrival_id as clash, (select rank from arrival_evidence e where e.arrival_id = a.id) as rank,
              (select array_agg(f.kind order by f.kind) from arrival_refs f where f.arrival_id = a.id) as refs from arrivals a where a.state = 'to_confirm'`);
    const by = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, rows.find((r) => r.id === id)]));
    // 22:30 UTC on the 8th is the 9th in Nairobi; M-Pesa's own date is used where it is known.
    expect(by.differs).toMatchObject({ amount: 58_000, review_case: 'amount_differs', on: '2026-12-09', rank: 1, refs: ['axyon'] });
    expect(by.test).toMatchObject({ review_case: 'test_payment' });
    expect(by.callback).toMatchObject({ amount: 58_050, on: '2026-12-03', rank: 1, refs: ['checkout_id', 'mpesa_code'] });
    expect(by.asked).toMatchObject({ amount: 116_000, review_case: 'not_confirmed', rank: 1 });
    expect(by.disagree).toMatchObject({ amount: 116_000, review_case: 'provider_disagrees', rank: 3 });
    expect(by.clash).toMatchObject({ amount: 116_000, review_case: 'already_recorded', clash: hand, refs: ['checkout_id'] });
    expect([by.usd, by.silent, by.odd, by.done]).toEqual([undefined, undefined, undefined, undefined]);
    expect(rows).toHaveLength(6);
    expect((await pg.query(`select distinct status from payment_attempts where status <> 'dismissed'`)).rows).toEqual([{ status: 'needs_review' }]);
    expect([await books(pg), await grants(pg)]).toEqual(was);
    // FORCE is back on every table it was lifted from, and those with no amount are still listed.
    expect((await pg.query(`select relname from pg_class where relrowsecurity and not relforcerowsecurity`)).rows).toEqual([]);
    await newest(pg);
    const list = (await o.c.get(`${o.base}/arrivals/to-confirm`)).body;
    expect([list.count, list.held.length]).toEqual([6, 3]);
  }, 60_000);

  it('goes on when a company has no account in use for that provider: the payment is listed, and arrives once there is one', async () => {
    const { pg, o, ids } = await before();
    await pg.query(`update money_accounts set archived_at = now() where company_id = $1 and kind = 'paystack'`, [o.companyId]);
    await upgrade(pg);
    await newest(pg);
    const list = (await o.c.get(`${o.base}/arrivals/to-confirm`)).body;
    expect(list.count).toBe(4);
    expect(list.held.map((h: { attemptId: string }) => h.attemptId)).toEqual(expect.arrayContaining([ids.differs, ids.test, ids.usd]));
    const r = await o.c.post(`${o.base}/payments/review/${ids.test}/dismiss`, { reason: 'test_payment' });
    expect([r.status, r.body.error.code]).toEqual([409, 'REASON_DOES_NOT_FIT']);
  }, 60_000);

  it('stops, changing nothing, if one with a known amount is left without', async () => {
    const { pg } = await before();
    await expect(upgrade(pg, (s) => s.replace(`where status = 'needs_review' order by company_id`, `where status = 'needs_review' and provider = 'paystack' order by company_id`))).rejects.toThrow(/Backfill left 4 held/);
    expect((await pg.query(`select 1 from information_schema.columns where table_name = 'arrivals' and column_name = 'attempt_id'`)).rows).toEqual([]);
  }, 60_000);
});
