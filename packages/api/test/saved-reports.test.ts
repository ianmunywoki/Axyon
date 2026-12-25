import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CATALOGUE } from '../src/services/report-catalogue.js';
import { SYSTEM_ROLES } from '../src/services/permissions.js';
import { asApp, makeKit, member, refusal, SESSION, type Client, type Kit } from './gate2-kit.js';
import { holding, TODAY, trade, work } from './reports-kit.js';

/** Saved and shared reports, what is behind a line, and the file (RB-1, step c). */
let kit: Kit;
let A: Awaited<ReturnType<typeof trade>>;
let B: Awaited<ReturnType<typeof trade>>;
let accountant: { c: Client; id: string };
let viewer: { c: Client; id: string };
let reader: { c: Client; id: string };
const url = (p = '') => `${A.base}/built-reports${p}`;
const tick = () => { kit.clock.ms += 6_100; };
const sales = { dataset: 'invoices', groupBy: ['client'], measures: ['after_credits'], period: { preset: 'this_year' } };
const spend = { dataset: 'bills', groupBy: ['supplier'], measures: ['net'], period: { preset: 'this_year' } };

beforeAll(async () => {
  kit = await makeKit(Date.parse(`${TODAY}T08:00:00Z`), {}, { ordinaryOwner: true });
  A = await trade(kit, 'ian@alpha.co.ke', 'Alpha');
  await work(kit, A);
  B = await trade(kit, 'ann@beta.co.ke', 'Beta', 3);
  accountant = await member(kit, A.companyId, 'faith@alpha.co.ke', 'Accountant');
  viewer = await member(kit, A.companyId, 'otieno@alpha.co.ke', 'Viewer');
  reader = await holding(kit, A.companyId, 'alpha.co.ke', 'Reads the books', ['reports:view']);
}, 180_000);
afterAll(async () => { await kit?.close(); });

