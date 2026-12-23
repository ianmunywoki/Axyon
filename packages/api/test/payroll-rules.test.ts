import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { calculatePay, kes, payrollRulesFor } from '@axyon/ledger';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, SESSION_COOKIE } from '../src/app.js';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { applyMigrations, loadMigrations, type MigrationClient } from '../src/migrator.js';
import { SecretBox } from '../src/security/crypto.js';
import { hashPassword } from '../src/security/password.js';
import { totp } from '../src/security/totp.js';
import { housingLevyDueIn, taxCalendar } from '../src/services/home.js';
import { HOUSING_LEVY_COLUMNS, P10_COLUMNS, workOutLine } from '../src/services/payroll.js';

/** A CSV file without the quotes every text cell carries (csv-export.test.ts checks those), to read its rows plainly. */
const unquoted = (csv: string) => csv.replaceAll('"', '');

// Payroll rules from official sources (17 Dec 2026): non-residents, a second job, the disability
// exemption, post-retirement medical fund and mortgage interest, NSSF Tier II contracted out, the
// housing levy's due date and its rounded-up total; and the dots' size and spacing on Company look.

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const nowMs = Date.parse('2026-12-10T08:00:00Z');
let pg: PGlite;
let app: FastifyInstance;
let ipCounter = 0;

