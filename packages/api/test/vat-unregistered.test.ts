import { randomUUID } from 'node:crypto';
import { chargesVat, startingVat } from '@axyon/ledger';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDueDrafts } from '../src/services/recurring.js';
import { registerForVat } from './vat-kit.js';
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
  // The migrations run as production runs them: by an owner that is no superuser.
  kit = await makeKit(Date.parse('2026-12-10T08:00:00Z'), {}, { ordinaryOwner: true });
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
    expect(found).toEqual([]);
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
    // And the Repeating page says which one waits, and why.
    const list = (await o.c.get(`${o.base}/recurring-invoices`)).body as { id: string; waitsForVat: boolean }[];
    expect(list.filter((s) => s.waitsForVat).map((s) => s.id)).toEqual([withVat.id]);
    expect((await o.c.get(`${o.base}/recurring-invoices/${withVat.id}`)).body.waitsForVat).toBe(true);
    await registered(true);
    expect(await run()).toBe(1);
    expect((await o.c.get(`${o.base}/home`)).body.attention.some((a: { kind: string }) => a.kind === 'vat_not_registered')).toBe(false);
    const draft = ((await o.c.get(`${o.base}/recurring-drafts`)).body as { id: string; scheduleId: string; waitsForVat: boolean }[]).find((d) => d.scheduleId === withVat.id)!;
    expect(draft.waitsForVat).toBe(false);
    await registered(false);
    // The draft made meanwhile can't go out as it is, says so, and Home counts it even once its schedule has ended.
    expect((await o.c.get(`${o.base}/recurring-drafts`)).body.find((d: { id: string }) => d.id === draft.id).waitsForVat).toBe(true);
    const issue = await o.c.post(`${o.base}/recurring-drafts/${draft.id}/issue`, { clientId: client, issueDate: today(), lines: [line('Retainer', 1_000_000)] });
    expect([issue.status, issue.body.error.code]).toEqual([422, 'VAT_NOT_REGISTERED']);
    await o.c.post(`${o.base}/recurring-invoices/${withVat.id}/end`);
    const attention = async () => (await o.c.get(`${o.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'vat_not_registered');
    expect(await attention()).toMatchObject({ repeating: 0, drafts: 1 });
    // Taking the VAT off is the way out.
    expect((await o.c.post(`${o.base}/recurring-drafts/${draft.id}/issue`, { clientId: client, issueDate: today(), lines: [NONE] })).status).toBe(201);
    expect((await attention())?.drafts ?? 0).toBe(0);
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

  it('goes on saying so after the box is ticked and unticked, and whatever a Viewer writes in the audit log', async () => {
    const b = await onboard(kit, 'owner@twice.example', 'Ticked Twice Ltd');
    const twiga = (await b.c.post(`${b.base}/clients`, { name: 'Twiga Fresh Ltd', kraPin: 'P051889203K' })).body;
    await b.c.post(`${b.base}/invoices`, { clientId: twiga.id, issueDate: today(), lines: [line('Work', 1_000_000)] });
    await kit.pg.query(`update companies set vat_registered = false where id = $1`, [b.companyId]);
    const said = async () => (await b.c.get(`${b.base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'vat_not_registered');
    expect(await said()).toMatchObject({ count: 1, amount: 160_000 });
    const viewer = await member(kit, b.companyId, 'viewer@twice.example', 'Viewer');
    const id = (await kit.pg.query<{ id: string }>(`select id from users where email = 'viewer@twice.example'`)).rows[0]!.id;
    expect((await viewer.c.get(`${b.base}/access`)).status).toBe(200);
    for (const [from, to] of [[true, false], [false, true]]) {
      expect(await refusal(() => asApp(kit, b.companyId, id, (q) => q(
        `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, 'company.details_updated', 'company', $3, $4::jsonb)`,
        [b.companyId, id, b.companyId, JSON.stringify({ changes: { vatRegistered: { from, to } } })])))).toBeNull();
      expect(await said()).toMatchObject({ count: 1 });
    }
    await b.c.put(`${b.base}/settings/company`, { vatRegistered: true });
    await b.c.put(`${b.base}/settings/company`, { vatRegistered: false });
    expect(await said()).toMatchObject({ count: 1, amount: 160_000 });

    // An invoice brought in, dated since the company joined, is no old balance: it is counted. An older one isn't.
    const joined = (await kit.pg.query<{ d: string }>(`select (created_at at time zone 'Africa/Nairobi')::date::text as d from companies where id = $1`, [b.companyId])).rows[0]!.d;
    kit.clock.ms = Math.max(kit.clock.ms, Date.parse(`${joined}T09:00:00Z`));
    const csv = `client_cl_number,invoice_number,issue_date,due_date,amount_owed,vat\n${twiga.code},OLD-7,2026-10-01,2026-10-31,1160,160\n${twiga.code},NEW-7,${joined},${joined},1160,160\n`;
    const p = await b.c.post(`${b.base}/imports/invoices/preview`, { csv });
    const done = await b.c.post(`${b.base}/imports/invoices/confirm`, { csv, fileHash: p.body.fileHash, expected: { add: 2, skip: 0 } });
    expect(done.status, JSON.stringify(p.body)).toBe(201);
    expect(await said()).toMatchObject({ count: 2, amount: 176_000 });
  });
});

