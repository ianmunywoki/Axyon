import { randomUUID } from 'node:crypto';
import { csvText } from '@axyon/ledger';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { coverageOf } from '../src/services/statements.js';
import { asApp, Client, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

// Statement import (G2-10, migration 0044a): in the API, and each rule again as the app's own database
// role with direct SQL. Every name, number and bank layout is invented.

const TODAY = '2026-12-23';
const NONE = randomUUID();
let kit: Kit;
type Co = Awaited<ReturnType<typeof onboard>>;
type Mem = Awaited<ReturnType<typeof member>>;
let A: Co;
let B: Co;
let base: string;
const who: Record<string, Mem> = {};

const HEAD = ['Date', 'Details', 'Ref', 'Money out', 'Money in', 'Balance'];
const MAP = {
  date: 0, dateOrder: 'dmy', valueDate: null, description: [1], reference: 2, bankId: null, payer: null, amount: { kind: 'columns', out: 3, in: 4, outMinus: false },
  balance: 5, decimal: '.', status: null, leaveOut: ['total', 'opening balance'],
};
const money = (c: number) => `${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, '0')}`;
/** Lines as [day in December, cents, words]: a file with its running balance from `opening`. */
type Row = [number, number, string?, string?];
function sheet(opening: number, lines: Row[], balances = true): string[][] {
  let b = opening;
  return [['Example Bank statement'], HEAD, ...lines.map(([d, a, text, ref]) => {
    b += a;
    return [`${String(d).padStart(2, '0')}/12/2026`, text ?? `Line ${d} ${a}`, ref ?? '', a < 0 ? money(a) : '', a > 0 ? money(a) : '', balances ? `${b < 0 ? '-' : ''}${money(b)}` : ''];
  })];
}
const file = (name = 'statement.csv') => ({ name, size: 1200, sha256: 'ab'.repeat(32) });

let accounts = 0;
/** A new bank account of its own for a test, with its mapping saved. */
async function account(co: Co = A, mapping: object | null = MAP, headings = HEAD): Promise<string> {
  const { rows } = await kit.pg.query<{ id: string }>(
    `with a as (insert into accounts (company_id, code, name, type, statement_line) values ($1, $2, 'Test bank', 'asset', 'Cash and cash equivalents') returning code)
     insert into money_accounts (company_id, kind, name, ledger_account) select $1, 'bank', $3, code from a returning id`, [co.companyId, String(1100 + ++accounts * 7 + 8000), `Test bank ${accounts}`]);
  const id = rows[0]!.id;
  if (mapping) {
    const res = await co.c.put(`${co.base}/money-accounts/${id}/statement-profile`, { headings, mapping, version: 0 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  return id;
}
const check = (id: string, rows: string[][], c = A.c, b = base) => c.post(`${b}/money-accounts/${id}/statements/preview`, { file: file(), rows });
async function bring(id: string, rows: string[][], extra: object = {}, c = A.c) {
  const p = await check(id, rows, c);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  return c.post(`${base}/money-accounts/${id}/statements`, { file: file(), rows, digest: p.body.digest, ...extra });
}
async function ok(id: string, rows: string[][], extra: object = {}) {
  const res = await bring(id, rows, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.import as { id: string; added: number; seen: number; from: string; to: string; opening: number; closing: number };
}
const live = async (id: string) => (await kit.pg.query<{ d: string; a: string; o: number }>(
  `select line_date::text as d, amount_minor::text as a, occurrence as o from statement_lines where money_account_id = $1 and state <> 'withdrawn' order by line_date, created_at, position`, [id])).rows;
const coverage = async (id: string) => (await A.c.get(`${base}/statements`)).body.accounts.find((x: { id: string }) => x.id === id).coverage;

beforeAll(async () => {
  kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`));
  A = await onboard(kit, 'ian@duka.example', 'Duka Ltd');
  B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  base = A.base;
  // Blind: may import, or map, and see the accounts, but not a line. Reader: sees statements and does nothing.
  for (const [name, grants] of [['Importer', ['banking:view', 'banking:create', 'statements:view']], ['Fixer', ['banking:view', 'banking:edit', 'statements:view']],
    ['Blind importer', ['banking:view', 'banking:create']], ['Blind fixer', ['banking:view', 'banking:edit']], ['Reader', ['statements:view']]] as const) {
    const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, split_part($3, ':', 1), split_part($3, ':', 2))`, [A.companyId, rows[0]!.id, g]);
  }
  for (const role of ['Accountant', 'Viewer', 'Billing', 'Importer', 'Fixer', 'Blind importer', 'Blind fixer', 'Reader']) who[role] = await member(kit, A.companyId, `${role.toLowerCase().replace(' ', '-')}@duka.example`, role);
}, 120_000);
afterAll(async () => {
  await kit?.close();
});
beforeEach(async () => {
  kit.clock.ms += 61_000;
  // The hour's limit is by the database's clock: put earlier imports before it.
  await kit.pg.query(`update statement_imports set imported_at = imported_at - interval '2 hours'`);
});

describe('importing a statement', () => {
  it('checks without writing, then keeps exactly what was checked, with who did it and a record', async () => {
    const id = await account();
    const rows = [...sheet(100_000, [[1, 4_640_000, 'EFT KILIMA LOGISTICS', 'FT1'], [3, -5_500, 'Charges'], [3, -5_500, 'Charges']]), ['', 'Total', '', '110.00', '46400.00', '']];
    const p = await check(id, rows, who.Accountant!.c);
    expect(p.body).toMatchObject({
      already: null, counts: { rows: 6, lines: 3, added: 3, seen: 0, leftOut: 1, problems: 0 }, from: '2026-12-01', to: '2026-12-03', opening: 100_000, closing: 4_729_000,
      hasBalance: true, problems: [], stops: [], repeats: [], notes: [], canImport: true, leftOut: [{ row: 6, why: 'word', text: 'Total · 110.00 · 46400.00' }],
    });
    expect((await kit.pg.query(`select 1 from statement_imports where money_account_id = $1`, [id])).rows).toHaveLength(0);

    const url = `${base}/money-accounts/${id}/statements`;
    const done = await who.Accountant!.c.post(url, { file: file('Statement 0110123456789.csv'), rows, digest: p.body.digest });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({ already: false, import: { fileName: 'Statement ***6789.csv', from: '2026-12-01', to: '2026-12-03', lines: 3, added: 3, seen: 0, by: 'accountant', status: 'live', withdrawn: null } });
    const one = await who.Reader!.c.get(`${base}/statements/${done.body.import.id}`);
    expect(one.body.lines.map((l: { row: number; date: string; amount: number; balance: number; reference: string | null }) => [l.row, l.date, l.amount, l.balance, l.reference])).toEqual([
      [3, '2026-12-01', 4_640_000, 4_740_000, 'FT1'], [4, '2026-12-03', -5_500, 4_734_500, null], [5, '2026-12-03', -5_500, 4_729_000, null]]);
    expect([one.body.canWithdraw, one.body.held]).toEqual([false, null]);
    const { rows: log } = await kit.pg.query<{ actor_id: string; detail: Record<string, unknown> }>(`select actor_id, detail from audit_log where action = 'statement.imported' and target_id = $1`, [done.body.import.id]);
    expect(log).toHaveLength(1);
    expect(log[0]!.actor_id).toBe(who.Accountant!.id);
    expect(log[0]!.detail).toMatchObject({ moneyAccountId: id, lines: 3, added: 3, seen: 0 });
    // Never a line's words in the audit log, nor in the activity stream.
    expect(JSON.stringify(log[0]!.detail)).not.toContain('KILIMA');
    // Nothing reached the books.
    expect((await kit.pg.query(`select 1 from journal_entries where company_id = $1`, [A.companyId])).rows).toHaveLength(0);
    // The rows it was read from are kept, the total left out included (design 9.1).
    expect((await kit.pg.query<{ rows: string[][] }>(`select rows from statement_import_rows where import_id = $1`, [done.body.import.id])).rows[0]!.rows).toEqual(rows);

    // The same file again, checked or sent, is the same import.
    expect((await check(id, rows)).body).toMatchObject({ already: { id: done.body.import.id, by: 'accountant' }, canImport: false, stops: [] });
    const again = await A.c.post(url, { file: file(), rows, digest: 'x' });
    expect([again.status, again.body.already, again.body.import.id]).toEqual([200, true, done.body.import.id]);
    expect(await live(id)).toHaveLength(3);
  });

  it('refuses the whole file for one row it can’t read, and names the row', async () => {
    const id = await account();
    const rows = sheet(0, [[1, 100], [2, 200], [3, 300]]);
    rows[3]![4] = '2.005';
    const p = await check(id, rows);
    expect(p.body).toMatchObject({ canImport: false, problems: [{ row: 4, message: '“2.005” has more than two decimal places.' }], counts: { lines: 2, problems: 1 } });
    const res = await A.c.post(`${base}/money-accounts/${id}/statements`, { file: file(), rows, digest: p.body.digest });
    expect([res.status, res.body.error.code, res.body.error.details.problems]).toEqual([422, 'ROWS_NOT_READ', [{ row: 4, message: '“2.005” has more than two decimal places.' }]]);
    expect(await live(id)).toEqual([]);
  });

  it('refuses a file whose balances stop following', async () => {
    const id = await account();
    const rows = sheet(0, [[1, 100], [2, 200], [3, 300]]);
    rows.splice(3, 1);
    const p = await check(id, rows);
    expect(p.body.stops[0]).toMatch(/stop following at row 4: it should be KES 4\.00 there, and the file says KES 6\.00/);
    expect((await bring(id, rows)).body.error.code).toBe('NOT_IMPORTED');
  });

  it('keeps hostile text as text, cuts phone numbers, and hands it back unchanged for the page to escape', async () => {
    const id = await account();
    const words = ['=HYPERLINK("http://evil.example","x")', '+cmd|calc', '-2+3', '@SUM(A1)', '\t=1+1', '\r\n=1+1', '<img src=x onerror=alert(1)>', '\u202eDTL AMILIK', `'; drop table statement_lines; --`, 'From 0712345678', '\ud800\u0000x'];
    const rows = sheet(0, words.map((w): Row => [2, 100, w]));
    const done = await ok(id, rows);
    const { body } = await A.c.get(`${base}/statements/${done.id}`);
    const text = body.lines.map((l: { description: string }) => l.description);
    expect(text).toEqual(['=HYPERLINK("http://evil.example","x")', '+cmd|calc', '-2+3', '@SUM(A1)', '=1+1', '=1+1', '<img src=x onerror=alert(1)>', 'DTL AMILIK', `'; drop table statement_lines; --`, 'From ***678', '\ufffd x']);
    // And made safe on the way out by the one helper.
    for (const cell of csvText([text.slice(0, 6)]).slice(1).trim().split(/,(?="')/)) expect(cell.startsWith(`"'`)).toBe(true);
  });

  it('bounds everything that is sent, as if there were no browser', async () => {
    const id = await account();
    const good = sheet(0, [[1, 100]]);
    const url = `${base}/money-accounts/${id}/statements/preview`;
    const bad: [Record<string, unknown>, string][] = [
      [{}, 'INVALID_FILE'], [{ file: { ...file(), sha256: 'x' }, rows: good }, 'INVALID_FILE'], [{ file: { ...file(), size: 11 * 1024 * 1024 }, rows: good }, 'INVALID_FILE'], [{ file: { ...file(), name: ' ' }, rows: good }, 'INVALID_FILE'],
      [{ file: file(), rows: 'a,b' }, 'NO_ROWS'], [{ file: file(), rows: [] }, 'NO_ROWS'], [{ file: file(), rows: Array(5001).fill([]) }, 'TOO_MANY_ROWS'], [{ file: file(), rows: [Array(41).fill('')] }, 'TOO_MANY_COLUMNS'],
      [{ file: file(), rows: [[1]] }, 'INVALID_CELL'], [{ file: file(), rows: ['x'] }, 'TOO_MANY_COLUMNS'], [{ file: file(), rows: [['x'.repeat(501)]] }, 'CELL_TOO_LONG'],
    ];
    for (const [body, code] of bad) {
      const res = await A.c.post(url, body);
      expect([res.status, res.body.error.code], code).toEqual([400, code]);
    }
    kit.clock.ms += 61_000;
    expect((await A.c.post(url, { file: file(), rows: Array(5000).fill(['y'.repeat(450)]) })).status).toBe(413);
    // A mapping that isn't there, or headings that changed: said, never stretched.
    const bare = await account(A, null);
    expect((await check(bare, good)).body.error.code).toBe('NO_MAPPING');
    const moved = good.map((r, i) => (i === 1 ? ['Date', 'Details', 'Ref', 'Money in', 'Money out', 'Balance'] : r));
    expect((await check(id, moved)).body.error.code).toBe('LAYOUT_CHANGED');
    // An archived account and Paystack take none.
    await kit.pg.query(`update money_accounts set archived_at = now() where id = $1`, [bare]);
    expect((await check(bare, good)).body.error.code).toBe('ACCOUNT_ARCHIVED');
    const { rows: ps } = await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [A.companyId]);
    expect((await check(ps[0]!.id, good)).body.error.code).toBe('NO_STATEMENTS');
  });

  it('limits how often one person checks and imports, before reading what they sent', async () => {
    const id = await account();
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await A.c.post(`${base}/money-accounts/${id}/statements/preview`, {})).status;
    expect(last).toBe(429);
    // Someone else in the company is not held back.
    expect((await who.Accountant!.c.post(`${base}/money-accounts/${id}/statements/preview`, {})).status).toBe(400);
    // Ten an hour, counted in the database.
    kit.clock.ms += 61_000;
    for (let i = 1; i <= 10; i++) {
      if (i % 5 === 0) kit.clock.ms += 61_000;
      await ok(id, sheet((i - 1) * 100, [[i, 100]]));
    }
    kit.clock.ms += 61_000;
    const over = await bring(id, sheet(1000, [[11, 100]]));
    expect([over.status, over.body.error.message]).toEqual([429, expect.stringMatching(/10 statements in the last hour/)]);
    expect((await new Client(kit.app).post(`${base}/money-accounts/${id}/statements`, {})).status).toBe(401);
  });

  it('takes a file of 5,000 rows', async () => {
    const id = await account();
    const rows = sheet(0, Array.from({ length: 4998 }, (_, i): Row => [1 + Math.floor(i / 250), i % 3 ? 101 : -50, 'Same words']));
    const done = await ok(id, rows);
    expect(done.added).toBe(4998);
    // All of it again and one more: found line by line.
    const more = await check(id, rows.concat([['23/12/2026', 'x', '', '', '1.00', '9999.00']]).slice(0, 5000).filter((_, i) => i !== 0));
    expect(more.body.counts.seen).toBe(4998);
  }, 60_000);
});

describe('the balance chain, statement to statement', () => {
  it('takes the next statement when it starts where the last one ended, and names what is missing when it doesn’t', async () => {
    const id = await account();
    await ok(id, sheet(0, [[1, 100], [5, 200]]));
    const gap = await check(id, sheet(900, [[9, 100]]));
    expect(gap.body).toMatchObject({ canImport: false, stops: [expect.stringMatching(/ends on 5 Dec 2026 with KES 3\.00, and this one starts on 9 Dec 2026 from KES 9\.00.*Lines are missing/)] });
    expect((await bring(id, sheet(900, [[9, 100]]))).body.error.code).toBe('NOT_IMPORTED');
    // Quiet days between are not a gap: the balance says so.
    await ok(id, sheet(300, [[9, 100]]));
    // An earlier statement joins at the front; one that doesn't is refused.
    expect((await bring(id, sheet(-900, [[1, 5]]))).body.error.message).toMatch(/the next one starts on 1 Dec 2026/);
    expect(await coverage(id)).toEqual({ runs: [expect.objectContaining({ from: '2026-12-01', to: '2026-12-09', opening: 0, closing: 400 })], gaps: [] });
  });

  it('counts a line in two overlapping statements once, and joins them', async () => {
    const id = await account();
    const all: Row[] = [[1, 100], [5, 200], [10, 300], [10, -50], [12, 400], [20, 500]];
    const first = await ok(id, sheet(0, all.slice(0, 3)));
    // Starts on the 5th, and the 10th now has a line the first file didn't show yet.
    const p = await check(id, sheet(100, all.slice(1)));
    expect(p.body.lines.map((l: { state: string }) => l.state)).toEqual(['seen', 'seen', 'new', 'new', 'new']);
    const second = await ok(id, sheet(100, all.slice(1)));
    expect(second).toMatchObject({ added: 3, seen: 2, opening: 100, closing: 1450 });
    expect(await live(id)).toHaveLength(6);
    expect(await coverage(id)).toEqual({ runs: [{ from: '2026-12-01', to: '2026-12-20', opening: 0, closing: 1450, imports: [first.id, second.id] }], gaps: [] });
    // Wholly inside what is held: nothing to add.
    expect((await check(id, sheet(100, all.slice(1, 3)))).body.stops).toEqual(['Every line in this file is already here. There is nothing to add.']);
    // One over all of it, with an earlier line: joins too.
    expect(await ok(id, sheet(-10, [[1, 10], ...all]))).toMatchObject({ added: 1, seen: 6 });
    const { body } = await A.c.get(`${base}/statements/${second.id}`);
    expect(body.lines.map((l: { again: boolean }) => l.again)).toEqual([true, true, false, false, false]);
  });

  it('refuses an overlap that shows different lines for the same days', async () => {
    const id = await account();
    await ok(id, sheet(0, [[1, 100], [5, 200], [10, 300]]));
    // Leaves a line out; changes one; adds one inside; runs beside it with other balances.
    for (const [opening, lines] of [[100, [[4, 100], [10, 300], [12, 5]]], [0, [[1, 100], [5, 250], [10, 250], [12, 5]]], [0, [[1, 100], [3, 7], [5, 200], [10, 300]]], [300, [[7, 40], [12, 5]]]] as [number, Row[]][]) {
      const p = await check(id, sheet(opening, lines));
      expect(p.body.stops, JSON.stringify(lines)).toEqual([expect.stringMatching(/cover some of the same days and don’t show the same lines and balances/)]);
      expect((await bring(id, sheet(opening, lines))).status).toBe(422);
    }
    // On the shared day itself, a line put before the ones held is no continuation either.
    const early = await check(id, sheet(240, [[10, 60, 'Not there before'], [10, 300], [12, 5]]));
    expect(early.body.canImport).toBe(false);
    expect(await live(id)).toHaveLength(3);
  });

  it('counts two honest lines that look the same twice, by how often one file shows them', async () => {
    const id = await account(A, { ...MAP, balance: null });
    const twin: Row = [5, -5_500, 'Charges'];
    await ok(id, sheet(0, [[1, 100], twin, twin], false));
    const next = sheet(0, [twin, twin, twin, [6, 300]], false);
    const p = await check(id, next);
    expect(p.body).toMatchObject({ hasBalance: false, opening: null, counts: { added: 2, seen: 2 }, repeats: [3, 4], notes: [expect.stringMatching(/no balance column/)] });
    // Not decided quietly: the person says they looked.
    expect((await bring(id, next)).body.error.code).toBe('REPEATS');
    expect(await ok(id, next, { repeatsChecked: true })).toMatchObject({ added: 2, seen: 2 });
    expect((await live(id)).filter((l) => l.d === '2026-12-05').map((l) => l.o)).toEqual([1, 2, 3]);
    // Without balances, a line held between the file's days and missing from it still stops it.
    expect((await check(id, sheet(0, [[1, 100], [7, 1]], false))).body.stops[0]).toMatch(/already holds 4 lines between these dates that are not in this file, the first on 5 Dec 2026/);
    // And an account's statements are all with balances, or all without.
    const v = (await A.c.get(`${base}/money-accounts/${id}/statement-profile`)).body.profile.version;
    await A.c.put(`${base}/money-accounts/${id}/statement-profile`, { headings: HEAD, mapping: MAP, version: v });
    expect((await check(id, sheet(0, [[9, 100]]))).body.stops[0]).toMatch(/already here have no balance column/);
  });

  it('knows a line by the bank’s own id, and keeps a payment and its charge apart', async () => {
    const id = await account(A, { ...MAP, reference: null, bankId: 2 });
    const pay: Row = [2, 50_000, 'Pay Bill', 'TLS1'];
    const fee: Row = [2, -1_000, 'Charge', 'TLS1'];
    await ok(id, sheet(0, [pay, fee]));
    // The words changed at the bank; the id, amount, day and balance didn't: the same line.
    const p = await check(id, sheet(0, [[2, 50_000, 'Pay Bill Online', 'TLS1'], fee, [3, 700, 'x', 'TLS2']]));
    expect(p.body.lines.map((l: { state: string }) => l.state)).toEqual(['seen', 'seen', 'new']);
    // The same id with another balance is said, not taken as the same.
    const other = await check(id, sheet(5, [[2, 50_000, 'Pay Bill', 'TLS1'], [3, 700, 'x', 'TLS2']]));
    expect(other.body.problems).toEqual([{ row: 3, message: 'TLS1 was on an earlier statement with a different date or balance.' }]);
    const none = sheet(49_000, [[3, 700, 'x', 'TLS2'], [4, 700, 'y', '']]);
    expect((await check(id, none)).body.problems).toEqual([{ row: 4, message: 'There is no transaction id on this row.' }]);
  });

  it('without balances, never lets a bank id decide on its own: another amount is a problem, and a boundary day is looked at', async () => {
    const id = await account(A, { ...MAP, reference: null, bankId: 2, balance: null });
    await ok(id, sheet(0, [[3, 900, 'Sale', 'R0'], [5, -30_000, 'Supplier', 'R1'], [5, 20_000, 'Till sale A', 'R2']], false));
    // The bank corrected R1: two lines for one payment, so it is said and nothing goes in.
    const corrected = sheet(0, [[5, -31_000, 'Supplier', 'R1'], [6, 5_000, 'x', 'R3']], false);
    const p = await check(id, corrected);
    expect(p.body).toMatchObject({ canImport: false, problems: [{ row: 3, message: expect.stringMatching(/^R1 is already here for 5 Dec 2026 with KES 300\.00 out, and this file says KES 310\.00 out\./) }] });
    expect((await bring(id, corrected)).status).toBe(422);
    // A charge the bank added under the same id, with the held line still there: nothing was changed, so it goes in.
    const charged = sheet(0, [[5, -30_000, 'Supplier', 'R1'], [5, -1_000, 'Charge', 'R1'], [5, 20_000, 'Till sale A', 'R2']], false);
    expect((await check(id, charged)).body).toMatchObject({ canImport: true, problems: [], repeats: [3, 5], counts: { seen: 2, added: 1 } });
    await ok(id, charged, { repeatsChecked: true });
    // The same id and amount on the first day may be another customer's: the person looks, as without an id.
    const again = sheet(0, [[5, 20_000, 'Till sale B', 'R2'], [6, 5_000, 'x', 'R3']], false);
    expect((await check(id, again)).body).toMatchObject({ canImport: true, repeats: [3], counts: { seen: 1, added: 1 } });
    expect((await bring(id, again)).body.error.code).toBe('REPEATS');
    await ok(id, again, { repeatsChecked: true });
    // On days this file doesn't cover, the same id with another amount goes in, and is pointed out.
    const later = await check(id, sheet(0, [[9, 700, 'Later', 'R1']], false));
    expect(later.body).toMatchObject({ canImport: true, problems: [], notes: expect.arrayContaining([expect.stringMatching(/^Row 3: R1 is also on an earlier statement, for 5 Dec 2026 with KES (300|10)\.00 out\./)]) });
    // By SQL as the app's role, the corrected line is refused too.
    const profile = (await kit.pg.query<{ id: string }>(`select id from statement_profiles where money_account_id = $1`, [id])).rows[0]!.id;
    const byHand = (amount: number, bankId: string) => refusal(() => asApp(kit, A.companyId, A.userId, async (q) => {
      const imp = randomUUID();
      await q(`insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count, first_date, last_date, imported_by)
        values ($1, $2, $3, $4, 'x', 1, repeat('a', 64), repeat('c', 64), 1, 1, 1, 0, 0, '2026-12-05', '2026-12-05', $5)`, [imp, A.companyId, id, profile, A.userId]);
      await q(`insert into statement_import_rows (import_id, company_id, money_account_id, rows) values ($1, $2, $3, '[[]]')`, [imp, A.companyId, id]);
      await q(`insert into statement_lines (company_id, money_account_id, import_id, position, row_no, line_date, amount_minor, description, bank_id, fingerprint, occurrence)
        values ($1, $2, $3, 1, 1, '2026-12-05', $4, 'x', $5, repeat('0', 64), 1)`, [A.companyId, id, imp, amount, bankId]);
      await q(`update statement_imports set status = 'live' where id = $1`, [imp]);
      throw new Error('let through');
    }));
    expect(await byHand(-31_000, 'R1')).toMatchObject({ code: 'P0036', message: expect.stringMatching(/another amount/) });
    expect(await byHand(-31_000, 'R9')).toMatchObject({ message: 'let through' });
  });

  it('says today’s lines can still change', async () => {
    const id = await account();
    expect((await check(id, sheet(0, [[23, 100]]))).body.notes).toEqual([expect.stringMatching(/dated today can still change/)]);
    expect((await check(id, sheet(0, [[24, 100]]))).body.problems[0].message).toMatch(/in the future/);
  });

  it('works out runs and gaps from any order', () => {
    const h = (id: string, first: number, last: number, opening: number | null, closing: number | null, lines = 3) =>
      ({ id, first: `2026-12-${String(first).padStart(2, '0')}`, last: `2026-12-${String(last).padStart(2, '0')}`, opening, closing, lines });
    const gap = coverageOf([h('c', 20, 25, 9, 12), h('a', 1, 5, 0, 3)], []);
    expect(gap.gaps).toEqual([{ after: '2026-12-05', before: '2026-12-20', closing: 3, opening: 9, shows: true }]);
    expect(coverageOf([h('c', 20, 25, 9, 12), h('a', 1, 5, 0, 3), h('b', 6, 18, 3, 9)], []).runs).toEqual([{ from: '2026-12-01', to: '2026-12-25', opening: 0, closing: 12, imports: ['a', 'b', 'c'] }]);
    // Two that end the same day: the one whose last line isn't in the middle of the other says the balance.
    const same = coverageOf([h('full', 1, 10, 0, 50, 5), h('part', 5, 10, 10, 40, 3)], [{ a: 'part', b: 'full', atA: 3, atB: 4 }, { a: 'full', b: 'part', atA: 4, atB: 3 }]);
    expect(same.runs).toEqual([expect.objectContaining({ opening: 0, closing: 50 })]);
    expect(coverageOf([h('a', 1, 5, null, null), h('b', 6, 8, null, null), h('c', 10, 11, null, null)], []).gaps).toEqual([{ after: '2026-12-08', before: '2026-12-10', closing: null, opening: null, shows: false }]);
    expect(coverageOf([], [])).toEqual({ runs: [], gaps: [] });
  });
});

describe('the mapping', () => {
  it('is a new version each time, says who, and doesn’t write over somebody else’s', async () => {
    const id = await account(A, null);
    const url = `${base}/money-accounts/${id}/statement-profile`;
    expect((await who.Reader!.c.get(url)).body).toMatchObject({ profile: null, canImport: false, canMap: false });
    const one = await who.Fixer!.c.put(url, { headings: [...HEAD, ''], mapping: MAP, version: 0 });
    expect(one.body.profile).toMatchObject({ version: 1, headings: HEAD, savedBy: 'fixer', mapping: MAP });
    expect((await A.c.put(url, { headings: HEAD, mapping: { ...MAP, reference: null }, version: 0 })).body.error.code).toBe('MAPPING_CHANGED');
    expect((await A.c.put(url, { headings: HEAD, mapping: { ...MAP, reference: null }, version: 1 })).body.profile.version).toBe(2);
    // Saving the same again adds nothing.
    expect((await A.c.put(url, { headings: HEAD, mapping: { ...MAP, reference: null }, version: 2 })).body.profile.version).toBe(2);
    for (const [body, code] of [[{ headings: 'x', mapping: MAP }, 'INVALID_HEADINGS'], [{ headings: ['Date', ''], mapping: MAP }, 'INVALID_HEADINGS'], [{ headings: HEAD, mapping: { ...MAP, date: 9 } }, 'INVALID_MAPPING'], [{ headings: HEAD, mapping: { ...MAP, dateOrder: null } }, 'INVALID_MAPPING']] as const) {
      const res = await A.c.put(url, { ...body, version: 2 });
      expect([res.status, res.body.error.code]).toEqual([400, code]);
    }
    // An import keeps the version it was read with.
    const done = await ok(id, sheet(0, [[1, 100]]));
    const { rows } = await kit.pg.query<{ v: number }>(`select p.version as v from statement_imports i join statement_profiles p on p.id = i.profile_id where i.id = $1`, [done.id]);
    expect(rows[0]!.v).toBe(2);
  });
});

describe('withdrawing an import', () => {
  it('takes it back whole, with the reason, and lets the right file in', async () => {
    const id = await account();
    const done = await ok(id, sheet(0, [[1, 100], [2, 200]]));
    const url = `${base}/statements/${done.id}/withdraw`;
    expect((await A.c.post(url, { reason: 'no' })).body.error.code).toBe('REASON_REQUIRED');
    const res = await who.Accountant!.c.post(url, { reason: 'The wrong account’s file' });
    expect(res.body).toMatchObject({ withdrawn: 2, kept: 0, import: { status: 'withdrawn', withdrawn: { by: 'accountant', reason: 'The wrong account’s file' } } });
    expect(await live(id)).toEqual([]);
    // Kept as a record, still readable, and final.
    expect((await A.c.get(`${base}/statements/${done.id}`)).body.lines).toHaveLength(2);
    expect((await A.c.post(url, { reason: 'Once more please' })).body.error.code).toBe('ALREADY_WITHDRAWN');
    expect((await kit.pg.query(`select 1 from audit_log where action = 'statement.withdrawn' and target_id = $1 and actor_id = $2`, [done.id, who.Accountant!.id])).rows).toHaveLength(1);
    // The very same rows may come back.
    expect(await ok(id, sheet(0, [[1, 100], [2, 200]]))).toMatchObject({ added: 2 });
  });

  it('leaves the lines another statement still holds, and shows the hole one leaves', async () => {
    const id = await account();
    const first = await ok(id, sheet(0, [[1, 100], [5, 200]]));
    const second = await ok(id, sheet(100, [[5, 200], [8, 300]]));
    const third = await ok(id, sheet(600, [[12, 400]]));
    expect((await A.c.post(`${base}/statements/${first.id}/withdraw`, { reason: 'Sent twice by mistake' })).body).toMatchObject({ withdrawn: 1, kept: 1 });
    expect((await live(id)).map((l) => l.a)).toEqual(['200', '300', '400']);
    // Each line held is counted once, under one statement.
    const { imports } = (await A.c.get(`${base}/statements`)).body as { imports: { id: string; own: number }[] };
    expect([first, second, third].map((x) => imports.find((i) => i.id === x.id)!.own)).toEqual([0, 2, 1]);
    // Its other holder goes: the line goes too.
    expect((await A.c.post(`${base}/statements/${second.id}/withdraw`, { reason: 'Also a mistake' })).body).toMatchObject({ withdrawn: 2, kept: 0 });
    await ok(id, sheet(-50, [[1, 150], [5, 200], [8, 300]]));
    expect((await coverage(id)).gaps).toEqual([]);
    expect(third.closing).toBe(1000);
  });

  it('never once a line is matched, whoever asks', async () => {
    const id = await account();
    const done = await ok(id, sheet(0, [[1, 100], [2, 200]]));
    // Matching is G2-12's: the state is set here as the migration owner.
    await kit.pg.query(`update statement_lines set state = 'matched' where import_id = $1 and position = 1`, [done.id]);
    expect((await A.c.get(`${base}/statements/${done.id}`)).body).toMatchObject({ held: 'matched', canWithdraw: false });
    const res = await A.c.post(`${base}/statements/${done.id}/withdraw`, { reason: 'Please go away' });
    expect([res.status, res.body.error.code]).toEqual([409, 'IN_USE']);
    expect(await sql(A.userId, `update statement_imports set status = 'withdrawn', withdrawn_reason = 'Please go' where id = $1`, [done.id])).toMatchObject({ code: 'P0036', message: expect.stringMatching(/already matched/) });
  });
});

const sql = (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));

describe('who may do what', () => {
  it('in the API: view, create and edit, each alone', async () => {
    const id = await account();
    const rows = sheet(0, [[1, 100]]);
    const done = await ok(id, rows);
    const next = sheet(100, [[2, 100]]);
    const calls: [string, 'GET' | 'POST' | 'PUT', string, object | undefined, string[]][] = [
      ['list', 'GET', '/statements', undefined, ['Accountant', 'Reader', 'Importer', 'Fixer']],
      ['open', 'GET', `/statements/${done.id}`, undefined, ['Accountant', 'Reader', 'Importer', 'Fixer']],
      ['mapping', 'GET', `/money-accounts/${id}/statement-profile`, undefined, ['Accountant', 'Reader', 'Importer', 'Fixer']],
      ['map', 'PUT', `/money-accounts/${id}/statement-profile`, { headings: HEAD, mapping: MAP, version: 1 }, ['Accountant', 'Fixer']],
      ['check', 'POST', `/money-accounts/${id}/statements/preview`, { file: file(), rows: next }, ['Accountant', 'Importer']],
      ['import', 'POST', `/money-accounts/${id}/statements`, { file: file(), rows }, ['Accountant', 'Importer']],
      ['withdraw', 'POST', `/statements/${NONE}/withdraw`, { reason: 'A good reason' }, ['Accountant', 'Fixer']],
    ];
    for (const [what, method, path, body, allowed] of calls) {
      // Create or edit without seeing lines opens nothing: the answers tell what the account already holds.
      for (const role of ['Accountant', 'Viewer', 'Billing', 'Importer', 'Fixer', 'Blind importer', 'Blind fixer', 'Reader']) {
        const { status } = await who[role]!.c.req(method, `${base}${path}`, body);
        expect(status === 403, `${role} ${what}: ${status}`).toBe(!allowed.includes(role));
      }
    }
  });

  it('the Viewer sees the money accounts, and no statement (AP-025)', async () => {
    const id = await account();
    const done = await ok(id, sheet(0, [[1, 100, 'BULK SALARY PAYMENT']]));
    const v = who.Viewer!.c;
    const accounts = await v.get(`${base}/money-accounts`);
    expect(accounts.status).toBe(200);
    expect(JSON.stringify(accounts.body)).toContain('Test bank');
    for (const path of ['/statements', `/statements/${done.id}`, `/money-accounts/${id}/statement-profile`]) {
      const res = await v.get(`${base}${path}`);
      expect([res.status, JSON.stringify(res.body).includes('SALARY')], path).toEqual([403, false]);
    }
    expect((await v.get(`${base}/access`)).body.permissions).toContain('banking:view');
    expect((await v.get(`${base}/access`)).body.permissions).not.toContain('statements:view');
    // The owner may give it, on the Roles page, and take it away again.
    const role = (await A.c.get(`${base}/roles`)).body.roles.find((r: { name: string }) => r.name === 'Viewer');
    expect((await A.c.put(`${base}/roles/${role.id}`, { grants: [...role.grants, 'statements:view'] })).status).toBe(200);
    expect((await v.get(`${base}/statements/${done.id}`)).status).toBe(200);
    expect((await A.c.post(`${base}/roles/${role.id}/reset`)).status).toBe(200);
    expect((await v.get(`${base}/statements/${done.id}`)).status).toBe(403);
    // Importing or mapping without seeing lines can't be given: it would open nothing.
    for (const g of ['banking:create', 'banking:edit']) {
      const res = await A.c.post(`${base}/roles`, { name: `Half ${g.slice(8)}`, grants: ['banking:view', g] });
      expect([res.status, res.body.error?.message], g).toEqual([400, expect.stringMatching(/see bank statement lines/)]);
    }
    expect((await A.c.post(`${base}/roles`, { name: 'Statement clerk', grants: ['banking:view', 'banking:create', 'statements:view'] })).status).toBe(201);
  });

  it('never across companies: not found, and nothing learned', async () => {
    const id = await account();
    const done = await ok(id, sheet(0, [[1, 100]]));
    for (const [method, path, body] of [
      ['GET', `/statements/${done.id}`, undefined], ['POST', `/statements/${done.id}/withdraw`, { reason: 'Not mine at all' }], ['GET', `/money-accounts/${id}/statement-profile`, undefined],
      ['PUT', `/money-accounts/${id}/statement-profile`, { headings: HEAD, mapping: MAP, version: 1 }], ['POST', `/money-accounts/${id}/statements/preview`, { file: file(), rows: sheet(0, [[1, 1]]) }],
      ['POST', `/money-accounts/${id}/statements`, { file: file(), rows: sheet(0, [[1, 1]]) }]] as const) {
      expect((await B.c.req(method, `${B.base}${path}`, body)).status, path).toBe(404);
      expect((await B.c.req(method, `${base}${path}`, body)).status, path).toBe(404);
    }
    expect((await B.c.get(`${B.base}/statements`)).body).toMatchObject({ imports: [], total: 0 });
    for (const t of ['statement_profiles', 'statement_imports', 'statement_lines', 'statement_line_seen', 'statement_import_rows']) {
      const n = await asApp(kit, B.companyId, B.userId, async (q) => (await q(`select count(*)::int as n from ${t}`)).rows[0]!.n);
      expect(n, t).toBe(0);
    }
  });
});

describe('the database, called directly as the app’s role', () => {
  let id: string;
  let profile: string;
  let done: { id: string };
  type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const IMPORT = `insert into statement_imports (id, company_id, money_account_id, profile_id, file_name, file_size, file_hash, rows_hash, row_count, line_count, new_count, seen_count, left_out_count, first_date, last_date, opening_minor, closing_minor, imported_by, imported_at, status)
    values ($1, $2, $3, $4, 'x.csv', 10, repeat('a', 64), $5, 9, $6, $7, $8, 0, $9, $10, $11, $12, $13, '2020-01-01', $14)`;
  const LINE = `insert into statement_lines (id, company_id, money_account_id, import_id, position, row_no, line_date, amount_minor, balance_minor, description, fingerprint, occurrence) values ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, repeat('0', 64), $10)`;
  const ROWS = `insert into statement_import_rows (import_id, company_id, money_account_id, rows) values ($1, $2, $3, (select jsonb_agg('["x"]'::jsonb) from generate_series(1, $4::int)))`;
  let seq = 0;
  interface Make { user?: string; co?: Co; status?: string; lines?: [string, number, number | null, string?, number?][]; opening?: number | null; closing?: number | null; first?: string; last?: string; n?: number; live?: boolean; rows?: number; places?: number[]; seen?: string[]; account?: string; profile?: string; also?: (q: Q, imp: string) => Promise<unknown> }
  /** One import made by hand, step by step, as somebody with the app's login could. */
  const make = (m: Make = {}) => refusal(() => asApp(kit, (m.co ?? A).companyId, m.user ?? A.userId, async (q) => {
    const imp = randomUUID();
    seq += 1;
    const co = (m.co ?? A).companyId;
    const lines = m.lines ?? [['2026-12-05', 100, 400]];
    const seen = m.seen ?? [];
    const n = m.n ?? lines.length;
    await q(IMPORT, [imp, co, m.account ?? id, m.profile ?? profile, String(seq).padStart(64, 'b'), n + seen.length, n, seen.length, m.first ?? lines[0]?.[0] ?? '2026-12-05', m.last ?? lines.at(-1)?.[0] ?? '2026-12-05',
      m.opening === undefined ? 300 : m.opening, m.closing === undefined ? 400 : m.closing, B.userId, m.status ?? 'loading']);
    if (m.rows !== 0) await q(ROWS, [imp, co, m.account ?? id, m.rows ?? 9]);
    let p = 0;
    for (const s of seen) await q(`insert into statement_line_seen (company_id, money_account_id, import_id, line_id, position, row_no) values ($1, $2, $3, $4, $5, $5)`, [co, m.account ?? id, imp, s, ++p]);
    for (const [n, [d, a, b, text, occ]] of lines.entries()) await q(LINE, [randomUUID(), co, m.account ?? id, imp, m.places?.[n] ?? ++p, d, a, b, text ?? 'By hand', occ ?? 1]);
    if (m.also) await m.also(q, imp);
    if (m.live !== false) await q(`update statement_imports set status = 'live' where id = $1`, [imp]);
    await q('set constraints all immediate');
  }));

  beforeAll(async () => {
    kit.clock.ms += 61_000;
    id = await account();
    done = await ok(id, sheet(0, [[1, 100], [3, 200]]));
    profile = (await kit.pg.query<{ id: string }>(`select id from statement_profiles where money_account_id = $1`, [id])).rows[0]!.id;
  });

  it('lets a whole, honest import through, stamped with who really made it and when', async () => {
    // The base every refusal below departs from: it must pass by itself.
    const other = await account();
    const p = (await kit.pg.query<{ id: string }>(`select id from statement_profiles where money_account_id = $1`, [other])).rows[0]!.id;
    expect(await make({ account: other, profile: p })).toBeNull();
    const { rows } = await kit.pg.query<{ imported_by: string; y: number; fingerprint: string; same: boolean }>(
      `select i.imported_by, extract(year from i.imported_at)::int as y, l.fingerprint, l.fingerprint = statement_fingerprint(l.line_date, null, 100, 400, 'By hand', null, null) as same
         from statement_imports i join statement_lines l on l.import_id = i.id where i.money_account_id = $1`, [other]);
    // The insert claimed another person and the year 2020, and a made-up fingerprint.
    expect(rows[0]).toMatchObject({ imported_by: A.userId, same: true });
    expect(rows[0]!.y).toBeGreaterThan(2025);
  });

  it('refuses an import that isn’t what it says', async () => {
    const cases: [string, Make, RegExp][] = [
      ['left half made', { live: false }, /finished in the transaction/],
      ['made live at once', { status: 'live' }, /starts empty/],
      ['fewer lines than it says', { n: 2 }, /exactly the lines/],
      ['no rows kept', { rows: 0 }, /keeps the rows/],
      ['fewer rows kept than it was read from', { rows: 8 }, /keeps the rows/],
      ['other dates', { last: '2026-12-09' }, /dates of its lines/],
      ['a closing balance that isn’t', { closing: 999 }, /balances do not follow/],
      ['an opening balance that isn’t', { opening: 299, closing: 400 }, /balances do not follow/],
      ['a break between two lines', { lines: [['2026-12-05', 100, 400], ['2026-12-06', 50, 500]], closing: 500 }, /balances do not follow/],
      ['a line with no balance among others', { lines: [['2026-12-05', 100, 400], ['2026-12-06', 50, null]] }, /has a balance, or none/],
      ['no balances beside statements that have them', { lines: [['2026-12-05', 100, null]], opening: null, closing: null }, /all have balances/],
      ['a start that follows nothing', { lines: [['2026-12-05', 100, 900]], opening: 800, closing: 900 }, /does not follow/],
      ['lines beside the ones held for the same days', { lines: [['2026-12-02', 100, 400], ['2026-12-06', 1, 401]], closing: 401 }, /does not line up/],
      ['a second of a line with no first', { lines: [['2026-12-05', 100, 400, 'x', 2]] }, /held n times/],
      ['a line withdrawn on the way in', { lines: [['2026-12-05', 100, 400]], also: (q, imp) => q(`update statement_lines set state = 'withdrawn' where import_id = $1`, [imp]) }, /no statement holds it/],
    ];
    for (const [what, m, why] of cases) expect(await make(m), what).toMatchObject({ code: 'P0036', message: expect.stringMatching(why) });
    expect(await live(id)).toHaveLength(2);
  });

  it('refuses a new line and one seen again in the same place', async () => {
    const other = await account(A, { ...MAP, balance: null });
    const p = (await kit.pg.query<{ id: string }>(`select id from statement_profiles where money_account_id = $1`, [other])).rows[0]!.id;
    const held = await ok(other, sheet(0, [[5, 100]], false));
    const l = (await kit.pg.query<{ id: string }>(`select id from statement_lines where import_id = $1`, [held.id])).rows[0]!.id;
    // Three lines in places 1, 1 and 3: the count and the last place are right, and there are no balances to say otherwise.
    const both: Make = { account: other, profile: p, seen: [l], lines: [['2026-12-05', 100, null, 'b'], ['2026-12-05', 100, null, 'c']], opening: null, closing: null };
    expect(await make({ ...both, places: [1, 3] })).toMatchObject({ code: 'P0036', message: expect.stringMatching(/one line in each place/) });
    expect(await make(both)).toBeNull();
  });

  it('refuses a duplicate line, the same rows, and a shared run in the wrong place', async () => {
    const [l1, l2] = (await kit.pg.query<{ id: string }>(`select id from statement_lines where import_id = $1 order by position`, [done.id])).rows.map((r) => r.id);
    // The very line already held, given again as new.
    expect(await make({ lines: [['2026-12-03', 200, 300, 'Line 3 200']], opening: 100, closing: 300, first: '2026-12-03' })).toMatchObject({ code: '23505' });
    // Shares the first line only and goes on differently.
    expect(await make({ seen: [l1!], lines: [['2026-12-05', 50, 150]], first: '2026-12-01', opening: 0, closing: 150 })).toMatchObject({ code: 'P0036', message: expect.stringMatching(/does not line up/) });
    // Both lines and one more after them is an honest overlap.
    const other = await kit.pg.query<{ rows_hash: string }>(`select rows_hash from statement_imports where id = $1`, [done.id]);
    expect(await make({ seen: [l1!, l2!], lines: [['2026-12-05', 100, 400]], first: '2026-12-01', opening: 0, closing: 400, also: (q, imp) => q(`update statement_imports set rows_hash = $2 where id = $1`, [imp, other.rows[0]!.rows_hash]) })).toMatchObject({ code: '42501' });
  });

  it('needs the grant for each step, in the company, with a person', async () => {
    for (const role of ['Viewer', 'Billing', 'Fixer']) expect(await make({ user: who[role]!.id }), role).toMatchObject({ code: '42501' });
    expect(await sql(null, `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1, $2, 1, '{a,b}', 'a|b', '{}', $3)`, [A.companyId, id, A.userId])).toMatchObject({ code: '42501' });
    const map = `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by, saved_at) values ($1, $2, 1, '{a,b}', 'a|b', '{}', $3, '2020-01-01') returning version, saved_by`;
    for (const role of ['Viewer', 'Importer']) expect(await sql(who[role]!.id, map, [A.companyId, id, A.userId]), role).toMatchObject({ code: '42501' });
    // The version and the name are the database's.
    const saved = await asApp(kit, A.companyId, who.Fixer!.id, async (q) => (await q(map, [A.companyId, id, A.userId])).rows[0]);
    expect(saved).toEqual({ version: 2, saved_by: who.Fixer!.id });
    const out = `update statement_imports set status = 'withdrawn', withdrawn_reason = 'A good reason' where id = $1`;
    // (Billing and the Viewer can't see it, so for them there is nothing to withdraw: the test on seeing, below.)
    for (const role of ['Reader', 'Importer']) expect(await sql(who[role]!.id, out, [done.id]), role).toMatchObject({ code: '42501' });
    expect(await sql(A.userId, `update statement_imports set status = 'withdrawn' where id = $1`, [done.id])).toMatchObject({ code: '23514' });
    // Another company's account, mapping or line can't be named, from either side.
    expect(await make({ co: B, user: B.userId })).toMatchObject({ code: '23503' });
    expect(await make({ co: B, user: A.userId })).toMatchObject({ code: '42501' });
    const theirs = await account(B, null);
    expect(await make({ account: theirs })).toMatchObject({ code: '23503' });
    const l = (await kit.pg.query<{ id: string }>(`select id from statement_lines where import_id = $1 limit 1`, [done.id])).rows[0]!.id;
    const mine = await account();
    const p = (await kit.pg.query<{ id: string }>(`select id from statement_profiles where money_account_id = $1`, [mine])).rows[0]!.id;
    expect(await make({ account: mine, profile })).toMatchObject({ code: '23503' });
    expect(await make({ account: mine, profile: p, seen: [l] })).toMatchObject({ code: '23503' });
    await kit.pg.query(`update money_accounts set archived_at = now() where id = $1`, [mine]);
    expect(await make({ account: mine, profile: p })).toMatchObject({ code: 'P0036', message: expect.stringMatching(/archived/) });
  });

  it('shows statements only to someone who may see statement lines, whatever the query', async () => {
    const tables = ['statement_profiles', 'statement_imports', 'statement_lines', 'statement_line_seen', 'statement_import_rows'];
    // Something in each table: an overlap makes a line seen again.
    const own = await account();
    await ok(own, sheet(0, [[1, 100], [2, 100]]));
    await ok(own, sheet(100, [[2, 100], [3, 100]]));
    const counts = (user: string | null, co = A.companyId) => asApp(kit, co, user, async (q) => {
      const n: number[] = [];
      for (const t of tables) n.push((await q(`select count(*)::int as n from ${t}`)).rows[0]!.n as number);
      return n;
    });
    for (const role of ['Accountant', 'Importer', 'Fixer', 'Reader']) expect(Math.min(...await counts(who[role]!.id)), role).toBeGreaterThan(0);
    for (const role of ['Viewer', 'Billing', 'Blind importer', 'Blind fixer']) expect(await counts(who[role]!.id), role).toEqual([0, 0, 0, 0, 0]);
    // The Viewer still sees the accounts themselves: the name and the last four digits.
    expect((await asApp(kit, A.companyId, who.Viewer!.id, async (q) => (await q(`select name, last_four from money_accounts`)).rows)).length).toBeGreaterThan(3);
    // Someone of another company, and nobody's company.
    expect(await counts(B.userId)).toEqual([0, 0, 0, 0, 0]);
    // Work the server does for a company with no person set (the worker, later parts) still reads that company's.
    expect(Math.min(...await counts(null))).toBeGreaterThan(0);
    expect(await counts(null, B.companyId)).toEqual([0, 0, 0, 0, 0]);
    // Nothing is learned by writing either: no row comes back, none is changed, and none is left half made.
    const l = (await kit.pg.query<{ id: string }>(`select id from statement_lines limit 1`)).rows[0]!.id;
    for (const role of ['Viewer', 'Billing', 'Blind importer', 'Blind fixer']) {
      const got = await asApp(kit, A.companyId, who[role]!.id, async (q) => [(await q(`update statement_lines set state = 'withdrawn' where id = $1 returning description`, [l])).rows,
        (await q(`update statement_imports set status = 'withdrawn', withdrawn_reason = 'A good reason' where id = $1 returning id`, [done.id])).rows]);
      expect(got, role).toEqual([[], []]);
    }
    expect(await make({ user: who['Blind importer']!.id })).toMatchObject({ code: '42501' });
    expect(await sql(who['Blind fixer']!.id, `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1, $2, 1, '{a,b}', 'a|b', '{}', $3)`, [A.companyId, id, A.userId])).toMatchObject({ code: '42501' });
    expect(await make({ live: false, also: (q) => q(`select set_config('app.user_id', $1, true)`, [who.Billing!.id]) }), 'left loading, out of sight').toMatchObject({ code: 'P0036' });
  });

  it('takes no mapping for Paystack or an archived account', async () => {
    const map = `insert into statement_profiles (company_id, money_account_id, version, headings, signature, mapping, saved_by) values ($1, $2, 1, '{a,b}', 'a|b', '{}', $3)`;
    const paystack = (await kit.pg.query<{ id: string }>(`select id from money_accounts where company_id = $1 and kind = 'paystack'`, [A.companyId])).rows[0]!.id;
    const old = await account(A, null);
    expect(await sql(A.userId, map, [A.companyId, old, A.userId])).toBeNull();
    await kit.pg.query(`update money_accounts set archived_at = now() where id = $1`, [old]);
    for (const a of [paystack, old]) expect(await sql(A.userId, map, [A.companyId, a, A.userId])).toMatchObject({ code: 'P0036', message: expect.stringMatching(/takes no statements/) });
  });

  it('keeps imports, lines and mappings as they were', async () => {
    const line = `(select id from statement_lines where import_id = '${done.id}' limit 1)`;
    for (const set of ['amount_minor = 1', `line_date = '2026-12-02'`, `description = 'x'`, 'balance_minor = 1', `reference = 'x'`, `bank_id = 'x'`, `import_id = gen_random_uuid()`, 'occurrence = 9', `fingerprint = repeat('1', 64)`]) {
      expect(await sql(A.userId, `update statement_lines set ${set} where id = ${line}`), set).toMatchObject({ code: '42501' });
    }
    for (const [state, why] of [['matched', /not open yet/], ['set_aside', /not open yet/], ['withdrawn', /no statement holds it/]] as const) {
      expect(await sql(A.userId, `update statement_lines set state = '${state}' where id = ${line}`), state).toMatchObject({ code: 'P0036', message: expect.stringMatching(why) });
    }
    for (const set of [`file_name = 'x'`, 'closing_minor = 1', `imported_by = '${B.userId}'`, `first_date = '2026-01-01'`]) expect(await sql(A.userId, `update statement_imports set ${set} where id = $1`, [done.id]), set).toMatchObject({ code: '42501' });
    for (const status of ['loading', 'live']) expect(await sql(A.userId, `update statement_imports set status = $2 where id = $1`, [done.id, status])).toMatchObject({ code: 'P0036' });
    expect(await sql(A.userId, `update statement_profiles set mapping = '{}' where id = $1`, [profile])).toMatchObject({ code: '42501' });
    // Nothing joins a statement that is already in.
    expect(await sql(A.userId, LINE, [NONE, A.companyId, id, done.id, 3, '2026-12-04', 1, 301, 'late', 1])).toMatchObject({ code: 'P0036', message: expect.stringMatching(/while their import is being made/) });
    expect(await sql(A.userId, `insert into statement_line_seen (company_id, money_account_id, import_id, line_id, position, row_no) values ($1, $2, $3, ${line}, 3, 3)`, [A.companyId, id, done.id])).toMatchObject({ code: 'P0036' });
    expect(await sql(A.userId, ROWS, [done.id, A.companyId, id, 9])).toMatchObject({ code: 'P0036', message: expect.stringMatching(/while their import is being made/) });
    expect(await sql(A.userId, `update statement_import_rows set rows = '[]' where import_id = $1`, [done.id])).toMatchObject({ code: '42501' });
    for (const t of ['statement_profiles', 'statement_imports', 'statement_lines', 'statement_line_seen', 'statement_import_rows']) {
      expect(await sql(A.userId, `delete from ${t}`), t).toMatchObject({ code: '42501' });
      expect(await sql(A.userId, `truncate ${t} cascade`), t).toMatchObject({ code: '42501' });
      // Not even the owner of the tables.
      await expect(kit.pg.query(`truncate ${t} cascade`), t).rejects.toThrow(/not allowed/);
      const { rows } = await kit.pg.query<{ on: boolean; forced: boolean }>(`select relrowsecurity as on, relforcerowsecurity as forced from pg_class where relname = $1`, [t]);
      expect(rows[0], t).toEqual({ on: true, forced: true });
      for (const role of ['axyon_auth', 'axyon_public', 'axyon_provisioner', 'axyon_worker', 'axyon_rules', 'axyon_agent']) {
        const g = await kit.pg.query<{ g: boolean }>(`select has_table_privilege($1, $2, 'select') or has_table_privilege($1, $2, 'insert') as g`, [role, t]);
        expect(g.rows[0]!.g, `${role} ${t}`).toBe(false);
      }
    }
    await expect(kit.pg.query(`delete from statement_lines`)).rejects.toThrow(/not allowed/);
  });
});
