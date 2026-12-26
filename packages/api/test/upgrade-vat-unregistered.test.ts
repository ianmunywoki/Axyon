import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SecretBox } from '../src/security/crypto.js';
import { onboard, type Kit } from './gate2-kit.js';

/**
 * The VAT guard on a database where a company charged VAT and never ticked "Registered for VAT",
 * upgraded the way production is: by the runner, as an ordinary owner role. Nothing it issued changes;
 * Home warns it; what repeats waits and says why; and the query in docs/DEPLOY.md finds it beforehand.
 */
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const open: { close: () => Promise<void> }[] = [];
afterAll(async () => {
  for (const x of open) await x.close();
});
const files = loadMigrations();
const GUARD = files.find((f) => f.name.includes('vat_unregistered'))!.name;

describe('a company from before the rule', () => {
  it('that charged VAT and never ticked the box is warned, and loses nothing', async () => {
    const pg = new PGlite();
    await pg.exec(`create role axyon_owner nosuperuser nocreatedb nocreaterole nobypassrls; create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin;
                   create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; alter schema public owner to axyon_owner;`);
    const migrate = async (some: typeof files) => {
      await pg.exec('set role axyon_owner');
      try {
        return (await applyMigrations(asClient(pg), { files: some, log: () => undefined })).applied;
      } finally {
        await pg.exec('reset role');
      }
    };
    await migrate(files.filter((f) => f.name < GUARD));
    // Today's API asks when a membership ends, which came later: lent, and taken back before the upgrade.
    await pg.exec(`alter table memberships add column expires_at timestamptz, add column is_agent boolean not null default false`);
    // And whether the company is closed (TB-1): none is.
    await pg.exec(`create function company_is_closed() returns boolean language sql as 'select false'`);
    const clock = { ms: Date.parse('2026-12-10T08:00:00Z') };
    const app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock.ms), passwordParams: { N: 2 ** 10, r: 8, p: 1 } }));
    await app.ready();
    open.push({ close: async () => { await app.close(); await pg.close(); } });

    const o = await onboard({ app, clock, pg } as unknown as Kit, 'owner@before.example', 'Before Ltd');
    const quiet = await onboard({ app, clock, pg } as unknown as Kit, 'owner@quiet.example', 'Quiet Ltd');
    const clientId = (await o.c.post(`${o.base}/clients`, { name: 'Jaribio Clinic', kraPin: 'P051400012B' })).body.id as string;
    const lines = [{ description: 'Support', quantity: 1, rate: 100_000, vat: 'standard', account: '4010' }];
    // Today's API reads an invoice's trips, which this older database has no place for: lent for the one invoice.
    await pg.exec(`create table invoice_trips (invoice_id uuid, line_no integer, trip_id uuid, km numeric, amount_minor bigint, released_at timestamptz); grant select on invoice_trips to axyon_app`);
    expect((await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-01', lines })).status).toBe(201);
    await pg.exec(`drop table invoice_trips`);
    // Written straight in: today's API asks the guard's own functions when it saves one.
    const schedule = randomUUID();
    await pg.query(`insert into recurring_invoices (id, company_id, client_id, lines, terms_days, frequency, day_of_month, last_day, start_date, next_date, created_by)
                    select $1::uuid, i.company_id, i.client_id, i.lines, 30, 'monthly', 20, false, '2026-12-20', '2026-12-20', i.created_by from invoices i`, [schedule]);
    // As it really stood: VAT charged by a company whose box nobody ever ticked.
    await pg.query(`update companies set vat_registered = false`);
    await pg.exec(`alter table memberships drop column expires_at, drop column is_agent; drop function company_is_closed()`);
    const issued = async () => (await pg.query(`select number, vat_minor::int as vat, gross_minor::int as gross, lines from invoices`)).rows;
    const before = await issued();

    // The query of docs/DEPLOY.md, run before the update.
    const guide = readFileSync(new URL('../../../docs/DEPLOY.md', import.meta.url), 'utf8');
    const query = /-- Companies that charge VAT and don't say they are registered\n([\s\S]*?;)/.exec(guide)![1]!;
    expect((await pg.query(query)).rows).toEqual([{ company: 'Before Ltd', invoices: 1, quotes: 0, repeating: 1, drafts: 0 }]);

    expect(await migrate(files)).toContain(GUARD);
    expect(await issued()).toEqual(before);
    const vat = async (c: typeof o) => (await c.c.get(`${c.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'vat_not_registered');
    expect(await vat(o)).toMatchObject({ tone: 'critical', count: 1, amount: 16_000, repeating: 1 });
    expect(await vat(quiet)).toBeUndefined();
    expect((await o.c.get(`${o.base}/recurring-invoices/${schedule}`)).body.waitsForVat).toBe(true);
    expect((await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-10', lines })).body.error.code).toBe('VAT_NOT_REGISTERED');
    // Ticking the box, for a company that is registered, puts all of it back.
    await o.c.put(`${o.base}/settings/company`, { vatRegistered: true });
    expect((await o.c.post(`${o.base}/invoices`, { clientId, issueDate: '2026-12-10', lines })).status).toBe(201);
    expect(await vat(o)).toBeUndefined();
  }, 90_000);
});
