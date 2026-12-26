import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, IMPORT_PER_MINUTE, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase, type Sql } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { ApiError } from '../src/errors.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { cellAmount, cellDate, cellPhone, cellText, CellProblem, checkColumns, MAX_CSV_ROWS, parseCsv } from '../src/services/csv.js';
import { confirmImport, IMPORT_COLUMNS, previewImport } from '../src/services/imports.js';
import { loadActor } from '../src/services/permissions.js';
import { registerForVat } from './vat-kit.js';

// Settings › Bring in data (Gate 1, A4): clients, unpaid invoices, opening balances and next
// numbers, each checked in a preview and written only on confirm, all or nothing.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
// 10 Dec 2026, 11:00 in Nairobi.
let nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let deps: Deps;

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined, text: res.body, headers: res.headers };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await registerForVat(pg, signup.body.companyId);
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string, base: `/v1/companies/${signup.body.companyId}` };
}

async function member(companyId: string, email: string, role: 'Owner' | 'Accountant' | 'Viewer') {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, role]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

/** Each check or confirm moves the clock on a minute, so the per-minute limits don't get in the way. */
const tick = () => {
  nowMs += 61_000;
};

async function check(c: Client, base: string, kind: string, csv: string, extra: Record<string, unknown> = {}) {
  tick();
  return c.post(`${base}/imports/${kind}/preview`, { csv, ...extra });
}

/** Check, then confirm exactly what the preview showed. */
async function bring(c: Client, base: string, kind: string, csv: string, extra: Record<string, unknown> = {}) {
  const p = await check(c, base, kind, csv, extra);
  if (p.status !== 200) return p;
  tick();
  return c.post(`${base}/imports/${kind}/confirm`, { csv, ...extra, fileHash: p.body.fileHash, expected: { add: p.body.counts.add, skip: p.body.counts.skip } });
}

const count = async (table: string, companyId: string) =>
  (await pg.query<{ n: number }>(`select count(*)::int as n from ${table} where company_id = $1`, [companyId])).rows[0]!.n;

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST });
  app = buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
});

// ------------------------------------------------------------- the reader

describe('reading CSV files', () => {
  const problemOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof CellProblem || err instanceof ApiError) return err.message;
      throw err;
    }
    return null;
  };

  it('copes with a byte-order mark, CRLF, quoted commas, doubled quotes and line breaks inside quotes', () => {
    const t = parseCsv('﻿Legal name,Notes,Phone\r\n"Twiga, Fresh ""Kenya"" Ltd","two\r\nlines",0722\r\n\r\nTausi,,\r\n');
    expect(t.header).toEqual(['legal_name', 'notes', 'phone']);
    expect(t.records).toEqual([
      { line: 2, values: ['Twiga, Fresh "Kenya" Ltd', 'two\r\nlines', '0722'] },
      // The blank line is skipped; line numbers count the line break inside quotes.
      { line: 5, values: ['Tausi', '', ''] },
    ]);
  });

  it('takes LF and old Mac CR line endings, a last line with no line break, and drops empty trailing columns', () => {
    expect(parseCsv('a,b\nx,y').records).toEqual([{ line: 2, values: ['x', 'y'] }]);
    expect(parseCsv('a,b\rx,y\r').records).toEqual([{ line: 2, values: ['x', 'y'] }]);
    const t = parseCsv('a,b,,\nx,y,,\n,,,\n');
    expect(t.header).toEqual(['a', 'b']);
    expect(t.records).toEqual([{ line: 2, values: ['x', 'y'] }]);
  });

  it('refuses a stray quote, text after a closing quote, and a quote left open, with the line', () => {
    expect(problemOf(() => parseCsv('a,b\nx,y\nTwiga "Fresh",z\n'))).toMatch(/^Line 3: a value has a quote mark in the middle/);
    expect(problemOf(() => parseCsv('a,b\n"x"y,z\n'))).toMatch(/^Line 2: there is text after a closing quote mark/);
    expect(problemOf(() => parseCsv('a,b\nx,y\n"open,z\nmore\n'))).toMatch(/^Line 3: a quote mark opens a value that never closes/);
  });

  it('refuses an empty file, a header with no rows, binary data, too many rows and more than 2 MB', () => {
    expect(problemOf(() => parseCsv(''))).toMatch(/Choose a CSV file/);
    expect(problemOf(() => parseCsv('\n\n'))).toMatch(/Choose a CSV file/);
    expect(problemOf(() => parseCsv('a,b\n'))).toMatch(/no rows below them/);
    expect(problemOf(() => parseCsv('a,b\nx\u0000,y\n'))).toMatch(/does not look like a CSV file/);
    const rows = (n: number) => `a\n${'x\n'.repeat(n)}`;
    expect(parseCsv(rows(MAX_CSV_ROWS)).records).toHaveLength(5000);
    expect(problemOf(() => parseCsv(rows(MAX_CSV_ROWS + 1)))).toMatch(/more than 5,000 rows/);
    let big: unknown;
    try {
      parseCsv(`a\n${'x'.repeat(2 * 1024 * 1024)}\n`);
    } catch (err) {
      big = err;
    }
    expect(big).toMatchObject({ status: 413, code: 'FILE_TOO_LARGE' });
  });

  it('checks the column names: unknown, repeated and missing ones are refused', () => {
    expect(problemOf(() => checkColumns(['legal_name', 'colour'], IMPORT_COLUMNS.clients))).toMatch(/"colour" is not a column/);
    expect(problemOf(() => checkColumns(['legal_name', 'legal_name'], IMPORT_COLUMNS.clients))).toMatch(/appears twice/);
    expect(problemOf(() => checkColumns(['kra_pin'], IMPORT_COLUMNS.clients))).toMatch(/needs a column called legal_name/);
    expect(problemOf(() => checkColumns(['legal_name', 'kra_pin'], IMPORT_COLUMNS.clients))).toBeNull();
  });

  it('refuses values a spreadsheet could run as a formula, and hidden characters', () => {
    for (const v of ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '  =1']) {
      expect(problemOf(() => cellText(v, 'The name', 200))).toMatch(/could run that as a formula/);
    }
    expect(problemOf(() => cellText('Twiga\tFresh', 'The name', 200))).toMatch(/hidden character/);
    expect(cellText('two\r\nlines', 'The notes', 1000, { multiline: true })).toBe('two\nlines');
    expect(problemOf(() => cellText('two\nlines', 'The name', 200))).toMatch(/hidden character/);
    expect(cellText('  Twiga Fresh  ', 'The name', 200)).toBe('Twiga Fresh');
    expect(cellText('   ', 'The name', 200)).toBeNull();
    expect(cellPhone('+254 722 000 111')).toBe('+254 722 000 111');
    expect(cellPhone('(020) 222-3333')).toBe('(020) 222-3333');
    expect(problemOf(() => cellPhone('=1+1'))).toMatch(/only digits/);
    expect(problemOf(() => cellPhone('-722'))).toMatch(/only digits/);
  });

  it('takes dates as year-month-day only, and amounts in KES with at most two decimals', () => {
    expect(cellDate('2026-11-15', 'The date')).toBe('2026-11-15');
    for (const d of ['15/11/2026', '11/15/2026', '2026-02-30', '2026-11-15T00:00', '15 Nov 2026']) expect(problemOf(() => cellDate(d, 'The date'))).toMatch(/year-month-day/);
    expect(problemOf(() => cellDate('1989-12-31', 'The date'))).toMatch(/between 1990 and 2199/);
    expect(cellAmount('116000.5', 'Amount')).toBe(11_600_050);
    expect(cellAmount('116,000.50', 'Amount')).toBe(11_600_050);
    expect(cellAmount('0.07', 'Amount')).toBe(7);
    expect(cellAmount('0', 'Amount')).toBe(0);
    expect(cellAmount('', 'Amount')).toBeNull();
    for (const a of ['-5', 'KES 5', '1.234', '1,23', '12,3456', '1e5', '5.', '.5', '1 000']) expect(problemOf(() => cellAmount(a, 'Amount'))).toMatch(/amount in KES/);
    expect(problemOf(() => cellAmount('99999999999999', 'Amount'))).toMatch(/too large/);
  });
});