describe('what is behind a line', () => {
  it('adds up to the line, for every set, grouping and measure on it', async () => {
    let lines = 0;
    for (const set of CATALOGUE.values()) {
      for (const [i, m] of [...set.measures.keys()].entries()) {
        const group = set.measures.get(m)!.within ?? [...set.fields.keys()][i % set.fields.size]!;
        const report = { dataset: set.key, groupBy: [group, ...(group === 'month' ? [] : ['month'])], measures: [m], period: { preset: 'all' }, filters: set.key === 'ledger' ? [{ field: 'source', op: 'is_not', value: 'journal' }] : [] };
        tick();
        const r = (await A.c.post(url('/run'), report)).body;
        for (const row of r.rows.slice(0, 4)) {
          tick();
          const b = await A.c.post(url('/behind'), { report, keys: row.keys });
          expect(b.status).toBe(200);
          expect(b.body.total, `${set.key} ${m} ${row.keys}`).toBe(row.values[0]);
          expect(b.body.items.reduce((a: number, x: { amount: number }) => a + x.amount, 0)).toBe(row.values[0]);
          expect(b.body.count).toBe(b.body.items.length);
          lines++;
        }
      }
    }
    expect(lines).toBeGreaterThan(30);
  }, 60_000);
  it('names each document, and links to its page only for whoever may open that', async () => {
    tick();
    const b = (await A.c.post(url('/behind'), { report: sales, keys: [A.clinic] })).body;
    expect(b.items.map((x: { day: string; number: string; words: string; amount: number; link: { kind: string } }) => [x.day, x.words, x.amount, x.link.kind])).toEqual([
      ['2026-12-04', 'Alpha Clinic', -1_000_000, 'credit_note'], ['2026-11-03', 'Alpha Clinic', 8_000_000, 'invoice'], ['2026-10-05', 'Alpha Clinic', 10_000_000, 'invoice']]);
    const page: Record<string, string> = { invoice: 'invoices', credit_note: 'credit-notes' };
    for (const x of b.items) expect((await A.c.get(`${A.base}/${page[x.link.kind]}/${x.link.id}`)).body.number).toBe(x.number);
    // From the books: whoever sees the books and no more has the entry, and no way on.
    const books = { report: { dataset: 'ledger', groupBy: ['type'], measures: ['debit'], period: { preset: 'all' } }, keys: ['asset'] };
    const mine = (await A.c.post(url('/behind'), books)).body.items as { link: { kind: string; id: string } | null }[];
    expect([...new Set(mine.map((x) => x.link?.kind ?? 'none'))].sort()).toEqual(['bill', 'invoice', 'none', 'receipt']);
    for (const [k, page] of [['invoice', 'invoices'], ['receipt', 'receipts'], ['bill', 'bills']]) {
      const x = mine.find((y) => y.link?.kind === k)!;
      expect((await A.c.get(`${A.base}/${page}/${x.link!.id}`)).status, k).toBe(200);
    }
    const theirs = (await reader.c.post(url('/behind'), books)).body;
    expect(theirs.items.length).toBe(mine.length);
    expect(theirs.items.every((x: { link: unknown }) => x.link === null)).toBe(true);
  });
  it('is refused as the report is, and a line that isn’t there has nothing behind it', async () => {
    const at = (body: object, c = A.c) => { tick(); return c.post(url('/behind'), body); };
    expect((await at({ report: sales, keys: [A.clinic] }, reader.c)).status).toBe(403);
    expect((await at({ report: { dataset: 'ledger', groupBy: ['claimed_by'], measures: ['net'], period: { preset: 'all' } }, keys: ['amina'] }, reader.c)).status).toBe(403);
    for (const keys of [undefined, [], ['a', 'b'], [5], [{ a: 1 }], ['a\u0000']]) expect((await at({ report: sales, keys })).status).toBe(400);
    expect((await at({ report: sales, keys: [B.clinic] })).body).toMatchObject({ count: 0, total: 0, items: [] });
    expect((await at({ report: sales, keys: [null] })).body).toMatchObject({ count: 0 });
  });
  it('shows no more of anything than a page of today does (the list, column by column)', () => {
    const shown = [...CATALOGUE.values()].map((s) => `${s.key}: ${Object.entries(s.behind.shown).map(([k, v]) => `${k} ${v.page} ${v.needs}`).join(', ')}; to ${[...s.behind.links].map(([k, v]) => `${k} ${v.needs}`).join(', ')}`);
    expect(shown).toEqual([
      'invoices: day invoices invoices:view, number invoices invoices:view, words invoices invoices:view; to invoice invoices:view, credit_note invoices:view',
      'money_in: day moneyIn payments:view, number moneyIn payments:view, words moneyIn payments:view; to payment payments:view',
      'bills: day bills bills:view, number bills bills:view, words bills bills:view; to bill bills:view',
      'time: day projects projects:view, number projects projects:view, words projects projects:view; to project projects:view',
      'requests: day helpDesk desk:view, number helpDesk desk:view, words helpDesk desk:view; to request desk:view',
      'deals: day pipeline crm:view, number pipeline crm:view, words pipeline crm:view; to deal crm:view',
      'stock: day stockMovements inventory:view, number stockMovements inventory:view, words stockMovements inventory:view; to item inventory:view',
      'payroll: day payroll payroll:view, number payroll payroll:view, words payroll payroll:view; to pay_run payroll:view',
      'ledger: day trialBalance reports:view, number trialBalance reports:view, words trialBalance reports:view; to invoice invoices:view, credit_note invoices:view, receipt payments:view, bill bills:view',
    ]);
    for (const s of CATALOGUE.values()) for (const v of Object.values(s.behind.shown)) expect(['reports:view', ...s.needs]).toContain(v.needs);
  });
});

