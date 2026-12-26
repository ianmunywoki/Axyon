import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/index.js';

// Migration 0010: the database records that it belongs to a private deployment.
// Proves that the record keeps a second company out for every role, that nothing can change or
// remove it, that a database with no record behaves as before, and that the migration is safe to
// apply over the three kinds of database it can meet.

const MIGRATION = '0010_private_deployment.sql';
const REFUSED = 'P0010';
const W = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const S = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const C = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const U = (n: number) => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;
const ROLES = ['axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public'] as const;

const open: PGlite[] = [];
afterAll(async () => {
  for (const db of open) await db.close();
});

function split() {
  const all = migrations();
  const at = all.findIndex((m) => m.name === MIGRATION);
  expect(at).toBeGreaterThan(0);
  return { earlier: all.slice(0, at), migration: all[at]! };
}

/** A database as it stood before the migration, or with it applied. */
async function database(withMigration: boolean): Promise<PGlite> {
  const db = new PGlite();
  open.push(db);
  for (const m of split().earlier) await db.exec(m.sql);
  if (withMigration) await db.exec(split().migration.sql);
  return db;
}

/** One company with its workspace, subscription and owner. `noCharge`: as `npm run provision` makes it. */
const company = (n: number, noCharge = false) => `
  insert into workspaces (id, name) values ('${W(n)}', 'Workspace ${n}');
  insert into subscriptions (id, workspace_id, plan, status, billing_email, trial_ends_at, no_charge)
    values ('${S(n)}', '${W(n)}', 'growth', '${noCharge ? 'active' : 'trialing'}', 'owner${n}@example.org', ${noCharge ? 'null' : `'2027-01-31'`}, ${noCharge});
  insert into users (id, email, display_name) values ('${U(n)}', 'owner${n}@example.org', 'Owner ${n}');
  insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${C(n)}', '${W(n)}', '${S(n)}', 'Company ${n} Ltd', '${U(n)}');
`;

const count = async (db: PGlite, table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

/** Run one statement as an application role, the way the API does. */
const as = (db: PGlite, role: string, sql: string, params: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    return tx.query(sql, params);
  });

