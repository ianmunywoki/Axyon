import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/index.js';

// Migration 0011: sessions record the password version they were signed in with.
// The default of 1 stays on both columns, so a build from before 0011 that is still running beside
// it (during a deploy, or after the code is rolled back) can keep signing people in and changing
// nothing it doesn't know about (Fable review of pull request 11, M1).

const db = new PGlite();
afterAll(async () => {
  await db.close();
});

describe('migration 0011: password_version', () => {
  it('keeps a default of 1, not null, on sessions and on credentials', async () => {
    for (const m of migrations()) await db.exec(m.sql);
    const columns = (
      await db.query<{ table_name: string; column_default: string | null; is_nullable: string; data_type: string }>(
        `select table_name, column_default, is_nullable, data_type
           from information_schema.columns
          where column_name = 'password_version' and table_schema = 'public'
          order by table_name`,
      )
    ).rows;
    expect(columns).toEqual([
      { table_name: 'sessions', column_default: '1', is_nullable: 'NO', data_type: 'integer' },
      { table_name: 'user_credentials', column_default: '1', is_nullable: 'NO', data_type: 'integer' },
    ]);
  });

  it('never lets a password version fall below 1', async () => {
    const checks = (
      await db.query<{ def: string }>(
        `select pg_get_constraintdef(c.oid) as def
           from pg_constraint c join pg_class t on t.oid = c.conrelid
          where t.relname = 'user_credentials' and c.contype = 'c'`,
      )
    ).rows.map((r) => r.def);
    expect(checks.some((d) => /password_version >= 1/.test(d))).toBe(true);
  });
});
