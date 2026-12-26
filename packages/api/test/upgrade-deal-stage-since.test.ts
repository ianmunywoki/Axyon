import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';

/**
 * Migration 0022 (when each deal reached its stage) over a database that already holds deals, the way
 * production is upgraded: every earlier migration applied by the migration runner as an ordinary owner
 * role (no superuser, no BYPASSRLS), two companies with deals that were moved, won, lost and never
 * moved, then 0022 applied by the runner as that same owner. Run plainly under FORCE row-level
 * security the backfill would update nothing and still succeed; it must find every deal, read each
 * company's own audit trail only, and leave crm_deals held to its policies again.
 */

const quiet = () => undefined;
const asClient = (pg: PGlite): MigrationClient => ({ query: (t, p) => pg.query(t, p) as never, exec: (s) => pg.exec(s) });
const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const W = (n: number) => id(1, n);
const S = (n: number) => id(2, n);
const U = (n: number) => id(3, n);
const C = (n: number) => id(4, n);
const ROLE = (n: number) => id(5, n);
const STAGE = (company: number, n: number) => id(6, company * 10 + n);
const CLIENT = (n: number) => id(7, n);
const DEAL = (company: number, n: number) => id(8, company * 10 + n);

const open: PGlite[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

async function as<T>(pg: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('reset role');
  }
}

/** A company with an owner, a client and the default stages, as the API would have made them. */
function company(n: number): string {
  return `
    insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
    insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${S(n)}', '${W(n)}', 'business', 'active', 'owner${n}@example.org');
    insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
    insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${U(n)}');
    insert into roles (id, company_id, name, is_system) values ('${ROLE(n)}', '${C(n)}', 'Owner', true);
    insert into memberships (company_id, user_id, role_id) values ('${C(n)}', '${U(n)}', '${ROLE(n)}');
    insert into clients (id, company_id, code, joined_year, seq, name, kra_pin, created_by)
      values ('${CLIENT(n)}', '${C(n)}', 'CL-26-000${n}', 2026, ${n}, 'Client ${n}', 'P05000000${n}A', '${U(n)}');
    insert into crm_stages (id, company_id, name, position, probability, outcome) values
      ('${STAGE(n, 1)}', '${C(n)}', 'New', 1, 10, 'open'),
      ('${STAGE(n, 2)}', '${C(n)}', 'Proposal sent', 2, 50, 'open'),
      ('${STAGE(n, 3)}', '${C(n)}', 'Won', 3, 100, 'won'),
      ('${STAGE(n, 4)}', '${C(n)}', 'Lost', 4, 0, 'lost');
  `;
}

function deal(company: number, n: number, stage: number, createdAt: string): string {
  return `insert into crm_deals (id, company_id, title, client_id, value_minor, owner_id, stage_id, created_by, created_at, closed_at, lost_reason)
    values ('${DEAL(company, n)}', '${C(company)}', 'Deal ${company}.${n}', '${CLIENT(company)}', 100000, '${U(company)}', '${STAGE(company, stage)}', '${U(company)}', '${createdAt}',
            ${stage >= 3 ? `'${createdAt}'` : 'null'}, ${stage === 4 ? `'Went elsewhere'` : 'null'});`;
}

function event(company: number, dealId: string, action: string, at: string): string {
  return `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail, at)
    values ('${C(company)}', '${U(company)}', '${action}', 'crm_deal', '${dealId}', '{}', '${at}');`;
}