describe('migration 0010: applying it', () => {
  it('leaves an open platform with several companies untouched, and still open', async () => {
    const db = await database(false);
    await db.exec(company(1) + company(2));
    await db.exec(split().migration.sql);
    expect(await count(db, 'private_deployment')).toBe(0);
    expect(await count(db, 'companies')).toBe(2);
    // More companies are welcome, as before.
    await db.exec(company(3));
    expect(await count(db, 'companies')).toBe(3);
  });

  it('records a deployment that was set up before it: one company, never charged, nothing else', async () => {
    const db = await database(false);
    await db.exec(company(1, true));
    await db.exec(split().migration.sql);
    expect((await db.query(`select only_row, company_id from private_deployment`)).rows).toEqual([{ only_row: true, company_id: C(1) }]);
    await expect(db.exec(company(2))).rejects.toMatchObject({ code: REFUSED });
    expect(await count(db, 'companies')).toBe(1);
  });

  it('records nothing when a never-charged company already has others beside it', async () => {
    const db = await database(false);
    await db.exec(company(1, true) + company(2));
    await db.exec(split().migration.sql);
    expect(await count(db, 'private_deployment')).toBe(0);
    expect(await count(db, 'companies')).toBe(2);
  });

  it('records nothing for an empty database or for one ordinary company', async () => {
    const empty = await database(true);
    expect(await count(empty, 'private_deployment')).toBe(0);
    const one = await database(false);
    await one.exec(company(1));
    await one.exec(split().migration.sql);
    expect(await count(one, 'private_deployment')).toBe(0);
  });

  /**
   * A database whose tables belong to an ordinary owner, as in production: the earlier migrations
   * applied as axyon_owner (no superuser, no BYPASSRLS), which FORCE ROW LEVEL SECURITY holds to the
   * policies like every other role. Companies are added by the administrator.
   */
  async function ownedDatabase(): Promise<PGlite> {
    const db = new PGlite();
    open.push(db);
    await db.exec(`
      create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
      create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
      create role axyon_portal nologin; create role axyon_portal_reader nologin; grant axyon_portal_reader to axyon_owner with inherit false, set true;
      alter schema public owner to axyon_owner;
    `);
    await db.exec('set role axyon_owner');
    for (const m of split().earlier) await db.exec(m.sql);
    await db.exec('reset role');
    return db;
  }
  const asOwner = async (db: PGlite, sql: string) => {
    await db.exec('set role axyon_owner');
    try {
      await db.exec(sql);
    } finally {
      await db.exec('reset role');
    }
  };
  const forced = async (db: PGlite) =>
    (await db.query<{ t: string; f: boolean }>(`select relname as t, relforcerowsecurity as f from pg_class where relname in ('companies', 'subscriptions') order by 1`)).rows;

  it('applies as the tables’ ordinary owner, as the migration runner does, and records a deployment set up before it', async () => {
    const db = await ownedDatabase();
    await db.exec(company(1, true));
    // Held to the policies, the owner sees no company at all: a count under them would say 0.
    await db.exec('set role axyon_owner');
    expect(await count(db, 'companies')).toBe(0);
    await db.exec('reset role');

    await asOwner(db, split().migration.sql);
    expect((await db.query(`select company_id from private_deployment`)).rows).toEqual([{ company_id: C(1) }]);
    await expect(db.exec(company(2))).rejects.toMatchObject({ code: REFUSED });
    // Both tables hold their owner to the policies again.
    expect(await forced(db)).toEqual([{ t: 'companies', f: true }, { t: 'subscriptions', f: true }]);
    await db.exec('set role axyon_owner');
    expect(await count(db, 'companies')).toBe(0);
    await db.exec('reset role');
  });

  it('as the owner, leaves an open platform unrecorded and an empty database open, with FORCE back on', async () => {
    const several = await ownedDatabase();
    await several.exec(company(1, true) + company(2));
    await asOwner(several, split().migration.sql);
    expect(await count(several, 'private_deployment')).toBe(0);
    expect(await forced(several)).toEqual([{ t: 'companies', f: true }, { t: 'subscriptions', f: true }]);

    const empty = await ownedDatabase();
    await asOwner(empty, split().migration.sql);
    expect(await count(empty, 'private_deployment')).toBe(0);
    expect(await forced(empty)).toEqual([{ t: 'companies', f: true }, { t: 'subscriptions', f: true }]);
    await empty.exec(company(1) + company(2));
    expect(await count(empty, 'companies')).toBe(2);
  });

  it('keeps code from before the migration working: sign-up as the provisioner, which never names the table', async () => {
    const db = await database(true);
    await db.transaction(async (tx) => {
      await tx.query(`set local role axyon_provisioner`);
      await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [C(1), U(1)]);
      await tx.exec(company(1));
    });
    expect(await count(db, 'companies')).toBe(1);
  });
});

