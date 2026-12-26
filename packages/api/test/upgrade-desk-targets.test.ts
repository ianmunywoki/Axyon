import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { addWorkingMinutes, DEFAULT_HOURS, workingMinutesBetween } from '../src/services/desk-clock.js';

// Migration 0045 on a database whose help desk is already in use, by the migration runner as an ordinary
// owner role, as production is upgraded. Every open request gets its targets, counted from when it was
// raised with its standing still taken off; nothing else about it changes, and nobody is told anything.

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
let pg: PGlite;
afterEach(async () => { await pg?.close(); });
const owner = async <T>(fn: () => Promise<T>) => { await pg.exec('set role axyon_owner'); try { return await fn(); } finally { await pg.exec('reset role'); } };

it('gives open requests their targets, and leaves closed ones, their words and everyone in peace', async () => {
  pg = new PGlite();
  await pg.exec(`create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
    create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin; create role axyon_rules nologin; create role axyon_reports nologin;
    alter schema public owner to axyon_owner;`);
  const files = loadMigrations().filter((f) => f.name < '0046');
  expect(files.at(-1)!.name).toBe('0045_desk_targets.sql');
  await owner(() => applyMigrations(asClient(pg), { files: files.slice(0, -1), log: quiet }));
  const [w, s, u, c] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await pg.exec(`
    insert into workspaces (id, name) values ('${w}', 'W');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${s}', '${w}', 'business', 'active', 'owner@example.org');
    insert into users (id, email, display_name) values ('${u}', 'owner@example.org', 'Owner');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${c}', '${w}', '${s}', 'Company Ltd', '${u}');`);
  const day = 86_400_000;
  const ago = (d: number) => new Date(Date.now() - d * day);
  const ticket = async (subject: string, opened: Date, steps: [Date, string][]) => {
    const { rows: [t] } = await pg.query<{ id: string }>(`insert into tickets (company_id, subject, created_by, opened_at) values ($1, $2, $3, $4) returning id`, [c, subject, u, opened]);
    for (const [, to] of steps) await pg.query(`update tickets set status = $2 where id = $1`, [t!.id, to]);
    const { rows: events } = await pg.query<{ id: string }>(`select id from ticket_events where ticket_id = $1 and kind = 'status' order by seq`, [t!.id]);
    for (const [i, [at]] of steps.entries()) await pg.exec(`set session_replication_role = replica; update ticket_events set at = '${at.toISOString()}' where id = '${events[i]!.id}'; set session_replication_role = origin;`);
    return t!.id;
  };
  const fresh = await ticket('fresh', new Date(Date.now() - 1000), []);
  const old = await ticket('old', ago(30), []);
  const paused = await ticket('paused', ago(30), [[ago(29.5), 'waiting_client'], [ago(1), 'open']]);
  const waiting = await ticket('waiting', ago(30), [[ago(29.9), 'waiting_client']]);
  const closed = await ticket('closed', ago(30), [[ago(20), 'closed']]);
  const before = (await pg.query(`select id, number, status, subject, priority, opened_at, created_at from tickets order by id`)).rows;
  const events = (await pg.query(`select * from ticket_events order by seq`)).rows;

  const run = await owner(() => applyMigrations(asClient(pg), { files, log: quiet }));
  expect(run.applied).toEqual(['0045_desk_targets.sql']);
  expect((await pg.query(`select id, number, status, subject, priority, opened_at, created_at from tickets order by id`)).rows).toEqual(before);
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const row = async (id: string) => (await pg.query<any>(`select * from tickets where id = $1`, [id])).rows[0];
  const f = await row(fresh);
  expect(f).toMatchObject({ first_response_minutes: 480, resolution_minutes: 1440, breached_response: false, breached_resolution: false, paused_minutes: 0, escalation_level: 0 });
  expect(f.first_response_due).toEqual(addWorkingMinutes(f.opened_at, 480, DEFAULT_HOURS));
  expect(await row(old)).toMatchObject({ breached_response: true, breached_resolution: true, escalation_level: 2, told_late_response: true, told_late_resolution: true });
  const p = await row(paused);
  expect(Math.abs(p.paused_minutes - workingMinutesBetween(ago(29.5), ago(1), DEFAULT_HOURS))).toBeLessThanOrEqual(1);
  expect(Math.abs(p.resolution_due.getTime() - addWorkingMinutes(p.opened_at, 1440 + p.paused_minutes, DEFAULT_HOURS).getTime())).toBeLessThan(60_000);
  expect(p.breached_resolution).toBe(false);
  const still = await row(waiting);
  expect(Math.abs(still.paused_since.getTime() - ago(29.9).getTime())).toBeLessThan(5000);
  expect(still.breached_resolution).toBe(false);
  expect(await row(closed)).toMatchObject({ resolution_due: null, breached_response: false, breached_resolution: false });
  // The record keeps every line it had; what was already missed is added. No notice to anyone.
  expect((await pg.query(`select * from ticket_events where kind not in ('target_missed', 'escalation') order by seq`)).rows).toEqual(events);
  expect((await pg.query(`select 1 from notices`)).rows).toEqual([]);
  expect((await pg.query(`select relname from pg_class where relrowsecurity and not relforcerowsecurity`)).rows).toEqual([]);
}, 60_000);
