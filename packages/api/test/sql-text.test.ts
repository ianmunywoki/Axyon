import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openPlaces } from './sql-text-kit.js';

/**
 * What goes into the text of an SQL statement is written in the code; what people send goes beside it, as a
 * parameter. The API's logins are only as safe as that rule: on the people's login, SQL of someone's own could name
 * any person. Every value the reader can't prove is fixed stands here with why it is safe. A new one fails this test:
 * send it as a parameter, or, when it can't be one, add it here with the reason.
 */
const KNOWN: Record<string, string> = {
  'db.ts: role': 'one of the six names in ROLES, checked on the line before',
  'dev-db.ts: m.sql': 'a migration file of this repository, on a developer’s own database',
  'migrate.ts: script': 'passes on what migrator.ts sends, read there',
  'migrate.ts: text': 'passes on what migrator.ts sends, read there',
  'migrator.ts: body': 'a migration file of this repository, its checksum recorded',
  'services/attachments.ts: column': 'one of three column names written on the lines before it',
  'services/attachments.ts: postColumn': 'one of two column names written on the lines before it',
  'services/document-store.ts: column': 'from the list COLUMN, straight or as the one placeOf finds in it',
  'services/document-store.ts: same': 'made from the list COLUMN alone',
};

const SLOW = 120_000;

it('puts nothing into SQL text that is not fixed in the code, but for the places named here', () => {
  const found = [...openPlaces(new URL('../src', import.meta.url).pathname)].map(([place, lines]) => `${place} (line ${lines.join(', ')})`);
  const known = (f: string) => f.replace(/ \(line [^)]*\)$/, '') in KNOWN;
  expect(found.filter((f) => !known(f)), 'send these as parameters').toEqual([]);
  expect(Object.keys(KNOWN).filter((k) => !found.some((f) => f.startsWith(`${k} (line`))), 'no longer there: take them off the list').toEqual([]);
}, SLOW);

it('sees a value however it gets there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axyon-sql-text-'));
  try {
    writeFileSync(join(dir, 'helper.ts'), `
      export async function rowsWhere(sql: any, where: string) { return sql.query(\`select 1 from t where \${where}\`); }
      export const TABLES = { a: 'invoices', b: 'quotes' } as const;
      export const quiet = (alias: string) => \`\${alias}.name\`;`);
    writeFileSync(join(dir, 'use.ts'), `
      import { quiet, rowsWhere, TABLES } from './helper.js';
      const CODE = /^[a-z]+$/;
      export async function fine(sql: any, which: 'a' | 'b', id: string, up: boolean) {
        CODE.exec(id);
        await rowsWhere(sql, 'id = $1');
        await sql.query(\`select \${quiet('t')} from \${TABLES[which]} order by n \${up ? 'asc' : 'desc'}\`, [id]);
      }
      export async function straight(sql: any, sent: string) { await sql.query('select ' + sent); }
      export async function throughAHelper(sql: any, asked: any) { await rowsWhere(sql, \`name = '\${asked.name}'\`); }
      export async function throughAName(sql: any, order: string) { const tail = \` order by \${order}\`; await sql.query('select 1' + tail); }
      export async function throughAFunction(sql: any, alias2: string) { await sql.query(quiet(alias2)); }
      export async function grown(sql: any, extra: string) { const parts = ['true']; parts.push(extra); await sql.query(parts.join(' and ')); }`);
    expect([...openPlaces(dir).keys()].sort()).toEqual(['use.ts: alias2', 'use.ts: asked.name', 'use.ts: parts', 'use.ts: sent', 'use.ts: tail']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, SLOW);