describe('migration 0010: the record', () => {
  it('is accepted only for the one company of a database that holds exactly one', async () => {
    const db = await database(true);
    // No company yet.
    await expect(db.query(`insert into private_deployment (company_id) values ($1)`, [C(1)])).rejects.toThrow(/exactly one company|foreign key/);
    await db.exec(company(1) + company(2));
    // Two companies: neither can be recorded.
    await expect(db.query(`insert into private_deployment (company_id) values ($1)`, [C(1)])).rejects.toMatchObject({ code: REFUSED });
    await expect(as(db, 'axyon_provisioner', `insert into private_deployment (company_id) values ($1)`, [C(2)])).rejects.toMatchObject({ code: REFUSED });
    expect(await count(db, 'private_deployment')).toBe(0);

    const one = await database(true);
    await one.exec(company(1));
    // A company id that is not the one here.
    await expect(one.query(`insert into private_deployment (company_id) values ($1)`, [C(2)])).rejects.toThrow(/exactly one company|foreign key/);
    await as(one, 'axyon_provisioner', `insert into private_deployment (company_id) values ($1)`, [C(1)]);
    expect((await one.query(`select company_id from private_deployment`)).rows).toEqual([{ company_id: C(1) }]);
    // There is one row and there can never be two.
    await expect(one.query(`insert into private_deployment (company_id) values ($1)`, [C(1)])).rejects.toThrow(/duplicate key/);
    await expect(one.query(`insert into private_deployment (only_row, company_id) values (false, $1)`, [C(1)])).rejects.toThrow(/check constraint/);
  });

  it('refuses every further company, for every role, the database administrator included', async () => {
    const db = await database(true);
    await db.exec(company(1));
    await db.query(`insert into private_deployment (company_id) values ($1)`, [C(1)]);
    // As the administrator (the role these tests connect as).
    await expect(db.exec(company(2))).rejects.toMatchObject({ code: REFUSED });
    // As the provisioner, the only application role that can insert a company at all.
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`set local role axyon_provisioner`);
        await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [C(3), U(3)]);
        await tx.exec(company(3));
      }),
    ).rejects.toMatchObject({ code: REFUSED });
    // The refused sign-ups left nothing behind: no workspace, subscription or person either.
    for (const table of ['companies', 'workspaces', 'subscriptions', 'users']) expect(await count(db, table), table).toBe(1);
  });

  it('cannot be changed, removed or emptied by anyone, so a private deployment stays private', async () => {
    const db = await database(true);
    await db.exec(company(1));
    await db.query(`insert into private_deployment (company_id) values ($1)`, [C(1)]);
    const before = (await db.query(`select * from private_deployment`)).rows;
    // The administrator is stopped by the triggers.
    for (const change of [`update private_deployment set provisioned_at = now()`, `update private_deployment set only_row = true`, `delete from private_deployment`, `truncate private_deployment`]) {
      await expect(db.query(change), change).rejects.toMatchObject({ code: REFUSED });
    }
    // Application roles are stopped earlier, by having no right to try.
    for (const role of ROLES) {
      for (const change of [`update private_deployment set provisioned_at = now()`, `delete from private_deployment`, `truncate private_deployment`]) {
        await expect(as(db, role, change), `${role}: ${change}`).rejects.toThrow(/permission denied/);
      }
    }
    expect((await db.query(`select * from private_deployment`)).rows).toEqual(before);
  });

  it('can be read and written only by the provisioner among the application roles', async () => {
    const db = await database(true);
    await db.exec(company(1));
    for (const role of ROLES.filter((r) => r !== 'axyon_provisioner')) {
      await expect(as(db, role, `select 1 from private_deployment`), role).rejects.toThrow(/permission denied/);
      await expect(as(db, role, `insert into private_deployment (company_id) values ($1)`, [C(1)]), role).rejects.toThrow(/permission denied/);
    }
    expect((await as(db, 'axyon_provisioner', `select 1 from private_deployment`)).rows).toEqual([]);
  });

  it('is checked with a fresh look at the database: a company cannot be created under a stricter isolation level', async () => {
    // Under REPEATABLE READ a transaction keeps the picture it started with, so it could miss a
    // record committed a moment ago. The database refuses to create a company that way at all.
    const db = await database(true);
    for (const level of ['repeatable read', 'serializable']) {
      await expect(
        db.transaction(async (tx) => {
          await tx.query(`set transaction isolation level ${level}`);
          await tx.exec(company(1));
        }),
        level,
      ).rejects.toMatchObject({ code: REFUSED });
    }
    expect(await count(db, 'companies')).toBe(0);
    await db.exec(company(1));
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`set transaction isolation level repeatable read`);
        await tx.query(`insert into private_deployment (company_id) values ($1)`, [C(1)]);
      }),
    ).rejects.toMatchObject({ code: REFUSED });
    expect(await count(db, 'private_deployment')).toBe(0);
  });
});
