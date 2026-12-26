import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SecretBox } from '../src/security/crypto.js';
import { onboard, type Kit } from './gate2-kit.js';
import { confirm, openMoney, type Co } from './inbox-kit.js';

/**
 * Migration 0064 on a database where clients already have credit, upgraded the way production is: by the
 * runner, as an ordinary owner role. The books, the grants and every credit stay as they were; a credit made
 * before can be used and refunded after; and one used as its payment was decided still goes back only with it.
 */
const files = loadMigrations();
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
let close = async () => undefined as void;
afterAll(() => close());

describe('0064 on a database with credit in it', () => {
  it('changes nothing that is there, and opens what was made before', async () => {
    const pg = new PGlite();
    const upTo = async (keep: (name: string) => boolean) => {
      await pg.exec('set role axyon_owner');
      await applyMigrations(asClient(pg), { files: files.filter((f) => keep(f.name)), log: () => undefined });
      await pg.exec('reset role');
    };
    await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                   create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
    await upTo((n) => n < '0064');
    // Today's API reads whether a membership ends, and whether its holder is an AI agent (0065): lent until then.
    await pg.exec(`alter table memberships add column expires_at timestamptz, add column is_agent boolean not null default false`);
    const clock = { ms: Date.now() };
    const deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock.ms), passwordParams: { N: 2 ** 10, r: 8, p: 1 } });
    const app = buildApp(deps);
    await app.ready();
    close = async () => { await app.close(); await pg.close(); };
    const kit = { app, clock, pg, deps } as unknown as Kit;
    const day = (back: number) => new Date(Date.now() + 3 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
    const o = await onboard(kit, 'ian@before64.co.ke', 'Before Ltd');
    const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id as string;
    const co = { ...o, clientId, otherClientId: '' } as Co;
    const inv = async (date: string) => {
      const r = await o.c.post(`${o.base}/invoices`, { clientId, issueDate: date, termsDays: 14, lines: [{ description: 'Support', quantity: 1, rate: 10_000, vat: 'exempt', account: '4010' }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    // The invoice's page asks these of the database it has; here, for the invoice made before the upgrade only.
    const STUB = ['credit_used_later(uuid) returns boolean language sql as $$ select false $$', 'credit_counts(uuid) returns boolean language sql as $$ select false $$', 'credit_left(uuid) returns bigint language sql as $$ select 0::bigint $$'];
    for (const f of STUB) await pg.exec(`create function ${f}`);
    const kept = await openMoney(kit, co, 9_000, { on: day(3) });
    expect((await confirm(o.c, o.base, kept, { outcome: 'client_credit', clientId })).done.status).toBe(201);
    // Money that came before its invoice: held as credit and used on the invoice's day, in one decision.
    const later = await inv(day(1));
    const both = await openMoney(kit, co, 10_000, { on: day(3) });
    expect((await confirm(o.c, o.base, both, { outcome: 'invoices', invoiceIds: [later] })).done.status).toBe(201);

    for (const f of STUB) await pg.exec(`drop function ${f.split(' ')[0]}`);
    const look = async () => [
      (await pg.query(`select account_code, sum(debit_minor)::text as d, sum(credit_minor)::text as c from journal_lines group by 1 order by 1`)).rows,
      (await pg.query(`select r.name, p.module, p.action from role_permissions p join roles r on r.id = p.role_id order by 1, 2, 3`)).rows,
      (await pg.query(`select id, amount_minor::text as v from client_credits order by id`)).rows, (await pg.query(`select id, receipt_id from client_credit_uses order by id`)).rows,
      (await pg.query(`select id, status from invoices order by id`)).rows,
    ];
    await pg.exec(`alter table memberships drop column expires_at, drop column is_agent`);
    const was = await look();
    await upTo(() => true);
    expect(await look()).toEqual(was);
    expect((await pg.query(`select relname from pg_class where relrowsecurity and not relforcerowsecurity`)).rows).toEqual([]);

    const credit = (await o.c.get(`${o.base}/clients/${clientId}/credit`)).body;
    expect(credit).toMatchObject({ left: 9_000, uses: [{ amount: 10_000, canTakeBack: false }] });
    expect((await o.c.post(`${o.base}/credit-uses/${credit.uses[0].receiptId}/take-back`, { reason: 'Wrong one' })).body.error.code).toBe('WITH_ITS_PAYMENT');
    const next = await inv(day(0));
    const plan = (await o.c.post(`${o.base}/invoices/${next}/credit/plan`, { amount: 4_000 })).body;
    expect((await o.c.post(`${o.base}/invoices/${next}/credit`, { amount: 4_000, stamp: plan.stamp, requestKey: crypto.randomUUID() })).status).toBe(201);
    const bank = credit.accounts.find((a: { kind: string }) => a.kind === 'bank').id;
    const asked = await o.c.post(`${o.base}/refunds`, { creditId: credit.credits.find((c: { left: number }) => c.left > 0).id, amount: 5_000, accountId: bank, reason: 'Paid twice', requestKey: crypto.randomUUID() });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect((await o.c.get(`${o.base}/clients/${clientId}/credit`)).body.left).toBe(0);
    // The decision that used its credit at once is still undone whole.
    const undo = (await o.c.post(`${o.base}/arrivals/${both}/undo/plan`)).body;
    expect((await o.c.post(`${o.base}/arrivals/${both}/undo`, { reason: 'Put against the wrong one', stamp: undo.stamp })).body).toMatchObject({ state: 'to_confirm' });
  }, 90_000);
});
