import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps, type Deps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { etimsCompaniesDue, runEtimsSender, sendEtimsQueue } from '../src/services/etims.js';
import { isBaseUrl, isKraUrl, isVerifyTemplate, kraTime, saleRequest, verifyUrl } from '../src/services/etims-oscu.js';

// eTIMS through KRA's OSCU (services/etims.ts, services/etims-oscu.ts, migration 0026), against a
// mock OSCU server that runs in this file on 127.0.0.1. Nothing here can reach KRA: the app is given
// a fetch that only ever goes to the mock, and fails the test for any other address.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
let clock = Date.parse('2026-12-17T08:00:00Z');
// A queued row and a credit note are stamped by the database's own clock, which a test can't set:
// the day they fall on is the real day in Kenya, whatever day the suite runs.
const realKenyaDay = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
let pg: PGlite;
let app: FastifyInstance;
let deps: Deps;
let server: Server;

// ---------------------------------------------------------------- mock OSCU

interface Seen { path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
type Answer = { status?: number; body?: unknown; raw?: string; delayMs?: number };
const seen: Seen[] = [];
/** The device key the mock hands out at initialisation: random each run, never written anywhere. */
const deviceKey = randomBytes(16).toString('hex');
const ok = (data: unknown = null) => ({ body: { resultCd: '000', resultMsg: 'It is succeeded', resultDt: '20261217110000', data } });
const refuse = (resultCd: string, resultMsg: string) => ({ body: { resultCd, resultMsg, resultDt: '20261217110000', data: null } });
let receipts = 0;
const receipt = () => {
  receipts += 1;
  return ok({ 'curRcptNo ': String(receipts), 'totRcptNo ': String(receipts), intrlData: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', rcptSign: `QUII27MATATSH${String(receipts).padStart(3, '0')}`, sdcDateTime: '20261217110501' });
};
const standard: Record<string, (s: Seen) => Answer> = {
  selectInitOsdcInfo: (s) => ok({ info: { tin: s.body.tin, taxprNm: 'RADD LIMITED', bsnsActv: 'IT services', bhfId: s.body.bhfId, bhfNm: 'Headquarter', dvcId: '9999911300000001',
    sdcId: 'KRACU0100000001', mrcNo: 'WIS01000150', cmcKey: deviceKey } }),
  selectCodeList: () => ok({ clsList: [
    { cdCls: '04', cdClsNm: 'Taxation Type', useYn: 'Y', dtlList: [
      { cd: 'A', cdNm: 'A-Exempt', srtOrd: 1, userDfnCd1: '0', useYn: 'Y' }, { cd: 'B', cdNm: 'B-16.00%', srtOrd: 2, userDfnCd1: '16', useYn: 'Y' },
      { cd: 'C', cdNm: 'C-0%', srtOrd: 3, userDfnCd1: '0', useYn: 'Y' }, { cd: 'D', cdNm: 'D-Non-VAT', srtOrd: 4, userDfnCd1: '0', useYn: 'Y' }, { cd: 'E', cdNm: 'E-8%', srtOrd: 5, userDfnCd1: '8', useYn: 'Y' }] },
    { cdCls: '17', cdClsNm: 'Packaging Unit', useYn: 'Y', dtlList: [{ cd: 'NT', cdNm: 'Net', srtOrd: 1, useYn: 'Y' }, { cd: 'BX', cdNm: 'Box (KRA)', srtOrd: 2, useYn: 'Y' }, { cd: 'ZZ', cdNm: 'Retired', srtOrd: 3, useYn: 'N' }] },
    { cdCls: '10', cdClsNm: 'Quantity Unit', useYn: 'Y', dtlList: [{ cd: 'U', cdNm: 'Pieces/item', srtOrd: 1, useYn: 'Y' }, { cd: 'HR', cdNm: 'Hour (KRA)', srtOrd: 2, useYn: 'Y' }] },
    { cdCls: '32', cdClsNm: 'Credit Note Reason', useYn: 'Y', dtlList: [{ cd: '02', cdNm: 'Missing data', srtOrd: 2, useYn: 'Y' }, { cd: '06', cdNm: 'Refund', srtOrd: 6, useYn: 'Y' }] },
    { cdCls: '24', cdClsNm: 'Product Type', useYn: 'Y', dtlList: [{ cd: '3', cdNm: 'Service', srtOrd: 3, useYn: 'Y' }, { cd: '2', cdNm: 'Finished Product', srtOrd: 2, useYn: 'Y' }] },
  ] }),
  selectItemClsList: () => ok({ itemClsList: [
    { itemClsCd: '81110000', itemClsNm: 'Computer services', itemClsLvl: 3, taxTyCd: null, useYn: 'Y' },
    { itemClsCd: '81111500', itemClsNm: 'Software or hardware engineering', itemClsLvl: 4, taxTyCd: 'B', useYn: 'Y' },
    { itemClsCd: '81112200', itemClsNm: 'Software maintenance and support', itemClsLvl: 4, taxTyCd: 'B', useYn: 'Y' },
    { itemClsCd: '99999999', itemClsNm: 'No longer used', itemClsLvl: 4, taxTyCd: null, useYn: 'N' },
  ] }),
  saveItem: () => ok(),
  saveTrnsSalesOsdc: () => receipt(),
};
/** What the mock answers, by path: a test swaps one in and puts the standard one back. */
const answers: Record<string, (s: Seen) => Answer> = { ...standard };
let down = false;
const calls = (path: string) => seen.filter((s) => s.path === path);
const lastCall = (path: string) => calls(path).at(-1)!;

const HOSTS = ['https://etims-api-sbx.kra.go.ke/etims-api/', 'https://etims-api.kra.go.ke/etims-api/'];
/** The only way out the app has: to the mock, for KRA's two addresses. Anything else fails the test. */
const toMock: NonNullable<Deps['etimsFetch']> = (url, init) => {
  const host = HOSTS.find((h) => url.startsWith(h));
  if (!host) throw new Error(`A test tried to call ${url}`);
  if (down) return Promise.reject(new TypeError('fetch failed'));
  const { port } = server.address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/${host.includes('sbx') ? 'sandbox' : 'production'}/${url.slice(host.length)}`, init);
};

// ---------------------------------------------------------------- helpers

class Client {
  cookie?: string;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}), headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {} });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.body ? res.json() : undefined, text: res.body };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function signIn(c: Client, email: string, password: string) {
  await c.post('/v1/auth/login', { email, password });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, clock) });
}

async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await signIn(c, email, 'Team password 2026!');
  return { c, id };
}

/** Runs SQL as the app's database role, as a given person in a given company. */
async function asApp<T>(companyId: string, userId: string, fn: (q: (t: string, p?: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  return pg.transaction(async (tx) => {
    await tx.query(`set local role axyon_app`);
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn((t, p) => tx.query(t, p as never[]) as Promise<{ rows: any[] }>); // eslint-disable-line @typescript-eslint/no-explicit-any
  });
}
const refusedByDb = async (p: Promise<unknown>) => p.then(() => 'allowed', (e: { code?: string }) => e.code ?? 'error');

const line = (description: string, rate: number, extra: Record<string, unknown> = {}) => ({ description, quantity: 1, rate, vat: 'standard', account: '4010', ...extra });

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('/').pop()!;
      const s: Seen = { path, headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      seen.push(s);
      const a = (answers[path] ?? (() => ({ status: 404, body: {} })))(s);
      setTimeout(() => {
        res.writeHead(a.status ?? 200, { 'content-type': 'application/json' });
        res.end(a.raw ?? JSON.stringify(a.body ?? {}));
      }, a.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  deps = defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(clock), passwordParams: FAST, etimsFetch: toMock });
  app = buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pg.close();
  await new Promise((resolve) => server.close(resolve));
});

describe('the OSCU request, on its own', () => {
  it('lets the key go only to https addresses on kra.go.ke', () => {
    for (const good of HOSTS) expect(isBaseUrl(good), good).toBe(true);
    for (const bad of ['http://etims-api.kra.go.ke/etims-api/', 'https://etims-api.kra.go.ke.evil.example/etims-api/', 'https://kra.go.ke.evil.example/', 'https://evil.example/kra.go.ke/',
      'https://user@etims-api.kra.go.ke/etims-api/', 'https://etims-api.kra.go.ke:8443/etims-api/', 'https://etims-api.kra.go.ke/etims-api', 'https://etims-api.kra.go.ke/a/?x=1', 'https://127.0.0.1/', 'file:///etc/passwd']) {
      expect(isBaseUrl(bad), bad).toBe(false);
    }
    expect(isKraUrl('https://etims.kra.go.ke/x?Data=1')).toBe(true);
    expect(isKraUrl('https://notkra.go.ke/x')).toBe(false);
    expect(isVerifyTemplate('https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data={pin}{branch}{signature}')).toBe(true);
    expect(isVerifyTemplate('https://etims.kra.go.ke/receipt?Data={pin}')).toBe(false);
    expect(isVerifyTemplate('https://evil.example/receipt?Data={signature}')).toBe(false);
    expect(verifyUrl('https://etims.kra.go.ke/r?Data={pin}{branch}{signature}', 'P051234567A', '00', 'QUII27MATATSHFRB')).toBe('https://etims.kra.go.ke/r?Data=P051234567A00QUII27MATATSHFRB');
  });

  it('writes amounts with VAT in them, per tax type, as KRA’s sample does, and dates in Kenya time', () => {
    expect(kraTime(new Date('2026-12-17T21:30:05Z'))).toBe('20261218003005');
    const r = saleRequest({
      traderNumber: 'INV-2026-0001', invcNo: 7, orgInvcNo: 0, receiptType: 'S', creditReason: null, saleDate: '2026-12-17', confirmedAt: new Date('2026-12-17T08:00:00Z'),
      customerPin: 'P051889203K', customerName: 'Pwani Hotels', tradeName: 'RADD', address: 'Nairobi', remark: null, rates: { A: 0, B: 16, C: 0, D: 0, E: 8 },
      lines: [
        { itemCode: 'KE3NTU0000001', itemClass: '81111500', name: 'Build', pkgUnit: 'NT', qtyUnit: 'U', quantity: 2, unitPrice: 5_800_00, gross: 11_600_00, vat: 1_600_00, taxType: 'B' },
        { itemCode: 'KE3NTU0000002', itemClass: '81112200', name: 'Training', pkgUnit: 'NT', qtyUnit: 'U', quantity: 1, unitPrice: 1_000_00, gross: 1_000_00, vat: 0, taxType: 'A' },
      ],
    }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(r).toMatchObject({ trdInvcNo: 'INV-2026-0001', invcNo: 7, orgInvcNo: 0, rcptTyCd: 'S', salesTyCd: 'N', salesDt: '20261217', cfmDt: '20261217110000', rfdDt: null, rfdRsnCd: null,
      totItemCnt: 2, taxblAmtA: 1000, taxblAmtB: 11600, taxblAmtC: 0, taxRtB: 16, taxRtE: 8, taxAmtA: 0, taxAmtB: 1600, totTaxblAmt: 12600, totTaxAmt: 1600, totAmt: 12600, custTin: 'P051889203K' });
    expect(r.itemList[0]).toMatchObject({ itemSeq: 1, itemCd: 'KE3NTU0000001', qty: 2, prc: 5800, splyAmt: 11600, taxTyCd: 'B', taxblAmt: 11600, taxAmt: 1600, totAmt: 11600 });
    // The person issuing it is not named to KRA.
    expect(r).toMatchObject({ regrId: 'axyon', regrNm: 'Axyon' });
  });
});

describe('eTIMS', () => {
  const owner = new Client();
  const otherOwner = new Client();
  let companyId: string;
  let ownerId: string;
  let base: string;
  let otherCompany: string;
  let otherOwnerId: string;
  let otherBase: string;
  let partner: Awaited<ReturnType<typeof member>>;
  let accountant: Awaited<ReturnType<typeof member>>;
  let billing: Awaited<ReturnType<typeof member>>;
  let viewer: Awaited<ReturnType<typeof member>>;
  let clientId: string;
  let serviceId: string;
  const audits = async (action: string) => (await pg.query<{ actor_id: string | null; detail: Record<string, unknown> }>(
    `select actor_id, detail from audit_log where company_id = $1 and action = $2 order by id`, [companyId, action])).rows;
  const submission = async (invoiceId: string, kind = 'sale') => (await pg.query<Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any
    `select * from etims_submissions where invoice_id = $1 and kind = $2`, [invoiceId, kind])).rows[0];
  const invoice = async (c: Client, lines: unknown[], extra: Record<string, unknown> = {}) => {
    const res = await c.post(`${base}/invoices`, { clientId, issueDate: '2026-12-17', termsDays: 30, lines, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };

  beforeAll(async () => {
    const signup = await owner.post('/v1/signup', { companyName: 'RADD Limited', plan: 'business', ownerName: 'Ian Owner', email: 'ian@radd.co.ke', password: 'Nairobi rains in November' });
    companyId = signup.body.companyId;
    ownerId = signup.body.userId;
    base = `/v1/companies/${companyId}`;
    await signIn(owner, 'ian@radd.co.ke', 'Nairobi rains in November');
    partner = await member(companyId, 'partner@radd.co.ke', 'Owner');
    accountant = await member(companyId, 'books@radd.co.ke', 'Accountant');
    billing = await member(companyId, 'billing@radd.co.ke', 'Billing');
    viewer = await member(companyId, 'auditor@radd.co.ke', 'Viewer');
    expect((await owner.put(`${base}/settings/company`, { kraPin: 'P051234567A', vatRegistered: true, tradingName: 'RADD', address: 'Westlands, Nairobi' })).status).toBe(200);
    clientId = (await owner.post(`${base}/clients`, { name: 'Pwani Hotels', kraPin: 'P051889203K', email: 'accounts@pwani.co.ke' })).body.id;
    serviceId = (await owner.post(`${base}/catalogue`, { name: 'Website build', unit: 'project', unitPrice: 10_000_000 })).body.id;

    const other = await otherOwner.post('/v1/signup', { companyName: 'Other Traders', plan: 'business', ownerName: 'Olive Other', email: 'olive@other.co.ke', password: 'Mombasa heat in February' });
    otherCompany = other.body.companyId;
    otherOwnerId = other.body.userId;
    otherBase = `/v1/companies/${otherCompany}`;
    await signIn(otherOwner, 'olive@other.co.ke', 'Mombasa heat in February');
  });

  it('keeps Settings › eTIMS to the company owner, off by default, and checks every field', async () => {
    const start = await owner.get(`${base}/settings/etims`);
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ mode: 'off', kraPin: null, companyPin: 'P051234567A', branchId: '00', deviceSerial: null,
      urls: { sandbox: 'https://etims-api-sbx.kra.go.ke/etims-api/', production: 'https://etims-api.kra.go.ke/etims-api/' },
      devices: { sandbox: { hasKey: false, ready: false }, production: { hasKey: false, ready: false } } });
    // A partner holding the Owner role is not the company's owner; nor is anyone else.
    for (const who of [partner, accountant, billing, viewer]) {
      expect((await who.c.get(`${base}/settings/etims`)).status).toBe(403);
      expect((await who.c.put(`${base}/settings/etims`, { kraPin: 'P051234567A' })).status).toBe(403);
      expect((await who.c.put(`${base}/settings/etims/key`, { mode: 'sandbox', key: 'x'.repeat(32), sdcId: 'KRACU01' })).status).toBe(403);
      expect((await who.c.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' })).status).toBe(403);
      expect((await who.c.post(`${base}/settings/etims/test`, { mode: 'sandbox' })).status).toBe(403);
    }
    expect(seen).toHaveLength(0);

    const bad: [Record<string, unknown>, string][] = [
      [{ kraPin: '12345' }, 'INVALID_PIN'], [{ branchId: '1' }, 'INVALID_BRANCH'], [{ deviceSerial: 'has spaces' }, 'INVALID_SERIAL'], [{ mode: 'live' }, 'INVALID_MODE'],
      [{ urls: { sandbox: 'http://etims-api-sbx.kra.go.ke/etims-api/' } }, 'INVALID_URL'], [{ urls: { production: 'https://kra.go.ke.evil.example/etims-api/' } }, 'INVALID_URL'],
      [{ urls: { sandbox: 'https://127.0.0.1/etims-api/' } }, 'INVALID_URL'], [{ verifyUrls: { production: 'https://evil.example/r?d={signature}' } }, 'INVALID_URL'],
      [{ defaultItem: { itemClass: 'abc' } }, 'INVALID_ITEM_CLASS'], [{ defaultItem: { pkgUnit: 'NOPE!' } }, 'INVALID_UNIT'],
      // Nothing to turn on yet: no PIN or serial number, and no device.
      [{ mode: 'sandbox' }, 'DETAILS_REQUIRED'],
    ];
    for (const [body, code] of bad) {
      const res = await owner.put(`${base}/settings/etims`, body);
      expect([res.status, res.body.error?.code], JSON.stringify(body)).toEqual([400, code]);
    }
    const saved = await owner.put(`${base}/settings/etims`, { kraPin: 'p051234567a', branchId: '00', deviceSerial: 'AXYON-RADD-001' });
    expect(saved.body).toMatchObject({ mode: 'off', kraPin: 'P051234567A', deviceSerial: 'AXYON-RADD-001' });
    expect((await owner.put(`${base}/settings/etims`, { mode: 'sandbox' })).body.error.code).toBe('NOT_INITIALISED');
    expect((await audits('etims.settings_updated')).at(-1)).toMatchObject({ actor_id: ownerId, detail: { changed: ['kra_pin', 'device_serial'], mode: 'off' } });
  });

  it('initialises the device: KRA’s key is sealed, never sent back, never in the audit log', async () => {
    // KRA gives the key once. After that it says the device is installed: plain words, nothing saved.
    answers.selectInitOsdcInfo = () => refuse('902', 'This device is installed');
    const already = await owner.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' });
    expect([already.status, already.body.error.code]).toEqual([422, 'ETIMS_KRA_902']);
    expect(already.body.error.message).toContain('already initialised');
    // KRA out of reach: said so, nothing saved.
    down = true;
    const unreachable = await owner.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' });
    expect([unreachable.status, unreachable.body.error.code]).toEqual([502, 'ETIMS_UNREACHABLE']);
    down = false;
    // An answer with no key in it.
    answers.selectInitOsdcInfo = () => ok({ info: { sdcId: 'KRACU0100000001' } });
    expect((await owner.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' })).body.error.code).toBe('ETIMS_NO_KEY');
    expect((await pg.query(`select 1 from etims_devices`)).rows).toHaveLength(0);
    expect((await audits('etims.initialise_failed')).map((a) => a.detail.code)).toEqual(['KRA_902', 'UNREACHABLE', 'NO_KEY']);

    answers.selectInitOsdcInfo = standard.selectInitOsdcInfo!;
    const done = await owner.post(`${base}/settings/etims/initialise`, { mode: 'sandbox' });
    expect(done.status).toBe(200);
    expect(done.body.devices.sandbox).toMatchObject({ hasKey: true, keySource: 'initialised', ready: true, stale: false, sdcId: 'KRACU0100000001', mrcNo: 'WIS01000150', taxpayerName: 'RADD LIMITED', branchName: 'Headquarter' });
    // What went to KRA: the PIN, branch and serial number, to the sandbox, with no key (there is none yet).
    const call = lastCall('selectInitOsdcInfo');
    expect(call.body).toEqual({ tin: 'P051234567A', bhfId: '00', dvcSrlNo: 'AXYON-RADD-001' });
    expect(call.headers).toMatchObject({ tin: 'P051234567A', bhfid: '00' });
    expect(call.headers.cmckey).toBeUndefined();
    // The key: sealed in the database, in no response and in no audit row.
    const { rows } = await pg.query<{ cmc_key_sealed: string }>(`select cmc_key_sealed from etims_devices where company_id = $1 and mode = 'sandbox'`, [companyId]);
    expect(rows[0]!.cmc_key_sealed).toMatch(/^v1\./);
    expect(rows[0]!.cmc_key_sealed).not.toContain(deviceKey);
    expect(done.text).not.toContain(deviceKey);
    expect((await owner.get(`${base}/settings/etims`)).text).not.toContain(deviceKey);
    const log = await pg.query<{ all: string }>(`select string_agg(detail::text, ' ') as all from audit_log where company_id = $1`, [companyId]);
    expect(log.rows[0]!.all).not.toContain(deviceKey);
    expect((await audits('etims.device_initialised')).at(-1)).toMatchObject({ actor_id: ownerId, detail: { mode: 'sandbox', sdcId: 'KRACU0100000001' } });
    // Sealed for this company and mode: it opens nowhere else.
    expect(() => deps.box.open(rows[0]!.cmc_key_sealed, `etims:${otherCompany}:sandbox:cmc_key`)).toThrow();
    expect(deps.box.open(rows[0]!.cmc_key_sealed, `etims:${companyId}:sandbox:cmc_key`)).toBe(deviceKey);
  });

  it('tests the connection with the saved key, takes a key typed in by hand, and turns on only a device that is set up', async () => {
    const test = await owner.post(`${base}/settings/etims/test`, { mode: 'sandbox' });
    expect(test.body).toMatchObject({ ok: true, mode: 'sandbox' });
    expect(lastCall('selectCodeList').headers).toMatchObject({ tin: 'P051234567A', bhfid: '00', cmckey: deviceKey });
    answers.selectCodeList = () => refuse('901', 'It is not valid device');
    const failed = await owner.post(`${base}/settings/etims/test`, { mode: 'sandbox' });
    expect(failed.body).toMatchObject({ ok: false, code: 'KRA_901' });
    expect(failed.body.message).toContain('doesn’t recognise this device');
    answers.selectCodeList = standard.selectCodeList!;
    expect((await audits('etims.connection_tested')).map((a) => a.detail.ok)).toEqual([true, false]);
    // Production has no device yet.
    expect((await owner.post(`${base}/settings/etims/test`, { mode: 'production' })).body.error.code).toBe('NOT_INITIALISED');
    expect((await owner.put(`${base}/settings/etims`, { mode: 'production' })).body.error.code).toBe('NOT_INITIALISED');

    // A device initialised before: the owner types its key and control unit ID.
    const typed = randomBytes(16).toString('hex');
    expect((await owner.put(`${base}/settings/etims/key`, { mode: 'production', key: 'short', sdcId: 'KRACU0100000002' })).body.error.code).toBe('INVALID_KEY');
    expect((await owner.put(`${base}/settings/etims/key`, { mode: 'production', key: typed })).body.error.code).toBe('INVALID_SDC_ID');
    const entered = await owner.put(`${base}/settings/etims/key`, { mode: 'production', key: typed, sdcId: 'KRACU0100000002' });
    expect(entered.body.devices.production).toMatchObject({ hasKey: true, keySource: 'entered', ready: true, sdcId: 'KRACU0100000002' });
    expect(entered.text).not.toContain(typed);
    expect((await audits('etims.key_entered')).at(-1)!.detail).toEqual({ mode: 'production', sdcId: 'KRACU0100000002' });
    await owner.post(`${base}/settings/etims/test`, { mode: 'production' });
    expect(lastCall('selectCodeList').headers.cmckey).toBe(typed);

    // On, in the sandbox. Changing the PIN under a running device is refused; off, it makes the device stale.
    const on = await owner.put(`${base}/settings/etims`, { mode: 'sandbox' });
    expect(on.body.mode).toBe('sandbox');
    expect((await owner.put(`${base}/settings/etims`, { deviceSerial: 'ANOTHER-1' })).body.error.code).toBe('NOT_INITIALISED');
    await owner.put(`${base}/settings/etims`, { mode: 'off' });
    const moved = await owner.put(`${base}/settings/etims`, { deviceSerial: 'ANOTHER-1' });
    expect(moved.body.devices.sandbox).toMatchObject({ hasKey: true, ready: false, stale: true });
    expect((await owner.put(`${base}/settings/etims`, { mode: 'sandbox' })).body.error.code).toBe('NOT_INITIALISED');
    await owner.put(`${base}/settings/etims`, { deviceSerial: 'AXYON-RADD-001' });
  });

  it('fetches KRA’s code lists and keeps them for the company, with a refresh', async () => {
    // Before any fetch: the lists printed in KRA's specification.
    const builtIn = await viewer.c.get(`${base}/etims/codes`);
    expect(builtIn.body).toMatchObject({ fromKra: false, fetchedAt: null, itemClasses: 0 });
    expect(builtIn.body.taxTypes.map((t: { code: string }) => t.code)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(builtIn.body.pkgUnits.length).toBeGreaterThan(40);
    expect(builtIn.body.creditReasons).toHaveLength(6);
    expect((await viewer.c.get(`${base}/etims/item-classes?q=software`)).body).toEqual([]);

    // Refreshing: the owner or someone who keeps the services list. Not Billing or a Viewer.
    for (const who of [billing, viewer]) expect((await who.c.post(`${base}/etims/codes/refresh`)).status).toBe(403);
    const before = seen.length;
    // eTIMS is off just now, so the lists come through whichever device is set up, production first.
    const fetched = await accountant.c.post(`${base}/etims/codes/refresh`);
    expect(fetched.status).toBe(200);
    expect(seen.slice(before).map((s) => s.path)).toEqual(['selectCodeList', 'selectItemClsList']);
    expect(lastCall('selectItemClsList').body).toMatchObject({ lastReqDt: '20180101000000' });
    expect(fetched.body).toMatchObject({ fromKra: true, itemClasses: 4 });
    // KRA's own names now, without codes KRA has retired.
    expect(fetched.body.pkgUnits).toEqual([{ code: 'NT', name: 'Net' }, { code: 'BX', name: 'Box (KRA)' }]);
    expect(fetched.body.qtyUnits.map((u: { code: string }) => u.code)).toEqual(['U', 'HR']);
    expect((await viewer.c.get(`${base}/etims/item-classes?q=software`)).body.map((c: { code: string }) => c.code)).toEqual(['81111500', '81112200']);
    expect((await viewer.c.get(`${base}/etims/item-classes?q=8111`)).body).toHaveLength(3);
    expect((await viewer.c.get(`${base}/etims/item-classes?q=no longer`)).body).toEqual([]);
    expect((await audits('etims.codes_refreshed')).at(-1)!.detail).toMatchObject({ mode: 'production', codes: 14, itemClasses: 4 });
    // Not again within a minute; and an empty answer never wipes what is kept.
    expect((await owner.post(`${base}/etims/codes/refresh`)).status).toBe(429);
    clock += 61_000;
    answers.selectCodeList = () => refuse('001', 'There is no search result');
    answers.selectItemClsList = () => refuse('001', 'There is no search result');
    expect((await owner.post(`${base}/etims/codes/refresh`)).body).toMatchObject({ fromKra: true, itemClasses: 4 });
    answers.selectCodeList = standard.selectCodeList!;
    answers.selectItemClsList = standard.selectItemClsList!;
    // Another company has none of it, and no way to fetch without a device of its own.
    expect((await otherOwner.get(`${otherBase}/etims/codes`)).body).toMatchObject({ fromKra: false, itemClasses: 0 });
    expect((await otherOwner.post(`${otherBase}/etims/codes/refresh`)).body.error.code).toBe('NOT_INITIALISED');
    expect((await otherOwner.get(`${otherBase}/etims/item-classes?q=software`)).body).toEqual([]);
  });

  it('puts KRA’s codes on a service, gives it an item code, and registers it with KRA', async () => {
    expect((await owner.get(`${base}/catalogue`)).body[0]).toMatchObject({ id: serviceId, kra: null });
    for (const who of [billing, viewer]) expect((await who.c.put(`${base}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81111500' } })).status).toBe(403);
    const bad: [unknown, string][] = [
      [{ itemClass: '8111x' }, 'INVALID_ITEM_CLASS'], [{ itemClass: '12345678' }, 'INVALID_ITEM_CLASS'], [{ itemClass: '99999999' }, 'INVALID_ITEM_CLASS'],
      [{ itemClass: '81111500', pkgUnit: 'ZZ' }, 'INVALID_UNIT'], [{ itemClass: '81111500', qtyUnit: 'KG' }, 'INVALID_UNIT'], [{ itemClass: '81111500', itemType: '9' }, 'INVALID_ITEM_TYPE'],
      [{ itemClass: '81111500', taxType: 'Z' }, 'INVALID_TAX_TYPE'], [{ itemClass: '81111500', origin: 'Kenya' }, 'INVALID_ORIGIN'],
    ];
    for (const [codes, code] of bad) expect((await owner.put(`${base}/catalogue/${serviceId}/etims`, { codes })).body.error?.code, JSON.stringify(codes)).toBe(code);

    // A service, sold by the piece, taxed as its VAT treatment says: B for standard-rated in a VAT-registered company.
    const set = await accountant.c.put(`${base}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81111500' } });
    expect(set.body.kra).toEqual({ itemCode: 'KE3NTU0000001', itemClass: '81111500', itemType: '3', pkgUnit: 'NT', qtyUnit: 'U', taxType: 'B', origin: 'KE' });
    // The item code stays while the units do, and a new one is given when they change.
    expect((await owner.put(`${base}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81112200' } })).body.kra.itemCode).toBe('KE3NTU0000001');
    expect((await owner.put(`${base}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81111500', qtyUnit: 'HR' } })).body.kra.itemCode).toBe('KE3NTHR0000002');
    expect((await owner.put(`${base}/catalogue/${serviceId}/etims`, { codes: null })).body.kra).toBeNull();
    const again = await owner.put(`${base}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81111500' } });
    expect(again.body.kra.itemCode).toBe('KE3NTU0000003');
    expect((await owner.get(`${base}/catalogue`)).body[0].kra).toMatchObject({ itemCode: 'KE3NTU0000003', itemClass: '81111500' });
    expect((await audits('etims.item_codes_set')).length).toBe(4);

    // Registering needs eTIMS on.
    expect((await owner.post(`${base}/catalogue/${serviceId}/etims/register`)).body.error.code).toBe('ETIMS_OFF');
    await owner.put(`${base}/settings/etims`, { mode: 'sandbox' });
    expect((await viewer.c.post(`${base}/catalogue/${serviceId}/etims/register`)).status).toBe(403);
    answers.saveItem = () => refuse('910', 'Request parameter error');
    const refused = await owner.post(`${base}/catalogue/${serviceId}/etims/register`);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'ETIMS_KRA_910']);
    answers.saveItem = standard.saveItem!;
    const registered = await accountant.c.post(`${base}/catalogue/${serviceId}/etims/register`);
    expect(registered.body).toEqual({ id: serviceId, itemCode: 'KE3NTU0000003', mode: 'sandbox', registered: true });
    // The price goes with VAT in it, as KRA's amounts are.
    expect(lastCall('saveItem').body).toMatchObject({ tin: 'P051234567A', bhfId: '00', itemCd: 'KE3NTU0000003', itemClsCd: '81111500', itemTyCd: '3', itemNm: 'Website build',
      orgnNatCd: 'KE', pkgUnitCd: 'NT', qtyUnitCd: 'U', taxTyCd: 'B', dftPrc: 116000, useYn: 'Y' });
    expect(lastCall('saveItem').headers.cmckey).toBe(deviceKey);
  });

  let first: { id: string; number: string };

  it('queues the sale with the invoice, in one transaction, and holds it with the reason when it can’t go yet', async () => {
    first = await invoice(billing.c, [line('Website build', 10_000_000), line('Travel to site', 500_000, { vat: 'exempt' })]);
    const row = await submission(first.id);
    expect(row).toMatchObject({ mode: 'sandbox', kind: 'sale', status: 'queued', attempts: 0, created_by: billing.id, org_invc_no: null });
    expect(Number(row!.invc_no)).toBe(1);
    expect((await audits('etims.queued')).at(-1)).toMatchObject({ actor_id: billing.id, detail: { kind: 'sale', mode: 'sandbox', document: first.number, invcNo: 1 } });
    // Anyone who sees the invoice sees where it stands.
    expect((await viewer.c.get(`${base}/invoices/${first.id}`)).body.etims).toMatchObject({ mode: 'sandbox', manualNumber: null, currency: 'KES', submission: { status: 'queued', invcNo: 1, control: null } });

    // If the queue refuses the row, the invoice is not issued either.
    const count = async () => Number((await pg.query<{ n: string }>(`select count(*)::text as n from invoices where company_id = $1`, [companyId])).rows[0]!.n);
    const invoices = await count();
    await pg.exec(`alter table etims_submissions add constraint test_block check (invc_no <> 2)`);
    expect((await owner.post(`${base}/invoices`, { clientId, issueDate: '2026-12-17', termsDays: 30, lines: [line('Website build', 100_000)] })).status).toBe(500);
    await pg.exec(`alter table etims_submissions drop constraint test_block`);
    expect(await count()).toBe(invoices);

    // Sending needs invoices:create.
    expect((await viewer.c.post(`${base}/etims/send`)).status).toBe(403);
    expect((await viewer.c.post(`${base}/etims/submissions/${row!.id}/retry`)).status).toBe(403);
    // "Travel to site" isn't in the services list and there is no default KRA item: held, in plain words, with nothing sent.
    const before = calls('saveTrnsSalesOsdc').length;
    const held = await billing.c.post(`${base}/etims/send`);
    expect(held.body).toMatchObject({ sent: 0, failed: 1 });
    expect(held.body.results[0].error).toContain('Line 2 (“Travel to site”) has no KRA item code');
    expect(calls('saveTrnsSalesOsdc').length).toBe(before);
    expect(await submission(first.id)).toMatchObject({ status: 'queued', attempts: 1, last_error_code: 'NEEDS_ITEM_CODES', next_attempt_at: null, claimed_until: null });
    expect((await audits('etims.send_failed')).at(-1)).toMatchObject({ actor_id: billing.id, detail: { document: first.number, code: 'NEEDS_ITEM_CODES', invcNo: 1 } });
  });

  it('shows the count on Home to the owner and the Accountant, and lists the queue', async () => {
    const home = async (c: Client) => (await c.get(`${base}/home`)).body.attention.find((a: { kind: string }) => a.kind === 'etims_waiting');
    expect(await home(owner)).toEqual({ kind: 'etims_waiting', tone: 'critical', count: 1, failed: 1, sentToday: 0 });
    expect(await home(accountant.c)).toMatchObject({ count: 1, failed: 1 });
    for (const who of [billing, viewer]) expect(await home(who.c)).toBeUndefined();
    const list = await viewer.c.get(`${base}/etims/submissions`);
    expect(list.body).toMatchObject({ mode: 'sandbox', canSend: false, summary: { waiting: 0, failed: 1, sent: 0, sentToday: 0 }, days: [{ day: realKenyaDay(), sent: 0, waiting: 1 }] });
    expect(list.body.submissions).toHaveLength(1);
    expect(list.body.submissions[0]).toMatchObject({ document: first.number, client: 'Pwani Hotels', gross: 12_100_000, status: 'queued', lastErrorCode: 'NEEDS_ITEM_CODES', nextAttemptAt: null });
    expect((await billing.c.get(`${base}/etims/submissions`)).body.canSend).toBe(true);
    // The background worker sends only what is due; this one waits for a person.
    expect(await etimsCompaniesDue(deps)).toEqual([]);
    expect(await runEtimsSender(deps)).toEqual({ companies: 0, sent: 0, failed: 0 });
  });

  it('sends the sale once: items KRA lacks first, then the invoice; stores what KRA returned and prints it', async () => {
    // The owner sets the default KRA item for lines not in the services list.
    expect((await owner.put(`${base}/settings/etims`, { defaultItem: { itemClass: '12345678' } })).body.error.code).toBe('INVALID_ITEM_CLASS');
    expect((await owner.put(`${base}/settings/etims`, { defaultItem: { itemClass: '81110000' } })).body.defaultItem).toEqual({ itemClass: '81110000', pkgUnit: 'NT', qtyUnit: 'U' });
    const row = await submission(first.id);
    const before = seen.length;
    // Two people press at once: KRA is called once.
    answers.saveTrnsSalesOsdc = () => ({ ...receipt(), delayMs: 60 });
    const [a, b] = await Promise.all([billing.c.post(`${base}/etims/submissions/${row!.id}/retry`), accountant.c.post(`${base}/etims/send`)]);
    answers.saveTrnsSalesOsdc = standard.saveTrnsSalesOsdc!;
    expect([a.status, b.status].sort()).toEqual([200, 200].sort());
    const sent = seen.slice(before);
    // "Website build" is registered already; the default item for exempt lines is not.
    expect(sent.map((s) => s.path)).toEqual(['saveItem', 'saveTrnsSalesOsdc']);
    expect(sent[0]!.body).toMatchObject({ itemCd: 'KE3NTU9999901', itemClsCd: '81110000', itemTyCd: '3', taxTyCd: 'A', pkgUnitCd: 'NT', qtyUnitCd: 'U' });
    const sale = sent[1]!;
    expect(sale.headers).toMatchObject({ tin: 'P051234567A', bhfid: '00', cmckey: deviceKey });
    expect(sale.body).toMatchObject({
      tin: 'P051234567A', bhfId: '00', trdInvcNo: first.number, invcNo: 1, orgInvcNo: 0, custTin: 'P051889203K', custNm: 'Pwani Hotels', rcptTyCd: 'S', salesSttsCd: '02',
      salesDt: '20261217', totItemCnt: 2, taxblAmtA: 5000, taxAmtA: 0, taxblAmtB: 116000, taxRtB: 16, taxAmtB: 16000, taxblAmtC: 0, taxblAmtD: 0, taxblAmtE: 0,
      totTaxblAmt: 121000, totTaxAmt: 16000, totAmt: 121000, rfdRsnCd: null, remark: null, regrNm: 'Axyon',
    });
    expect(sale.body.receipt).toMatchObject({ custTin: 'P051889203K', trdeNm: 'RADD', adrs: 'Westlands, Nairobi' });
    expect(sale.body.itemList).toEqual([
      expect.objectContaining({ itemSeq: 1, itemCd: 'KE3NTU0000003', itemClsCd: '81111500', itemNm: 'Website build', qty: 1, prc: 116000, splyAmt: 116000, taxTyCd: 'B', taxblAmt: 116000, taxAmt: 16000, totAmt: 116000 }),
      expect.objectContaining({ itemSeq: 2, itemCd: 'KE3NTU9999901', itemClsCd: '81110000', itemNm: 'Travel to site', qty: 1, prc: 5000, taxTyCd: 'A', taxblAmt: 5000, taxAmt: 0, totAmt: 5000 }),
    ]);
    // The key is in the header only, never in the body.
    expect(JSON.stringify(sale.body)).not.toContain(deviceKey);

    const stored = await submission(first.id);
    expect(stored).toMatchObject({ status: 'sent', internal_data: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', sdc_id: 'KRACU0100000001', mrc_no: 'WIS01000150', last_error: null, claimed_until: null,
      reported: { currency: 'KES', net: 10_500_000, vat: 1_600_000, gross: 12_100_000 } });
    expect(stored!.qr_url).toBe(`https://etims-sbx.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=P051234567A00${stored!.signature}`);
    expect(new Date(stored!.sdc_time).toISOString()).toBe('2026-12-17T08:05:01.000Z');
    expect((await audits('etims.sent')).at(-1)!.detail).toMatchObject({ kind: 'sale', mode: 'sandbox', document: first.number, invcNo: 1 });
    const log = await pg.query<{ all: string }>(`select string_agg(detail::text, ' ') as all from audit_log where company_id = $1`, [companyId]);
    expect(log.rows[0]!.all).not.toContain(deviceKey);

    // On the invoice, for anyone who sees it; and on the client's link, which the PDF is printed from.
    const control = { receiptNo: Number(stored!.rcpt_no), internalData: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', signature: stored!.signature, sdcId: 'KRACU0100000001', mrcNo: 'WIS01000150', qrUrl: stored!.qr_url };
    const page = (await viewer.c.get(`${base}/invoices/${first.id}`)).body.etims;
    expect(page.submission).toMatchObject({ status: 'sent', invcNo: 1, lastError: null, control: { ...control, time: expect.stringContaining('2026-12-17T08:05:01') } });
    const { token } = (await owner.post(`${base}/documents/invoice/${first.id}/link`)).body;
    const pub = await new Client().get(`/v1/public/documents/${token}`);
    expect(pub.body.etims).toMatchObject({ mode: 'sandbox', ...control, invcNo: 1 });
    expect(pub.text).not.toContain(deviceKey);

    // Sent is sent: nothing goes to KRA twice, by a person or by the worker.
    const after = seen.length;
    expect((await owner.post(`${base}/etims/submissions/${row!.id}/retry`)).body.error.code).toBe('ALREADY_SENT');
    expect((await owner.post(`${base}/etims/send`)).body).toEqual({ sent: 0, failed: 0, results: [] });
    expect(await sendEtimsQueue(deps, companyId, { only: row!.id, manual: true })).toEqual({ sent: 0, failed: 0, results: [] });
    expect(seen.length).toBe(after);
    expect((await owner.get(`${base}/home`)).body.attention.find((x: { kind: string }) => x.kind === 'etims_waiting')).toBeUndefined();
    expect((await owner.get(`${base}/etims/submissions?status=sent`)).body).toMatchObject({ summary: { sent: 1, sentToday: 1, failed: 0 }, days: [{ day: realKenyaDay(), sent: 1, waiting: 0 }] });
  });

  it('keeps a failure queued in plain words: what a person must fix waits, KRA’s own trouble is tried again', async () => {
    // KRA refuses a detail: it waits for a person, and "Retry" sends it once the cause is gone.
    answers.saveTrnsSalesOsdc = () => refuse('910', 'Request parameter error: <b>custTin</b>');
    const inv = await invoice(accountant.c, [line('Website build', 2_000_000, { quantity: 3 })]);
    const refused = await accountant.c.post(`${base}/etims/send`);
    expect(refused.body).toMatchObject({ sent: 0, failed: 1 });
    expect(refused.body.results[0].error).toBe('KRA refused a detail of this document. KRA said: “Request parameter error: b custTin /b”.');
    let row = await submission(inv.id);
    expect(row).toMatchObject({ status: 'queued', last_error_code: 'KRA_910', next_attempt_at: null, attempts: 1 });
    expect((await owner.get(`${base}/invoices/${inv.id}`)).body.etims.submission).toMatchObject({ status: 'queued', lastErrorCode: 'KRA_910', control: null });
    answers.saveTrnsSalesOsdc = standard.saveTrnsSalesOsdc!;
    const retried = await billing.c.post(`${base}/etims/submissions/${row!.id}/retry`);
    expect(retried.body).toMatchObject({ ok: true, document: inv.number, submission: { status: 'sent', attempts: 2 } });
    // Three at 20,000 before VAT: quantity and the unit price with VAT, which multiply back exactly.
    expect(lastCall('saveTrnsSalesOsdc').body.itemList[0]).toMatchObject({ qty: 3, prc: 23200, splyAmt: 69600, taxAmt: 9600 });
    expect(lastCall('saveTrnsSalesOsdc').body.invcNo).toBe(2);

    // KRA's server is in trouble: tried again by the worker, later, not at once.
    const next = await invoice(owner, [line('Website build', 1_000_000)]);
    answers.saveTrnsSalesOsdc = () => ({ status: 503, raw: 'Service Unavailable' });
    expect((await owner.post(`${base}/etims/send`)).body.results[0].error).toContain('Axyon will try again');
    row = await submission(next.id);
    expect(row).toMatchObject({ status: 'queued', last_error_code: 'HTTP_503', attempts: 1 });
    expect(new Date(row!.next_attempt_at).getTime()).toBe(clock + 60_000);
    expect(await etimsCompaniesDue(deps)).toEqual([]);
    // Unreadable, then out of reach: each waits longer.
    clock += 61_000;
    expect(await etimsCompaniesDue(deps)).toEqual([companyId]);
    answers.saveTrnsSalesOsdc = () => ({ raw: '<html>gateway</html>' });
    expect(await runEtimsSender(deps)).toEqual({ companies: 1, sent: 0, failed: 1 });
    row = await submission(next.id);
    expect(row).toMatchObject({ last_error_code: 'UNREADABLE', attempts: 2, worker_tries: 1 });
    // The wait follows the worker's own tries, and this is its first: the person's "Send now" above lengthened nothing (second review, N2).
    expect(new Date(row!.next_attempt_at).getTime()).toBe(clock + 60_000);
    clock += 5 * 60_000 + 1000;
    down = true;
    await runEtimsSender(deps);
    down = false;
    expect(await submission(next.id)).toMatchObject({ last_error_code: 'UNREACHABLE', attempts: 3, worker_tries: 2 });
    expect(new Date((await submission(next.id))!.next_attempt_at).getTime()).toBe(clock + 5 * 60_000);
    // KRA accepted, but its answer had no receipt data: never stored as sent.
    clock += 16 * 60_000;
    answers.saveTrnsSalesOsdc = () => ok({ curRcptNo: 9 });
    await runEtimsSender(deps);
    expect(await submission(next.id)).toMatchObject({ status: 'queued', last_error_code: 'NO_CONTROL_DATA', signature: null });
    // KRA says it has the number already (an earlier try may have landed): a person checks; Axyon never sends a second sale.
    // (Made due by hand: an hour's wait would end every session in this file.)
    await pg.query(`update etims_submissions set next_attempt_at = $2 where id = $1`, [row!.id, new Date(clock).toISOString()]);
    answers.saveTrnsSalesOsdc = () => refuse('994', 'There is an overlapped Data');
    await runEtimsSender(deps);
    row = await submission(next.id);
    expect(row).toMatchObject({ status: 'queued', last_error_code: 'KRA_994', next_attempt_at: null });
    expect(row!.last_error).toContain(`Check ${next.number} on the eTIMS portal`);
    // The worker's tries are in the audit log with no person named.
    expect((await audits('etims.send_failed')).at(-1)).toMatchObject({ actor_id: null, detail: { code: 'KRA_994', document: next.number } });
    answers.saveTrnsSalesOsdc = standard.saveTrnsSalesOsdc!;
    expect((await owner.post(`${base}/etims/submissions/${row!.id}/retry`)).body).toMatchObject({ ok: true });
    expect(await submission(next.id)).toMatchObject({ status: 'sent', attempts: 6 });
  });

  it('sends a credit note against its sale, with KRA’s reason, and only after the sale', async () => {
    const inv = await invoice(accountant.c, [line('Website build', 10_000_000)]);
    // KRA's reason is needed, from its list.
    const noReason = await accountant.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-17', reason: 'Scope reduced by a tenth', lines: [{ line: 0, net: 1_000_000 }] });
    expect([noReason.status, noReason.body.error.code]).toEqual([400, 'ETIMS_REASON_REQUIRED']);
    expect((await accountant.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-17', reason: 'Scope reduced', lines: [{ line: 0, net: 1_000_000 }], etimsReason: '99' })).body.error.code).toBe('INVALID_ETIMS_REASON');
    expect((await accountant.c.get(`${base}/invoices/${inv.id}`)).body.credited).toBe(0);
    const note = await accountant.c.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-17', reason: 'Scope reduced by a tenth', lines: [{ line: 0, net: 1_000_000 }], etimsReason: '06' });
    expect(note.status).toBe(201);
    expect(note.body.etims.submission).toMatchObject({ kind: 'credit_note', status: 'queued' });
    const sale = await submission(inv.id);
    const credit = await submission(inv.id, 'credit_note');
    expect(credit).toMatchObject({ credit_note_id: note.body.id, org_invc_no: sale!.invc_no, reason_code: '06', created_by: accountant.id });

    // The credit note alone: it waits for the sale, and nothing goes to KRA.
    const before = seen.length;
    const early = await accountant.c.post(`${base}/etims/submissions/${credit!.id}/retry`);
    expect(early.body).toMatchObject({ ok: false, submission: { status: 'queued', lastErrorCode: 'WAITING_FOR_SALE' } });
    expect(early.body.error).toContain(`Waiting for ${inv.number} to reach KRA first`);
    expect(seen.length).toBe(before);
    // Together, in order: the sale, then the credit note naming it.
    const both = await accountant.c.post(`${base}/etims/send`);
    expect(both.body).toMatchObject({ sent: 2, failed: 0 });
    const [s, c] = seen.slice(before).filter((x) => x.path === 'saveTrnsSalesOsdc');
    expect(s!.body).toMatchObject({ rcptTyCd: 'S', invcNo: Number(sale!.invc_no), orgInvcNo: 0 });
    expect(c!.body).toMatchObject({ rcptTyCd: 'R', trdInvcNo: note.body.number, invcNo: Number(credit!.invc_no), orgInvcNo: Number(sale!.invc_no), rfdRsnCd: '06',
      taxblAmtB: 11600, taxAmtB: 1600, totAmt: 11600, totItemCnt: 1 });
    expect(c!.body.rfdDt).toMatch(/^\d{14}$/);
    expect(Math.abs(Date.parse(`${c!.body.rfdDt.slice(0, 4)}-${c!.body.rfdDt.slice(4, 6)}-${c!.body.rfdDt.slice(6, 8)}`) - Date.parse(realKenyaDay()))).toBeLessThanOrEqual(86_400_000);
    expect(c!.body.itemList[0]).toMatchObject({ itemCd: 'KE3NTU0000003', itemNm: 'Website build', qty: 1, prc: 11600, taxTyCd: 'B' });
    // On the credit note and its client link.
    expect((await viewer.c.get(`${base}/credit-notes/${note.body.id}`)).body.etims.submission).toMatchObject({ status: 'sent', kind: 'credit_note', control: { sdcId: 'KRACU0100000001' } });
    const { token } = (await owner.post(`${base}/documents/credit_note/${note.body.id}/link`)).body;
    expect((await new Client().get(`/v1/public/documents/${token}`)).body.etims).toMatchObject({ mode: 'sandbox', invcNo: Number(credit!.invc_no) });
  });

  it('sends a dollar invoice’s own shillings, once converted and never again, and its credit note’s (FX-2, musts 1 and 2)', async () => {
    const ok = async (r: Promise<{ status: number; body: any }>, status = 200) => { const x = await r; expect(x.status, JSON.stringify(x.body)).toBe(status); return x.body; }; // eslint-disable-line @typescript-eslint/no-explicit-any
    await ok(owner.put(`${base}/currencies/USD`, { on: true }));
    await ok(owner.post(`${base}/currencies/USD/rates`, { rate: '129.2575', rateAgain: '129.2575', date: '2026-12-17', source: 'cbk', note: 'As published', seenVersion: 0 }), 201);
    // USD 1,000.00 and 16%, at 129.2575: KES 129,257.50 and 20,681.20.
    const inv = await invoice(owner, [line('Website build', 100_000)], { currency: 'USD' });
    expect(inv).toMatchObject({ net: 12_925_750, vat: 2_068_120, gross: 14_993_870, foreign: { gross: 116_000, rate: '129.257500' } });
    // An API from before this part looks for a rate here, finds none and sends nothing. It could never send 129 times the sale.
    expect((await pg.query(`select fx_rate, fx_rate_source, fx_rate_date from invoices where id = $1`, [inv.id])).rows).toEqual([{ fx_rate: null, fx_rate_source: null, fx_rate_date: null }]);
    expect((await owner.put(`${base}/invoices/${inv.id}/etims-rate`, { rate: '1', source: 'entered' })).status).toBe(404);

    expect(await runEtimsSender(deps)).toMatchObject({ sent: 1, failed: 0 });
    const sale = lastCall('saveTrnsSalesOsdc').body;
    expect(sale).toMatchObject({ taxblAmtB: 149938.7, taxAmtB: 20681.2, totAmt: 149938.7, remark: 'USD 1,160.00 at 129.2575 KES (Central Bank of Kenya rate for 2026-12-17)' });
    const reported = (await submission(inv.id))!.reported;
    expect(reported).toEqual({ currency: 'USD', net: 12_925_750, vat: 2_068_120, gross: 14_993_870, rate: '129.257500', rateSource: 'cbk', rateDate: '2026-12-17', documentGross: 116_000 });
    // What KRA is told, what the invoice says and what the books hold are one figure.
    const books = async (entry: string) => Number((await pg.query<{ v: string }>(`select (debit_minor + credit_minor)::text as v from journal_lines where entry_id = $1 and account_code = '1100'`, [entry])).rows[0]!.v);
    expect([Math.round(sale.totAmt * 100), await books(inv.journalEntryId)]).toEqual([inv.gross, inv.gross]);

    const note = await ok(owner.post(`${base}/invoices/${inv.id}/credit-notes`, { date: '2026-12-17', reason: 'Agreed less', lines: [{ line: 0, net: 33_333 }], etimsReason: '06' }), 201);
    expect(await runEtimsSender(deps)).toMatchObject({ sent: 1, failed: 0 });
    const back = lastCall('saveTrnsSalesOsdc').body;
    expect(back).toMatchObject({ rcptTyCd: 'R', trdInvcNo: note.number, remark: expect.stringContaining('USD 386.66 at 129.2575 KES') });
    const { rows } = await pg.query<{ e: string }>(`select journal_entry_id as e from credit_notes where id = $1`, [note.id]);
    expect([Math.round(back.totAmt * 100), await books(rows[0]!.e)]).toEqual([note.gross, note.gross]);
  });

  it('holds what was queued in one mode when eTIMS moves to another, and sends nothing while it is off', async () => {
    answers.saveTrnsSalesOsdc = () => refuse('999', 'Unknown error');
    const inv = await invoice(owner, [line('Website build', 300_000)]);
    await owner.post(`${base}/etims/send`);
    answers.saveTrnsSalesOsdc = standard.saveTrnsSalesOsdc!;
    const row = await submission(inv.id);
    await owner.put(`${base}/settings/etims`, { mode: 'off' });
    expect((await owner.post(`${base}/etims/send`)).body.error.code).toBe('ETIMS_OFF');
    clock += 2 * 60_000;
    const before = seen.length;
    // The worker's scan names no company while eTIMS is off; a direct call sends nothing either.
    expect(await etimsCompaniesDue(deps)).toEqual([]);
    expect((await sendEtimsQueue(deps, companyId, { manual: true })).results[0]!.error).toContain('eTIMS is off');
    // In Production now: a sandbox document is not sent to the real KRA.
    expect((await owner.put(`${base}/settings/etims`, { mode: 'production' })).body.mode).toBe('production');
    const moved = await owner.post(`${base}/etims/submissions/${row!.id}/retry`);
    expect(moved.body.error).toContain('queued while eTIMS was in Sandbox');
    expect(seen.length).toBe(before);
    // Production keeps its own numbers, and goes to the production address with its own key.
    const live = await invoice(owner, [line('Website build', 400_000)]);
    expect(await submission(live.id)).toMatchObject({ mode: 'production' });
    expect(Number((await submission(live.id))!.invc_no)).toBe(1);
    answers.saveItem = (s) => (s.headers.cmckey === deviceKey ? refuse('901', 'wrong key') : ok());
    expect((await owner.post(`${base}/etims/send`)).body).toMatchObject({ sent: 1 });
    answers.saveItem = standard.saveItem!;
    expect((await submission(live.id))!.qr_url).toMatch(/^https:\/\/etims\.kra\.go\.ke\/common\/link\/etims\/receipt\/indexEtimsReceiptData\?Data=P051234567A00/);
    // A credit note for an invoice that went through the sandbox doesn't go through production: it is raised where the invoice was.
    const note = await owner.post(`${base}/invoices/${first.id}/credit-notes`, { date: '2026-12-17', reason: 'Goodwill', lines: [{ line: 1, net: 100_000 }] });
    expect(note.status).toBe(201);
    expect(note.body.etims.submission).toBeNull();
    await owner.put(`${base}/settings/etims`, { mode: 'sandbox' });
  });

  it('keeps manual mode: with eTIMS off, the number from KRA’s portal is recorded on the document and printed', async () => {
    const their = (await otherOwner.post(`${otherBase}/clients`, { name: 'Bahari Stores', kraPin: 'P051889222B' })).body.id;
    const inv = await otherOwner.post(`${otherBase}/invoices`, { clientId: their, issueDate: '2026-12-17', termsDays: 14, lines: [line('Consulting', 2_000_000, { vat: 'exempt' })] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // Nothing is queued while eTIMS is off, and no reason is asked of a credit note.
    expect(inv.body.etims).toEqual({ mode: 'off', submission: null, manualNumber: null, currency: 'KES', rate: null });
    expect((await pg.query(`select 1 from etims_submissions where company_id = $1`, [otherCompany])).rows).toHaveLength(0);
    for (const number of ['x', 'has spaces!', '']) expect((await otherOwner.put(`${otherBase}/invoices/${inv.body.id}/etims-number`, { number })).body.error?.code, number).toBe('INVALID_ETIMS');
    const set = await otherOwner.put(`${otherBase}/invoices/${inv.body.id}/etims-number`, { number: ' kracu0100000001/45 ' });
    expect(set.body).toMatchObject({ mode: 'off', manualNumber: 'KRACU0100000001/45', submission: null });
    const { token } = (await otherOwner.post(`${otherBase}/documents/invoice/${inv.body.id}/link`)).body;
    expect((await new Client().get(`/v1/public/documents/${token}`)).body.etims).toEqual({ manualNumber: 'KRACU0100000001/45' });
    const note = await otherOwner.post(`${otherBase}/invoices/${inv.body.id}/credit-notes`, { date: '2026-12-17', reason: 'Half a day less', lines: [{ line: 0, net: 500_000 }] });
    expect(note.status).toBe(201);
    expect((await otherOwner.put(`${otherBase}/credit-notes/${note.body.id}/etims-number`, { number: 'KRACU0100000001/46' })).body.manualNumber).toBe('KRACU0100000001/46');
    expect((await otherOwner.put(`${otherBase}/credit-notes/${note.body.id}/etims-number`, { number: null })).body.manualNumber).toBeNull();
    const { rows } = await pg.query<{ action: string; detail: Record<string, unknown> }>(`select action, detail from audit_log where company_id = $1 and action = 'etims.number_recorded' order by id`, [otherCompany]);
    expect(rows.map((r) => r.detail.number)).toEqual(['KRACU0100000001/45', 'KRACU0100000001/46', null]);
    // A document that went (or is going) to KRA through Axyon takes its details from KRA, not by hand.
    expect((await owner.put(`${base}/invoices/${first.id}/etims-number`, { number: 'KRACU0100000001/99' })).body.error.code).toBe('ETIMS_CONNECTED');
    expect((await viewer.c.put(`${base}/invoices/${first.id}/etims-number`, { number: 'KRACU0100000001/99' })).status).toBe(403);
    expect((await billing.c.put(`${base}/credit-notes/${note.body.id}/etims-number`, { number: 'KRACU0100000001/99' })).status).toBe(403);
  });

  it('keeps one company’s eTIMS from another', async () => {
    const row = await submission(first.id);
    expect((await otherOwner.get(`${otherBase}/etims/submissions`)).body).toMatchObject({ mode: 'off', submissions: [], summary: { sent: 0, failed: 0, waiting: 0 } });
    expect((await otherOwner.post(`${otherBase}/etims/submissions/${row!.id}/retry`)).status).toBe(404);
    expect((await otherOwner.put(`${otherBase}/catalogue/${serviceId}/etims`, { codes: { itemClass: '81111500' } })).status).toBe(404);
    expect((await otherOwner.post(`${otherBase}/catalogue/${serviceId}/etims/register`)).body.error.code).toBe('ETIMS_OFF');
    expect((await otherOwner.put(`${otherBase}/invoices/${first.id}/etims-number`, { number: 'KRACU0100000001/1' })).status).toBe(404);
    expect((await otherOwner.put(`${otherBase}/invoices/${first.id}/etims-rate`, { rate: '1', source: 'entered' })).status).toBe(404);
    for (const path of ['settings/etims', 'etims/submissions', 'etims/codes']) expect((await otherOwner.get(`${base}/${path}`)).status).toBe(404);
    expect((await otherOwner.get(`${otherBase}/settings/etims`)).body).toMatchObject({ mode: 'off', kraPin: null, devices: { sandbox: { hasKey: false } }, queue: { sent: 0 } });
    // Under row-level security, as the app's role: nothing of the other company's, by any table.
    await asApp(otherCompany, otherOwnerId, async (q) => {
      for (const t of ['etims_settings', 'etims_devices', 'etims_submissions', 'etims_codes', 'etims_item_classes', 'etims_code_fetches', 'etims_registered_items', 'etims_item_seq']) {
        expect((await q(`select 1 from ${t}`)).rows, t).toHaveLength(0);
      }
    });
    expect(await refusedByDb(asApp(otherCompany, otherOwnerId, (q) => q(`insert into etims_settings (company_id, updated_by) values ($1, $2)`, [companyId, otherOwnerId])))).toBe('42501');
  });

  it('is guarded in the database too, called as the app’s own role', async () => {
    const row = await submission(first.id);
    // Settings and the device: the company's owner alone, whatever role the caller holds.
    for (const who of [partner.id, accountant.id, viewer.id]) {
      expect(await refusedByDb(asApp(companyId, who, (q) => q(`update etims_settings set mode = 'off' where company_id = $1`, [companyId])))).toBe('42501');
      expect(await refusedByDb(asApp(companyId, who, (q) => q(`update etims_devices set sdc_id = 'MINE' where company_id = $1`, [companyId])))).toBe('42501');
    }
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_settings set updated_at = now() where company_id = $1`, [companyId])))).toBe('allowed');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`delete from etims_settings where company_id = $1`, [companyId])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`delete from etims_devices where company_id = $1`, [companyId])))).toBe('42501');
    // A key goes in sealed, or not at all; an address off kra.go.ke not at all.
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_devices set cmc_key_sealed = $2 where company_id = $1`, [companyId, 'unsealed'.repeat(3)])))).toBe('23514');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_settings set production_url = 'https://evil.example/etims-api/' where company_id = $1`, [companyId])))).toBe('23514');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_settings set sandbox_verify_url = 'https://evil.example/r?{signature}' where company_id = $1`, [companyId])))).toBe('23514');

    // What KRA accepted never changes, and nothing in the outbox is deleted.
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_submissions set signature = 'FORGED' where id = $1`, [row!.id])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_submissions set status = 'queued' where id = $1`, [row!.id])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`delete from etims_submissions where id = $1`, [row!.id])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_submissions set invc_no = 99 where id = $1`, [row!.id])))).toBe('42501');
    // One sale, one submission; and the app's role can't mark a row sent at all: only the sender records KRA's answer (0026, etims_record_sent).
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(
      `insert into etims_submissions (company_id, mode, kind, invoice_id, invc_no, created_by) values ($1, 'sandbox', 'sale', $2, 500, $3)`, [companyId, first.id, ownerId])))).toBe('23505');
    const fresh = await invoice(owner, [line('Website build', 100_000)]);
    const queued = await submission(fresh.id);
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update etims_submissions set status = 'sent' where id = $1`, [queued!.id])))).toBe('42501');
    // Queued by the person issuing it, with the right to; never by a Viewer, never in another's name, never born sent.
    await owner.put(`${base}/settings/etims`, { mode: 'off' });
    const bare = await invoice(owner, [line('Website build', 100_000)]);
    await owner.put(`${base}/settings/etims`, { mode: 'sandbox' });
    expect(await submission(bare.id)).toBeUndefined();
    const insert = (who: string, by: string, extra = '', mode = 'sandbox') => refusedByDb(asApp(companyId, who, (q) => q(
      `insert into etims_submissions (company_id, mode, kind, invoice_id, invc_no, created_by${extra ? ', attempts' : ''}) values ($1, $4, 'sale', $2, 700, $3${extra})`, [companyId, bare.id, by, mode])));
    expect(await insert(viewer.id, viewer.id)).toBe('42501');
    expect(await insert(accountant.id, ownerId)).toBe('42501');
    expect(await insert(accountant.id, accountant.id, ', 3')).toBe('42501');
    // Only in the mode eTIMS is in.
    expect(await insert(accountant.id, accountant.id, '', 'production')).toBe('42501');
    expect(await insert(accountant.id, accountant.id)).toBe('allowed');
    // While eTIMS is off (the other company), nothing can be queued at all.
    const theirs = (await pg.query<{ id: string }>(`select id from invoices where company_id = $1 limit 1`, [otherCompany])).rows[0]!;
    expect(await refusedByDb(asApp(otherCompany, otherOwnerId, (q) => q(
      `insert into etims_submissions (company_id, mode, kind, invoice_id, invc_no, created_by) values ($1, 'sandbox', 'sale', $2, 1, $3)`, [otherCompany, theirs.id, otherOwnerId])))).toBe('42501');

    // The number from the portal and the rate: only by someone who issues invoices, in their own name, and not once KRA has the document.
    expect(await refusedByDb(asApp(otherCompany, otherOwnerId, (q) => q(`update invoices set etims_number = 'KRACU01/7', etims_number_at = now(), etims_number_by = $2 where id = $1`, [theirs.id, otherOwnerId])))).toBe('allowed');
    expect(await refusedByDb(asApp(otherCompany, otherOwnerId, (q) => q(`update invoices set etims_number = 'KRACU01/8', etims_number_at = now(), etims_number_by = $2 where id = $1`, [theirs.id, ownerId])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, viewer.id, (q) => q(`update invoices set etims_number = 'KRACU01/7', etims_number_at = now(), etims_number_by = $2 where id = $1`, [fresh.id, viewer.id])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update invoices set etims_number = 'KRACU01/7', etims_number_at = now(), etims_number_by = $2 where id = $1`, [first.id, ownerId])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, ownerId, (q) => q(`update invoices set fx_rate = 130, fx_rate_source = 'entered', fx_rate_date = '2026-12-17', fx_rate_by = $2 where id = $1`, [first.id, ownerId])))).toBe('42501');
    // KRA's lists: the owner or someone who keeps the services list.
    expect(await refusedByDb(asApp(companyId, viewer.id, (q) => q(`delete from etims_codes where company_id = $1`, [companyId])))).toBe('42501');
    expect(await refusedByDb(asApp(companyId, billing.id, (q) => q(`insert into etims_item_classes (company_id, code, name) values ($1, '1', 'x')`, [companyId])))).toBe('42501');
    // The worker's scan gives ids only, and the app's role gains nothing by setting its switch.
    await asApp(otherCompany, otherOwnerId, async (q) => {
      await q(`select set_config('app.etims_scan', 'on', true)`);
      expect((await q(`select 1 from etims_submissions`)).rows).toHaveLength(0);
      expect((await q(`select 1 from etims_settings where company_id <> app_company_id()`)).rows).toHaveLength(0);
    });
    expect(await refusedByDb(pg.transaction(async (tx) => {
      await tx.query(`set local role axyon_public`);
      await tx.query(`select etims_companies_due(now())`);
    }))).toBe('42501');
  });
});
