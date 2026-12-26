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
 * Migration 0060 on a database where people have already decided payments, upgraded the way production
 * is: by the runner, as an ordinary owner role. Every payment a person confirmed, set aside or took back
 * ends with the decision it would have had, its one-time key spent; the books and everyone's grants stay
 * as they were; and the migration stops if any is left out. What was decided before can then be undone.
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
const NAME = files.find((f) => f.name.startsWith('0060'))!.name;
const upgrade = (pg: PGlite, sql: (s: string) => string = (s) => s) => asOwner(pg, () => applyMigrations(asClient(pg), { files: files.map((f) => (f.name === NAME ? { ...f, sql: sql(f.sql) } : f)), log: quiet }));

async function before() {
  const pg = new PGlite();
  await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                 create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
  await asOwner(pg, () => applyMigrations(asClient(pg), { files: files.filter((f) => f.name < '0060'), log: quiet }));
  // Today's API asks when a membership ends (0065): lent, and taken back before the upgrade.
  await pg.exec(`alter table memberships add column expires_at timestamptz, add column is_agent boolean not null default false`);
  const clock = { ms: Date.parse('2026-12-10T08:00:00Z') };
  const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock.ms), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
  const app = buildApp(deps);
  await app.ready();
  open.push({ close: async () => { await app.close(); await pg.close(); } });
  const o = await onboard({ app, clock, pg } as unknown as Kit, 'ian@decided.co.ke', 'Decided Ltd');
  const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id as string;
  // Today's API reads an invoice's trips (0063) and its client's credit (0064), which this older database has no place for: lent for the one invoice.
  await pg.exec(`create table invoice_trips (invoice_id uuid, line_no integer, trip_id uuid, km numeric, amount_minor bigint, released_at timestamptz); grant select on invoice_trips to axyon_app;
                 create function credit_used_later(uuid) returns boolean language sql as 'select false'; create function credit_counts(uuid) returns boolean language sql as 'select false'; create function credit_left(uuid) returns bigint language sql as 'select 0::bigint'`);
  const inv = (await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }] })).body as { id: string };
  await pg.exec(`drop table invoice_trips; drop function credit_used_later(uuid), credit_counts(uuid), credit_left(uuid)`);
  await pg.exec(`alter table memberships drop column expires_at, drop column is_agent`);
  const account = async (kind: string) => (await pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = $2`, [o.companyId, kind])).rows[0]!.id;
  const [bank, mpesa] = [await account('bank'), await account('mpesa')];
  let n = 0;
  /** A payment as the code before this part left it: written straight in, with what it was put against. */
  const pay = async (state: 'confirmed' | 'reversed' | 'set_aside' | 'to_confirm', origin: 'hand' | 'mpesa', by: string | null, amount = 11_600) => {
    n += 1;
    const [id, receipt, entry, key] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const decided = state !== 'to_confirm';
    const aside = state === 'set_aside';
    let attempt: string | null = null;
    if (origin === 'mpesa') {
      attempt = (await pg.query<{ id: string }>(`insert into payment_attempts (company_id, invoice_id, provider, reference, amount_minor, status, checkout_id, provider_reference, detail) values ($1, $2, 'mpesa', $3, $4, 'resolved', $5, $6, $7::jsonb) returning id`,
        [o.companyId, inv.id, `AXPdone${String(n).padStart(4, '0')}`, amount, `ws_CO_DONE${n}`, `SKDONE000${n}`, JSON.stringify({ reason: 'amount differs', callbackAmount: amount / 100 })])).rows[0]!.id;
    }
    await pg.query('begin');
    await pg.query(`insert into arrivals (id, company_id, money_account_id, amount_minor, arrived_on, state, origin, client_id, prepared_by, attempt_id, review_case, confirmed_by, confirmed_at, confirm_key, confirm_digest, set_aside_reason, set_aside_by, set_aside_at, reversed_by, reversed_at)
      values ($1, $2, $3, $4, '2026-12-05', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [id, o.companyId, origin === 'hand' ? bank : mpesa, amount, state, origin, decided && !aside ? clientId : null, origin === 'hand' ? o.userId : null, attempt, origin === 'mpesa' ? 'amount_differs' : null,
        decided && !aside ? by : null, decided && !aside ? '2026-12-06T09:00:00Z' : null, origin === 'mpesa' && decided && by ? key : null, origin === 'mpesa' && decided && by ? Buffer.alloc(32, 7) : null,
        aside ? 'provider_says_not_paid' : null, aside ? by : null, aside ? '2026-12-06T10:00:00Z' : null, state === 'reversed' ? by : null, state === 'reversed' ? '2026-12-07T09:00:00Z' : null]);
    await pg.query(`insert into arrival_refs (company_id, arrival_id, scope, reference, kind, added_by, released_at) values ($1, $2, $3, $4, $5, $6, $7)`,
      [o.companyId, id, origin === 'hand' ? `bank:${bank}` : 'mpesa', `SKDONE000${n}`, origin === 'hand' ? 'typed' : 'mpesa_code', origin === 'hand' ? o.userId : null, state === 'reversed' ? '2026-12-07T09:00:00Z' : null]);
    await pg.query(`insert into arrival_evidence (company_id, arrival_id, kind, rank, attempt_id, added_by) values ($1, $2, $3, $4, $5, $6)`, [o.companyId, id, origin === 'hand' ? 'typed' : 'provider', origin === 'hand' ? 4 : 1, attempt, origin === 'hand' ? o.userId : null]);
    if (state === 'confirmed') {
      await pg.query(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by) select $1, $2, coalesce(max(seq), 0) + 1, '2026-12-05', 'Payment', 'receipt', $3, $4, $5 from journal_entries where company_id = $2`, [entry, o.companyId, receipt, inv.id, by ?? o.userId]);
      await pg.query(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor, client) values ($1, $2, 1, $4, $3, 0, null), ($1, $2, 2, '1100', 0, $3, null)`, [o.companyId, entry, amount, origin === 'hand' ? '1010' : '1020']);
      await pg.query(`insert into receipts (id, company_id, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, match_kind, journal_entry_id, created_by, number, arrival_id) values ($1, $2, $3, '2026-12-05', $4, $5, $6, 0, 0, 'partial', $7, $8, $9, $10)`,
        [receipt, o.companyId, inv.id, origin === 'hand' ? 'bank' : 'mpesa', `SKDONE000${n}`, amount, entry, by ?? o.userId, `RCT-2026-00${10 + n}`, id]);
      await pg.query(`insert into arrival_allocations (company_id, arrival_id, kind, amount_minor, receipt_id, account_code, journal_entry_id) values ($1, $2, 'invoice', $3, $4, '1100', $5)`, [o.companyId, id, amount, receipt, entry]);
    }
    await pg.query('commit');
    return { id, key };
  };
  const ids = {
    typed: await pay('confirmed', 'hand', o.userId), online: await pay('confirmed', 'mpesa', o.userId), itself: await pay('confirmed', 'mpesa', null),
    back: await pay('reversed', 'hand', o.userId), aside: await pay('set_aside', 'mpesa', o.userId), waits: await pay('to_confirm', 'mpesa', null),
  };
  await pg.query(`update invoices set status = 'part_paid' where id = $1`, [inv.id]);
  return { pg, o, ids, inv };
}
const books = async (pg: PGlite) => (await pg.query(`select account_code, sum(debit_minor)::text as d, sum(credit_minor)::text as c from journal_lines group by 1 order by 1`)).rows;
const grants = async (pg: PGlite) => (await pg.query(`select r.name, p.module, p.action from role_permissions p join roles r on r.id = p.role_id order by 1, 2, 3`)).rows;