describe('a saved report', () => {
  let id: string;
  it('keeps the choices and nothing else that was sent, and opens as it was', async () => {
    const r = await accountant.c.post(url(), { name: '  Sales   by client ', report: sales, owner_id: A.userId, shared: 'company', needs: ['x'], revision: 9, companyId: B.companyId });
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.body).toMatchObject({ name: 'Sales by client', title: 'Sales by client', shared: false, mine: true, by: 'faith', revision: 1, closed: null, can: { change: true, putAway: true } });
    expect(r.body.definition).toEqual({ ...sales, filters: [], compare: 'none', sort: null, top: null });
    expect((await kit.pg.query(`select needs, shared, company_id from saved_reports where id = $1`, [id])).rows).toEqual([{ needs: ['reports:view', 'invoices:view'], shared: 'private', company_id: A.companyId }]);
    tick();
    expect((await accountant.c.post(url('/run'), r.body.definition)).status).toBe(200);
  });
  it('is its owner’s alone until it is shared; then whoever may see all of it finds it, and nobody else learns of it', async () => {
    const seen = async (c: Client) => [(await c.get(url())).body.some((x: { id: string }) => x.id === id), (await c.get(url(`/${id}`))).status];
    for (const c of [A.c, viewer.c, reader.c]) expect(await seen(c)).toEqual([false, 404]);
    expect((await A.c.post(url(`/${id}/share`))).status).toBe(404);
    expect((await accountant.c.post(url(`/${id}/share`))).body.shared).toBe(true);
    for (const c of [A.c, viewer.c]) expect(await seen(c)).toEqual([true, 200]);
    // The reader sees the books and no invoices: not its name, not that it is there.
    expect(await seen(reader.c)).toEqual([false, 404]);
    expect((await reader.c.get(url(`/${id}`))).body).toEqual((await reader.c.get(url('/00000000-0000-4000-8000-000000000001'))).body);
    expect((await B.c.get(`${B.base}/built-reports/${id}`)).status).toBe(404);
    expect((await B.c.get(`${B.base}/built-reports`)).body).toEqual([]);
    const v = (await viewer.c.get(url(`/${id}`))).body;
    expect(v).toMatchObject({ mine: false, by: 'faith', can: { change: false, putAway: false } });
    // It runs as whoever opens it.
    tick();
    expect((await viewer.c.post(url('/run'), v.definition)).body.total.values).toEqual([19_000_000]);
  });
  it('is changed by its owner, from the state it was read in', async () => {
    const put = (c: Client, over: object = {}) => c.put(url(`/${id}`), { name: 'Sales', report: { ...sales, top: 5 }, revision: 2, ...over });
    expect((await put(viewer.c)).status).toBe(403);
    expect((await put(A.c)).status).toBe(403);
    expect((await put(reader.c)).status).toBe(404);
    expect((await put(accountant.c, { revision: 1 })).body.error.code).toBe('CHANGED_SINCE');
    expect((await put(accountant.c, { name: ' ' })).status).toBe(400);
    expect((await put(accountant.c, { name: 'a\u202eb' })).status).toBe(400);
    expect((await put(accountant.c, { report: { ...sales, sql: 'x' } })).status).toBe(400);
    expect((await put(accountant.c)).body).toMatchObject({ name: 'Sales', revision: 3, shared: true, definition: { top: 5 } });
  });
  it('can’t be saved for what one may not see, and closes when a right or a column goes', async () => {
    expect((await reader.c.post(url(), { name: 'x', report: sales })).status).toBe(403);
    const p = await holding(kit, A.companyId, 'alpha.co.ke', 'Two areas', ['reports:view', 'bills:view']);
    const own = (await p.c.post(url(), { name: 'Bills', report: spend })).body;
    await p.c.post(url(`/${own.id}/share`));
    await kit.pg.query(`delete from role_permissions where module = 'bills' and role_id = (select role_id from memberships where user_id = $1)`, [p.id]);
    expect((await p.c.get(url())).body).toEqual([expect.objectContaining({ id: own.id, closed: 'not_yours', title: null })]);
    expect((await p.c.get(url(`/${own.id}`))).body.definition).toBeNull();
    // The others who may see bills still have it.
    expect((await viewer.c.get(url(`/${own.id}`))).status).toBe(200);
    // One made with a column that has since gone.
    await kit.pg.query(`update saved_reports set definition = jsonb_set(definition, '{measures}', '["retired"]') where id = $1`, [own.id]);
    expect((await viewer.c.get(url(`/${own.id}`))).status).toBe(404);
    expect((await p.c.get(url(`/${own.id}`))).body).toMatchObject({ closed: 'gone', definition: null });
    expect((await p.c.post(url(`/${own.id}/share`))).body.error.code).toBe('REPORT_CLOSED');
    expect((await p.c.post(url(`/${own.id}/put-away`))).body).toEqual({ ok: true });
  });
  it('is put away by its owner, or a shared one by someone who looks after reports; and stays away', async () => {
    const mine = (await viewer.c.post(url(), { name: 'Mine', report: spend })).body.id;
    expect((await accountant.c.post(url(`/${mine}/put-away`))).status).toBe(404);
    await viewer.c.post(url(`/${mine}/share`));
    // The Viewer can't put away the Accountant's; the Accountant (reports:edit) can the Viewer's.
    expect((await viewer.c.post(url(`/${id}/put-away`))).status).toBe(403);
    expect((await accountant.c.post(url(`/${mine}/put-away`))).status).toBe(200);
    for (const c of [viewer.c, accountant.c, A.c]) expect((await c.get(url(`/${mine}`))).status).toBe(404);
    expect((await viewer.c.post(url(`/${mine}/share`))).status).toBe(404);
    expect((await accountant.c.post(url(`/${id}/unshare`))).body.shared).toBe(false);
    expect((await viewer.c.get(url(`/${id}`))).status).toBe(404);
  });
  it('fifty at most for each person', async () => {
    const p = await holding(kit, A.companyId, 'alpha.co.ke', 'Saves many', ['reports:view', 'bills:view']);
    for (let i = 0; i < 50; i++) expect((await p.c.post(url(), { name: `R${i}`, report: spend })).status).toBe(201);
    expect((await p.c.post(url(), { name: 'One more', report: spend })).body.error.code).toBe('TOO_MANY_SAVED');
    expect((await p.c.post(url(`/${(await p.c.get(url())).body[0].id}/put-away`))).status).toBe(200);
    expect((await p.c.post(url(), { name: 'One more', report: spend })).status).toBe(201);
  });
  it('leaves a line in the audit log for each change, with no choice, value or name in it', async () => {
    const { rows } = await kit.pg.query<{ action: string; detail: object }>(`select action, detail from audit_log where company_id = $1 and action like 'report.%' order by id`, [A.companyId]);
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set(['report.saved', 'report.shared', 'report.changed', 'report.put_away', 'report.unshared']));
    for (const r of rows) for (const [k, v] of Object.entries(r.detail)) expect([k, typeof v === 'boolean' || CATALOGUE.has(v as string)]).toEqual([expect.stringMatching(/^(dataset|shared|own)$/), true]);
  });
});