// ------------------------------------------------------------ the imports

describe('bringing data in', () => {
  let o: Awaited<ReturnType<typeof onboard>>;
  let other: Awaited<ReturnType<typeof onboard>>;
  let c: Client;
  let base: string;

  const CLIENTS = [
    'cl_number,joined_year,legal_name,country,kra_pin,tax_number,contact_name,email,phone,address',
    'CL-17-0003,2017,Twiga Fresh Ltd,KE,P051111111A,,Jane Twiga,accounts@twiga.example,+254 722 000 111,"Upper Hill, Nairobi"',
    ',2017,Tausi Hotels,KE,p05111 1112a,,,,,',
    ',,Harbour Freight,GB,,GB123456789,,,,',
  ].join('\r\n');

  beforeAll(async () => {
    o = await onboard('owner@imports.co.ke', 'Imports Ltd');
    other = await onboard('owner@elsewhere.co.ke', 'Elsewhere Ltd');
    c = o.c;
    base = o.base;
  });

  describe('who may bring data in', () => {
    it('only the owner and people who can change settings; never another company', async () => {
      const accountant = await member(o.companyId, 'accountant@imports.co.ke', 'Accountant');
      const viewer = await member(o.companyId, 'viewer@imports.co.ke', 'Viewer');
      for (const who of [accountant.c, viewer.c]) {
        const r = await check(who, base, 'clients', CLIENTS);
        expect(r.status).toBe(403);
        expect(r.body.error.message).toMatch(/owner, or someone who can change company settings/);
        expect((await who.get(`${base}/imports`)).status).toBe(403);
        expect((await who.get(`${base}/imports/templates/clients`)).status).toBe(403);
        expect((await who.post(`${base}/imports/opening-balances/reverse`, { reason: 'test' })).status).toBe(403);
      }
      // Another company's owner can't even tell the company is there.
      expect((await check(other.c, base, 'clients', CLIENTS)).status).toBe(404);
      expect((await other.c.get(`${base}/imports`)).status).toBe(404);
      // Not signed in: refused before the file is read.
      expect((await new Client().post(`${base}/imports/clients/preview`, { csv: CLIENTS })).status).toBe(401);
      expect(await count('clients', o.companyId)).toBe(0);
    });

    it('opening balances are the owner’s alone, even for someone whose role allows everything', async () => {
      // A partner with the Owner role holds settings:edit and journals:create, but is not the company's owner.
      const partner = await member(o.companyId, 'partner@imports.co.ke', 'Owner');
      const TB = 'account_code,account_name,debit,credit\n1010,Bank,100.00,\n3000,Share capital,,100.00\n';
      const r = await check(partner.c, base, 'opening-balances', TB, { openingDate: '2026-11-30' });
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Only the company owner can bring in or reverse opening balances.');
      tick();
      expect((await partner.c.post(`${base}/imports/opening-balances/confirm`, { csv: TB, openingDate: '2026-11-30', fileHash: 'a'.repeat(64), expected: { add: 2, skip: 0 } })).status).toBe(403);
      tick();
      expect((await partner.c.post(`${base}/imports/opening-balances/reverse`, { reason: 'Accountant sent new figures' })).status).toBe(403);
      // The rest is still theirs to bring in, and the page knows which is not.
      expect((await partner.c.get(`${base}/imports`)).body.can).toMatchObject({ clients: true, invoices: true, numbering: true, opening_balances: false });
      expect((await check(partner.c, base, 'numbering', 'next_number\nINV-2027-0001\n')).status).toBe(200);
      expect((await c.get(`${base}/imports`)).body.can.opening_balances).toBe(true);
      expect((await pg.query(`select 1 from import_batches where company_id = $1`, [o.companyId])).rows).toHaveLength(0);
      await pg.query(`update memberships set status = 'removed' where user_id = $1`, [partner.id]);
    });

    it('refuses an unknown kind of import, a file over 2 MB and a body over the limit', async () => {
      expect((await check(c, base, 'suppliers', CLIENTS)).status).toBe(404);
      const big = await check(c, base, 'clients', `legal_name\n${'Twiga Fresh Ltd\n'.repeat(140_000)}`);
      expect(big.status).toBe(413);
      expect(big.body.error).toMatchObject({ code: 'FILE_TOO_LARGE' });
      expect(big.body.error.message).toMatch(/larger than 2 MB/);
      const huge = await check(c, base, 'clients', 'x'.repeat(6 * 1024 * 1024));
      expect(huge.status).toBe(413);
      expect((await check(c, base, 'clients', '')).body.error.code).toBe('CSV_REQUIRED');
    });

    it('serves each template: the columns and one example row, which the checker reads', async () => {
      for (const kind of ['clients', 'invoices', 'opening-balances', 'numbering']) {
        tick();
        const t = await c.get(`${base}/imports/templates/${kind}`);
        expect(t.status).toBe(200);
        expect(t.headers['content-type']).toBe('text/csv; charset=utf-8');
        expect(t.headers['content-disposition']).toBe(`attachment; filename="axyon-${kind}-template.csv"`);
        expect(t.text.startsWith('﻿')).toBe(true);
        expect(t.text.trim().split('\r\n')).toHaveLength(2);
        const p = await check(c, base, kind, t.text, kind === 'opening-balances' ? { openingDate: '2026-11-30' } : {});
        expect(p.status).toBe(200);
        expect(p.body.rows).toHaveLength(1);
      }
    });
  });

  describe('clients', () => {
    it('shows every row with what will happen, and writes nothing', async () => {
      const csv = [
        CLIENTS,
        'CL-17-0010,,Bad Pin Ltd,KE,12345,,,,,',
        'CL-17-0003,2017,Copy of Twiga,KE,P051111119A,,,,,',
        'CL-17-0011,2018,Wrong Year Ltd,KE,P051111113A,,,,,',
        ',,Abroad Ltd,US,,,,,,',
        ',,"=HYPERLINK(""http://evil.example"")",KE,P051111114A,,,,,',
        ',,Short Row Ltd,KE',
        ',,Bad Email Ltd,KE,P051111115A,,,not-an-email,,',
      ].join('\r\n');
      const p = await check(c, base, 'clients', csv);
      expect(p.status).toBe(200);
      const byLine = Object.fromEntries(p.body.rows.map((r: { line: number }) => [r.line, r]));
      expect(byLine[2]).toMatchObject({ status: 'add', values: { cl_number: 'CL-17-0003', legal_name: 'Twiga Fresh Ltd', kra_pin: 'P051111111A' } });
      // No CL number: the next free one for the year joined, after the numbers in the file.
      expect(byLine[3]).toMatchObject({ status: 'add', values: { cl_number: 'CL-17-0004', kra_pin: 'P051111112A' } });
      expect(byLine[4]).toMatchObject({ status: 'add', values: { cl_number: 'CL-26-0001', country: 'GB', tax_number: 'GB123456789', kra_pin: null } });
      expect(byLine[5]).toMatchObject({ status: 'error', message: 'A KRA PIN is a letter, nine digits and a letter, like P051234567A.' });
      expect(byLine[6]).toMatchObject({ status: 'error', message: 'CL-17-0003 is also on line 2.' });
      expect(byLine[7].message).toMatch(/CL-17-0011 says the client joined in a year ending 17, but the year joined says 2018/);
      expect(byLine[8].message).toBe('A client outside Kenya needs a country and their tax number there.');
      expect(byLine[9].message).toMatch(/starts with =\. A spreadsheet could run that as a formula/);
      expect(byLine[10].message).toMatch(/This line has 4 values but the first line names 10 columns/);
      expect(byLine[11].message).toMatch(/valid email address/);
      expect(p.body.counts).toEqual({ add: 3, skip: 0, error: 7 });
      expect(p.body.canConfirm).toBe(false);
      expect(p.body.fileHash).toMatch(/^[0-9a-f]{64}$/);

      // Confirming a file with problems writes nothing at all, not even the good rows.
      tick();
      const r = await c.post(`${base}/imports/clients/confirm`, { csv, fileHash: p.body.fileHash, expected: { add: 3, skip: 0 } });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('IMPORT_HAS_PROBLEMS');
      expect(r.body.error.details.preview.counts.error).toBe(7);
      expect(await count('clients', o.companyId)).toBe(0);
      expect(await count('import_batches', o.companyId)).toBe(0);
    });

    it('confirms only the file that was checked, as it was checked', async () => {
      const p = await check(c, base, 'clients', CLIENTS);
      tick();
      expect((await c.post(`${base}/imports/clients/confirm`, { csv: `${CLIENTS}\r\n`, fileHash: p.body.fileHash, expected: { add: 3, skip: 0 } })).body.error.code).toBe('FILE_CHANGED');
      tick();
      expect((await c.post(`${base}/imports/clients/confirm`, { csv: CLIENTS, fileHash: p.body.fileHash, expected: { add: 2, skip: 1 } })).body.error.code).toBe('PREVIEW_CHANGED');
      tick();
      expect((await c.post(`${base}/imports/clients/confirm`, { csv: CLIENTS })).body.error.code).toBe('FILE_CHANGED');
      expect(await count('clients', o.companyId)).toBe(0);
    });

    it('brings the clients in with their CL numbers, and records the import without the file', async () => {
      const r = await bring(c, base, 'clients', CLIENTS);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ kind: 'clients', added: 3, skipped: 0, byYearJoined: { 2017: 2, 2026: 1 } });
      const list = (await c.get(`${base}/clients`)).body as { code: string; name: string; joinedYear: number; kraPin: string | null; phone: string | null; address: string | null }[];
      expect(list.map((x) => [x.code, x.name, x.joinedYear])).toEqual([
        ['CL-26-0001', 'Harbour Freight', 2026],
        ['CL-17-0004', 'Tausi Hotels', 2017],
        ['CL-17-0003', 'Twiga Fresh Ltd', 2017],
      ]);
      expect(list[2]).toMatchObject({ kraPin: 'P051111111A', phone: '+254 722 000 111', address: 'Upper Hill, Nairobi' });

      const { rows: batches } = await pg.query<{ kind: string; row_count: number; added: number; hash: string; summary: unknown }>(
        `select kind, row_count, added, encode(file_sha256, 'hex') as hash, summary from import_batches where company_id = $1`, [o.companyId]);
      expect(batches).toEqual([{ kind: 'clients', row_count: 3, added: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/), summary: {} }]);
      const { rows: audit } = await pg.query<{ detail: Record<string, unknown> }>(`select detail from audit_log where company_id = $1 and action = 'import.clients'`, [o.companyId]);
      expect(audit).toHaveLength(1);
      expect(audit[0]!.detail).toMatchObject({ rows: 3, added: 3, skipped: 0, fileSha256: batches[0]!.hash });
      // Counts and a fingerprint only: no names, PINs or other details from the file.
      expect(JSON.stringify(audit[0]!.detail)).not.toMatch(/Twiga|P051111111A|twiga\.example|Upper Hill/);
    });

    it('adds nothing when the same file comes in again', async () => {
      const p = await check(c, base, 'clients', CLIENTS);
      expect(p.body.counts).toEqual({ add: 0, skip: 3, error: 0 });
      expect(p.body.rows.map((r: { message: string }) => r.message)).toEqual([
        'Already in Axyon as CL-17-0003 (Twiga Fresh Ltd).',
        'Already in Axyon as CL-17-0004 (Tausi Hotels).',
        'Already in Axyon as CL-26-0001 (Harbour Freight).',
      ]);
      expect(p.body.canConfirm).toBe(false);
      tick();
      const r = await c.post(`${base}/imports/clients/confirm`, { csv: CLIENTS, fileHash: p.body.fileHash, expected: { add: 0, skip: 3 } });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('NOTHING_TO_ADD');
      expect(await count('clients', o.companyId)).toBe(3);
      expect(await count('import_batches', o.companyId)).toBe(1);
    });

    it('refuses a CL number or KRA PIN that already belongs to someone else', async () => {
      const p = await check(c, base, 'clients', 'cl_number,legal_name,kra_pin\nCL-17-0003,Not Twiga,P051111199A\nCL-17-0020,Twiga Again,P051111111A\n');
      expect(p.body.rows.map((r: { message: string }) => r.message)).toEqual([
        "CL-17-0003 is already Twiga Fresh Ltd's number in Axyon.",
        'KRA PIN P051111111A already belongs to Twiga Fresh Ltd (CL-17-0003) in Axyon.',
      ]);
    });

    it('moves the numbering on past imported numbers', async () => {
      tick();
      expect((await c.post(`${base}/clients`, { name: 'Kilima Logistics', kraPin: 'P051111120A', joinedYear: 2017 })).body.code).toBe('CL-17-0005');
      expect((await c.post(`${base}/clients`, { name: 'New This Year', kraPin: 'P051111121A' })).body.code).toBe('CL-26-0002');
      // A number brought in further ahead: the next one counts on from it.
      expect((await bring(c, base, 'clients', 'cl_number,legal_name,kra_pin\nCL-26-0040,Jump Ahead Ltd,P051111122A\n')).status).toBe(201);
      expect((await c.post(`${base}/clients`, { name: 'After The Jump', kraPin: 'P051111123A' })).body.code).toBe('CL-26-0041');
    });

    it("keeps each company's clients to itself", async () => {
      const r = await bring(other.c, other.base, 'clients', CLIENTS);
      expect(r.status).toBe(201);
      expect(r.body.added).toBe(3);
      expect((await other.c.get(`${other.base}/clients`)).body).toHaveLength(3);
      expect(await count('clients', o.companyId)).toBe(7);
    });
  });

  describe('unpaid invoices', () => {
    const INVOICES = [
      'client_cl_number,invoice_number,issue_date,due_date,amount_owed,vat,currency,notes',
      'CL-17-0003,INV-2026-0040,2026-10-01,2026-10-31,116000.00,16000.00,KES,October retainer',
      'cl-17-0004,RADD-INV-2026-007,2026-11-20,2026-12-20,"50,000",0,,',
      'CL-17-0003,OLD/2019/7,2019-05-01,2019-05-31,10000,,KES,"From 2019, still owed"',
    ].join('\n');

    it('checks each invoice and marks the problems in plain words', async () => {
      const csv = [
        INVOICES,
        'CL-99-0001,INV-2026-0050,2026-11-01,2026-11-30,1000,,,',
        'CL-17-0003,INV-2026-0051,2026-11-01,2026-11-30,1000,,USD,',
        'CL-17-0003,INV-2026-0052,2026-11-01,2026-11-30,116000,5000,,',
        'CL-17-0003,INV-2026-0053,2026-11-30,2026-11-01,1000,,,',
        'CL-17-0003,INV-2026-0040,2026-11-01,2026-11-30,1000,,,',
        'CL-17-0003,INV-2026-0054,2026-11-01,2026-11-30,-5,,,',
        'CL-17-0003,INV-2026-0055,30/11/2026,2026-12-30,1000,,,',
        'CL-17-0003,INV-2026-0056,2026-12-11,2026-12-30,1000,,,',
        'CL-17-0003,=1+1,2026-11-01,2026-11-30,1000,,,',
      ].join('\n');
      const p = await check(c, base, 'invoices', csv);
      expect(p.status).toBe(200);
      const msgs = p.body.rows.map((r: { status: string; message: string | null }) => [r.status, r.message]);
      expect(msgs.slice(0, 3)).toEqual([
        ['add', null],
        ['add', "Axyon's own invoices for 2026 will count on from this number."],
        ['add', "Not in Axyon's form (INV-2026-0001), so Axyon won't count on from it. Set the next invoice number in step 4 if you need to."],
      ]);
      expect(msgs.slice(3).map(([s]: [string]) => s)).toEqual(Array(9).fill('error'));
      expect(msgs[3][1]).toBe('There is no client CL-99-0001 in Axyon. Bring your clients in first (step 1).');
      expect(msgs[4][1]).toBe('Only invoices in KES can be brought in for now.');
      expect(msgs[5][1]).toMatch(/VAT should be 16% of the amount before VAT: about KES 17,760.00 here/);
      expect(msgs[6][1]).toBe('The due date is before the issue date.');
      expect(msgs[7][1]).toBe('INV-2026-0040 is also on line 2.');
      expect(msgs[8][1]).toMatch(/amount in KES/);
      expect(msgs[9][1]).toMatch(/year-month-day/);
      expect(msgs[10][1]).toMatch(/in the future/);
      expect(msgs[11][1]).toMatch(/letters, digits and - \/ \. _ only/);
      expect(p.body.rows[1].values).toMatchObject({ client_cl_number: 'CL-17-0004', client: 'Tausi Hotels', invoice_number: 'RADD-INV-2026-007', amount_owed: 5_000_000, vat: 0 });
      expect(await count('invoices', o.companyId)).toBe(0);
    });

    it('books them so money owed by age, client balances and the books agree', async () => {
      const r = await bring(c, base, 'invoices', INVOICES);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ added: 3, owed: 17_600_000, numbersCountedFrom: { 2026: 40 } });

      const aged = (await c.get(`${base}/reports/aged-receivables`)).body;
      expect(aged.totals).toEqual({ current: 5_000_000, d1_30: 0, d31_60: 11_600_000, d61_90: 0, d90plus: 1_000_000 });
      expect(aged.total).toBe(17_600_000);
      const twiga = (await c.get(`${base}/clients?q=twiga`)).body[0];
      expect(twiga).toMatchObject({ owed: 12_600_000, overdue: 12_600_000, invoiceCount: 2 });
      expect((await c.get(`${base}/invoices/summary`)).body).toMatchObject({ owed: 17_600_000, overdue: 12_600_000, unpaid: 3 });

      // Receivables against opening balance equity, tagged with the client; no sales, no VAT.
      const { rows } = await pg.query<{ account_code: string; dr: string; cr: string }>(
        `select l.account_code, sum(l.debit_minor)::text as dr, sum(l.credit_minor)::text as cr
           from journal_lines l join journal_entries e on e.id = l.entry_id
          where e.company_id = $1 and e.source_type = 'opening' group by 1 order by 1`, [o.companyId]);
      expect(rows).toEqual([{ account_code: '1100', dr: '17600000', cr: '0' }, { account_code: '3400', dr: '0', cr: '17600000' }]);
      const { rows: tags } = await pg.query<{ client: string }>(
        `select distinct l.client from journal_lines l join journal_entries e on e.id = l.entry_id where e.company_id = $1 and e.source_type = 'opening' and l.account_code = '1100' order by 1`, [o.companyId]);
      expect(tags.map((t) => t.client)).toEqual(['CL-17-0003', 'CL-17-0004']);
      const vat = (await c.get(`${base}/reports/vat?from=2026-10-01&to=2026-11-30`)).body;
      expect(vat.totals.outputVat).toBe(0);
      expect(vat.months.every((m: { standard: number }) => m.standard === 0)).toBe(true);

      const invoices = (await c.get(`${base}/invoices?status=open`)).body as { id: string; number: string }[];
      const old = invoices.find((i) => i.number === 'OLD/2019/7')!;
      const detail = (await c.get(`${base}/invoices/${old.id}`)).body;
      expect(detail).toMatchObject({ imported: true, status: 'issued', gross: 1_000_000, outstanding: 1_000_000, notes: 'From 2019, still owed', termsDays: 30 });
      expect(detail.timeline[0]).toMatchObject({ kind: 'issued', detail: { broughtIn: true, issueDate: '2019-05-01' } });
    });

    it('takes payments through the normal flow, older invoices included', async () => {
      const invoices = (await c.get(`${base}/invoices?status=open`)).body as { id: string; number: string }[];
      const id = (n: string) => invoices.find((i) => i.number === n)!.id;
      tick();
      // The client paid less 5% withholding tax on the amount before VAT: recognised as paid in full.
      const paid = await c.post(`${base}/invoices/${id('INV-2026-0040')}/receipts`, { date: '2026-12-10', channel: 'bank', amount: 11_100_000, reference: 'EQ-445' , requestKey: randomUUID() });
      expect(paid.status).toBe(201);
      expect(paid.body).toMatchObject({ match: 'full_less_wht', withheldIncomeTax: 500_000, invoice: { status: 'paid', outstanding: 0 } });
      // From before Axyon's first tax rule pack: paid in two parts.
      const part = await c.post(`${base}/invoices/${id('OLD/2019/7')}/receipts`, { date: '2026-12-09', channel: 'mpesa', amount: 400_000, reference: 'SKA1' , requestKey: randomUUID() });
      expect(part.body).toMatchObject({ match: 'partial', invoice: { status: 'part_paid', outstanding: 600_000 } });
      expect((await c.post(`${base}/invoices/${id('OLD/2019/7')}/receipts`, { date: '2026-12-10', channel: 'mpesa', amount: 600_000, reference: 'SKA2' , requestKey: randomUUID() })).body.invoice.status).toBe('paid');
      // And cancelled with a credit note like any other.
      const note = await c.post(`${base}/invoices/${id('RADD-INV-2026-007')}/credit-notes`, { date: '2026-12-10', reason: 'Disputed by the client', full: true });
      expect(note.status).toBe(201);
      expect(note.body).toMatchObject({ gross: 5_000_000, vat: 0 });

      const aged = (await c.get(`${base}/reports/aged-receivables`)).body;
      expect(aged.total).toBe(0);
      expect((await c.get(`${base}/clients?q=twiga`)).body[0].owed).toBe(0);
      const tb = (await c.get(`${base}/reports/trial-balance?to=2026-12-10`)).body;
      expect(tb.balanced).toBe(true);
      expect(tb.lines.find((l: { code: string }) => l.code === '1100').closing).toBe(0);
    });

    it('adds nothing when the same file comes in again', async () => {
      const p = await check(c, base, 'invoices', INVOICES);
      expect(p.body.counts).toEqual({ add: 0, skip: 3, error: 0 });
      expect(p.body.rows.every((r: { message: string }) => r.message === 'Already in Axyon.')).toBe(true);
      tick();
      expect((await c.post(`${base}/imports/invoices/confirm`, { csv: INVOICES, fileHash: p.body.fileHash, expected: { add: 0, skip: 3 } })).status).toBe(409);
      expect(await count('invoices', o.companyId)).toBe(3);
      // A number used by another invoice is a problem, not a silent skip.
      const clash = await check(c, base, 'invoices', 'client_cl_number,invoice_number,issue_date,due_date,amount_owed\nCL-17-0004,INV-2026-0040,2026-10-01,2026-10-31,5000\n');
      expect(clash.body.rows[0].message).toBe('INV-2026-0040 is already used by an invoice in Axyon.');
    });

    it("moves Axyon's invoice numbering on past the numbers brought in", async () => {
      expect((await c.get(`${base}/invoices/next-number?issueDate=2026-12-10`)).body.number).toBe('INV-2026-0041');
      const twiga = (await c.get(`${base}/clients?q=twiga`)).body[0];
      tick();
      const inv = await c.post(`${base}/invoices`, { clientId: twiga.id, issueDate: '2026-12-10', lines: [{ description: 'Support', rate: 1_000_000, vat: 'standard' }] });
      expect(inv.body.number).toBe('INV-2026-0041');
      expect((await c.get(`${base}/invoices/next-number?issueDate=2027-01-05`)).body.number).toBe('INV-2027-0001');
    });

    it('writes nothing at all if anything fails part-way', async () => {
      const csv = 'client_cl_number,invoice_number,issue_date,due_date,amount_owed\nCL-17-0004,INV-2026-0030,2026-11-02,2026-12-02,8000\nCL-17-0005,INV-2026-0031,2026-11-03,2026-12-03,9000\n';
      const p = await check(c, base, 'invoices', csv);
      expect(p.body.counts).toEqual({ add: 2, skip: 0, error: 0 });
      const before = { entries: await count('journal_entries', o.companyId), batches: await count('import_batches', o.companyId), invoices: await count('invoices', o.companyId) };
      const owedBefore = (await c.get(`${base}/reports/aged-receivables`)).body.total;
      // The database fails after the journal entries are written, while the invoices go in.
      await expect(deps.db.run('axyon_app', { companyId: o.companyId, userId: o.userId }, async (sql) => {
        const failing = { query: (text: string, params?: unknown[]) => (text.includes('insert into invoices') ? Promise.reject(new Error('disk full')) : sql.query(text, params)) } as Sql;
        const actor = await loadActor(sql, o.companyId, o.userId);
        return confirmImport(failing, deps, actor, 'invoices', { csv, fileHash: p.body.fileHash, expected: { add: 2, skip: 0 } });
      })).rejects.toThrow('disk full');
      expect({ entries: await count('journal_entries', o.companyId), batches: await count('import_batches', o.companyId), invoices: await count('invoices', o.companyId) }).toEqual(before);
      expect((await c.get(`${base}/reports/aged-receivables`)).body.total).toBe(owedBefore);
      // Checked again, both rows are still waiting to be added: neither went in on its own.
      expect((await check(c, base, 'invoices', csv)).body.counts).toEqual({ add: 2, skip: 0, error: 0 });
    });
  });

  describe('opening balances', () => {
    // As at 30 Nov 2026. Trade receivables equal the unpaid invoices brought in (KES 176,000).
    const TB = [
      'account_code,account_name,debit,credit',
      '1010,Equity Bank,250000.00,',
      '1100,Debtors,176000.00,',
      '2100,Output VAT,,26000.00',
      '3000,Share capital,,100000.00',
      '3100,Retained earnings,,300000.00',
    ].join('\n');

    it('says plainly that petty cash brought in this way is in no box', async () => {
      const withPetty = TB.replace('1010,Equity Bank,250000.00,', '1010,Equity Bank,245000.00,\n1030,Petty cash,5000.00,');
      const p = await check(c, base, 'opening-balances', withPetty, { openingDate: '2026-11-30' });
      expect(p.status).toBe(200);
      expect(p.body.rows.find((r: { values: { account_code: string } }) => r.values.account_code === '1030').message).toBe('In the books only: not in any petty cash box.');
      expect(p.body.notes.join(' ')).toMatch(/Petty cash \(1030\) of KES 5,000\.00 goes into the books but into no petty cash box.*top-up/);
      // Without petty cash, no such note.
      expect((await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-30' })).body.notes.join(' ')).not.toMatch(/petty cash box/);
    });

    it('must balance, use accounts in the chart, and agree with the invoices brought in', async () => {
      const unbalanced = await check(c, base, 'opening-balances', TB.replace('250000.00', '250100.00'), { openingDate: '2026-11-30' });
      expect(unbalanced.body.problems).toEqual(['Debits come to KES 426,100.00 and credits to KES 426,000.00. They must be equal: the difference is KES 100.00.']);
      expect(unbalanced.body.canConfirm).toBe(false);
      tick();
      const refused = await c.post(`${base}/imports/opening-balances/confirm`, { csv: TB.replace('250000.00', '250100.00'), openingDate: '2026-11-30', fileHash: unbalanced.body.fileHash, expected: { add: 5, skip: 0 } });
      expect(refused.status).toBe(422);

      const wrongReceivables = await check(c, base, 'opening-balances', TB.replace('176000.00', '170000.00').replace('250000.00', '256000.00'), { openingDate: '2026-11-30' });
      expect(wrongReceivables.body.problems).toEqual(['Trade receivables (1100) is KES 170,000.00, but the 3 unpaid invoices brought in come to KES 176,000.00. They must agree: bring in the missing invoices, or correct the balance.']);

      const rows = await check(c, base, 'opening-balances', `${TB}\n9999,Mystery,1,\n1010,Bank again,5,\n3200,Both,5,5\n1020,M-Pesa,,\n`, { openingDate: '2026-11-30' });
      expect(rows.body.rows.slice(5).map((r: { status: string; message: string }) => [r.status, r.message])).toEqual([
        ['error', "There is no account 9999 in Axyon's chart of accounts."],
        ['error', 'Account 1010 is also on line 2. Add them together on one line.'],
        ['error', 'Give a debit or a credit, not both.'],
        ['skip', 'Nothing to post.'],
      ]);
      expect(rows.body.rows[0]).toMatchObject({ status: 'add', values: { account_code: '1010', account_name: 'Bank, KES current', debit: 25_000_000, credit: 0 }, message: 'Your file calls it "Equity Bank".' });

      const future = await check(c, base, 'opening-balances', TB, { openingDate: '2026-12-11' });
      expect(future.body.problems[0]).toMatch(/opening date is in the future/);
      const early = await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-19' });
      expect(early.body.problems[0]).toMatch(/1 unpaid invoice brought in is dated after 2026-11-19 \(such as RADD-INV-2026-007\)/);
      expect((await check(c, base, 'opening-balances', TB)).body.error.code).toBe('OPENING_DATE_REQUIRED');
      expect((await check(c, base, 'opening-balances', TB, { openingDate: '30/11/2026' })).body.error.code).toBe('INVALID_DATE');
      expect(await count('import_batches', o.companyId)).toBe(3);
    });

    it('posts one opening journal, so the balances and money owed by age agree', async () => {
      const p = await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-30' });
      expect(p.body).toMatchObject({ problems: [], counts: { add: 5, skip: 0, error: 0 }, totals: { debits: 42_600_000, credits: 42_600_000, receivablesFromInvoices: 17_600_000 }, canConfirm: true });
      expect(p.body.rows[1].message).toBe('Already in the books from the 3 unpaid invoices brought in.');
      const r = await bring(c, base, 'opening-balances', TB, { openingDate: '2026-11-30' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ added: 5, openingDate: '2026-11-30' });

      const { rows: entries } = await pg.query<{ n: number }>(`select count(*)::int as n from journal_entries where company_id = $1 and source_type = 'opening' and memo like 'Opening balances%'`, [o.companyId]);
      expect(entries[0]!.n).toBe(1);
      const tb = (await c.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30`)).body;
      const closing = (code: string) => tb.lines.find((l: { code: string }) => l.code === code)?.closing ?? 0;
      expect(tb.balanced).toBe(true);
      expect([closing('1010'), closing('1100'), closing('2100'), closing('3000'), closing('3100'), closing('3400')])
        .toEqual([25_000_000, 17_600_000, -2_600_000, -10_000_000, -30_000_000, 0]);
      // Opening balance equity is back to nothing, so the trial balance has no note about it.
      expect(tb.notes.some((n: { account?: string }) => n.account === '3400')).toBe(false);
      // VAT owed when the balances were struck is not November's VAT.
      expect((await c.get(`${base}/reports/vat?from=2026-11-01&to=2026-11-30`)).body.totals).toEqual({ outputVat: 0, inputVat: 0, withheld: 0, payable: 0 });
      const { rows: audit } = await pg.query<{ detail: Record<string, unknown> }>(`select detail from audit_log where company_id = $1 and action = 'import.opening_balances'`, [o.companyId]);
      expect(audit[0]!.detail).toMatchObject({ added: 5, openingDate: '2026-11-30', debits: 42_600_000 });
    });

    it('refuses a second set, and more unpaid invoices, until the first set is reversed', async () => {
      const again = await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-30' });
      expect(again.body.problems[0]).toMatch(/^Opening balances as at 2026-11-30 are already in \(brought in by Ian Owner\)\. Reverse them first/);
      const late = await check(c, base, 'invoices', 'client_cl_number,invoice_number,issue_date,due_date,amount_owed\nCL-17-0004,INV-2026-0039,2026-09-01,2026-09-30,1000\n');
      expect(late.body.problems[0]).toMatch(/^Your opening balances \(as at 2026-11-30\) are already in/);
      expect(late.body.canConfirm).toBe(false);
      const { rows } = await pg.query(`select 1 from import_batches where company_id = $1 and kind = 'opening_balances'`, [o.companyId]);
      expect(rows).toHaveLength(1);
    });

    it('refuses a locked period, and reverses only in an open one', async () => {
      tick();
      expect((await c.post(`${base}/books/lock`, { through: '2026-11-30' })).status).toBe(200);
      tick();
      const locked = await c.post(`${base}/imports/opening-balances/reverse`, { reason: 'Accountant sent new figures' });
      expect(locked.status).toBe(422);
      expect(locked.body.error).toMatchObject({ code: 'PERIOD_LOCKED' });
      tick();
      expect((await c.post(`${base}/books/unlock`, { through: '2026-11-29', reason: 'To correct the opening balances' })).status).toBe(200);
      tick();
      expect((await c.post(`${base}/imports/opening-balances/reverse`, {})).body.error.code).toBe('REASON_REQUIRED');
      tick();
      const done = await c.post(`${base}/imports/opening-balances/reverse`, { reason: 'Accountant sent new figures' });
      expect(done.status).toBe(200);
      const tb = (await c.get(`${base}/reports/trial-balance?from=2026-11-01&to=2026-11-30`)).body;
      const closing = (code: string) => tb.lines.find((l: { code: string }) => l.code === code)?.closing ?? 0;
      expect([closing('1010'), closing('1100'), closing('3400')]).toEqual([0, 17_600_000, -17_600_000]);
      expect((await c.get(`${base}/reports/vat?from=2026-11-01&to=2026-11-30`)).body.totals.outputVat).toBe(0);
      tick();
      expect((await c.post(`${base}/imports/opening-balances/reverse`, { reason: 'Again' })).body.error.code).toBe('NO_OPENING_BALANCES');
      // A set dated in the locked period is refused; one after it can come in now.
      const inLock = await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-20' });
      expect(inLock.body.problems).toContain('The books are locked through 2026-11-29, so nothing can be posted on 2026-11-20. The owner can reopen the books first.');
      expect((await check(c, base, 'opening-balances', TB, { openingDate: '2026-11-30' })).body.canConfirm).toBe(true);
      // A reversed set stays reversed: the database refuses to undo it.
      await expect(pg.query(`update import_batches set reversed_at = null, reversed_by = null, reversal_entry_id = null where company_id = $1 and kind = 'opening_balances'`, [o.companyId]))
        .rejects.toThrow(/already reversed/);
      const status = (await c.get(`${base}/imports`)).body;
      expect(status.opening).toBeNull();
      expect(status.batches.find((b: { kind: string }) => b.kind === 'opening_balances')).toMatchObject({ openingDate: '2026-11-30', reversedAt: expect.any(String) });
      expect(status.lockedThrough).toBe('2026-11-29');
    });
  });

  describe('next numbers', () => {
    it('sets the number the next invoice, quote and credit note take', async () => {
      const csv = 'next_number\nINV-2026-0100\nquo-2026-0007\nCN-2026-0003\n';
      const p = await check(c, base, 'numbering', csv);
      expect(p.body.rows.map((r: { status: string; message: string }) => [r.status, r.message])).toEqual([
        ['add', 'The next invoice for 2026 becomes INV-2026-0100, instead of INV-2026-0042.'],
        ['add', 'The next quote for 2026 becomes QUO-2026-0007, instead of QUO-2026-0001.'],
        ['add', 'The next credit note for 2026 becomes CN-2026-0003, instead of CN-2026-0002.'],
      ]);
      expect((await bring(c, base, 'numbering', csv)).status).toBe(201);
      expect((await c.get(`${base}/invoices/next-number?issueDate=2026-12-10`)).body.number).toBe('INV-2026-0100');
      expect((await c.get(`${base}/quotes/next-number?issueDate=2026-12-10`)).body.number).toBe('QUO-2026-0007');
      const twiga = (await c.get(`${base}/clients?q=twiga`)).body[0];
      tick();
      const q = await c.post(`${base}/quotes`, { clientId: twiga.id, issueDate: '2026-12-10', lines: [{ description: 'Audit', rate: 500_000, vat: 'standard' }] });
      expect(q.body.number).toBe('QUO-2026-0007');
      const inv = await c.post(`${base}/invoices`, { clientId: twiga.id, issueDate: '2026-12-10', lines: [{ description: 'Support', rate: 1_000_000, vat: 'standard' }] });
      expect(inv.body.number).toBe('INV-2026-0100');
      const note = await c.post(`${base}/invoices/${inv.body.id}/credit-notes`, { date: '2026-12-10', reason: 'Wrong amount', full: true });
      expect(note.body.number).toBe('CN-2026-0003');
      const status = (await c.get(`${base}/imports`)).body;
      expect(status.numbers).toEqual([
        { document: 'invoice', year: 2026, next: 'INV-2026-0101' },
        { document: 'quote', year: 2026, next: 'QUO-2026-0008' },
        { document: 'credit_note', year: 2026, next: 'CN-2026-0004' },
      ]);
    });

    it('never goes back below a number already used', async () => {
      const p = await check(c, base, 'numbering', 'next_number\nINV-2026-0100\nINV-2027-0001\nQUO-2026-0005\nCN-2026-0004\n2026-42\nINV-2029-0001\n');
      expect(p.body.rows.map((r: { status: string; message: string }) => [r.status, r.message])).toEqual([
        ['error', 'Axyon has already used numbers up to INV-2026-0100. The next invoice can be INV-2026-0101 or later.'],
        ['skip', 'Already the next invoice for 2027.'],
        ['error', 'Axyon has already used numbers up to QUO-2026-0007. The next quote can be QUO-2026-0008 or later.'],
        ['skip', 'Already the next credit note for 2026.'],
        ['error', 'Write the next number in full, like INV-2026-0042, QUO-2026-0007 or CN-2026-0003.'],
        ['error', 'The year must be from 1990 to 2027.'],
      ]);
      // A number set but never used still can't be taken back.
      expect((await bring(c, base, 'numbering', 'next_number\nINV-2027-0500\n')).status).toBe(201);
      expect((await check(c, base, 'numbering', 'next_number\nINV-2027-0400\n')).body.rows[0].message).toBe('Numbers only move forward: the next invoice for 2027 is already INV-2027-0500.');
      // The database refuses it too, whoever asks.
      await expect(pg.query(`update document_number_floors set last_used = 1 where company_id = $1 and doc_type = 'invoice' and year = 2027`, [o.companyId]))
        .rejects.toThrow(/only move forward/);
      await expect(pg.query(`delete from document_number_floors where company_id = $1`, [o.companyId])).rejects.toThrow(/not allowed/);
    });
  });

  describe('numbers far ahead', () => {
    it('refuses a next number past 99,999, which could never be taken back', async () => {
      const p = await check(c, base, 'numbering', 'next_number\nINV-2027-999999\nQUO-2027-100000\nCN-2027-99999\n');
      expect(p.body.rows.map((r: { status: string; message: string }) => [r.status, r.message])).toEqual([
        ['error', "The next invoice can be at most INV-2027-99999. Check for a typing mistake: numbers only move forward and can't be taken back."],
        ['error', "The next quote can be at most QUO-2027-99999. Check for a typing mistake: numbers only move forward and can't be taken back."],
        ['add', 'The next credit note for 2027 becomes CN-2027-99999, instead of CN-2027-0001.'],
      ]);
      expect(p.body.canConfirm).toBe(false);
    });

    it('carries on past 999,999 instead of giving the same number twice', async () => {
      const n = await onboard('owner@numbers.co.ke', 'Numbers Ltd');
      const client = (await n.c.post(`${n.base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051111131A' })).body.id;
      // A year already at the top of six digits (as an imported invoice numbered that high would leave it).
      await pg.query(`insert into document_number_floors (company_id, doc_type, year, last_used, updated_by) values ($1, 'quote', 2026, 999998, $2)`, [n.companyId, n.userId]);
      const made: string[] = [];
      for (let i = 0; i < 3; i++) {
        const q = await n.c.post(`${n.base}/quotes`, { clientId: client, issueDate: '2026-12-10', lines: [{ description: 'Audit', rate: 500_000, vat: 'standard' }] });
        expect(q.status).toBe(201);
        made.push(q.body.number);
      }
      expect(made).toEqual(['QUO-2026-999999', 'QUO-2026-1000000', 'QUO-2026-1000001']);
    });
  });

  describe('row-level security', () => {
    it('keeps batches and numbering to their own company in the database', async () => {
      const seen = await deps.db.run('axyon_app', { companyId: other.companyId, userId: other.userId }, async (sql) => ({
        batches: (await sql.query<{ company_id: string }>(`select company_id from import_batches`)).rows,
        floors: (await sql.query<{ company_id: string }>(`select company_id from document_number_floors`)).rows,
      }));
      expect(seen.batches.every((b) => b.company_id === other.companyId)).toBe(true);
      expect(seen.batches).toHaveLength(1);
      expect(seen.floors).toEqual([]);
      await expect(deps.db.run('axyon_app', { companyId: other.companyId, userId: other.userId }, (sql) =>
        sql.query(`insert into document_number_floors (company_id, doc_type, year, last_used, updated_by) values ($1, 'invoice', 2026, 900, $2)`, [o.companyId, other.userId]),
      )).rejects.toThrow(/row-level security/);
      const forced = (await pg.query<{ relname: string; f: boolean }>(`select relname, relforcerowsecurity as f from pg_class where relname in ('import_batches', 'document_number_floors') order by 1`)).rows;
      expect(forced).toEqual([{ relname: 'document_number_floors', f: true }, { relname: 'import_batches', f: true }]);
    });

    it('checks in the service as well as the route', async () => {
      const viewerId = (await pg.query<{ user_id: string }>(`select m.user_id from memberships m join users u on u.id = m.user_id where u.email = 'viewer@imports.co.ke'`)).rows[0]!.user_id;
      await expect(deps.db.run('axyon_app', { companyId: o.companyId, userId: viewerId }, async (sql) =>
        previewImport(sql, deps, await loadActor(sql, o.companyId, viewerId), 'clients', { csv: CLIENTS }),
      )).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('rate limits', () => {
    it('limits checks and confirms per person per company', async () => {
      tick();
      let last = 0;
      for (let i = 0; i <= IMPORT_PER_MINUTE.check; i++) last = (await c.post(`${base}/imports/numbering/preview`, { csv: 'next_number\nINV-2026-0200\n' })).status;
      expect(last).toBe(429);
      // Another person, or another company, is not held back.
      const third = await onboard('owner@third.co.ke', 'Third Ltd');
      expect((await third.c.post(`${third.base}/imports/numbering/preview`, { csv: 'next_number\nINV-2026-0200\n' })).status).toBe(200);
      for (let i = 0; i <= IMPORT_PER_MINUTE.confirm; i++) last = (await c.post(`${base}/imports/numbering/confirm`, { csv: 'next_number\nINV-2026-0200\n' })).status;
      expect(last).toBe(429);
      tick();
      expect((await c.post(`${base}/imports/numbering/preview`, { csv: 'next_number\nINV-2026-0200\n' })).status).toBe(200);
    });
  });
});