describe('0060 on a database with payments people have decided', () => {
  it('gives each its decision, with its key; posts nothing; and lets it be undone', async () => {
    const { pg, o, ids } = await before();
    const was = [await books(pg), await grants(pg)];
    await upgrade(pg);
    const kinds = async (id: string) => (await pg.query<{ kind: string; key: string | null }>(`select kind, key from arrival_decisions where arrival_id = $1 order by seq`, [id])).rows;
    expect(await kinds(ids.typed.id)).toEqual([{ kind: 'confirmed', key: null }]);
    expect(await kinds(ids.online.id)).toEqual([{ kind: 'confirmed', key: ids.online.key }]);
    expect(await kinds(ids.back.id)).toEqual([{ kind: 'confirmed', key: null }, { kind: 'undone', key: null }]);
    expect(await kinds(ids.aside.id)).toEqual([{ kind: 'set_aside', key: ids.aside.key }]);
    // Axyon's own, and what still waits, have none.
    expect([await kinds(ids.itself.id), await kinds(ids.waits.id)]).toEqual([[], []]);
    expect([await books(pg), await grants(pg)]).toEqual(was);
    expect((await pg.query(`select relname from pg_class where relrowsecurity and not relforcerowsecurity`)).rows).toEqual([]);

    const undo = async (id: string) => {
      const plan = await o.c.post(`${o.base}/arrivals/${id}/undo/plan`);
      return plan.status === 200 ? o.c.post(`${o.base}/arrivals/${id}/undo`, { reason: 'Put against the wrong invoice', stamp: plan.body.stamp }) : plan;
    };
    const done = await undo(ids.online.id);
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ state: 'to_confirm' });
    expect((await undo(ids.itself.id)).body.error.code).toBe('RECORDED_BY_AXYON');
    expect((await o.c.post(`${o.base}/arrivals/${ids.aside.id}/reopen`, { reason: 'It came after all' })).body.state).toBe('to_confirm');
  }, 60_000);

  it('stops, changing nothing, if a decided payment is left without', async () => {
    const { pg } = await before();
    await expect(upgrade(pg, (s) => s.replace(`from arrivals where state = 'set_aside' order by`, `from arrivals where state = 'set_aside' and false order by`))).rejects.toThrow(/Backfill left 1 decided/);
    expect((await pg.query(`select to_regclass('arrival_decisions') as t`)).rows).toEqual([{ t: null }]);
  }, 60_000);
});
