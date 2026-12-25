import { chargesVat, startingVat } from '@axyon/ledger';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDueDrafts } from '../src/services/recurring.js';
import { asApp, line, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';

// A company that isn't registered for VAT can't charge it (docs/DECISIONS.md, 25 Dec 2026): refused
// by the API, and by the database for SQL as the app's own role. And every form and service that starts a
// line follows the company's own answer.
let kit: Kit;
let o: { c: Client; companyId: string; userId: string; base: string };
let client: string;
const NONE = { ...line('Work', 1_000_000), vat: 'exempt' };
const registered = (yes: boolean) => o.c.put(`${o.base}/settings/company`, { vatRegistered: yes });
const invoice = (lines: object[], more: object = {}) => o.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-10', lines, ...more });
const schedule = (lines: object[], startDate = '2026-12-10') => o.c.post(`${o.base}/recurring-invoices`, { clientId: client, lines, frequency: 'monthly', dayOfMonth: 10, startDate });
const today = () => new Date(kit.clock.ms).toISOString().slice(0, 10);

beforeAll(async () => {
  kit = await makeKit();
  kit.clock.ms = Date.parse('2026-12-10T08:00:00Z');
  o = await onboard(kit, 'owner@novat.example', 'No Vat Ltd');
  await registered(false);
  client = (await o.c.post(`${o.base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051889203K' })).body.id;
});
afterAll(async () => { await kit.close(); });

describe('the API', () => {
  it('refuses VAT on an invoice, a quote and a repeating invoice, and saves nothing', async () => {
    for (const vat of ['standard', 'reduced']) {
      const bad = [NONE, { ...line('Work', 500_000), vat }];
      for (const r of [await invoice(bad), await o.c.post(`${o.base}/quotes`, { clientId: client, issueDate: '2026-12-10', lines: bad }), await schedule(bad)]) {
        expect(r.status).toBe(422);
        expect(r.body.error.code).toBe('VAT_NOT_REGISTERED');
      }
    }
    // Even where the VAT would round to nothing.
    expect((await invoice([{ ...line('Free', 1), vat: 'standard' }])).status).toBe(422);
    for (const t of ['invoices', 'quotes', 'recurring_invoices', 'journal_entries']) {
      expect((await kit.pg.query<{ n: number }>(`select count(*)::int as n from ${t} where company_id = $1`, [o.companyId])).rows[0]!.n, t).toBe(0);
    }
  });

  it('issues the same documents without VAT, and with it once registered', async () => {
    for (const vat of ['exempt', 'zero']) expect((await invoice([{ ...NONE, vat }])).body).toMatchObject({ vat: 0, gross: 1_000_000 });
    expect((await o.c.post(`${o.base}/quotes`, { clientId: client, issueDate: '2026-12-10', lines: [NONE] })).status).toBe(201);
    await registered(true);
    expect((await invoice([line('Work', 1_000_000)])).body).toMatchObject({ vat: 160_000, gross: 1_160_000 });
    await registered(false);
  });

  it('will not turn an older quote with VAT into an invoice', async () => {
    await registered(true);
    const q = (await o.c.post(`${o.base}/quotes`, { clientId: client, issueDate: '2026-12-10', lines: [line('Work', 1_000_000)] })).body;
    await registered(false);
    const r = await o.c.post(`${o.base}/quotes/${q.id}/convert`, {});
    expect([r.status, r.body.error.code]).toEqual([422, 'VAT_NOT_REGISTERED']);
    expect((await o.c.get(`${o.base}/quotes/${q.id}`)).body.status).toBe('open');
  });

  it('still credits an invoice that charged VAT, with its VAT', async () => {
    await registered(true);
    const inv = (await invoice([line('Work', 1_000_000)])).body;
    await registered(false);
    const note = await o.c.post(`${o.base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-10', reason: 'VAT charged by mistake', full: true });
    expect(note.status).toBe(201);
    expect(note.body).toMatchObject({ vat: 160_000, gross: 1_160_000 });
  });

  it('says so to everyone who may open the company, and asks permission first', async () => {
    expect((await o.c.get(`${o.base}/access`)).body.vatRegistered).toBe(false);
    const viewer = await member(kit, o.companyId, 'viewer@novat.example', 'Viewer');
    expect((await viewer.c.post(`${o.base}/invoices`, { clientId: client, issueDate: '2026-12-10', lines: [line('Work', 1)] })).status).toBe(403);
  });
});

describe('what a new line starts with', () => {
  it('follows the company: services, goods, purchase orders and a won deal', async () => {
    const goods = (await o.c.put(`${o.base}/stock/settings`, { enabled: true })).status;
    expect(goods).toBe(200);
    const supplier = (await o.c.post(`${o.base}/suppliers`, { name: 'Karatasi Supplies', kraPin: 'P051112223K' })).body.id;
    const made = async (n: string) => {
      const service = (await o.c.post(`${o.base}/catalogue`, { name: `Care ${n}`, unitPrice: 100 })).body.vat;
      const item = (await o.c.post(`${o.base}/stock/items`, { name: `Paper ${n}`, salePrice: 100, purchasePrice: 50 })).body;
      const own = await o.c.post(`${o.base}/purchase-orders`, { supplierId: supplier, orderDate: '2026-12-10', lines: [{ description: 'Toner', quantity: 1, unitPrice: 50_000, account: '6300' }] });
      expect(own.status, JSON.stringify(own.body)).toBe(201);
      return [service, item.vat, own.body.lines[0].vat];
    };
    expect(await made('one')).toEqual(['exempt', 'exempt', 'exempt']);
    await registered(true);
    expect(await made('two')).toEqual(['standard', 'standard', 'standard']);
    await registered(false);
  });

  it('is asked in one place: no form or service writes 16% as its own first choice', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const files = ['api/src/services', 'web/app', 'web/components', 'web/lib'].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => join(dir, f)));
    const found = files.filter((f) => /(vat: 'standard'(?! *\||;)|\?\? 'standard')/.test(readFileSync(join(root, f), 'utf8')));
    // The letterhead page's sample document, which nobody sends.
    expect(found).toEqual(['web/app/c/[companyId]/settings/letterhead/page.tsx']);
    expect([startingVat(true), startingVat(false)]).toEqual(['standard', 'exempt']);
    expect((['standard', 'reduced', 'zero', 'exempt'] as const).filter(chargesVat)).toEqual(['standard', 'reduced']);
  });
});