describe('0022: when each deal reached its stage, for deals already there', () => {
  it('backfills every deal from its own company’s audit trail as the ordinary owner, and leaves crm_deals forced', async () => {
    const pg = new PGlite();
    open.push(pg);
    await pg.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    const files = loadMigrations();
    const before = files.filter((f) => f.name < '0022');
    expect(files.find((f) => f.name >= '0022')!.name).toBe('0022_deal_stage_since.sql');
    await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files: before, log: quiet }));

    // Data as the API left it before 0022 (written here as the superuser, to set the times).
    await pg.exec(company(1) + company(2));
    await pg.exec([
      // Company 1. Moved twice, then edited: the later move counts, the edit does not.
      deal(1, 1, 2, '2026-09-01T06:00:00Z'),
      event(1, DEAL(1, 1), 'crm.deal_created', '2026-09-01T06:00:00Z'),
      event(1, DEAL(1, 1), 'crm.deal_moved', '2026-09-20T06:00:00Z'),
      event(1, DEAL(1, 1), 'crm.deal_moved', '2026-10-15T06:00:00Z'),
      event(1, DEAL(1, 1), 'crm.deal_updated', '2026-11-30T06:00:00Z'),
      // Never moved: since it was made.
      deal(1, 2, 1, '2026-11-02T06:00:00Z'),
      event(1, DEAL(1, 2), 'crm.deal_created', '2026-11-02T06:00:00Z'),
      // Won, and lost.
      deal(1, 3, 3, '2026-08-01T06:00:00Z'),
      event(1, DEAL(1, 3), 'crm.deal_won', '2026-10-01T06:00:00Z'),
      deal(1, 4, 4, '2026-08-01T06:00:00Z'),
      event(1, DEAL(1, 4), 'crm.deal_moved', '2026-08-10T06:00:00Z'),
      event(1, DEAL(1, 4), 'crm.deal_lost', '2026-09-05T06:00:00Z'),
      // Company 2. One move of its own, and a made-up row in its audit trail naming company 1's
      // never-moved deal: another company's trail must never count.
      deal(2, 1, 2, '2026-07-01T06:00:00Z'),
      event(2, DEAL(2, 1), 'crm.deal_moved', '2026-07-30T06:00:00Z'),
      event(2, DEAL(1, 2), 'crm.deal_moved', '2026-12-01T06:00:00Z'),
    ].join('\n'));

    // Why the backfill lifts FORCE: held to the policies, the owner sees no deal at all.
    await as(pg, 'axyon_owner', async () => {
      expect((await pg.query<{ n: number }>(`select count(*)::int as n from crm_deals`)).rows[0]!.n).toBe(0);
    });

    const result = await as(pg, 'axyon_owner', () => applyMigrations(asClient(pg), { files, log: quiet }));
    expect(result.applied).toEqual(files.filter((f) => f.name >= '0022').map((f) => f.name));

    const { rows } = await pg.query<{ id: string; since: string }>(
      `select id, to_json(stage_since at time zone 'UTC')#>>'{}' as since from crm_deals order by id`);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.since]))).toEqual({
      [DEAL(1, 1)]: '2026-10-15T06:00:00',
      [DEAL(1, 2)]: '2026-11-02T06:00:00',
      [DEAL(1, 3)]: '2026-10-01T06:00:00',
      [DEAL(1, 4)]: '2026-09-05T06:00:00',
      [DEAL(2, 1)]: '2026-07-30T06:00:00',
    });

    // Not null with a default from now on, so a deal made by code from before 0022 gets one.
    const { rows: col } = await pg.query<{ is_nullable: string; column_default: string }>(
      `select is_nullable, column_default from information_schema.columns where table_name = 'crm_deals' and column_name = 'stage_since'`);
    expect(col[0]).toEqual({ is_nullable: 'NO', column_default: 'now()' });
    await pg.exec(`insert into crm_deals (id, company_id, title, client_id, value_minor, owner_id, stage_id, created_by)
      values ('${DEAL(1, 5)}', '${C(1)}', 'Made by older code', '${CLIENT(1)}', 1000, '${U(1)}', '${STAGE(1, 1)}', '${U(1)}')`);
    expect((await pg.query<{ ok: boolean }>(`select stage_since is not null as ok from crm_deals where id = '${DEAL(1, 5)}'`)).rows[0]!.ok).toBe(true);

    // crm_deals is held to its policies again, the owner included; the app may set the new column.
    const { rows: forced } = await pg.query<{ f: boolean }>(`select relforcerowsecurity as f from pg_class where relname = 'crm_deals'`);
    expect(forced[0]!.f).toBe(true);
    await as(pg, 'axyon_owner', async () => {
      for (const t of ['crm_deals', 'audit_log', 'companies']) {
        expect((await pg.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n, t).toBe(0);
      }
    });
    const { rows: grant } = await pg.query<{ ok: boolean }>(`select has_column_privilege('axyon_app', 'crm_deals', 'stage_since', 'UPDATE') as ok`);
    expect(grant[0]!.ok).toBe(true);
    const { rows: loose } = await pg.query<{ t: string }>(
      `select relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity order by 1`);
    expect(loose).toEqual([]);
  }, 60_000);
});