describe('by SQL as the app’s role', () => {
  let mine: string;
  let shared: string;
  const def = JSON.stringify(sales);
  const add = (over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { company_id: A.companyId, owner_id: viewer.id, name: 'By SQL', definition: def, catalogue_version: 1, needs: ['reports:view', 'invoices:view'], ...over };
    const k = Object.keys(row);
    return [`insert into saved_reports (${k.join(', ')}) values (${k.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, k.map((x) => row[x])] as const;
  };
  const as = (who: string | null, sql: string, params: unknown[] = []) => refusal(() => asApp(kit, A.companyId, who, async (q) => { const r = await q(sql, params as unknown[]); if (!r.rows.length && /returning/.test(sql)) throw Object.assign(new Error('no row'), { code: 'NONE' }); }));
  beforeAll(async () => {
    mine = (await viewer.c.post(url(), { name: 'V', report: sales })).body.id;
    shared = (await accountant.c.post(url(), { name: 'S', report: sales })).body.id;
    await accountant.c.post(url(`/${shared}/share`));
  });
  it('one is added in one’s own name, for what one may see, by a person', async () => {
    expect(await as(viewer.id, ...add())).toBeNull();
    const no = async (who: string | null, over: object, code = '42501') => expect((await as(who, ...add(over as Record<string, unknown>)))?.code, JSON.stringify(over)).toBe(code);
    await no(viewer.id, { owner_id: accountant.id });
    await no(viewer.id, { needs: ['reports:view', 'payroll:view'] });
    await no(reader.id, { owner_id: reader.id });
    await no(viewer.id, { company_id: B.companyId });
    await no(null, {});
    await no(A.staff.id, { owner_id: A.staff.id });
    await no(viewer.id, { needs: ['invoices:view'] }, '23514');
    await no(viewer.id, { needs: [] }, '23514');
    await no(viewer.id, { name: ' ' }, '23514');
    await no(viewer.id, { name: 'a\u202eb' }, '23514');
    await no(viewer.id, { definition: '[]' }, '23514');
    await no(viewer.id, { definition: JSON.stringify({ x: 'y'.repeat(17_000) }) }, '23514');
    await no(viewer.id, { shared: 'world' }, '23514');
    // What only the database writes can't be sent at all.
    for (const c of ['revision', 'created_at', 'updated_at', 'archived_at', 'archived_by']) expect((await as(viewer.id, ...add({ [c]: c === 'revision' ? 5 : c === 'archived_by' ? viewer.id : '2026-01-01' })))?.message, c).toMatch(/permission denied/);
    // An AI agent holds a view grant and saves nothing.
    await kit.pg.query(`update users set is_agent = true where id = $1`, [viewer.id]);
    try { await no(viewer.id, {}); } finally { await kit.pg.query(`update users set is_agent = false where id = $1`, [viewer.id]); }
  });
  it('is changed by its owner alone, for what they may see; never given away, brought back or removed', async () => {
    const set = (who: string, id: string, what: string) => as(who, `update saved_reports set ${what} where id = '${id}' returning id`);
    expect(await set(viewer.id, mine, `name = 'New'`)).toBeNull();
    for (const [who, id, what] of [[accountant.id, shared, `needs = array['reports:view', 'crm:view']`], [viewer.id, shared, `name = 'x'`], [viewer.id, shared, `shared = 'private'`], [viewer.id, shared, `archived_at = now()`], [A.userId, shared, `definition = '{}'`],
      [accountant.id, shared, `archived_at = now(), name = 'x'`]] as const) expect((await set(who, id, what))?.code, what).toBe('42501');
    // A private one of somebody else's isn't there to change.
    expect((await set(accountant.id, mine, `archived_at = now()`))?.code).toBe('NONE');
    expect((await set(reader.id, shared, `archived_at = now()`))?.code).toBe('NONE');
    for (const what of [`owner_id = '${accountant.id}'`, `revision = 1`, `company_id = '${B.companyId}'`, `archived_by = null`, `created_at = now()`]) expect((await set(viewer.id, mine, what))?.message, what).toMatch(/permission denied/);
    expect((await as(viewer.id, `delete from saved_reports where id = $1`, [mine]))?.message).toMatch(/permission denied/);
    expect((await as(viewer.id, `truncate saved_reports`))?.message).toMatch(/permission denied/);
    const [sql, params] = add({ id: shared });
    expect((await as(viewer.id, `${sql.replace(' returning id', '')} on conflict (id) do update set name = 'taken' returning id`, params as unknown[]))?.code).toBe('42501');
    // Put away by the owner of the company, and then nothing moves it.
    expect(await set(A.userId, shared, `archived_at = '2020-01-01'`)).toBeNull();
    const { rows } = await kit.pg.query(`select archived_by, archived_at > now() - interval '1 day' as now, revision from saved_reports where id = $1`, [shared]);
    expect(rows).toEqual([{ archived_by: A.userId, now: true, revision: 3 }]);
    expect((await set(accountant.id, shared, `archived_at = null`))?.code).toBe('42501');
  });
  it('shows a person their own and what is shared of what they may see, whatever they ask', async () => {
    const [id] = (await kit.pg.query<{ id: string }>(`insert into saved_reports (company_id, owner_id, name, definition, catalogue_version, needs, shared) values ($1, $2, 'Shared', $3, 1, '{reports:view,invoices:view}', 'company') returning id`, [A.companyId, accountant.id, def])).rows.map((r) => r.id);
    const sees = (who: string) => asApp(kit, A.companyId, who, async (q) => (await q(`select id from saved_reports where id in ($1, $2)`, [id, mine])).rows.map((r) => r.id).sort());
    expect(await sees(viewer.id)).toEqual([id, mine].sort());
    expect(await sees(accountant.id)).toEqual([id]);
    expect(await sees(reader.id)).toEqual([]);
    expect(await sees(B.userId)).toEqual([]);
  });
});

describe('the file', () => {
  const get = async (c: Client, body: object, base = A.base) => {
    tick();
    return kit.app.inject({ method: 'POST', url: `${base}/built-reports/export`, payload: body, remoteAddress: c.ip, headers: { cookie: `${SESSION}=${c.cookie}` } });
  };
  it('is for whoever holds reports:export: the Owner and the Accountant, not the Viewer', async () => {
    const holders = SYSTEM_ROLES.filter((r) => r.grants.some(([m, a]) => m === 'reports' && a === 'export')).map((r) => r.name);
    expect(holders).toEqual(['Owner', 'Accountant']);
    expect((await get(accountant.c, { report: sales })).statusCode).toBe(200);
    expect((await get(viewer.c, { report: sales })).statusCode).toBe(403);
    // Holding the export and not the area is no way in.
    const p = await holding(kit, A.companyId, 'alpha.co.ke', 'Exports the books', ['reports:view', 'reports:export']);
    expect((await get(p.c, { report: sales })).statusCode).toBe(403);
    expect((await get(p.c, { report: { dataset: 'ledger', groupBy: ['type'], measures: ['net'], period: { preset: 'all' } } })).statusCode).toBe(200);
    // It can be ticked in Settings now.
    expect((await A.c.post(`${A.base}/roles`, { name: 'Downloads', grants: ['reports:view', 'reports:export'] })).status).toBe(201);
  });
  it('says what it is about, with the whole total, and comes as a file named by Axyon', async () => {
    const r = await get(accountant.c, { report: { ...sales, groupBy: ['client', 'month'], measures: ['after_credits', 'count'], compare: 'last_year', top: 2, filters: [{ field: 'status', op: 'is_not', value: 'paid' }] }, name: 'My sales' });
    expect(r.headers).toMatchObject({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="axyon-report-${TODAY}.csv"`, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    expect(r.body.slice(1).trimEnd().split('\r\n')).toEqual([
      '"My sales"', '"Sales and invoices by client and month"', `"1 Jan 2026 to 10 Dec 2026, by the day it was issued, or credited"`, '"Before: 1 Jan 2025 to 10 Dec 2025"', '"Only where: Status is not Paid"', '"Amounts are in Kenyan shillings."', '',
      '"Client","Month","Sales","Sales, before","Invoices","Invoices, before"',
      '"Alpha Clinic","November 2026",80000,0,1,0', '"Alpha School","December 2026",20000,0,1,0',
      '"2 others",,-10000,0,1,0', '"Total",,90000,0,3,0']);
  });
  it('never carries a formula, wherever it was typed', async () => {
    const rename = (id: string, name: string) => kit.pg.query(`update clients set name = $2 where id = $1`, [id, name]);
    await rename(A.clinic, '@SUM(1+1)*cmd|A0'); await rename(A.school, '-2+3');
    try {
      const r = await get(accountant.c, { name: '=HYPERLINK("http://x")', report: { ...sales, filters: [{ field: 'client', op: 'one_of', value: [A.clinic, A.school, '=1+1'] }] } });
      expect(r.body).toContain(`"'=HYPERLINK(""http://x"")"`);
      expect(r.body).toContain(`"'@SUM(1+1)*cmd|A0",170000`);
      expect(r.body).toContain(`"'-2+3",20000`);
      for (const line of r.body.slice(1).split('\r\n')) for (const cell of line.match(/"(?:[^"]|"")*"|[^,]+/g) ?? []) expect(/^"?[=+@\t]|^"-/.test(cell), cell).toBe(false);
      // The report's name is in the file, and never in its headers.
      expect(JSON.stringify(r.headers)).not.toContain('HYPERLINK');
    } finally { await rename(A.clinic, 'Alpha Clinic'); await rename(A.school, 'Alpha School'); }
  });
  it('is on the record: which report, how many lines, and nothing of what it says', async () => {
    const saved = (await accountant.c.post(url(), { name: 'For the file', report: sales })).body.id;
    await get(accountant.c, { report: sales, savedId: saved, name: 'Secret name' });
    const { rows } = await kit.pg.query(`select actor_id, target_id, detail from audit_log where action = 'report.exported' order by id desc limit 1`);
    expect(rows).toEqual([{ actor_id: accountant.id, target_id: saved, detail: { dataset: 'invoices', lines: 2 } }]);
    expect((await get(accountant.c, { report: sales, savedId: "x'; --" })).statusCode).toBe(400);
  });
  it('ten a minute', async () => {
    kit.clock.ms += 120_000;
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await kit.app.inject({ method: 'POST', url: url('/export'), payload: { report: sales }, remoteAddress: accountant.c.ip, headers: { cookie: `${SESSION}=${accountant.c.cookie}` } })).statusCode);
    expect(codes).toEqual([...Array(10).fill(200), 429]);
  });
});