describe('a repeating invoice that charges VAT, after the company left the register', () => {
  it('makes no draft, holds up no other, and carries on when the company registers again', async () => {
    await registered(true);
    const withVat = (await schedule([line('Retainer', 1_000_000)], '2026-12-20')).body;
    const without = (await schedule([NONE], '2026-12-20')).body;
    await registered(false);
    kit.clock.ms = Date.parse('2027-01-11T08:00:00Z');
    const drafts = async (id: string) => (await kit.pg.query<{ n: number }>(`select count(*)::int as n from recurring_invoice_drafts where schedule_id = $1`, [id])).rows[0]!.n;
    const run = () => kit.deps.db.run('axyon_app', { companyId: o.companyId }, (sql) => makeDueDrafts(sql, today()));
    expect(await run()).toBe(1);
    expect([await drafts(withVat.id), await drafts(without.id)]).toEqual([0, 1]);

    const home = (await o.c.get(`${o.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'vat_not_registered');
    expect(home).toMatchObject({ repeating: 1 });
    await registered(true);
    expect(await run()).toBe(1);
    expect((await o.c.get(`${o.base}/home`)).body.attention.some((a: { kind: string }) => a.kind === 'vat_not_registered')).toBe(false);
    await registered(false);
    await o.c.post(`${o.base}/recurring-invoices/${withVat.id}/end`);
  });
});

describe('Home', () => {
  it('names invoices that charged VAT without registration, not those from before the company left the register', async () => {
    const b = await onboard(kit, 'owner@never.example', 'Never Asked Ltd');
    // As it stands in a company from before this rule: never registered, and an invoice with VAT.
    const twiga = (await b.c.post(`${b.base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051889203K' })).body.id;
    const inv = (await b.c.post(`${b.base}/invoices`, { clientId: twiga, issueDate: today(), lines: [line('Work', 1_000_000)] })).body;
    await kit.pg.query(`update companies set vat_registered = false where id = $1`, [b.companyId]);
    const said = async () => (await b.c.get(`${b.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'vat_not_registered');
    expect(await said()).toMatchObject({ tone: 'critical', count: 1, amount: 160_000, repeating: 0, quotes: 0 });
    // Someone who can't change the details isn't told to.
    const billing = await member(kit, b.companyId, 'billing@never.example', 'Billing');
    expect((await billing.c.get(`${b.base}/home`)).body.attention.some((a: { kind: string }) => a.kind === 'vat_not_registered')).toBe(false);
    expect((await b.c.post(`${b.base}/invoices/${inv.id}/credit-notes`, { date: today(), reason: 'No VAT to charge', full: true })).status).toBe(201);
    expect(await said()).toBeUndefined();
    // Registered, invoiced, then left the register through Company details: that invoice was right.
    await b.c.put(`${b.base}/settings/company`, { vatRegistered: true });
    await b.c.post(`${b.base}/invoices`, { clientId: twiga, issueDate: today(), lines: [line('Work', 1_000_000)] });
    await b.c.put(`${b.base}/settings/company`, { vatRegistered: false });
    expect(await said()).toBeUndefined();
  });
});

describe('the database, as the app’s own role', () => {
  // Copies a real row, so that only the VAT is wrong with it.
  const forge = (table: string, patch: object, where = 'true') =>
    refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(
      `insert into ${table} select (jsonb_populate_record(t, $1::jsonb || jsonb_build_object('id', gen_random_uuid()))).* from ${table} t where company_id = $2 and ${where} limit 1`,
      [JSON.stringify(patch), o.companyId])));
  const VAT_LINES = [{ ...NONE, vat: 'standard' }];

  it('refuses VAT in the figures or in a line, on each table', async () => {
    await registered(false);
    for (const t of ['invoices', 'quotes']) {
      expect(await forge(t, { number: `${t}-X1`, vat_minor: 16, gross_minor: 1_000_016 }, 'vat_minor = 0'), `${t} figures`).toMatchObject({ code: 'PXVAT' });
      expect(await forge(t, { number: `${t}-X2`, lines: VAT_LINES }, 'vat_minor = 0'), `${t} lines`).toMatchObject({ code: 'PXVAT' });
    }
    for (const t of ['recurring_invoices', 'recurring_invoice_drafts']) expect(await forge(t, { lines: VAT_LINES }), t).toMatchObject({ code: 'PXVAT' });
  });

  it('holds a credit note to the VAT its invoice charged and has not had taken back', async () => {
    const { rows } = await kit.pg.query<{ id: string }>(`select id from invoices where company_id = $1 and vat_minor = 0 limit 1`, [o.companyId]);
    expect(await forge('credit_notes', { number: 'CN-X1', invoice_id: rows[0]!.id }, 'vat_minor > 0')).toMatchObject({ code: 'PXVAT' });
    // That invoice was credited in full above: a cent more is refused.
    expect(await forge('credit_notes', { number: 'CN-X2', net_minor: 6, vat_minor: 1, gross_minor: 7 }, 'vat_minor > 0')).toMatchObject({ code: 'PXVAT' });
    // And one credited in part takes back the rest, and no more.
    await registered(true);
    const inv = (await invoice([line('Work', 1_000_000)])).body;
    await registered(false);
    const credit = (net: number) => o.c.post(`${o.base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-10', reason: 'Part of it', lines: [{ line: 0, net }] });
    expect((await credit(400_000)).body).toMatchObject({ vat: 64_000 });
    const part = `invoice_id = '${inv.id}'`;
    expect(await forge('credit_notes', { number: 'CN-X3', net_minor: 600_000, vat_minor: 96_001, gross_minor: 696_001 }, part)).toMatchObject({ code: 'PXVAT' });
    // The whole of what is left passes this rule, and meets the next guard (no entry of its own).
    expect((await forge('credit_notes', { number: 'CN-X4', net_minor: 600_000, vat_minor: 96_000, gross_minor: 696_000 }, part))?.code).not.toBe('PXVAT');
    expect((await credit(600_000)).body).toMatchObject({ vat: 96_000 });
  });

  it('lets a registered company through to the other guards, and answers for no other company', async () => {
    const other = await onboard(kit, 'owner@other.example', 'Other Ltd');
    expect((await kit.pg.query(`select vat_registered as v from companies where id = $1`, [other.companyId])).rows).toEqual([{ v: true }]);
    const asked = await asApp(kit, o.companyId, o.userId, async (q) => (await q(`select app_vat_registered() as v`)).rows[0]);
    expect(asked).toEqual({ v: false });
    await registered(true);
    const past = await forge('quotes', { number: 'QUO-X9', lines: VAT_LINES }, 'vat_minor = 0');
    expect(past?.code).not.toBe('PXVAT');
    await registered(false);
  });
});

describe('invoices brought in from earlier records', () => {
  it('keep the VAT they were issued with', async () => {
    const code = (await kit.pg.query<{ code: string }>(`select code from clients where id = $1`, [client])).rows[0]!.code;
    const csv = `client_cl_number,invoice_number,issue_date,due_date,amount_owed,vat\n${code},OLD-1,2026-10-01,2026-10-31,1160,160\n`;
    const p = await o.c.post(`${o.base}/imports/invoices/preview`, { csv });
    expect(p.body.counts.add, JSON.stringify(p.body.rows ?? p.body)).toBe(1);
    const done = await o.c.post(`${o.base}/imports/invoices/confirm`, { csv, fileHash: p.body.fileHash, expected: { add: 1, skip: 0 } });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect((await o.c.get(`${o.base}/invoices?q=OLD-1`)).status).toBe(200);
    expect((await kit.pg.query(`select vat_minor::int as v from invoices where company_id = $1 and number = 'OLD-1'`, [o.companyId])).rows).toEqual([{ v: 16_000 }]);
  });
});