// Copies a real row, so that only the VAT is wrong with it.
const forge = (table: string, patch: object, where = 'true') =>
  refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(
    `insert into ${table} select (jsonb_populate_record(t, $1::jsonb || jsonb_build_object('id', gen_random_uuid()))).* from ${table} t where company_id = $2 and ${where} limit 1`,
    [JSON.stringify(patch), o.companyId])));

describe('the database, as the app’s own role', () => {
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
    expect(await forge('credit_notes', { number: 'CN-X1', invoice_id: rows[0]!.id }, 'vat_minor > 0')).toMatchObject({ code: 'PXCNV' });
    // That invoice was credited in full above: a cent more is refused.
    expect(await forge('credit_notes', { number: 'CN-X2', net_minor: 6, vat_minor: 1, gross_minor: 7 }, 'vat_minor > 0')).toMatchObject({ code: 'PXCNV' });
    // And one credited in part takes back the rest, and no more.
    await registered(true);
    const inv = (await invoice([line('Work', 1_000_000)])).body;
    await registered(false);
    const credit = (net: number) => o.c.post(`${o.base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-10', reason: 'Part of it', lines: [{ line: 0, net }] });
    expect((await credit(400_000)).body).toMatchObject({ vat: 64_000 });
    const part = `invoice_id = '${inv.id}'`;
    expect(await forge('credit_notes', { number: 'CN-X3', net_minor: 600_000, vat_minor: 96_001, gross_minor: 696_001 }, part)).toMatchObject({ code: 'PXCNV' });
    // The whole of what is left passes this rule, and meets the next guard (no entry of its own).
    expect((await forge('credit_notes', { number: 'CN-X4', net_minor: 600_000, vat_minor: 96_000, gross_minor: 696_000 }, part))?.code).not.toBe('PXCNV');
    // For a registered company too.
    await registered(true);
    expect(await forge('credit_notes', { number: 'CN-X5', net_minor: 600_000, vat_minor: 96_001, gross_minor: 696_001 }, part)).toMatchObject({ code: 'PXCNV' });
    await registered(false);
    expect((await credit(600_000)).body).toMatchObject({ vat: 96_000 });
  });

  it('holds an entry to the VAT its document shows: an invoice, a credit note, a bill', async () => {
    // An entry of three lines, and the document that names it, in one transaction.
    const post = (source: 'invoice' | 'credit_note', sides: [string, number, number][], doc: (q: (sql: string, p: unknown[]) => Promise<unknown>, id: string, entry: string) => Promise<unknown>, documentId?: string) =>
      refusal(() => asApp(kit, o.companyId, o.userId, async (q) => {
        const [id, entry] = [randomUUID(), randomUUID()];
        await q(`insert into journal_entries (id, company_id, seq, entry_date, memo, source_type, source_id, document_id, prepared_by, posted_at)
                 values ($1::uuid, $2::uuid, (select max(seq) + 1 from journal_entries), $3::date, 'by hand', $4, $5, $6, $7::uuid, now())`, [entry, o.companyId, today(), source, id, documentId ?? id, o.userId]);
        for (const [i, [account, debit, credit]] of sides.entries()) {
          await q(`insert into journal_lines (company_id, entry_id, line_no, account_code, debit_minor, credit_minor) values ($1, $2, $3, $4, $5, $6)`, [o.companyId, entry, i + 1, account, debit, credit]);
        }
        await doc(q as never, id, entry);
      }));
    // "VAT 16%" typed as a line without VAT, and the entry credits output VAT all the same.
    const invoiceBy = (outputVat: number) => post('invoice', [['1100', 1_160_000, 0], ['4010', 0, 1_160_000 - outputVat], ...(outputVat ? [['2100', 0, outputVat] as [string, number, number]] : [])], (q, id, entry) =>
      q(`insert into invoices (id, company_id, number, issue_date, due_date, client, client_id, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
         values ($1::uuid, $2::uuid, $3, $4::date, $4::date, 'Twiga Fresh Ltd', $5::uuid, $6::jsonb, 1160000, 0, 1160000, $7::uuid, $8::uuid)`,
      [id, o.companyId, `INV-H-${outputVat}`, today(), client, JSON.stringify([{ ...NONE, net: 1_160_000, revenueAccount: '4010', dimensions: {} }]), entry, o.userId]));
    expect(await invoiceBy(160_000)).toMatchObject({ code: '23514' });
    expect(await invoiceBy(0)).toBeNull();

    const inv = (await invoice([{ ...NONE, rate: 500_000 }])).body;
    const note = await post('credit_note', [['4010', 84_000, 0], ['2100', 16_000, 0], ['1100', 0, 100_000]], async (q, id, entry) => {
      await q(`insert into credit_notes (id, company_id, number, issue_date, invoice_id, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, journal_entry_id, created_by)
               select $1::uuid, company_id, 'CN-H1', $2::date, id, client_details, issuer_details, 'by hand', lines, 100000, 0, 100000, $3::uuid, $4::uuid from invoices where id = $5`, [id, today(), entry, o.userId, inv.id]);
      await q(`update invoices set credited_minor = credited_minor + 100000 where id = $1`, [inv.id]);
    }, inv.id);
    expect(note).toMatchObject({ code: '23514' });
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

describe('an asset sold', () => {
  it('asks like every other document: when it is asked for, when it is approved, and in the database', async () => {
    const cat = (await o.c.get(`${o.base}/assets/categories`)).body.categories[0].id;
    const van = (await o.c.post(`${o.base}/assets/opening`, { categoryId: cat, name: 'Old van', cost: 90_000_000, acquiredOn: '2024-01-01', accumulated: 30_000_000, asAt: '2026-11-30' })).body.asset.id;
    const acc = await member(kit, o.companyId, 'acc@novat.example', 'Accountant');
    const sell = (vat: string) => acc.c.post(`${o.base}/assets/${van}/disposals`, { kind: 'sale', date: '2026-12-10', proceeds: 50_000_000, vat, channel: 'bank', reason: 'Sold to a dealer' });
    const refused = await sell('standard');
    expect([refused.status, refused.body.error.code]).toEqual([422, 'VAT_NOT_REGISTERED']);
    const viewer = await member(kit, o.companyId, 'viewer2@novat.example', 'Viewer');
    expect((await viewer.c.post(`${o.base}/assets/${van}/disposals`, { kind: 'sale', date: '2026-12-10', proceeds: 1, vat: 'standard', channel: 'bank', reason: 'No right' })).status).toBe(403);

    // Asked for while registered, approved after leaving the register: declined is the only way out.
    await registered(true);
    const asked = (await sell('standard')).body.disposals[0].id;
    await registered(false);
    const decide = (approve: boolean) => o.c.post(`${o.base}/asset-disposals/${asked}/decision`, { approve, note: 'VAT on it' });
    expect((await decide(true)).body.error.code).toBe('VAT_NOT_REGISTERED');
    const forced = (set: string) => refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update asset_disposals set status = 'approved', decided_by = $2::uuid, decided_at = now(), ${set} where id = $1::uuid`, [asked, o.userId])));
    expect(await forced(`vat_minor = 8000000`)).toMatchObject({ code: 'PXVAT' });
    expect((await decide(false)).status).toBe(200);
    expect(await forge('asset_disposals', { status: 'pending', decided_by: null, decided_at: null, decision_note: null, vat_code: 'standard' })).toMatchObject({ code: 'PXVAT' });

    expect((await sell('exempt')).status).toBe(201);
    const { rows } = await kit.pg.query(`select count(*)::int as n from journal_lines l join journal_entries e on e.id = l.entry_id where l.company_id = $1 and l.account_code = '2100' and e.source_type = 'asset'`, [o.companyId]);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

describe('VAT the company pays', () => {
  const claimed = async () => (await kit.pg.query<{ v: number }>(`select coalesce(sum(debit_minor - credit_minor), 0)::int as v from journal_lines where company_id = $1 and account_code = '1160'`, [o.companyId])).rows[0]!.v;
  let supplier: string;
  const bill = (ref: string) => o.c.post(`${o.base}/bills`, { supplierId: supplier, billDate: '2026-12-10', supplierReference: ref, etimsInvoiceNumber: `KRASRN000123/${ref}`, lines: [{ description: 'Toner', net: 1_000_000, vat: 'standard', account: '6300' }] });

  it('stays in the cost of a bill, whatever the papers, and is claimed by a registered company as before', async () => {
    supplier = (await o.c.post(`${o.base}/suppliers`, { name: 'Input Supplies', kraPin: 'P051112224K' })).body.id;
    const b = await bill('1');
    expect([b.status, b.body.vat, b.body.gross, b.body.vatClaimed, b.body.flags]).toEqual([201, 160_000, 1_160_000, false, []]);
    expect(await claimed()).toBe(0);
    expect((await kit.pg.query(`select debit_minor::int as d from journal_lines l join bills b on b.journal_entry_id = l.entry_id where b.id = $1 and l.account_code = '6300'`, [b.body.id])).rows).toEqual([{ d: 1_160_000 }]);
    // By SQL: a bill that says its VAT is claimed.
    expect(await forge('bills', { number: 'BILL-X1', supplier_reference: 'X1', vat_claimed: true }, 'vat_minor > 0')).toMatchObject({ code: 'PXVAT' });
    await registered(true);
    expect((await bill('2')).body.vatClaimed).toBe(true);
    expect(await claimed()).toBe(160_000);
    await registered(false);
  });

  it('goes into the cost of goods billed from a purchase order', async () => {
    const before = await claimed();
    await registered(true);
    const item = (await o.c.post(`${o.base}/stock/items`, { name: 'Ink', salePrice: 90_000, purchasePrice: 50_000 })).body.id;
    const order = (await o.c.post(`${o.base}/purchase-orders`, { supplierId: supplier, orderDate: '2026-12-10', lines: [{ itemId: item, quantity: 2, unitPrice: 50_000, vat: 'standard' }] })).body;
    await registered(false);
    const sent = await o.c.post(`${o.base}/purchase-orders/${order.id}/approve`, {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const b = await o.c.post(`${o.base}/purchase-orders/${order.id}/bill`, { billDate: '2026-12-10', supplierReference: 'PO-1', etimsInvoiceNumber: 'KRASRN000123/9', lines: [{ orderLine: 1, quantity: 2 }] });
    expect([b.status, b.body.vat, b.body.vatClaimed], JSON.stringify(b.body)).toEqual([201, 16_000, false]);
    expect(await claimed()).toBe(before);
    // Goods received, not invoiced: only the goods wait there, never the VAT.
    expect((await kit.pg.query(`select sum(debit_minor - credit_minor)::int as v from journal_lines where company_id = $1 and account_code = '2005'`, [o.companyId])).rows).toEqual([{ v: 100_000 }]);
  });

  it('is part of what a petty cash voucher paid: none is entered beside it, nor approved later', async () => {
    const before = await claimed();
    const acc = await member(kit, o.companyId, 'cash@novat.example', 'Accountant');
    const box = (await o.c.post(`${o.base}/petty-cash/boxes`, { name: 'Office', custodianId: o.userId, float: 5_000_000 })).body.id;
    await o.c.post(`${o.base}/petty-cash/boxes/${box}/top-ups`, { date: '2026-12-10', channel: 'bank', amount: 5_000_000 });
    const pay = (c: Client, vat: number, amount = 116_000) => c.post(`${o.base}/petty-cash/boxes/${box}/vouchers`, { date: '2026-12-10', payee: 'Java House', description: 'Lunch', account: '6410', amount, vat, etimsInvoiceNumber: 'KRAMW0112260008841', supplierPin: 'P000000013Q' });
    const refused = await pay(o.c, 16_000);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'VAT_NOT_REGISTERED']);
    expect((await pay(o.c, 0)).status).toBe(201);
    // Written while registered, over the limit, so it waits; the company then leaves the register.
    await registered(true);
    const waiting = await pay(acc.c, 160_000, 1_160_000);
    expect(waiting.body.status).toBe('awaiting_approval');
    await registered(false);
    expect((await o.c.post(`${o.base}/petty-cash/vouchers/${waiting.body.id}/decision`, { approve: true })).body.error.code).toBe('VAT_NOT_REGISTERED');
    const forced = await refusal(() => asApp(kit, o.companyId, o.userId, (q) => q(`update petty_cash_vouchers set status = 'posted', approved_by = $2::uuid, approved_at = now() where id = $1::uuid`, [waiting.body.id, o.userId])));
    expect(forced).toMatchObject({ code: 'PXVAT' });
    expect(await forge('petty_cash_vouchers', { number: 'PCV-X1' }, 'vat_minor > 0')).toMatchObject({ code: 'PXVAT' });
    expect((await o.c.post(`${o.base}/petty-cash/vouchers/${waiting.body.id}/decision`, { approve: false, reason: 'Write it without VAT' })).status).toBe(200);
    expect(await claimed()).toBe(before);
  });
});

describe('small credit notes', () => {
  it('never take back a cent of VAT more than the invoice charged', async () => {
    await registered(true);
    const inv = (await invoice([{ description: 'Small', quantity: 1, rate: 100, vat: 'standard', account: '4010' }])).body;
    // 4 cents at 16% is 0.64 of a cent, rounded up each time.
    for (let i = 0; i < 25; i++) expect((await o.c.post(`${o.base}/invoices/${inv.id}/credit-notes`, { date: today(), reason: 'part', lines: [{ line: 0, net: 4 }] })).status, `note ${i + 1}`).toBe(201);
    expect((await kit.pg.query(`select sum(net_minor)::int as net, sum(vat_minor)::int as vat from credit_notes where invoice_id = $1`, [inv.id])).rows).toEqual([{ net: 100, vat: 16 }]);
    expect((await o.c.get(`${o.base}/invoices/${inv.id}`)).body.status).toBe('credited');
    await registered(false);
  });
});

describe('the paper a client gets', () => {
  it('keeps for good whether the company was registered, so that it says nothing of VAT when it wasn’t', async () => {
    const without = (await invoice([NONE])).body;
    await registered(true);
    const withVat = (await invoice([line('Work', 1_000_000)])).body;
    expect([without.issuer.vatRegistered, withVat.issuer.vatRegistered]).toEqual([false, true]);
    expect((await o.c.get(`${o.base}/invoices/${without.id}`)).body.issuer.vatRegistered).toBe(false);
    await registered(false);
  });

  it('is refused in Axyon’s own words, with no code the accountant hasn’t confirmed', async () => {
    const said = (await invoice([line('Work', 1)])).body.error.message as string;
    expect(said).toMatch(/^Axyon adds and claims no VAT while Company details say/);
    expect(said).not.toMatch(/exempt|zero|can’t charge/i);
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