class Client {
  cookie?: string;
  ip = `10.7.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  async req(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    const res = await app.inject({
      method, url, remoteAddress: this.ip,
      ...(body !== undefined ? { payload: body as object } : {}),
      headers: this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {},
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) this.cookie = set.value || undefined;
    const isJson = String(res.headers['content-type'] ?? '').includes('json');
    return { status: res.statusCode, body: isJson && res.body ? res.json() : undefined };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
}

async function onboard(email: string, companyName: string) {
  const c = new Client();
  const signup = await c.post('/v1/signup', { companyName, plan: 'business', ownerName: 'Ian Owner', email, password: 'Nairobi rains in November' });
  await c.post('/v1/auth/login', { email, password: 'Nairobi rains in November' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, companyId: signup.body.companyId as string, userId: signup.body.userId as string };
}

/** A signed-in member holding one of the company's standard roles. */
async function member(companyId: string, email: string, role: string) {
  const { rows } = await pg.query<{ id: string }>(`insert into users (email, display_name) values ($1, $2) returning id`, [email, email.split('@')[0]]);
  const id = rows[0]!.id;
  await pg.query(`insert into user_credentials (user_id, password_hash) values ($1, $2)`, [id, await hashPassword('Team password 2026!', FAST)]);
  await pg.query(`insert into memberships (company_id, user_id, role_id) select $1, $2, id from roles where company_id = $1 and name = $3`, [companyId, id, role]);
  const c = new Client();
  await c.post('/v1/auth/login', { email, password: 'Team password 2026!' });
  const setup = await c.post('/v1/auth/mfa/setup');
  await c.post('/v1/auth/mfa/verify', { code: totp(setup.body.secret, nowMs) });
  return { c, id };
}

/** Run SQL as the application role inside one company as one person, the way the API does. */
async function asApp<T>(companyId: string, userId: string, fn: (q: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
  return pg.transaction(async (tx) => {
    await tx.query('set local role axyon_app');
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, userId]);
    return fn((text, params) => tx.query(text, params) as Promise<{ rows: Record<string, unknown>[] }>);
  });
}

const pack = payrollRulesFor('2026-12-31');
const pay = (gross: number, extra: Partial<Parameters<typeof calculatePay>[0]> = {}) => calculatePay({ basicMinor: kes(gross), ...extra }, pack);
const person = (name: string, kraPin: string, payInput: Record<string, unknown>) => ({ name, startDate: '2024-03-01', contractType: 'permanent', kraPin, idNumber: `2${kraPin.slice(1, 8)}`, pay: payInput });

let o: Awaited<ReturnType<typeof onboard>>;
let other: Awaited<ReturnType<typeof onboard>>;
let hr: Awaited<ReturnType<typeof member>>;
let partner: Awaited<ReturnType<typeof member>>;
let viewer: Awaited<ReturnType<typeof member>>;
let base: string;
const ids: Record<string, string> = {};

beforeAll(async () => {
  pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  app = buildApp(defaultDeps(pgliteDatabase(pg), new SecretBox(randomBytes(32)), { now: () => new Date(nowMs), passwordParams: FAST, later: () => undefined }));
  await app.ready();
  o = await onboard('ian@rules.co.ke', 'Rules Ltd');
  other = await onboard('owner@elsewhere.co.ke', 'Elsewhere Ltd');
  base = `/v1/companies/${o.companyId}`;
  hr = await member(o.companyId, 'hr@rules.co.ke', 'HR');
  partner = await member(o.companyId, 'partner@rules.co.ke', 'Owner');
  viewer = await member(o.companyId, 'viewer@rules.co.ke', 'Viewer');
}, 120_000);
afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('a person’s tax details on their pay', () => {
  it('starts everyone as a resident in their main job, with nothing else', async () => {
    const res = await hr.c.post(`${base}/people/employees`, person('Farid Noor', 'A000000006F', { basicSalary: kes(77_777.77) }));
    expect(res.status).toBe(201);
    ids.farid = res.body.employee.id;
    expect(res.body.pay).toMatchObject({
      basicSalary: kes(77_777.77), resident: true, employmentType: 'primary', personalRelief: true, disabilityCertificate: null,
      postRetirementMedical: 0, mortgageInterest: 0, reliefNote: null,
    });
  });

  it('keeps residence, the kind of job, a certificate, the two amounts and a note', async () => {
    const add = async (key: string, name: string, pin: string, payInput: Record<string, unknown>) => {
      const res = await hr.c.post(`${base}/people/employees`, person(name, pin, payInput));
      expect(res.status, name).toBe(201);
      ids[key] = res.body.employee.id;
      return res.body.pay;
    };
    expect(await add('amina', 'Amina Hassan', 'A000000001A', { basicSalary: kes(100_000), postRetirementMedical: kes(20_000), mortgageInterest: kes(40_000), reliefNote: 'Lender’s statement for 2026 and the fund’s certificate seen 3 Dec 2026.' }))
      .toMatchObject({ postRetirementMedical: kes(20_000), mortgageInterest: kes(40_000), reliefNote: 'Lender’s statement for 2026 and the fund’s certificate seen 3 Dec 2026.' });
    expect(await add('brian', 'Brian Smith', 'A000000002B', { basicSalary: kes(80_000), resident: false })).toMatchObject({ resident: false, employmentType: 'primary', personalRelief: false });
    expect(await add('chebet', 'Chebet Rono', 'A000000003C', { basicSalary: kes(50_000), employmentType: 'secondary' })).toMatchObject({ resident: true, employmentType: 'secondary', personalRelief: false });
    expect(await add('daudi', 'Daudi Mwangi', 'A000000004D', { basicSalary: kes(200_000), disabilityCertificate: { number: 'KRA/EXM/2024/0012', expires: '2027-06-30' } }))
      .toMatchObject({ disabilityCertificate: { number: 'KRA/EXM/2024/0012', expires: '2027-06-30' } });
    // A certificate that ran out during the month: kept on the record, but no exemption that month.
    expect(await add('esther', 'Esther Wambui', 'A000000005E', { basicSalary: kes(200_000), disabilityCertificate: { number: 'KRA-EXM-0099', expires: '2026-12-15' } }))
      .toMatchObject({ disabilityCertificate: { number: 'KRA-EXM-0099', expires: '2026-12-15' } });
  });

  it('still reads the old way of saying "a second job"', async () => {
    const path = `${base}/people/employees/${ids.farid}/pay`;
    expect((await hr.c.put(path, { basicSalary: kes(77_777.77), personalRelief: false })).body.pay).toMatchObject({ employmentType: 'secondary', personalRelief: false });
    // The column code from before 0025 reads is kept in step.
    expect((await pg.query(`select personal_relief, employment_type from employee_pay where employee_id = $1`, [ids.farid])).rows[0]).toEqual({ personal_relief: false, employment_type: 'secondary' });
    expect((await hr.c.put(path, { basicSalary: kes(77_777.77) })).body.pay).toMatchObject({ employmentType: 'primary', personalRelief: true });
    expect((await pg.query(`select personal_relief from employee_pay where employee_id = $1`, [ids.farid])).rows[0]).toEqual({ personal_relief: true });
  });

  it('refuses what is not a real choice, date, number or amount', async () => {
    const path = `${base}/people/employees/${ids.farid}/pay`;
    const good = { basicSalary: kes(77_777.77) };
    const bad: Record<string, unknown>[] = [
      { employmentType: 'tertiary' }, { employmentType: 3 }, { resident: 'yes' }, { resident: 1 },
      { disabilityCertificate: { number: 'KRA/EXM/1' } }, { disabilityCertificate: { expires: '2027-06-30' } }, { disabilityCertificate: 'KRA/EXM/1' },
      { disabilityCertificate: { number: 'x', expires: '2027-06-30' } }, { disabilityCertificate: { number: '<b>12345</b>', expires: '2027-06-30' } },
      { disabilityCertificate: { number: 'KRA/EXM/1', expires: '2027-02-30' } }, { disabilityCertificate: { number: 'K'.repeat(41), expires: '2027-06-30' } },
      { postRetirementMedical: -1 }, { postRetirementMedical: 10.5 }, { postRetirementMedical: '15000' }, { mortgageInterest: -100 }, { mortgageInterest: Number.MAX_SAFE_INTEGER },
      { reliefNote: 'x'.repeat(501) },
    ];
    for (const extra of bad) expect((await hr.c.put(path, { ...good, ...extra })).status, JSON.stringify(extra)).toBe(400);
    // Nothing was written by any of them.
    expect((await hr.c.get(`${base}/people/employees/${ids.farid}`)).body.pay).toMatchObject({ resident: true, employmentType: 'primary', disabilityCertificate: null, mortgageInterest: 0 });
    // An empty certificate is "none".
    expect((await hr.c.put(path, { ...good, disabilityCertificate: { number: '', expires: null } })).body.pay.disabilityCertificate).toBeNull();
    expect((await hr.c.put(path, { ...good, disabilityCertificate: null })).status).toBe(200);
  });

  it('only people who run payroll change them, in their own company', async () => {
    const body = { basicSalary: kes(1), resident: false, disabilityCertificate: { number: 'KRA/EXM/9', expires: '2030-01-01' } };
    expect((await viewer.c.put(`${base}/people/employees/${ids.farid}/pay`, body)).status).toBe(403);
    expect((await other.c.put(`${base}/people/employees/${ids.farid}/pay`, body)).status).toBe(404);
    expect((await new Client().put(`${base}/people/employees/${ids.farid}/pay`, body)).status).toBe(401);
    // Someone without payroll:view is not sent the pay at all, certificate included.
    expect((await viewer.c.get(`${base}/people/employees/${ids.daudi}`)).status).toBe(403);
  });

  it('the database holds the same lines, called as the app’s own role', async () => {
    // Checks on the new columns.
    await expect(asApp(o.companyId, o.userId, (q) => q(`update employee_pay set employment_type = 'tertiary' where employee_id = $1`, [ids.farid]))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update employee_pay set disability_cert_number = 'KRA/EXM/1' where employee_id = $1`, [ids.farid]))).rejects.toThrow(/employee_pay_disability_cert/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update employee_pay set disability_cert_number = '<script>', disability_cert_expires = '2027-01-01' where employee_id = $1`, [ids.farid]))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update employee_pay set mortgage_interest_minor = -1 where employee_id = $1`, [ids.farid]))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update employee_pay set relief_note = repeat('x', 501) where employee_id = $1`, [ids.farid]))).rejects.toThrow(/check/);
    // Someone without payroll:create changes nothing, and someone without payroll:view reads nothing.
    expect((await asApp(o.companyId, viewer.id, (q) => q(`update employee_pay set resident = false returning employee_id`))).rows).toHaveLength(0);
    expect((await asApp(o.companyId, viewer.id, (q) => q(`select disability_cert_number from employee_pay`))).rows).toHaveLength(0);
    // Another company's owner, in their own company, sees none of these rows.
    expect((await asApp(other.companyId, other.userId, (q) => q(`select 1 from employee_pay`))).rows).toHaveLength(0);
    // The owner can; and nothing may be deleted.
    expect((await asApp(o.companyId, o.userId, (q) => q(`update employee_pay set resident = true where employee_id = $1 returning employee_id`, [ids.farid]))).rows).toHaveLength(1);
    await expect(asApp(o.companyId, o.userId, (q) => q(`delete from employee_pay`))).rejects.toThrow(/permission denied/);
  });

  it('says in the audit log that tax details changed, never what to', async () => {
    const path = `${base}/people/employees/${ids.farid}/pay`;
    await hr.c.put(path, { basicSalary: kes(77_777.77), disabilityCertificate: { number: 'KRA/EXM/7777', expires: '2030-01-01' }, mortgageInterest: kes(5_000) });
    await hr.c.put(path, { basicSalary: kes(77_777.77) });
    const { rows } = await pg.query<{ detail: Record<string, unknown> }>(
      `select detail from audit_log where company_id = $1 and action = 'employee.pay_changed' and target_id = $2 order by id desc limit 2`, [o.companyId, ids.farid]);
    expect(rows.map((r) => r.detail)).toEqual([{ number: 'EMP-0001', taxDetailsChanged: true }, { number: 'EMP-0001', taxDetailsChanged: true }]);
    const everything = await pg.query<{ t: string }>(`select string_agg(detail::text, ' ') as t from audit_log where company_id = $1`, [o.companyId]);
    expect(everything.rows[0]!.t).not.toMatch(/KRA\/EXM|KRA-EXM/);
  });
});

describe('payroll settings: NSSF Tier II contracted out', () => {
  const path = () => `${base}/payroll/settings`;

  it('is off until the owner says otherwise, and anyone who sees payroll sees it', async () => {
    expect((await o.c.get(path())).body).toEqual({ nssfTier2ContractedOut: false, pensionSchemeName: null, updatedAt: null, canChange: true });
    expect((await hr.c.get(path())).body).toMatchObject({ nssfTier2ContractedOut: false, canChange: false });
    expect((await partner.c.get(path())).body.canChange).toBe(false);
    expect((await viewer.c.get(path())).status).toBe(403);
    expect((await other.c.get(path())).status).toBe(404);
    expect((await new Client().get(path())).status).toBe(401);
  });

  it('only the company’s owner changes it: not HR, not a partner holding the Owner role, not another company', async () => {
    const on = { nssfTier2ContractedOut: true, pensionSchemeName: 'Rules Staff Pension Scheme' };
    // Refused before the body is looked at.
    for (const who of [hr, partner, viewer]) {
      expect((await who.c.put(path(), on)).status).toBe(403);
      expect((await who.c.put(path(), { nonsense: true })).status).toBe(403);
    }
    expect((await other.c.put(path(), on)).status).toBe(404);
    expect((await o.c.get(path())).body.nssfTier2ContractedOut).toBe(false);
  });

  it('refuses a setting that says nothing, and a scheme with no name', async () => {
    for (const body of [{}, { nssfTier2ContractedOut: 'yes' }, { nssfTier2ContractedOut: true }, { nssfTier2ContractedOut: true, pensionSchemeName: ' ' },
      { nssfTier2ContractedOut: true, pensionSchemeName: 'X' }, { nssfTier2ContractedOut: true, pensionSchemeName: 'S'.repeat(121) }]) {
      expect((await o.c.put(path(), body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('the owner switches it on, and it is written to the audit log', async () => {
    const res = await o.c.put(path(), { nssfTier2ContractedOut: true, pensionSchemeName: '  Rules Staff Pension Scheme ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ nssfTier2ContractedOut: true, pensionSchemeName: 'Rules Staff Pension Scheme', canChange: true });
    const log = await pg.query<{ detail: unknown; actor_id: string }>(`select detail, actor_id from audit_log where company_id = $1 and action = 'payroll.settings_changed'`, [o.companyId]);
    expect(log.rows).toEqual([{ actor_id: o.userId, detail: { nssfTier2ContractedOut: { from: false, to: true }, pensionSchemeName: { from: null, to: 'Rules Staff Pension Scheme' } } }]);
    // Saving the same again is not a change.
    await o.c.put(path(), { nssfTier2ContractedOut: true, pensionSchemeName: 'Rules Staff Pension Scheme' });
    expect((await pg.query(`select 1 from audit_log where company_id = $1 and action = 'payroll.settings_changed'`, [o.companyId])).rows).toHaveLength(1);
    // The other company's own setting is untouched.
    expect((await other.c.get(`/v1/companies/${other.companyId}/payroll/settings`)).body.nssfTier2ContractedOut).toBe(false);
  });

  it('the database lets only the owner write it, as themself, and nobody delete it', async () => {
    const change = `update payroll_settings set nssf_tier2_contracted_out = false returning company_id`;
    expect((await asApp(o.companyId, hr.id, (q) => q(change))).rows).toHaveLength(0);
    expect((await asApp(o.companyId, partner.id, (q) => q(change))).rows).toHaveLength(0);
    expect((await asApp(other.companyId, other.userId, (q) => q(change))).rows).toHaveLength(0);
    await expect(asApp(other.companyId, hr.id, (q) => q(`insert into payroll_settings (company_id, nssf_tier2_contracted_out, pension_scheme_name, updated_by) values ($1, true, 'Mine', $2)`, [other.companyId, hr.id])))
      .rejects.toThrow(/row-level security/);
    // The other company's owner can't write into this company.
    await expect(asApp(other.companyId, other.userId, (q) => q(`insert into payroll_settings (company_id, nssf_tier2_contracted_out, pension_scheme_name, updated_by) values ($1, true, 'Theirs', $2)`, [o.companyId, other.userId])))
      .rejects.toThrow(/row-level security|duplicate/);
    // The owner, but in someone else's name.
    await expect(asApp(o.companyId, o.userId, (q) => q(`update payroll_settings set updated_by = $1`, [hr.id]))).rejects.toThrow(/row-level security/);
    // On needs a scheme; and the row is never deleted.
    await expect(asApp(o.companyId, o.userId, (q) => q(`update payroll_settings set pension_scheme_name = null`))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`delete from payroll_settings`))).rejects.toThrow(/permission denied/);
    // Everyone in the company can read it (a pay run needs it); nobody outside can.
    expect((await asApp(o.companyId, viewer.id, (q) => q(`select nssf_tier2_contracted_out from payroll_settings`))).rows).toEqual([{ nssf_tier2_contracted_out: true }]);
    expect((await asApp(other.companyId, other.userId, (q) => q(`select 1 from payroll_settings`))).rows).toHaveLength(0);
    expect((await o.c.get(path())).body.nssfTier2ContractedOut).toBe(true);
  });
});

describe('a pay run that uses every rule', () => {
  let run: string;
  type Line = { id: string; employeeId: string; gross: number; paye: number; net: number; nssf: number; taxablePay: number; detail: { tax: Record<string, unknown>; nssf: { tier1: number; tier2: number }; nssfToScheme?: number } };
  let by: Record<string, Line>;
  const expected = {
    amina: pay(100_000, { postRetirementMedicalMinor: kes(20_000), mortgageInterestMinor: kes(40_000) }),
    brian: pay(80_000, { resident: false }),
    chebet: pay(50_000, { employment: 'secondary' }),
    daudi: pay(200_000, { disabilityExempt: true }),
    esther: pay(200_000),
    farid: pay(77_777.77),
  };
  const all = Object.values(expected);
  const sum = (f: (r: ReturnType<typeof pay>) => number) => all.reduce((t, r) => t + f(r), 0);
  const tier1 = sum((r) => r.nssf.tier1) * 2;
  const tier2 = sum((r) => r.nssf.tier2) * 2;
  const levyExact = sum((r) => r.housingLevy.employee + r.housingLevy.employer);
  const levyOwed = Math.ceil(levyExact / 100) * 100;

  it('HR prepares December: each person is worked out by their own rule', async () => {
    const res = await hr.c.post(`${base}/payroll/runs`, { period: '2026-12' });
    expect(res.status).toBe(201);
    run = res.body.run.id;
    expect(res.body.rulePack.id).toBe('KE-PAYROLL-2026.03');
    by = Object.fromEntries(res.body.lines.map((l: Line) => [Object.keys(ids).find((k) => ids[k] === l.employeeId)!, l]));
    for (const [who, want] of Object.entries(expected)) {
      expect([by[who]!.gross, by[who]!.taxablePay, by[who]!.paye, by[who]!.net], who).toEqual([want.gross, want.taxablePay, want.paye, want.netPay]);
    }
    // D6: the caps, and the tax, not the pay, goes down.
    expect(by.amina!.detail.tax).toMatchObject({ postRetirementMedical: kes(15_000), mortgageInterest: kes(30_000), taxablePay: kes(100_000 - 6_000 - 2_750 - 1_500 - 15_000 - 30_000), resident: true, employment: 'primary' });
    expect(by.amina!.net).toBe(kes(100_000 - 6_000 - 2_750 - 1_500) - by.amina!.paye);
    // D2: a non-resident gets no personal relief.
    expect(by.brian!.detail.tax).toMatchObject({ resident: false, personalRelief: 0 });
    expect(by.brian!.paye).toBe(pay(80_000).paye + kes(2_400));
    // D1: a second job, 35% of taxable pay.
    expect(by.chebet!.detail.tax).toMatchObject({ employment: 'secondary', personalRelief: 0, bands: [{ rate: 3500, onMinor: kes(44_875), taxMinor: kes(15_706.25) }] });
    expect(by.chebet!.paye).toBe(kes(15_706.25));
    // D5: a valid certificate exempts 150,000; one that ran out on the 15th exempts nothing.
    expect(by.daudi!.detail.tax).toMatchObject({ disabilityExemption: kes(150_000), disabilityCertificate: 'KRA/EXM/2024/0012', taxablePay: kes(35_020) });
    expect(by.daudi!.paye).toBe(kes(2_889.35));
    expect(by.esther!.detail.tax).toMatchObject({ disabilityExemption: 0, disabilityCertificate: null });
    expect(by.esther!.paye).toBe(pay(200_000).paye);
    const notes = res.body.notes.map((n: { name: string; note: string }) => `${n.name}: ${n.note}`).join('\n');
    expect(notes).toMatch(/Esther Wambui: Their disability exemption certificate ran out on 2026-12-15, so no exemption is given this month/);
    expect(notes).toMatch(/Chebet Rono: A second job: taxed at 35%.*accountant is still to confirm/);
    expect(notes).toMatch(/Brian Smith: Not resident in Kenya for tax/);
    expect(notes).not.toMatch(/Daudi/);
  });

  it('D10 and D11 show in the totals: Tier II for the scheme, and the levy rounded up', async () => {
    const view = await hr.c.get(`${base}/payroll/runs/${run}`);
    expect(view.body.totals).toMatchObject({ employees: 6, nssfToScheme: tier2, housingLevyRounding: levyOwed - levyExact, nssfEmployee: (tier1 + tier2) / 2 });
    // 77,777.77 gives 1,166.67 a side: the six people's levy is 21,233.34, paid as 21,234.
    expect([levyExact, levyOwed]).toEqual([kes(21_233.34), kes(21_234)]);
    for (const l of view.body.lines as Line[]) expect(l.detail.nssfToScheme).toBe(l.detail.nssf.tier2 * 2);
    // Each person still has NSSF taken from pay in full, and their own levy to the cent.
    expect(by.farid!.nssf).toBe(expected.farid.nssf.employee);
  });

  it('a change of the setting reaches a draft only when it is worked out again, and changes what the approver signs', async () => {
    const before = (await hr.c.get(`${base}/payroll/runs/${run}`)).body;
    await o.c.put(`${base}/payroll/settings`, { nssfTier2ContractedOut: false });
    // Switched off, the scheme's name is kept.
    expect((await o.c.get(`${base}/payroll/settings`)).body).toMatchObject({ nssfTier2ContractedOut: false, pensionSchemeName: 'Rules Staff Pension Scheme' });
    expect((await hr.c.get(`${base}/payroll/runs/${run}`)).body.totals.nssfToScheme).toBe(tier2);
    const again = await hr.c.post(`${base}/payroll/runs/${run}/recalculate`);
    expect(again.body.totals.nssfToScheme).toBe(0);
    expect(again.body.run.version).not.toBe(before.run.version);
    // An approval of the figures seen before is refused.
    expect((await o.c.post(`${base}/payroll/runs/${run}/approve`, { version: before.run.version })).body.error.code).toBe('RUN_CHANGED');
    await o.c.put(`${base}/payroll/settings`, { nssfTier2ContractedOut: true, pensionSchemeName: 'Rules Staff Pension Scheme' });
    const back = await hr.c.post(`${base}/payroll/runs/${run}/recalculate`);
    expect(back.body.totals.nssfToScheme).toBe(tier2);
    expect(back.body.run.version).toBe(before.run.version);
  });

  it('the owner approves: the journal balances, with the scheme’s line and whole shillings for the levy', async () => {
    const before = await o.c.get(`${base}/payroll/runs/${run}`);
    const res = await o.c.post(`${base}/payroll/runs/${run}/approve`, { version: before.body.run.version });
    expect(res.status).toBe(200);
    const { rows } = await pg.query<{ account_code: string; d: string; c: string }>(
      `select l.account_code, sum(l.debit_minor)::text as d, sum(l.credit_minor)::text as c from journal_lines l where l.entry_id = $1 group by 1`, [res.body.run.journalEntryId]);
    const acct = Object.fromEntries(rows.map((r) => [r.account_code, Number(r.d) - Number(r.c)]));
    expect(Object.values(acct).reduce((t, v) => t + v, 0)).toBe(0);
    expect(acct['2125']).toBe(-tier1); // NSSF: Tier I only
    expect(acct['2127']).toBe(-tier2); // the approved scheme: Tier II, both sides
    expect(acct['2135']).toBe(-levyOwed);
    expect(acct['6015']).toBe(sum((r) => r.housingLevy.employer) + (levyOwed - levyExact));
    expect(acct['6010']).toBe((tier1 + tier2) / 2);
    expect(acct['2120']).toBe(-sum((r) => r.paye));
    expect(acct['6000']).toBe(sum((r) => r.gross));
    expect(acct['2150']).toBe(-sum((r) => r.netPay));
  });

  it('what the run owes: the scheme on its own line, NSSF less Tier II, the levy on its ninth working day', async () => {
    const view = await o.c.get(`${base}/payroll/runs/${run}`);
    const owed = Object.fromEntries(view.body.owed.map((x: { kind: string }) => [x.kind, x]));
    expect(Object.keys(owed).sort()).toEqual(['housing_levy', 'net_pay', 'nita', 'nssf', 'paye', 'pension_scheme', 'shif']);
    expect(owed.pension_scheme).toMatchObject({ name: 'Pension scheme (NSSF Tier II)', owed: tier2, dueDate: null });
    expect(owed.nssf).toMatchObject({ owed: tier1, dueDate: '2027-01-09' });
    expect(owed.housing_levy).toMatchObject({ owed: levyOwed, dueDate: '2027-01-14' });
    expect(owed.housing_levy.owed % 100).toBe(0);
    for (const k of ['paye', 'shif', 'nita']) expect(owed[k].dueDate, k).toBe('2027-01-09');
    // The list of runs: the employer's cost carries the rounding, and the first date anything is due is the 9th.
    const listed = (await o.c.get(`${base}/payroll/runs`)).body.runs[0];
    expect(listed.employerCost).toBe((tier1 + tier2) / 2 + sum((r) => r.housingLevy.employer) + (levyOwed - levyExact) + kes(300));
    expect(listed.parts.employer.housingLevy).toBe(sum((r) => r.housingLevy.employer) + (levyOwed - levyExact));
    expect(listed.statutoryDue).toBe('2027-01-09');
  });

  it('pays the scheme and the levy, never more than is owed, and the database knows the new kind', async () => {
    const payIt = (kind: string, amount: number) => o.c.post(`${base}/payroll/runs/${run}/payments`, { kind, date: '2026-12-10', channel: 'bank', amount });
    expect((await hr.c.post(`${base}/payroll/runs/${run}/payments`, { kind: 'pension_scheme', date: '2026-12-10', channel: 'bank', amount: 1 })).status).toBe(403);
    expect((await payIt('pension_scheme', tier2 + 1)).body.error.code).toBe('TOO_MUCH');
    expect((await payIt('pension_scheme', tier2)).status).toBe(201);
    expect((await payIt('pension_scheme', 1)).body.error.code).toBe('NOTHING_OWED');
    expect((await payIt('nssf', tier1 + 1)).body.error.code).toBe('TOO_MUCH');
    expect((await payIt('housing_levy', levyOwed)).status).toBe(201);
    expect((await payIt('pension_fund', 1)).status).toBe(400);
    const balance = async (code: string) => Number((await pg.query<{ v: string }>(`select coalesce(sum(credit_minor - debit_minor), 0)::text as v from journal_lines where company_id = $1 and account_code = $2`, [o.companyId, code])).rows[0]!.v);
    expect(await balance('2127')).toBe(0);
    expect(await balance('2135')).toBe(0);
    expect(await balance('2125')).toBe(tier1);
    // The database's own list of what a payment can be for.
    await expect(asApp(o.companyId, o.userId, (q) => q(
      `insert into payroll_payments (company_id, run_id, kind, payment_date, channel, amount_minor, journal_entry_id, created_by) select company_id, id, 'pension_fund', '2026-12-10', 'bank', 1, journal_entry_id, $2 from pay_runs where id = $1`, [run, o.userId]))).rejects.toThrow(/payroll_payments_kind_check/);
    // An approved run keeps its rule pack: the database refuses a change.
    await expect(asApp(o.companyId, o.userId, (q) => q(`update pay_runs set rule_pack = 'KE-PAYROLL-2026.02' where id = $1`, [run]))).rejects.toThrow(/can no longer be changed/);
  });

  it('the P10 file: KRA’s columns, with residence, the kind of job, disability and the two deductions', async () => {
    const res = await o.c.get(`${base}/payroll/runs/${run}/returns/paye`);
    expect(res.body).toMatchObject({ filename: 'paye-return-2026-12.csv', toVerify: true });
    const rows = unquoted(res.body.csv).trim().split('\r\n');
    expect(rows[0]).toBe(P10_COLUMNS.join(','));
    expect(rows[0]).toBe('PIN of Employee,Name of Employee,Residential Status,Type of Employee,Person with Disability,Exemption Certificate Number,Total Cash Pay,Value of Car Benefit,Meals,'
      + 'Non-Cash Benefits,Value of Housing,Other Benefits,SHIF,NSSF and Pension Contributions,Post Retirement Medical Fund,Mortgage Interest,Affordable Housing Levy,'
      + 'Exemption for Persons with Disability,Taxable Pay,Tax Payable,Personal Relief,Insurance Relief,PAYE Tax (Self Assessed)');
    expect(rows).toHaveLength(7);
    const row = (pin: string) => rows.find((r) => r.startsWith(pin))!;
    expect(row('A000000001A')).toBe('A000000001A,Amina Hassan,Resident,Primary Employee,No,,100000.00,0.00,0.00,0.00,0.00,0.00,2750.00,6000.00,15000.00,30000.00,1500.00,0.00,44750.00,8208.35,2400.00,0.00,5808.35');
    expect(row('A000000002B')).toBe('A000000002B,Brian Smith,Non-Resident,Primary Employee,No,,80000.00,0.00,0.00,0.00,0.00,0.00,2200.00,4800.00,0.00,0.00,1200.00,0.00,71800.00,16323.35,0.00,0.00,16323.35');
    expect(row('A000000003C')).toBe('A000000003C,Chebet Rono,Resident,Secondary Employee,No,,50000.00,0.00,0.00,0.00,0.00,0.00,1375.00,3000.00,0.00,0.00,750.00,0.00,44875.00,15706.25,0.00,0.00,15706.25');
    expect(row('A000000004D')).toBe('A000000004D,Daudi Mwangi,Resident,Primary Employee,Yes,KRA/EXM/2024/0012,200000.00,0.00,0.00,0.00,0.00,0.00,5500.00,6480.00,0.00,0.00,3000.00,150000.00,35020.00,5289.35,2400.00,0.00,2889.35');
    expect(row('A000000005E')).toMatch(/^A000000005E,Esther Wambui,Resident,Primary Employee,No,,200000\.00,.*,0\.00,185020\.00,/);
    for (const r of rows) expect(r.split(',')).toHaveLength(P10_COLUMNS.length);
  });

  it('the NSSF file leaves contracted-out Tier II off; the housing levy file ends on the rounded-up total', async () => {
    const nssf = unquoted((await o.c.get(`${base}/payroll/runs/${run}/returns/nssf`)).body.csv);
    expect(nssf).toContain('EMP-0005,Daudi Mwangi,20000000,A000000004D,,200000.00,540.00,0.00,540.00,0.00,1080.00,2026-12');
    expect(nssf).not.toContain('5940.00');
    const levy = await o.c.get(`${base}/payroll/runs/${run}/returns/housing_levy`);
    expect(levy.body).toMatchObject({ filename: 'housing-levy-return-2026-12.csv', toVerify: true });
    const rows = unquoted(levy.body.csv).trim().split('\r\n');
    expect(rows[0]).toBe(HOUSING_LEVY_COLUMNS.join(','));
    expect(rows).toHaveLength(8);
    // Each person's own amounts keep their cents; only the total is rounded.
    expect(rows.find((r) => r.includes('Farid Noor'))).toBe('20000000,Farid Noor,A000000006F,77777.77,77777.77,1166.67,1166.67,2333.34');
    expect(rows.at(-1)).toBe('Sum of Total Contribution,,,,,,,21234.00');
    // The same permission and the same audit trail as the other files.
    expect((await hr.c.get(`${base}/payroll/runs/${run}/returns/housing_levy`)).status).toBe(403);
    expect((await other.c.get(`${base}/payroll/runs/${run}/returns/housing_levy`)).status).toBe(404);
    const log = await pg.query<{ kind: string }>(`select detail->>'kind' as kind from audit_log where company_id = $1 and action = 'payroll.return_exported' order by id`, [o.companyId]);
    expect(log.rows.map((r) => r.kind)).toEqual(['paye', 'nssf', 'housing_levy']);
  });

  it('the payslip carries the working, for payroll people only', async () => {
    // Working a run out again writes its lines afresh, so the line is looked up now.
    const line = (await hr.c.get(`${base}/payroll/runs/${run}`)).body.lines.find((l: Line) => l.employeeId === ids.daudi) as Line;
    const slip = await hr.c.get(`${base}/payroll/runs/${run}/payslips/${line.id}`);
    expect(slip.status).toBe(200);
    expect(slip.body.detail.tax).toMatchObject({ disabilityExemption: kes(150_000), pension: kes(6_480), deductionsBeforeTax: kes(6_480 + 5_500 + 3_000), taxablePay: kes(35_020) });
    expect(slip.body.rulePack.id).toBe('KE-PAYROLL-2026.03');
    expect((await viewer.c.get(`${base}/payroll/runs/${run}/payslips/${line.id}`)).status).toBe(403);
  });

  it('Home’s calendar: the 9th for PAYE, SHIF, NSSF and NITA; the 14th for the levy; the scheme is on neither', async () => {
    const view = await o.c.get(`${base}/payroll/runs/${run}`);
    const left = (kind: string) => view.body.owed.find((x: { kind: string }) => x.kind === kind).left as number;
    const calendar = (await o.c.get(`${base}/home`)).body.calendar as { date: string; kind: string; title: string; amount?: number }[];
    expect(calendar.find((d) => d.kind === 'payroll_tax' && d.date === '2027-01-09')).toMatchObject({ title: 'PAYE, SHIF, NSSF and NITA', amount: left('paye') + left('shif') + left('nssf') + left('nita') });
    // The levy was paid above, so nothing is left on its day; the day itself is still shown.
    expect(calendar.find((d) => d.kind === 'housing_levy' && d.date === '2027-01-14')).toEqual({ date: '2027-01-14', days: 35, title: 'Housing levy (ninth working day)', kind: 'housing_levy' });
    expect(calendar.find((d) => d.kind === 'housing_levy' && d.date === '2026-12-11')).toMatchObject({ days: 1 });
    // HR sees payroll too; the Viewer gets the dates without the amounts.
    expect((await viewer.c.get(`${base}/home`)).body.calendar.every((d: object) => !('amount' in d))).toBe(true);
  });
});

describe('a company that has not contracted out', () => {
  it('owes all its NSSF to NSSF, and has no scheme line', async () => {
    const b = `/v1/companies/${other.companyId}`;
    const emp = await other.c.post(`${b}/people/employees`, person('Grace Achieng', 'A000000007G', { basicSalary: kes(120_000) }));
    expect(emp.status).toBe(201);
    const made = await other.c.post(`${b}/payroll/runs`, { period: '2026-12' });
    expect(made.body.totals).toMatchObject({ nssfToScheme: 0, housingLevyRounding: 0 });
    const done = await other.c.post(`${b}/payroll/runs/${made.body.run.id}/approve`, { version: made.body.run.version });
    expect(done.body.run).toMatchObject({ status: 'approved', selfApproved: true });
    const owed = Object.fromEntries(done.body.owed.map((x: { kind: string; owed: number }) => [x.kind, x.owed]));
    expect(owed.pension_scheme).toBeUndefined();
    expect(owed.nssf).toBe(kes(12_960));
    expect(owed.housing_levy).toBe(kes(3_600));
    const nssf = unquoted((await other.c.get(`${b}/payroll/runs/${made.body.run.id}/returns/nssf`)).body.csv);
    expect(nssf).toContain(',120000.00,540.00,5940.00,540.00,5940.00,12960.00,2026-12');
  });
});

describe('working a line out, and the dates', () => {
  it('a line follows the person’s own rule, and Tier II goes to the scheme only when contracted out', () => {
    const monthly = { basic: kes(120_000), allowances: [], deductions: [] };
    expect(workOutLine(monthly, [], pack).detail.nssfToScheme).toBeUndefined();
    expect(workOutLine(monthly, [], pack, undefined, true).detail.nssfToScheme).toBe(kes(11_880));
    expect(workOutLine({ ...monthly, basic: kes(9_000) }, [], pack, undefined, true).detail.nssfToScheme).toBe(0);
    const second = workOutLine({ ...monthly, employmentType: 'secondary', resident: false }, [], pack);
    expect(second.detail.tax).toMatchObject({ employment: 'secondary', resident: false, personalRelief: 0 });
    expect(second.result.paye).toBe(kes(0.35 * 108_420));
    // A certificate the caller found valid; none, no exemption.
    expect(workOutLine({ ...monthly, disabilityCertificate: 'KRA/EXM/1' }, [], pack).result.paye).toBe(0);
    expect(workOutLine({ ...monthly, disabilityCertificate: null }, [], pack).result.paye).toBe(kes(24_909.35));
  });

  it('the levy’s day in each month: the ninth working day, around weekends and public holidays', () => {
    expect(housingLevyDueIn('2026-12')).toBe('2026-12-11');
    expect(housingLevyDueIn('2027-01')).toBe('2027-01-14');
    expect(housingLevyDueIn('2027-02')).toBe('2027-02-11');
    expect(housingLevyDueIn('2026-04')).toBe('2026-04-15'); // Good Friday and Easter Monday
    // A year the holiday list does not cover yet: the 9th, which is always early enough.
    expect(housingLevyDueIn('2028-01')).toBe('2028-01-09');
  });

  it('Home’s calendar around the New Year holiday, and past the end of the holiday list', () => {
    const dates = (today: string) => taxCalendar(today, false).filter((d) => d.kind !== 'instalment_tax').map((d) => `${d.date} ${d.kind}`);
    expect(dates('2026-12-28')).toEqual(['2027-01-09 payroll_tax', '2027-01-14 housing_levy', '2027-02-09 payroll_tax', '2027-02-11 housing_levy']);
    expect(dates('2027-12-20')).toEqual(['2028-01-09 payroll_tax', '2028-01-09 housing_levy']);
    const levy = taxCalendar('2026-12-10', true).find((d) => d.kind === 'housing_levy')!;
    expect(levy).toEqual({ date: '2026-12-11', days: 1, title: 'Housing levy (ninth working day)', kind: 'housing_levy' });
  });
});

describe('Company look: the dots’ size and spacing', () => {
  const look = () => `${base}/settings/look`;

  it('starts at today’s look, for everyone', async () => {
    for (const who of [o, hr, viewer]) expect((await who.c.get(look())).body).toMatchObject({ pattern: 'dots', patternDotSize: 'medium', patternSpacing: 'normal' });
  });

  it('the owner sets them, and a change of one leaves the other', async () => {
    expect((await o.c.put(look(), { patternDotSize: 'large', patternSpacing: 'airy' })).body).toMatchObject({ patternDotSize: 'large', patternSpacing: 'airy', patternTone: 'axyon' });
    expect((await o.c.put(look(), { patternDotSize: 'small' })).body).toMatchObject({ patternDotSize: 'small', patternSpacing: 'airy' });
    expect((await o.c.put(look(), { patternSpacing: 'tight', primaryColor: '#26399B' })).body).toMatchObject({ patternDotSize: 'small', patternSpacing: 'tight', primaryColor: '#26399B' });
    expect((await hr.c.get(look())).body).toMatchObject({ patternDotSize: 'small', patternSpacing: 'tight' });
    const log = await pg.query<{ detail: { dots: unknown } }>(`select detail from audit_log where company_id = $1 and action = 'company.look_updated' order by id desc limit 1`, [o.companyId]);
    expect(log.rows[0]!.detail.dots).toEqual({ tone: 'axyon', size: 'small', spacing: 'tight' });
    // The other company keeps its own.
    expect((await other.c.get(`/v1/companies/${other.companyId}/settings/look`)).body).toMatchObject({ patternDotSize: 'medium', patternSpacing: 'normal' });
  });

  it('refuses a size or spacing that is not one of the three', async () => {
    expect((await o.c.put(look(), { patternDotSize: 'huge' })).body.error.code).toBe('INVALID_DOT_SIZE');
    expect((await o.c.put(look(), { patternDotSize: 2 })).status).toBe(400);
    expect((await o.c.put(look(), { patternSpacing: 'wide' })).body.error.code).toBe('INVALID_DOT_SPACING');
    expect((await o.c.put(look(), { patternSpacing: '11px; background: url(x)' })).status).toBe(400);
    expect((await o.c.get(look())).body).toMatchObject({ patternDotSize: 'small', patternSpacing: 'tight' });
  });

  it('only the owner or the brand manager changes them', async () => {
    for (const who of [hr, partner, viewer]) expect((await who.c.put(look(), { patternDotSize: 'large' })).status).toBe(403);
    expect((await other.c.put(look(), { patternDotSize: 'large' })).status).toBe(404);
    // The brand manager the owner appoints can.
    expect((await o.c.put(`${base}/settings/brand`, { brandManagerId: hr.id })).status).toBe(200);
    expect((await hr.c.put(look(), { patternDotSize: 'medium', patternSpacing: 'normal' })).body).toMatchObject({ patternDotSize: 'medium', patternSpacing: 'normal' });
    expect((await o.c.put(`${base}/settings/brand`, { brandManagerId: null })).status).toBe(200);
    expect((await hr.c.put(look(), { patternDotSize: 'large' })).status).toBe(403);
  });

  it('the database holds both: the three values, and the brand’s keepers', async () => {
    await expect(asApp(o.companyId, o.userId, (q) => q(`update company_branding set pattern_dot_size = 'huge'`))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, o.userId, (q) => q(`update company_branding set pattern_spacing = '11px'`))).rejects.toThrow(/check/);
    await expect(asApp(o.companyId, viewer.id, (q) => q(`update company_branding set pattern_dot_size = 'large'`))).rejects.toThrow(/owner or the brand manager/);
    expect((await asApp(other.companyId, other.userId, (q) => q(`update company_branding set pattern_dot_size = 'large' where company_id = $1 returning company_id`, [o.companyId]))).rows).toHaveLength(0);
    expect((await asApp(o.companyId, o.userId, (q) => q(`update company_branding set pattern_dot_size = 'large' returning pattern_dot_size`))).rows).toEqual([{ pattern_dot_size: 'large' }]);
  });
});

describe('0025 over a database that already has people and pay, applied by an ordinary owner', () => {
  const quiet = () => undefined;
  const asClient = (db: PGlite): MigrationClient => ({ query: (t, p) => db.query(t, p) as never, exec: (s) => db.exec(s) });
  const id = (block: number, n: number) => `00000000-0000-4000-8000-${String(block).padStart(4, '0')}${String(n).padStart(8, '0')}`;

  it('keeps what was there, turns "no personal relief" into a second job, and adds the scheme’s account', async () => {
    const old = new PGlite();
    try {
      await old.exec(`
        create role axyon_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
        create role axyon_app nologin; create role axyon_auth nologin; create role axyon_provisioner nologin; create role axyon_public nologin; create role axyon_worker nologin;
        alter schema public owner to axyon_owner;
      `);
      const as = async <T>(role: string, fn: () => Promise<T>) => {
        await old.exec(`set role ${role}`);
        try {
          return await fn();
        } finally {
          await old.exec('reset role');
        }
      };
      const files = loadMigrations();
      const before = files.filter((f) => f.name < '0025');
      expect(files.find((f) => f.name >= '0025')!.name).toBe('0025_payroll_rules.sql');
      await as('axyon_owner', () => applyMigrations(asClient(old), { files: before, log: quiet }));

      // Two companies as the API left them before 0025 (written as the superuser).
      for (const n of [1, 2]) {
        await old.exec(`
          insert into workspaces (id, name) values ('${id(1, n)}', 'Workspace ${n}');
          insert into subscriptions (id, workspace_id, plan, status, billing_email) values ('${id(2, n)}', '${id(1, n)}', 'business', 'active', 'owner${n}@example.org');
          insert into users (id, email, display_name) values ('${id(3, n)}', 'owner${n}@example.org', 'Owner ${n}');
          insert into companies (id, workspace_id, subscription_id, legal_name, owner_user_id) values ('${id(4, n)}', '${id(1, n)}', '${id(2, n)}', 'Company ${n} Ltd', '${id(3, n)}');
          insert into accounts (company_id, code, name, type, statement_line) values ('${id(4, n)}', '2125', 'NSSF payable', 'liability', 'Other payables');
          insert into company_branding (company_id, pattern, updated_by) values ('${id(4, n)}', 'dots', '${id(3, n)}');
          insert into employees (id, company_id, employee_number, full_name, start_date, created_by) values
            ('${id(5, n * 10 + 1)}', '${id(4, n)}', 'EMP-0001', 'Main Job ${n}', '2024-01-01', '${id(3, n)}'),
            ('${id(5, n * 10 + 2)}', '${id(4, n)}', 'EMP-0002', 'Second Job ${n}', '2024-01-01', '${id(3, n)}');
          insert into employee_pay (employee_id, company_id, basic_salary_minor, personal_relief, updated_by) values
            ('${id(5, n * 10 + 1)}', '${id(4, n)}', 5000000, true, '${id(3, n)}'),
            ('${id(5, n * 10 + 2)}', '${id(4, n)}', 3000000, false, '${id(3, n)}');
        `);
      }

      const result = await as('axyon_owner', () => applyMigrations(asClient(old), { files, log: quiet }));
      expect(result.applied[0]).toBe('0025_payroll_rules.sql');

      const paid = await old.query(`select e.full_name, p.resident, p.employment_type, p.personal_relief, p.disability_cert_number, p.post_retirement_medical_minor::int as prmf, p.mortgage_interest_minor::int as mortgage
                                      from employee_pay p join employees e on e.id = p.employee_id order by e.full_name`);
      expect(paid.rows).toEqual([1, 2].flatMap((n) => [
        { full_name: `Main Job ${n}`, resident: true, employment_type: 'primary', personal_relief: true, disability_cert_number: null, prmf: 0, mortgage: 0 },
      ]).concat([1, 2].map((n) => (
        { full_name: `Second Job ${n}`, resident: true, employment_type: 'secondary', personal_relief: false, disability_cert_number: null, prmf: 0, mortgage: 0 }
      ))));
      // Every company has the scheme's account, once; the look is as it was.
      expect((await old.query(`select company_id, name, type from accounts where code = '2127' order by company_id`)).rows).toEqual([1, 2].map((n) => (
        { company_id: id(4, n), name: 'Pension scheme payable (NSSF Tier II contracted out)', type: 'liability' })));
      expect((await old.query(`select distinct pattern_dot_size, pattern_spacing from company_branding`)).rows).toEqual([{ pattern_dot_size: 'medium', pattern_spacing: 'normal' }]);
      expect((await old.query(`select count(*)::int as n from payroll_settings`)).rows).toEqual([{ n: 0 }]);
      // Both tables are held to their policies again, for their owner too.
      const forced = await old.query<{ relname: string; f: boolean; e: boolean }>(
        `select relname, relforcerowsecurity as f, relrowsecurity as e from pg_class where relname in ('employee_pay', 'payroll_settings', 'accounts', 'companies') order by 1`);
      expect(forced.rows.every((r) => r.f && r.e)).toBe(true);
      expect(forced.rows).toHaveLength(4);
      // The app's role may write the new columns, and a draft run's rule pack; it may not delete the settings.
      const rights = await old.query<{ ok: boolean }>(`select has_column_privilege('axyon_app', 'employee_pay', 'employment_type', 'update') and has_column_privilege('axyon_app', 'employee_pay', 'disability_cert_expires', 'update')
        and has_column_privilege('axyon_app', 'pay_runs', 'rule_pack', 'update') and not has_table_privilege('axyon_app', 'payroll_settings', 'delete')
        and not has_table_privilege('axyon_public', 'payroll_settings', 'select') and not has_table_privilege('axyon_auth', 'payroll_settings', 'select') as ok`);
      expect(rights.rows[0]!.ok).toBe(true);
    } finally {
      await old.close();
    }
  }, 120_000);
});
