import { applyRate, creditedVat, rulesFor, vatRate, type VatCode } from '@axyon/ledger';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { JobSpec, RunBudget } from '../worker.js';
import { ApiError, badRequest, conflict, forbidden, notFound, tooMany, unprocessable } from '../errors.js';
import { lockCompany } from './books.js';
import { ruleDate } from './documents.js';
import {
  BUILT_IN_CODES, CODE_CLASSES, DEFAULT_URLS, DEFAULT_VERIFY_URLS, OscuError, PATHS, controlData, isBaseUrl, isVerifyTemplate, itemFingerprint,
  itemRequest, kraTime, modesApart, oscuCall, oscuOk, resultError, saleRequest, verifyUrl,
  type Credentials, type EtimsMode, type ItemRegistration, type SaleInput, type SaleLine, type TaxType,
} from './etims-oscu.js';
import { assertCan, type Actor } from './permissions.js';
import { assertDate, isUuid, kenyaDate, KRA_PIN } from './validate.js';

// eTIMS through KRA's Online Sales Control Unit (OSCU). Each company connects its own device:
//   * Settings › eTIMS is the company owner's alone. The communication key KRA returns is sealed
//     before it is stored and is never sent to a browser. Every call to KRA is in the audit log,
//     without the key.
//   * Issuing an invoice or credit note while eTIMS is on queues one submission in the same
//     transaction as the document (the outbox, etims_submissions). The sender claims a row, calls
//     KRA outside any transaction, then records the answer: one sale, one submission, safe to retry.
//   * A failure stays queued with the reason in plain words. Trouble on KRA's side is tried again
//     on its own; anything a person must fix waits for them.
//   * While eTIMS is off, the manual path stays: the number from KRA's portal is recorded on the document.
// Nothing here is called from tests or sessions against KRA's real addresses (deps.etimsFetch).

/** A unit of work in one company: the request's own (app.ts inCompany), or the worker's. */
export type Run = <T>(fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

const TAX_TYPES: readonly TaxType[] = ['A', 'B', 'C', 'D', 'E'];
const CREDIT_REASONS = ['01', '02', '03', '04', '05', '06'];
const SERIAL = /^[A-Za-z0-9._/-]{1,100}$/;
const KEY = /^[!-~]{8,255}$/;
const DEVICE_REF = /^[A-Za-z0-9-]{1,40}$/;
const ETIMS_NUMBER = /^[A-Z0-9][A-Z0-9/._-]{3,79}$/;
/** Everything KRA has, asked for from the start (the specification's own sample dates). */
const ALL_SINCE = '20180101000000';
/** How long a claimed submission is left alone before another sender may take it. */
const CLAIM_MS = 120_000;
/** Minutes to wait before trying again after trouble on KRA's side, by attempt. */
const BACKOFF_MIN = [1, 5, 15, 60, 360, 1440];
const SEND_LIMIT = 25;
/** A submission whose last try got no answer from KRA at all (the codes oscuCall gives when there was no reply to read). */
const UNANSWERED = `(s.last_error_code in ('TIMEOUT', 'UNREACHABLE', 'UNREADABLE') or s.last_error_code ~ '^HTTP_(5[0-9][0-9]|429|408)$')`;
const unanswered = (code: string) => ['TIMEOUT', 'UNREACHABLE', 'UNREADABLE'].includes(code) || /^HTTP_(5[0-9][0-9]|429|408)$/.test(code);
/** How long one run of the sender goes on starting new submissions, across all companies (worker.ts, the run's time budget). */
const SEND_BUDGET_SECONDS = 40;

const sealContext = (companyId: string, mode: EtimsMode) => `etims:${companyId}:${mode}:cmc_key`;
const isMode = (v: unknown): v is EtimsMode => v === 'sandbox' || v === 'production';
const assertMode = (v: unknown): EtimsMode => {
  if (!isMode(v)) throw badRequest('INVALID_MODE', 'Choose Sandbox or Production');
  return v;
};
const MODE_NAME: Record<EtimsMode, string> = { sandbox: 'Sandbox', production: 'Production' };

const SAME_HOST = 'The sandbox and production addresses must be on different KRA hosts: sandbox never on KRA’s live address, and production never on its test one.';

function assertOwner(actor: Actor): void {
  if (!actor.isOwner) throw forbidden('Only the company owner can connect eTIMS');
}

/** An OSCU failure as the API answers it: 502 when it is worth trying again, 422 when something must change. */
function oscuApiError(err: unknown): ApiError {
  if (err instanceof OscuError) return new ApiError(err.transient ? 502 : 422, `ETIMS_${err.code}`, err.message);
  throw err;
}

async function auditRow(sql: Sql, userId: string | null, action: string, targetType: string, targetId: string, detail: Record<string, unknown>) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values (app_company_id(), $1::uuid, $2, $3, $4, $5::jsonb)`,
    [userId, action, targetType, targetId, JSON.stringify(detail)],
  );
}

// ------------------------------------------------------------------ settings

interface SettingsRow {
  mode: 'off' | EtimsMode;
  kra_pin: string | null;
  branch_id: string;
  device_serial: string | null;
  sandbox_url: string;
  production_url: string;
  sandbox_verify_url: string;
  production_verify_url: string;
  default_item_class: string | null;
  default_pkg_unit: string;
  default_qty_unit: string;
}

interface DeviceRow {
  mode: EtimsMode;
  kra_pin: string;
  branch_id: string;
  device_serial: string;
  cmc_key_sealed: string | null;
  key_source: string | null;
  sdc_id: string | null;
  mrc_no: string | null;
  device_id: string | null;
  taxpayer_name: string | null;
  branch_name: string | null;
  initialised_at: string | null;
}

const NO_SETTINGS: SettingsRow = {
  mode: 'off', kra_pin: null, branch_id: '00', device_serial: null, sandbox_url: DEFAULT_URLS.sandbox, production_url: DEFAULT_URLS.production,
  sandbox_verify_url: DEFAULT_VERIFY_URLS.sandbox, production_verify_url: DEFAULT_VERIFY_URLS.production,
  default_item_class: null, default_pkg_unit: 'NT', default_qty_unit: 'U',
};

async function settingsRow(sql: Sql): Promise<SettingsRow | null> {
  const { rows } = await sql.query<SettingsRow>(
    `select mode, kra_pin, branch_id, device_serial, sandbox_url, production_url, sandbox_verify_url, production_verify_url,
            default_item_class, default_pkg_unit, default_qty_unit
       from etims_settings where company_id = app_company_id()`,
  );
  return rows[0] ?? null;
}

async function deviceRows(sql: Sql): Promise<DeviceRow[]> {
  const { rows } = await sql.query<DeviceRow>(
    `select mode, kra_pin, branch_id, device_serial, cmc_key_sealed, key_source, sdc_id, mrc_no, device_id, taxpayer_name, branch_name,
            to_json(initialised_at)#>>'{}' as initialised_at
       from etims_devices where company_id = app_company_id()`,
  );
  return rows;
}

/** The device fits the settings: same PIN, branch and serial number, with a key and a control unit id. */
const deviceReady = (s: SettingsRow, d: DeviceRow | undefined): d is DeviceRow =>
  !!d && !!d.cmc_key_sealed && !!d.sdc_id && d.kra_pin === s.kra_pin && d.branch_id === s.branch_id && d.device_serial === s.device_serial;

/** eTIMS for this company: 'off' unless the owner turned it on. */
export async function etimsMode(sql: Sql): Promise<'off' | EtimsMode> {
  const { rows } = await sql.query<{ mode: 'off' | EtimsMode }>(`select mode from etims_settings where company_id = app_company_id()`);
  return rows[0]?.mode ?? 'off';
}

export async function getEtimsSettings(sql: Sql, actor: Actor) {
  assertOwner(actor);
  const s = (await settingsRow(sql)) ?? NO_SETTINGS;
  const devices = await deviceRows(sql);
  const { rows: company } = await sql.query<{ kra_pin: string | null; vat_registered: boolean }>(`select kra_pin, vat_registered from companies`);
  const { rows: fetched } = await sql.query<{ list: string; mode: string; fetched_at: string; rows_kept: number }>(
    `select list, mode, to_json(fetched_at)#>>'{}' as fetched_at, rows_kept from etims_code_fetches where company_id = app_company_id()`,
  );
  const { rows: queue } = await sql.query<{ waiting: number; failed: number; sent: number }>(
    `select count(*) filter (where status = 'queued' and last_error is null)::int as waiting,
            count(*) filter (where status = 'queued' and last_error is not null)::int as failed,
            count(*) filter (where status = 'sent')::int as sent
       from etims_submissions where company_id = app_company_id()`,
  );
  const device = (mode: EtimsMode) => {
    const d = devices.find((x) => x.mode === mode);
    return {
      // Never the key, sealed or not: only whether there is one, and where it came from.
      hasKey: !!d?.cmc_key_sealed,
      keySource: d?.key_source ?? null,
      ready: deviceReady(s, d),
      // The details changed since the device was set up: it has to be initialised again.
      stale: !!d && !(d.kra_pin === s.kra_pin && d.branch_id === s.branch_id && d.device_serial === s.device_serial),
      sdcId: d?.sdc_id ?? null,
      mrcNo: d?.mrc_no ?? null,
      taxpayerName: d?.taxpayer_name ?? null,
      branchName: d?.branch_name ?? null,
      initialisedAt: d?.initialised_at ?? null,
    };
  };
  return {
    mode: s.mode,
    kraPin: s.kra_pin,
    /** The PIN on Company details, offered until one is saved here. */
    companyPin: company[0]?.kra_pin ?? null,
    vatRegistered: !!company[0]?.vat_registered,
    branchId: s.branch_id,
    deviceSerial: s.device_serial,
    urls: { sandbox: s.sandbox_url, production: s.production_url },
    verifyUrls: { sandbox: s.sandbox_verify_url, production: s.production_verify_url },
    defaults: { urls: DEFAULT_URLS, verifyUrls: DEFAULT_VERIFY_URLS },
    defaultItem: { itemClass: s.default_item_class, pkgUnit: s.default_pkg_unit, qtyUnit: s.default_qty_unit },
    devices: { sandbox: device('sandbox'), production: device('production') },
    codes: Object.fromEntries(fetched.map((f) => [f.list === 'codes' ? 'codes' : 'itemClasses', { fetchedAt: f.fetched_at, mode: f.mode, count: f.rows_kept }])) as
      Partial<Record<'codes' | 'itemClasses', { fetchedAt: string; mode: string; count: number }>>,
    queue: queue[0] ?? { waiting: 0, failed: 0, sent: 0 },
  };
}

async function ensureSettings(sql: Sql, actor: Actor) {
  await sql.query(`insert into etims_settings (company_id, updated_by) values ($1::uuid, $2::uuid) on conflict (company_id) do nothing`, [actor.companyId, actor.userId]);
}

export interface EtimsSettingsInput {
  mode?: unknown;
  kraPin?: unknown;
  branchId?: unknown;
  deviceSerial?: unknown;
  urls?: { sandbox?: unknown; production?: unknown };
  verifyUrls?: { sandbox?: unknown; production?: unknown };
  defaultItem?: { itemClass?: unknown; pkgUnit?: unknown; qtyUnit?: unknown };
}

export async function updateEtimsSettings(sql: Sql, actor: Actor, input: EtimsSettingsInput) {
  assertOwner(actor);
  if (!input || typeof input !== 'object') throw badRequest('INVALID_SETTINGS', 'Send the settings as JSON');
  await lockCompany(sql, actor.companyId);
  const cur = (await settingsRow(sql)) ?? NO_SETTINGS;
  const text = (v: unknown) => (v === null ? null : typeof v === 'string' ? v.trim() || null : undefined);

  let kraPin = cur.kra_pin;
  if (input.kraPin !== undefined) {
    const v = text(input.kraPin)?.toUpperCase() ?? null;
    if (text(input.kraPin) === undefined || (v && !KRA_PIN.test(v))) throw badRequest('INVALID_PIN', 'A KRA PIN is a letter (A or P), nine digits and a letter, like P051234567X');
    kraPin = v;
  }
  let branchId = cur.branch_id;
  if (input.branchId !== undefined) {
    const v = text(input.branchId);
    if (!v || !/^[0-9]{2}$/.test(v)) throw badRequest('INVALID_BRANCH', 'The branch ID is two digits: 00 for the head office');
    branchId = v;
  }
  let deviceSerial = cur.device_serial;
  if (input.deviceSerial !== undefined) {
    const v = text(input.deviceSerial);
    if (v === undefined || (v && !SERIAL.test(v))) throw badRequest('INVALID_SERIAL', 'The device serial number is up to 100 letters and digits (. _ / - are fine)');
    deviceSerial = v;
  }
  const url = (v: unknown, fallback: string, standard: string, label: string) => {
    if (v === undefined) return fallback;
    const t = text(v);
    if (t === null) return standard;
    if (!t || !isBaseUrl(t)) throw badRequest('INVALID_URL', `${label} must be an https address on kra.go.ke ending in a slash, like ${standard}`);
    return t;
  };
  const verify = (v: unknown, fallback: string, standard: string, label: string) => {
    if (v === undefined) return fallback;
    const t = text(v);
    if (t === null) return standard;
    if (!t || !isVerifyTemplate(t)) throw badRequest('INVALID_URL', `${label} must be an https address on kra.go.ke with {signature} in it`);
    return t;
  };
  const sandboxUrl = url(input.urls?.sandbox, cur.sandbox_url, DEFAULT_URLS.sandbox, 'The sandbox address');
  const productionUrl = url(input.urls?.production, cur.production_url, DEFAULT_URLS.production, 'The production address');
  if (!modesApart(sandboxUrl, productionUrl)) throw badRequest('INVALID_URL', SAME_HOST);
  const sandboxVerify = verify(input.verifyUrls?.sandbox, cur.sandbox_verify_url, DEFAULT_VERIFY_URLS.sandbox, 'The sandbox receipt address');
  const productionVerify = verify(input.verifyUrls?.production, cur.production_verify_url, DEFAULT_VERIFY_URLS.production, 'The production receipt address');

  let itemClass = cur.default_item_class;
  let pkgUnit = cur.default_pkg_unit;
  let qtyUnit = cur.default_qty_unit;
  if (input.defaultItem !== undefined) {
    const d = input.defaultItem ?? {};
    if (d.itemClass !== undefined) {
      const v = text(d.itemClass);
      if (v === undefined || (v && !/^[0-9]{2,10}$/.test(v))) throw badRequest('INVALID_ITEM_CLASS', 'KRA’s item classification code is 2 to 10 digits');
      itemClass = v;
    }
    if (d.pkgUnit !== undefined) pkgUnit = await assertUnit(sql, CODE_CLASSES.pkgUnit, d.pkgUnit, 'packaging unit');
    if (d.qtyUnit !== undefined) qtyUnit = await assertUnit(sql, CODE_CLASSES.qtyUnit, d.qtyUnit, 'quantity unit');
    if (itemClass) await assertItemClass(sql, itemClass);
  }

  let mode = cur.mode;
  if (input.mode !== undefined) {
    if (input.mode !== 'off' && !isMode(input.mode)) throw badRequest('INVALID_MODE', 'Choose Off, Sandbox or Production');
    mode = input.mode;
  }
  if (mode !== 'off') {
    if (!kraPin || !deviceSerial) throw badRequest('DETAILS_REQUIRED', 'Add the KRA PIN and the device serial number before turning eTIMS on');
    const next = { ...cur, kra_pin: kraPin, branch_id: branchId, device_serial: deviceSerial };
    const device = (await deviceRows(sql)).find((d) => d.mode === mode);
    if (!deviceReady(next, device)) {
      throw badRequest('NOT_INITIALISED', mode === cur.mode
        ? `Turn eTIMS off before changing the PIN, branch or device: ${MODE_NAME[mode]} was set up with the ones saved now.`
        : `Initialise the device for ${MODE_NAME[mode]}, or enter its communication key, before turning eTIMS on.`);
    }
  }

  await ensureSettings(sql, actor);
  await sql.query(
    `update etims_settings set mode = $2, kra_pin = $3, branch_id = $4, device_serial = $5, sandbox_url = $6, production_url = $7,
            sandbox_verify_url = $8, production_verify_url = $9, default_item_class = $10, default_pkg_unit = $11, default_qty_unit = $12,
            updated_by = $13::uuid, updated_at = now()
      where company_id = $1::uuid`,
    [actor.companyId, mode, kraPin, branchId, deviceSerial, sandboxUrl, productionUrl, sandboxVerify, productionVerify, itemClass, pkgUnit, qtyUnit, actor.userId],
  );
  const next: Record<string, unknown> = { mode, kra_pin: kraPin, branch_id: branchId, device_serial: deviceSerial, sandbox_url: sandboxUrl, production_url: productionUrl,
    sandbox_verify_url: sandboxVerify, production_verify_url: productionVerify, default_item_class: itemClass, default_pkg_unit: pkgUnit, default_qty_unit: qtyUnit };
  const changed = Object.keys(next).filter((k) => next[k] !== (cur as unknown as Record<string, unknown>)[k]);
  await auditRow(sql, actor.userId, 'etims.settings_updated', 'etims_settings', actor.companyId, { changed, mode, ...(mode !== cur.mode ? { modeWas: cur.mode } : {}) });
  return getEtimsSettings(sql, actor);
}

/** The settings a call to KRA needs: saved PIN and serial number, and the address for the mode. */
async function callSettings(sql: Sql, mode: EtimsMode) {
  const s = await settingsRow(sql);
  if (!s?.kra_pin || !s.device_serial) throw badRequest('DETAILS_REQUIRED', 'Save the KRA PIN and the device serial number first');
  if (!modesApart(s.sandbox_url, s.production_url)) throw badRequest('INVALID_URL', SAME_HOST);
  return { s, baseUrl: mode === 'sandbox' ? s.sandbox_url : s.production_url, pin: s.kra_pin, branch: s.branch_id, serial: s.device_serial };
}

async function storeDevice(sql: Sql, deps: Deps, actor: Actor, mode: EtimsMode, s: { pin: string; branch: string; serial: string }, d: {
  key: string; source: 'initialised' | 'entered'; sdcId: string | null; mrcNo: string | null; deviceId: string | null; taxpayerName: string | null; branchName: string | null;
}) {
  await sql.query(
    `insert into etims_devices (company_id, mode, kra_pin, branch_id, device_serial, cmc_key_sealed, key_source, sdc_id, mrc_no, device_id, taxpayer_name, branch_name,
                                initialised_at, initialised_by)
     values ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::uuid)
     on conflict (company_id, mode) do update set kra_pin = excluded.kra_pin, branch_id = excluded.branch_id, device_serial = excluded.device_serial,
            cmc_key_sealed = excluded.cmc_key_sealed, key_source = excluded.key_source, sdc_id = excluded.sdc_id, mrc_no = excluded.mrc_no,
            device_id = excluded.device_id, taxpayer_name = excluded.taxpayer_name, branch_name = excluded.branch_name,
            initialised_at = excluded.initialised_at, initialised_by = excluded.initialised_by, updated_at = now()`,
    [actor.companyId, mode, s.pin, s.branch, s.serial, deps.box.seal(d.key, sealContext(actor.companyId, mode)), d.source, d.sdcId, d.mrcNo, d.deviceId,
      d.taxpayerName, d.branchName, deps.now().toISOString(), actor.userId],
  );
}

const ref = (v: unknown) => (typeof v === 'string' && DEVICE_REF.test(v.trim()) ? v.trim() : null);
const label = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 100) : null);

/**
 * "Initialise device": ask KRA for the device's communication key (selectInitOsdcInfo). KRA gives it
 * once; after that it answers "already initialised", and the key from that first time is entered by hand.
 */
export async function initialiseEtimsDevice(run: Run, deps: Deps, input: { mode?: unknown }) {
  const { mode, cs } = await run(async (sql, actor) => {
    assertOwner(actor);
    const m = assertMode(input?.mode);
    return { mode: m, cs: await callSettings(sql, m) };
  });
  let reply;
  try {
    reply = await oscuCall(deps, cs.baseUrl, PATHS.init, { pin: cs.pin, branch: cs.branch }, { dvcSrlNo: cs.serial });
    if (reply.resultCd !== '000') throw resultError(reply);
  } catch (err) {
    if (!(err instanceof OscuError)) throw err;
    await run((sql, actor) => auditRow(sql, actor.userId, 'etims.initialise_failed', 'etims_device', mode, { mode, code: err.code }));
    throw oscuApiError(err);
  }
  const info = (reply.data?.info ?? {}) as Record<string, unknown>;
  const key = typeof info.cmcKey === 'string' ? info.cmcKey.trim() : '';
  // KRA's own sample spells it both ways (sdicId in the table, sdcId in the JSON).
  const sdcId = ref(info.sdcId) ?? ref(info.sdicId);
  if (!KEY.test(key) || !sdcId) {
    await run((sql, actor) => auditRow(sql, actor.userId, 'etims.initialise_failed', 'etims_device', mode, { mode, code: 'NO_KEY' }));
    throw new ApiError(502, 'ETIMS_NO_KEY', 'KRA answered, but without a communication key or control unit ID. Nothing was saved. Try again, or ask KRA.');
  }
  return run(async (sql, actor) => {
    assertOwner(actor);
    await lockCompany(sql, actor.companyId);
    // The details may have changed while KRA was answering: the key belongs to the ones sent.
    await storeDevice(sql, deps, actor, mode, cs, { key, source: 'initialised', sdcId, mrcNo: ref(info.mrcNo), deviceId: ref(info.dvcId), taxpayerName: label(info.taxprNm), branchName: label(info.bhfNm) });
    await auditRow(sql, actor.userId, 'etims.device_initialised', 'etims_device', mode, { mode, sdcId, branch: cs.branch });
    return getEtimsSettings(sql, actor);
  });
}

/** The key from an earlier initialisation, typed in by the owner, with the control unit's ID as KRA gave it. */
export async function setEtimsKey(sql: Sql, deps: Deps, actor: Actor, input: { mode?: unknown; key?: unknown; sdcId?: unknown; mrcNo?: unknown }) {
  assertOwner(actor);
  const mode = assertMode(input?.mode);
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  if (!KEY.test(key)) throw badRequest('INVALID_KEY', 'The communication key is 8 to 255 characters with no spaces');
  const sdcId = ref(input.sdcId);
  if (!sdcId) throw badRequest('INVALID_SDC_ID', 'Enter the control unit (SCU) ID KRA gave with the key: letters, digits and dashes');
  const mrcNo = input.mrcNo === undefined || input.mrcNo === null || input.mrcNo === '' ? null : ref(input.mrcNo);
  if (input.mrcNo && !mrcNo) throw badRequest('INVALID_MRC', 'The MRC number is letters, digits and dashes');
  await lockCompany(sql, actor.companyId);
  const cs = await callSettings(sql, mode);
  await storeDevice(sql, deps, actor, mode, cs, { key, source: 'entered', sdcId, mrcNo, deviceId: null, taxpayerName: null, branchName: null });
  await auditRow(sql, actor.userId, 'etims.key_entered', 'etims_device', mode, { mode, sdcId });
  return getEtimsSettings(sql, actor);
}

/** What a call to KRA needs for a mode whose device is set up; the key is opened only here. */
async function credentials(sql: Sql, deps: Deps, companyId: string, mode: EtimsMode) {
  const s = await settingsRow(sql);
  const d = (await deviceRows(sql)).find((x) => x.mode === mode);
  if (!s || !deviceReady(s, d)) return null;
  // The table holds the two modes apart; checked again here, before the key is opened for a call.
  if (!modesApart(s.sandbox_url, s.production_url)) throw new OscuError('BAD_URL', SAME_HOST, false);
  const creds: Credentials = { pin: d.kra_pin, branch: d.branch_id, cmcKey: deps.box.open(d.cmc_key_sealed!, sealContext(companyId, mode)) };
  return { s, d, creds, baseUrl: mode === 'sandbox' ? s.sandbox_url : s.production_url, verifyTemplate: mode === 'sandbox' ? s.sandbox_verify_url : s.production_verify_url };
}

/** "Test connection": a small lookup with the saved key. Says what KRA answered, in plain words. */
export async function testEtimsConnection(run: Run, deps: Deps, input: { mode?: unknown }) {
  const { mode, c } = await run(async (sql, actor) => {
    assertOwner(actor);
    const m = assertMode(input?.mode);
    return { mode: m, c: await credentials(sql, deps, actor.companyId, m) };
  });
  if (!c) throw badRequest('NOT_INITIALISED', `Initialise the device for ${MODE_NAME[mode]}, or enter its communication key, first.`);
  let outcome: { ok: boolean; code: string; message: string };
  try {
    // Codes changed since this moment: none, so the answer is small either way.
    await oscuOk(deps, c.baseUrl, PATHS.codes, c.creds, { lastReqDt: kraTime(deps.now()) }, { emptyOk: true });
    outcome = { ok: true, code: 'OK', message: `KRA answered. The ${MODE_NAME[mode]} connection works.` };
  } catch (err) {
    if (!(err instanceof OscuError)) throw err;
    outcome = { ok: false, code: err.code, message: err.message };
  }
  await run((sql, actor) => auditRow(sql, actor.userId, 'etims.connection_tested', 'etims_device', mode, { mode, ok: outcome.ok, code: outcome.code }));
  return { mode, ...outcome };
}

// ------------------------------------------------------------------ KRA's codes

interface CodeRow { code: string; name: string; extra: string | null }

async function codeList(sql: Sql, cls: string): Promise<{ rows: CodeRow[]; fromKra: boolean }> {
  const { rows } = await sql.query<CodeRow>(
    `select code, name, extra from etims_codes where company_id = app_company_id() and cls = $1 and in_use order by sort_order nulls last, code`,
    [cls],
  );
  if (rows.length) return { rows, fromKra: true };
  return { rows: (BUILT_IN_CODES[cls] ?? []).map((c) => ({ code: c.code, name: c.name, extra: c.extra ?? null })), fromKra: false };
}

async function assertUnit(sql: Sql, cls: string, value: unknown, what: string): Promise<string> {
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const list = await codeList(sql, cls);
  if (!/^[A-Z0-9]{1,5}$/.test(v) || !list.rows.some((c) => c.code === v)) throw badRequest('INVALID_UNIT', `Choose a ${what} from KRA’s list`);
  return v;
}

/** Once KRA's classification list is fetched, a code has to be on it; before that, any code of the right shape. */
async function assertItemClass(sql: Sql, code: string): Promise<void> {
  const { rows } = await sql.query<{ any: boolean; found: boolean }>(
    `select exists (select 1 from etims_item_classes where company_id = app_company_id()) as any,
            exists (select 1 from etims_item_classes where company_id = app_company_id() and code = $1 and in_use) as found`,
    [code],
  );
  if (rows[0]!.any && !rows[0]!.found) throw badRequest('INVALID_ITEM_CLASS', `${code} isn’t on KRA’s item classification list. Search the list and pick one.`);
}

/** The lists the item and credit note forms choose from: KRA's own once fetched, the specification's until then. */
export async function etimsCodes(sql: Sql, actor: Actor) {
  assertCan(actor, 'invoices', 'view');
  const taxTypes = await codeList(sql, CODE_CLASSES.taxType);
  const pkgUnits = await codeList(sql, CODE_CLASSES.pkgUnit);
  const qtyUnits = await codeList(sql, CODE_CLASSES.qtyUnit);
  const productTypes = await codeList(sql, CODE_CLASSES.productType);
  const creditReasons = await codeList(sql, CODE_CLASSES.creditReason);
  const { rows } = await sql.query<{ list: string; fetched_at: string; rows_kept: number }>(
    `select list, to_json(fetched_at)#>>'{}' as fetched_at, rows_kept from etims_code_fetches where company_id = app_company_id()`,
  );
  const strip = (l: { rows: CodeRow[] }) => l.rows.map((c) => ({ code: c.code, name: c.name }));
  return {
    mode: await etimsMode(sql),
    fromKra: taxTypes.fromKra || pkgUnits.fromKra,
    fetchedAt: rows.find((r) => r.list === 'codes')?.fetched_at ?? null,
    itemClasses: rows.find((r) => r.list === 'item_classes')?.rows_kept ?? 0,
    taxTypes: strip(taxTypes), pkgUnits: strip(pkgUnits), qtyUnits: strip(qtyUnits), productTypes: strip(productTypes), creditReasons: strip(creditReasons),
  };
}

/** KRA's item classifications, by code or by words in the name. At most 50. */
export async function searchItemClasses(sql: Sql, actor: Actor, q: unknown) {
  assertCan(actor, 'invoices', 'view');
  const term = typeof q === 'string' ? q.trim().toLowerCase().slice(0, 80) : '';
  if (term.length < 2) return [];
  const like = term.replace(/[%_\\]/g, (m) => `\\${m}`);
  const { rows } = await sql.query<{ code: string; name: string; level: number | null; tax_type: string | null }>(
    `select code, name, level, tax_type from etims_item_classes
      where company_id = app_company_id() and in_use and (code like $1 or lower(name) like $2)
      order by (code like $1) desc, code limit 50`,
    [`${like}%`, `%${like}%`],
  );
  return rows.map((r) => ({ code: r.code, name: r.name, level: r.level, taxType: r.tax_type }));
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** "Refresh": fetch KRA's code lists and item classifications again, and keep them for this company. */
export async function refreshEtimsCodes(run: Run, deps: Deps) {
  const { mode, c } = await run(async (sql, actor) => {
    if (!actor.isOwner) assertCan(actor, 'invoices', 'edit');
    const s = await settingsRow(sql);
    const devices = await deviceRows(sql);
    // The mode in use; while eTIMS is off, whichever device is set up (production first).
    const candidates: EtimsMode[] = s && s.mode !== 'off' ? [s.mode] : ['production', 'sandbox'];
    const m = candidates.find((x) => s && deviceReady(s, devices.find((d) => d.mode === x)));
    if (!m) throw badRequest('NOT_INITIALISED', 'KRA’s lists come through the eTIMS connection. Ask the owner to set it up in Settings › eTIMS first.');
    const { rows } = await sql.query<{ recent: boolean }>(
      `select exists (select 1 from etims_code_fetches where company_id = app_company_id() and fetched_at > $1::timestamptz - interval '60 seconds') as recent`,
      [deps.now().toISOString()],
    );
    if (rows[0]!.recent) throw tooMany('KRA’s lists were fetched a moment ago. Wait a minute before fetching them again.');
    return { mode: m, c: (await credentials(sql, deps, actor.companyId, m))! };
  });
  let codes: Record<string, unknown>[];
  let classes: Record<string, unknown>[];
  try {
    const a = await oscuOk(deps, c.baseUrl, PATHS.codes, c.creds, { lastReqDt: ALL_SINCE }, { emptyOk: true });
    const b = await oscuOk(deps, c.baseUrl, PATHS.itemClasses, c.creds, { lastReqDt: ALL_SINCE }, { emptyOk: true });
    const list = (v: unknown) => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as Record<string, unknown>[]) : []);
    codes = list(a.data?.clsList).flatMap((cls) => list(cls.dtlList).map((d) => ({
      cls: str(cls.cdCls, 5), cls_name: str(cls.cdClsNm, 100) || null, code: str(d.cd, 10), name: str(d.cdNm, 200) || str(d.cd, 10),
      description: str(d.cdDesc, 500) || null, sort_order: Number.isInteger(d.srtOrd) ? d.srtOrd : null, extra: str(d.userDfnCd1, 40) || null,
      in_use: cls.useYn !== 'N' && d.useYn !== 'N',
    }))).filter((r) => /^[0-9A-Z]{1,5}$/.test(r.cls as string) && (r.code as string).length > 0).slice(0, 20_000);
    classes = list(b.data?.itemClsList).map((i) => ({
      code: str(i.itemClsCd, 10), name: str(i.itemClsNm, 300) || str(i.itemClsCd, 10), level: Number.isInteger(i.itemClsLvl) ? i.itemClsLvl : null,
      tax_type: TAX_TYPES.includes(i.taxTyCd as TaxType) ? i.taxTyCd : null, in_use: i.useYn !== 'N',
    })).filter((r) => /^[0-9]{1,10}$/.test(r.code as string)).slice(0, 300_000);
  } catch (err) {
    if (!(err instanceof OscuError)) throw err;
    await run((sql, actor) => auditRow(sql, actor.userId, 'etims.codes_refresh_failed', 'etims_codes', mode, { mode, code: err.code }));
    throw oscuApiError(err);
  }
  // The same code listed twice counts once (the last wins), so the insert never trips on itself.
  const unique = <T>(rows: T[], key: (r: T) => string) => [...new Map(rows.map((r) => [key(r), r])).values()];
  codes = unique(codes, (r) => `${r.cls}|${r.code}`);
  classes = unique(classes, (r) => String(r.code));
  return run(async (sql, actor) => {
    if (!actor.isOwner) assertCan(actor, 'invoices', 'edit');
    await lockCompany(sql, actor.companyId);
    const at = deps.now().toISOString();
    // An empty answer changes nothing: a list already kept is never replaced by none.
    if (codes.length) {
      await sql.query(`delete from etims_codes where company_id = $1::uuid`, [actor.companyId]);
      await sql.query(
        `insert into etims_codes (company_id, cls, cls_name, code, name, description, sort_order, extra, in_use)
         select $2::uuid, x.cls, x.cls_name, x.code, x.name, x.description, x.sort_order, x.extra, x.in_use
           from jsonb_to_recordset($1::jsonb) as x(cls text, cls_name text, code text, name text, description text, sort_order int, extra text, in_use boolean)`,
        [JSON.stringify(codes), actor.companyId],
      );
    }
    if (classes.length) {
      await sql.query(`delete from etims_item_classes where company_id = $1::uuid`, [actor.companyId]);
      for (let i = 0; i < classes.length; i += 10_000) {
        await sql.query(
          `insert into etims_item_classes (company_id, code, name, level, tax_type, in_use)
           select $2::uuid, x.code, x.name, x.level, x.tax_type, x.in_use
             from jsonb_to_recordset($1::jsonb) as x(code text, name text, level int, tax_type text, in_use boolean)`,
          [JSON.stringify(classes.slice(i, i + 10_000)), actor.companyId],
        );
      }
    }
    for (const [list, n] of [['codes', codes.length], ['item_classes', classes.length]] as const) {
      if (!n) continue;
      await sql.query(
        `insert into etims_code_fetches (company_id, list, mode, fetched_at, fetched_by, rows_kept) values ($1::uuid, $2, $3, $4::timestamptz, $5::uuid, $6::int)
         on conflict (company_id, list) do update set mode = excluded.mode, fetched_at = excluded.fetched_at, fetched_by = excluded.fetched_by, rows_kept = excluded.rows_kept`,
        [actor.companyId, list, mode, at, actor.userId, n],
      );
    }
    await auditRow(sql, actor.userId, 'etims.codes_refreshed', 'etims_codes', mode, { mode, codes: codes.length, itemClasses: classes.length });
    return etimsCodes(sql, actor);
  });
}

// ------------------------------------------------------------------ items

/**
 * KRA's codes on something a company sells: the shape catalogue items carry today, and stock items
 * later (the same columns, the same checks, the same item codes).
 */
export interface KraItemCodes {
  /** KRA's item classification code (UNSPSC based). */
  itemClass: string;
  /** 1 raw material, 2 finished product, 3 service. */
  itemType: '1' | '2' | '3';
  pkgUnit: string;
  qtyUnit: string;
  taxType: TaxType;
  /** Country of origin, two letters. */
  origin: string;
}

/** The KRA tax type a VAT treatment means (OSCU 4.1), for a VAT-registered company; D (non-VAT) for one that isn't. */
export function taxTypeFor(vat: string, vatRegistered: boolean): TaxType {
  if (!vatRegistered) return 'D';
  return vat === 'standard' ? 'B' : vat === 'reduced' ? 'E' : vat === 'zero' ? 'C' : 'A';
}

/** Check KRA codes as typed, against KRA's lists where the company has them. */
export async function cleanKraItemCodes(sql: Sql, input: unknown, fallbackTaxType: TaxType): Promise<KraItemCodes> {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const itemClass = typeof i.itemClass === 'string' ? i.itemClass.trim() : '';
  if (!/^[0-9]{2,10}$/.test(itemClass)) throw badRequest('INVALID_ITEM_CLASS', 'KRA’s item classification code is 2 to 10 digits');
  await assertItemClass(sql, itemClass);
  const itemType = i.itemType === undefined ? '3' : i.itemType;
  if (itemType !== '1' && itemType !== '2' && itemType !== '3') throw badRequest('INVALID_ITEM_TYPE', 'Choose raw material, finished product or service');
  const taxType = i.taxType === undefined || i.taxType === null ? fallbackTaxType : i.taxType;
  if (!TAX_TYPES.includes(taxType as TaxType)) throw badRequest('INVALID_TAX_TYPE', 'Choose KRA’s tax type, A to E');
  const origin = i.origin === undefined || i.origin === null ? 'KE' : typeof i.origin === 'string' ? i.origin.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(origin)) throw badRequest('INVALID_ORIGIN', 'The country of origin is two letters, like KE');
  return {
    itemClass, itemType, taxType: taxType as TaxType, origin,
    pkgUnit: await assertUnit(sql, CODE_CLASSES.pkgUnit, i.pkgUnit ?? 'NT', 'packaging unit'),
    qtyUnit: await assertUnit(sql, CODE_CLASSES.qtyUnit, i.qtyUnit ?? 'U', 'quantity unit'),
  };
}

/** The start of an item code: origin, product type, packaging unit, quantity unit (OSCU 4.19). */
export const kraItemPrefix = (c: Pick<KraItemCodes, 'origin' | 'itemType' | 'pkgUnit' | 'qtyUnit'>) => `${c.origin}${c.itemType}${c.pkgUnit}${c.qtyUnit}`;

/** A new item code for the company: the prefix, then the next of its seven digits. Call with the company lock held. */
export async function nextKraItemCode(sql: Sql, companyId: string, codes: KraItemCodes): Promise<string> {
  const { rows } = await sql.query<{ last_no: number }>(
    `insert into etims_item_seq (company_id, last_no) values ($1::uuid, 1)
     on conflict (company_id) do update set last_no = etims_item_seq.last_no + 1 returning last_no`,
    [companyId],
  );
  return `${kraItemPrefix(codes)}${String(rows[0]!.last_no).padStart(7, '0')}`;
}

/** The item code of the catch-all item for lines not in the services list: one per tax type, from numbers kept aside. */
const defaultItemCode = (pkgUnit: string, qtyUnit: string, taxType: TaxType) => `KE3${pkgUnit}${qtyUnit}999990${TAX_TYPES.indexOf(taxType) + 1}`;

interface CatalogueEtimsRow {
  id: string; name: string; unit_price_minor: string; vat: string;
  etims_item_class: string | null; etims_item_type: string | null; etims_pkg_unit: string | null; etims_qty_unit: string | null;
  etims_tax_type: string | null; etims_origin: string | null; etims_item_code: string | null;
}
const CATALOGUE_ETIMS = `id, name, unit_price_minor::text as unit_price_minor, vat, etims_item_class, etims_item_type, etims_pkg_unit, etims_qty_unit,
  etims_tax_type, etims_origin, etims_item_code`;
/** The two halves of the one catalogue, each with its own keeper: services (`invoices:edit`) and goods (`inventory:edit`). */
export type CatalogueSide = 'service' | 'goods';

/** KRA codes as a catalogue item carries them, or null. */
export const catalogueKra = (r: Pick<CatalogueEtimsRow, 'etims_item_class' | 'etims_item_type' | 'etims_pkg_unit' | 'etims_qty_unit' | 'etims_tax_type' | 'etims_origin' | 'etims_item_code'>) =>
  r.etims_item_code
    ? { itemCode: r.etims_item_code, itemClass: r.etims_item_class!, itemType: r.etims_item_type as KraItemCodes['itemType'], pkgUnit: r.etims_pkg_unit!,
        qtyUnit: r.etims_qty_unit!, taxType: r.etims_tax_type as TaxType, origin: r.etims_origin! }
    : null;

/** Set, change or clear (`null`) the KRA codes on a service. Goods take theirs through the stock routes. */
export async function setCatalogueEtims(sql: Sql, actor: Actor, id: string, input: unknown) {
  assertCan(actor, 'invoices', 'edit');
  const body = (input && typeof input === 'object' ? input : {}) as { codes?: unknown };
  return writeItemKraCodes(sql, actor, id, body.codes, 'service');
}

/**
 * Write (or, with `null`, clear) the KRA codes on one catalogue item: the one place they are
 * checked and an item code is given. `side` is the half of the catalogue the caller's route keeps,
 * and decides both the permission and the items it reaches: `invoices:edit` and services only for
 * the services list above, `inventory:edit` and goods only for the stock routes (services/stock.ts).
 * An item of the other half answers as not found, so neither grant edits the other's items. Where
 * the caller doesn't say, a service is a service (KRA's type 3) and goods are a finished product (2).
 */
export async function writeItemKraCodes(sql: Sql, actor: Actor, id: string, input: unknown, side: CatalogueSide) {
  if (side === 'goods') assertCan(actor, 'inventory', 'edit');
  else assertCan(actor, 'invoices', 'edit');
  const what = side === 'goods' ? 'Item' : 'Service';
  const defaultItemType: KraItemCodes['itemType'] = side === 'goods' ? '2' : '3';
  if (!isUuid(id)) throw notFound(what);
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<CatalogueEtimsRow & { kind: string }>(`select ${CATALOGUE_ETIMS}, kind from catalogue_items where id = $1::uuid`, [id]);
  const item = rows[0];
  if (!item || (item.kind === 'service') !== (side === 'service')) throw notFound(what);
  if (input === null) {
    await sql.query(
      `update catalogue_items set etims_item_class = null, etims_item_type = null, etims_pkg_unit = null, etims_qty_unit = null, etims_tax_type = null,
              etims_origin = null, etims_item_code = null, updated_at = now() where id = $1::uuid`,
      [id],
    );
    await auditRow(sql, actor.userId, 'etims.item_codes_cleared', 'catalogue_item', id, { name: item.name, was: item.etims_item_code });
    return { id, kra: null };
  }
  const { rows: company } = await sql.query<{ vat_registered: boolean }>(`select vat_registered from companies`);
  const typed = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const codes = await cleanKraItemCodes(sql, { ...typed, itemType: typed.itemType ?? defaultItemType }, taxTypeFor(item.vat, !!company[0]?.vat_registered));
  // The item code holds the units: it is kept while they are the same, and a new one is given when they change.
  const itemCode = item.etims_item_code?.startsWith(kraItemPrefix(codes)) && item.etims_item_code.length === kraItemPrefix(codes).length + 7
    ? item.etims_item_code
    : await nextKraItemCode(sql, actor.companyId, codes);
  await sql.query(
    `update catalogue_items set etims_item_class = $2, etims_item_type = $3, etims_pkg_unit = $4, etims_qty_unit = $5, etims_tax_type = $6,
            etims_origin = $7, etims_item_code = $8, updated_at = now() where id = $1::uuid`,
    [id, codes.itemClass, codes.itemType, codes.pkgUnit, codes.qtyUnit, codes.taxType, codes.origin, itemCode],
  );
  await auditRow(sql, actor.userId, 'etims.item_codes_set', 'catalogue_item', id, { name: item.name, ...codes, itemCode });
  return { id, kra: { itemCode, ...codes } };
}

/** The price KRA is given as an item's default: with VAT, as its amounts are. */
function priceWithVat(unitPrice: number, vat: string, date: string): number {
  const pack = rulesFor(ruleDate(date));
  return unitPrice + applyRate(unitPrice, vatRate(pack, vat as VatCode));
}

const registrationOf = (r: CatalogueEtimsRow, today: string): ItemRegistration => ({
  itemCode: r.etims_item_code!, itemClass: r.etims_item_class!, itemType: r.etims_item_type!, name: r.name, origin: r.etims_origin!,
  pkgUnit: r.etims_pkg_unit!, qtyUnit: r.etims_qty_unit!, taxType: r.etims_tax_type as TaxType,
  price: r.etims_tax_type === 'B' || r.etims_tax_type === 'E' ? priceWithVat(Number(r.unit_price_minor), r.vat, today) : Number(r.unit_price_minor),
});

async function markRegistered(sql: Sql, mode: EtimsMode, items: ItemRegistration[], at: Date) {
  for (const i of items) {
    await sql.query(
      `insert into etims_registered_items (company_id, mode, item_code, fingerprint, registered_at) values (app_company_id(), $1, $2, $3, $4::timestamptz)
       on conflict (company_id, mode, item_code) do update set fingerprint = excluded.fingerprint, registered_at = excluded.registered_at`,
      [mode, i.itemCode, itemFingerprint(i), at.toISOString()],
    );
  }
}

/** "Register with KRA": send one service's details to KRA now (saveItem), to check its codes before the first sale. */
export async function registerCatalogueItem(run: Run, deps: Deps, id: string) {
  const { mode, c, item } = await run(async (sql, actor) => {
    assertCan(actor, 'invoices', 'edit');
    if (!isUuid(id)) throw notFound('Service');
    const m = await etimsMode(sql);
    if (m === 'off') throw conflict('ETIMS_OFF', 'eTIMS is off, so nothing is sent to KRA. The owner turns it on in Settings › eTIMS.');
    // Services only, like the rest of the services list's routes. Goods reach KRA with their first sale (prepare, below).
    const { rows } = await sql.query<CatalogueEtimsRow>(`select ${CATALOGUE_ETIMS} from catalogue_items where id = $1::uuid and kind = 'service'`, [id]);
    if (!rows[0]) throw notFound('Service');
    if (!rows[0].etims_item_code) throw badRequest('CODES_REQUIRED', 'Add KRA’s codes to this service first');
    const cr = await credentials(sql, deps, actor.companyId, m);
    if (!cr) throw conflict('NOT_INITIALISED', 'The eTIMS device isn’t set up for this mode. Ask the owner to check Settings › eTIMS.');
    return { mode: m, c: cr, item: registrationOf(rows[0], kenyaDate(deps.now())) };
  });
  try {
    await oscuOk(deps, c.baseUrl, PATHS.saveItem, c.creds, itemRequest(item));
  } catch (err) {
    if (!(err instanceof OscuError)) throw err;
    await run((sql, actor) => auditRow(sql, actor.userId, 'etims.item_register_failed', 'catalogue_item', id, { mode, itemCode: item.itemCode, code: err.code }));
    throw oscuApiError(err);
  }
  return run(async (sql, actor) => {
    await markRegistered(sql, mode, [item], deps.now());
    await auditRow(sql, actor.userId, 'etims.item_registered', 'catalogue_item', id, { mode, itemCode: item.itemCode });
    return { id, itemCode: item.itemCode, mode, registered: true };
  });
}

// ------------------------------------------------------------------ queueing

async function nextInvcNo(sql: Sql, mode: EtimsMode): Promise<number> {
  const { rows } = await sql.query<{ next: string }>(`select (coalesce(max(invc_no), 0) + 1)::text as next from etims_submissions where company_id = app_company_id() and mode = $1`, [mode]);
  return Number(rows[0]!.next);
}

/**
 * Called as an invoice is issued, in its transaction and with the company lock held: while eTIMS is
 * on, the sale is queued for KRA. If queueing fails, the invoice isn't issued either.
 */
export async function queueEtimsSale(sql: Sql, deps: Deps, actor: Actor, invoice: { id: string; number: string }) {
  const mode = await etimsMode(sql);
  if (mode === 'off') return null;
  const invcNo = await nextInvcNo(sql, mode);
  const id = deps.newId();
  await sql.query(
    `insert into etims_submissions (id, company_id, mode, kind, invoice_id, invc_no, next_attempt_at, created_by)
     values ($1::uuid, $2::uuid, $3, 'sale', $4::uuid, $5::bigint, $6::timestamptz, $7::uuid)`,
    [id, actor.companyId, mode, invoice.id, invcNo, deps.now().toISOString(), actor.userId],
  );
  await auditRow(sql, actor.userId, 'etims.queued', 'etims_submission', id, { kind: 'sale', mode, document: invoice.number, invcNo });
  return { id, mode, invcNo };
}

/**
 * Called as a credit note is issued. It goes through eTIMS only when the invoice it reduces did, in
 * the mode in use now (KRA: a credit note is raised in the solution that issued the invoice). Then
 * KRA's reason for it is required.
 */
export async function queueEtimsCreditNote(sql: Sql, deps: Deps, actor: Actor, note: { id: string; number: string; invoiceId: string; reasonCode: unknown }) {
  if (note.reasonCode !== undefined && note.reasonCode !== null && !CREDIT_REASONS.includes(note.reasonCode as string)) {
    throw badRequest('INVALID_ETIMS_REASON', 'Choose KRA’s reason for the credit note from the list');
  }
  const mode = await etimsMode(sql);
  if (mode === 'off') return null;
  const { rows } = await sql.query<{ invc_no: string }>(
    `select invc_no::text as invc_no from etims_submissions where company_id = app_company_id() and kind = 'sale' and invoice_id = $1::uuid and mode = $2`,
    [note.invoiceId, mode],
  );
  if (!rows[0]) return null;
  if (!note.reasonCode) throw badRequest('ETIMS_REASON_REQUIRED', 'Choose KRA’s reason for this credit note. It goes to eTIMS with it.');
  const invcNo = await nextInvcNo(sql, mode);
  const id = deps.newId();
  await sql.query(
    `insert into etims_submissions (id, company_id, mode, kind, invoice_id, credit_note_id, invc_no, org_invc_no, reason_code, next_attempt_at, created_by)
     values ($1::uuid, $2::uuid, $3, 'credit_note', $4::uuid, $5::uuid, $6::bigint, $7::bigint, $8, $9::timestamptz, $10::uuid)`,
    [id, actor.companyId, mode, note.invoiceId, note.id, invcNo, rows[0].invc_no, note.reasonCode, deps.now().toISOString(), actor.userId],
  );
  await auditRow(sql, actor.userId, 'etims.queued', 'etims_submission', id, { kind: 'credit_note', mode, document: note.number, invcNo, sale: Number(rows[0].invc_no) });
  return { id, mode, invcNo };
}

// ------------------------------------------------------------------ on the document

interface SubmissionRow {
  id: string; mode: EtimsMode; kind: 'sale' | 'credit_note'; invoice_id: string; credit_note_id: string | null; invc_no: string; org_invc_no: string | null;
  reason_code: string | null; status: 'queued' | 'sent'; attempts: number; worker_tries: number; next_attempt_at: string | null; last_error_code: string | null; last_error: string | null;
  last_attempt_at: string | null; rcpt_no: string | null; total_rcpt_no: string | null; internal_data: string | null; signature: string | null;
  sdc_id: string | null; mrc_no: string | null; sdc_time: string | null; qr_url: string | null; reported: Record<string, unknown> | null;
  sent_at: string | null; created_at: string;
}
const SUBMISSION = `s.id, s.mode, s.kind, s.invoice_id, s.credit_note_id, s.invc_no::text as invc_no, s.org_invc_no::text as org_invc_no, s.reason_code, s.status,
  s.attempts, s.worker_tries, to_json(s.next_attempt_at)#>>'{}' as next_attempt_at, s.last_error_code, s.last_error, to_json(s.last_attempt_at)#>>'{}' as last_attempt_at,
  s.rcpt_no::text as rcpt_no, s.total_rcpt_no::text as total_rcpt_no, s.internal_data, s.signature, s.sdc_id, s.mrc_no, to_json(s.sdc_time)#>>'{}' as sdc_time,
  s.qr_url, s.reported, to_json(s.sent_at)#>>'{}' as sent_at, to_json(s.created_at)#>>'{}' as created_at`;

const shapeSubmission = (r: SubmissionRow) => ({
  id: r.id,
  mode: r.mode,
  kind: r.kind,
  status: r.status,
  /** The number KRA knows the document by, on this device. */
  invcNo: Number(r.invc_no),
  attempts: r.attempts,
  lastError: r.last_error,
  lastErrorCode: r.last_error_code,
  lastAttemptAt: r.last_attempt_at,
  /** When Axyon tries again on its own; null while it waits for a person. */
  nextAttemptAt: r.status === 'queued' ? r.next_attempt_at : null,
  queuedAt: r.created_at,
  sentAt: r.sent_at,
  // What KRA returned, as printed on the document.
  control: r.status === 'sent'
    ? { receiptNo: Number(r.rcpt_no), totalReceipts: r.total_rcpt_no ? Number(r.total_rcpt_no) : null, internalData: r.internal_data!, signature: r.signature!,
        sdcId: r.sdc_id!, mrcNo: r.mrc_no, time: r.sdc_time!, qrUrl: r.qr_url! }
    : null,
  reported: r.reported,
});

/** What an invoice or credit note page shows about eTIMS: visible to anyone who sees the document. */
export async function documentEtims(sql: Sql, docType: 'invoice' | 'credit_note', docId: string) {
  const { rows } = await sql.query<SubmissionRow>(
    `select ${SUBMISSION} from etims_submissions s
      where s.company_id = app_company_id() and ${docType === 'invoice' ? `s.kind = 'sale' and s.invoice_id = $1::uuid` : `s.credit_note_id = $1::uuid`}`,
    [docId],
  );
  const { rows: doc } = docType === 'invoice'
    ? await sql.query<{ etims_number: string | null; currency: string; fx_rate: string | null; fx_rate_source: string | null; fx_rate_date: string | null }>(
        `select etims_number, currency, fx_rate::text as fx_rate, fx_rate_source, fx_rate_date::text as fx_rate_date from invoices where id = $1::uuid`, [docId])
    : await sql.query<{ etims_number: string | null; currency: string; fx_rate: string | null; fx_rate_source: string | null; fx_rate_date: string | null }>(
        `select c.etims_number, i.currency, null::text as fx_rate, null::text as fx_rate_source, null::text as fx_rate_date
           from credit_notes c join invoices i on i.id = c.invoice_id where c.id = $1::uuid`, [docId]);
  const d = doc[0];
  return {
    /** The company's eTIMS mode today. */
    mode: await etimsMode(sql),
    submission: rows[0] ? shapeSubmission(rows[0]) : null,
    /** The number from KRA's portal, recorded by hand. */
    manualNumber: d?.etims_number ?? null,
    currency: d?.currency ?? 'KES',
    rate: d?.fx_rate ? { rate: Number(d.fx_rate), source: d.fx_rate_source as 'entered' | 'cbk', date: d.fx_rate_date! } : null,
  };
}

/** Record (or clear, with null) the eTIMS number KRA's portal gave a document issued there by hand. */
export async function setEtimsNumber(sql: Sql, deps: Deps, actor: Actor, docType: 'invoice' | 'credit_note', docId: string, input: { number?: unknown }) {
  assertCan(actor, 'invoices', docType === 'invoice' ? 'create' : 'edit');
  const what = docType === 'invoice' ? 'Invoice' : 'Credit note';
  if (!isUuid(docId)) throw notFound(what);
  const number = input?.number === null ? null : typeof input?.number === 'string' ? input.number.trim().toUpperCase().replace(/\s+/g, '') : undefined;
  if (number === undefined || (number !== null && !ETIMS_NUMBER.test(number))) {
    throw badRequest('INVALID_ETIMS', 'Enter the eTIMS invoice number as KRA’s portal shows it: 4 to 80 letters and digits (/ . _ - are fine)');
  }
  await lockCompany(sql, actor.companyId);
  const table = docType === 'invoice' ? 'invoices' : 'credit_notes';
  const { rows } = await sql.query<{ number: string; etims_number: string | null }>(`select number, etims_number from ${table} where id = $1::uuid`, [docId]);
  if (!rows[0]) throw notFound(what);
  const { rows: sub } = await sql.query(
    `select 1 from etims_submissions where company_id = app_company_id() and ${docType === 'invoice' ? `kind = 'sale' and invoice_id = $1::uuid` : `credit_note_id = $1::uuid`}`,
    [docId],
  );
  if (sub.length) throw conflict('ETIMS_CONNECTED', `${rows[0].number} goes to KRA through Axyon, so its eTIMS details come from KRA. Nothing was changed.`);
  await sql.query(
    `update ${table} set etims_number = $2, etims_number_at = case when $2::text is null then null else $3::timestamptz end,
            etims_number_by = case when $2::text is null then null else $4::uuid end where id = $1::uuid`,
    [docId, number, deps.now().toISOString(), actor.userId],
  );
  await auditRow(sql, actor.userId, 'etims.number_recorded', docType, docId, { document: rows[0].number, number, was: rows[0].etims_number });
  return documentEtims(sql, docType, docId);
}

const RATE = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;

/**
 * The rate an invoice in another currency is reported to KRA at, in KES per unit: typed in, or the
 * Central Bank's for the day as the person read it. Axyon never works one out.
 */
export async function setEtimsRate(sql: Sql, deps: Deps, actor: Actor, invoiceId: string, input: { rate?: unknown; source?: unknown; date?: unknown }) {
  assertCan(actor, 'invoices', 'create');
  if (!isUuid(invoiceId)) throw notFound('Invoice');
  const rate = typeof input?.rate === 'number' ? String(input.rate) : typeof input?.rate === 'string' ? input.rate.trim() : '';
  if (!RATE.test(rate) || Number(rate) <= 0) throw badRequest('INVALID_RATE', 'Enter the rate as KES for one unit of the invoice’s currency, like 129.25');
  if (input.source !== 'entered' && input.source !== 'cbk') throw badRequest('INVALID_RATE_SOURCE', 'Say where the rate is from: the Central Bank’s rate for the day, or your own');
  await lockCompany(sql, actor.companyId);
  const { rows } = await sql.query<{ number: string; currency: string; issue_date: string }>(`select number, currency, issue_date::text as issue_date from invoices where id = $1::uuid`, [invoiceId]);
  const inv = rows[0];
  if (!inv) throw notFound('Invoice');
  if (inv.currency === 'KES') throw conflict('NO_RATE_NEEDED', `${inv.number} is in Kenya shillings, so it needs no rate. Nothing was changed.`);
  const date = input.date === undefined || input.date === null ? inv.issue_date : assertDate(input.date, 'The rate’s date');
  if (date > kenyaDate(deps.now())) throw badRequest('INVALID_DATE', 'The rate’s date can’t be in the future');
  const { rows: sent } = await sql.query(`select 1 from etims_submissions where company_id = app_company_id() and kind = 'sale' and invoice_id = $1::uuid and status = 'sent'`, [invoiceId]);
  if (sent.length) throw conflict('ETIMS_SENT', `KRA already has ${inv.number} at the rate it was sent with. Nothing was changed.`);
  await sql.query(`update invoices set fx_rate = $2::numeric, fx_rate_source = $3, fx_rate_date = $4::date, fx_rate_by = $5::uuid where id = $1::uuid`,
    [invoiceId, rate, input.source, date, actor.userId]);
  // A sale waiting for its rate can go now.
  await sql.query(
    `update etims_submissions set next_attempt_at = $2::timestamptz where company_id = app_company_id() and invoice_id = $1::uuid and status = 'queued' and last_error_code = 'NEEDS_RATE'`,
    [invoiceId, deps.now().toISOString()],
  );
  await auditRow(sql, actor.userId, 'etims.rate_recorded', 'invoice', invoiceId, { document: inv.number, currency: inv.currency, rate, source: input.source, date });
  return documentEtims(sql, 'invoice', invoiceId);
}

// ------------------------------------------------------------------ the queue, listed

export async function listEtimsSubmissions(sql: Sql, deps: Deps, actor: Actor, opts: { status?: unknown } = {}) {
  assertCan(actor, 'invoices', 'view');
  const status = opts.status === 'queued' || opts.status === 'sent' ? opts.status : null;
  const today = kenyaDate(deps.now());
  const { rows } = await sql.query<SubmissionRow & { doc_number: string; invoice_number: string; client: string; gross_minor: string }>(
    `select ${SUBMISSION}, coalesce(c.number, i.number) as doc_number, i.number as invoice_number, i.client, coalesce(c.gross_minor, i.gross_minor)::text as gross_minor
       from etims_submissions s join invoices i on i.id = s.invoice_id left join credit_notes c on c.id = s.credit_note_id
      where s.company_id = app_company_id() and ($1::text is null or s.status = $1)
      order by (s.status = 'queued') desc, s.created_at desc limit 300`,
    [status],
  );
  const { rows: sum } = await sql.query<{ waiting: number; failed: number; sent: number; sent_today: number }>(
    `select count(*) filter (where status = 'queued' and last_error is null)::int as waiting,
            count(*) filter (where status = 'queued' and last_error is not null)::int as failed,
            count(*) filter (where status = 'sent')::int as sent,
            count(*) filter (where status = 'sent' and (sent_at at time zone 'Africa/Nairobi')::date = $1::date)::int as sent_today
       from etims_submissions where company_id = app_company_id()`,
    [today],
  );
  // The last 14 days by the day each document was queued (Kenya time): what reached KRA, and what still waits.
  const { rows: days } = await sql.query<{ day: string; sent: number; waiting: number }>(
    `select ((created_at at time zone 'Africa/Nairobi')::date)::text as day, count(*) filter (where status = 'sent')::int as sent,
            count(*) filter (where status = 'queued')::int as waiting
       from etims_submissions where company_id = app_company_id() and (created_at at time zone 'Africa/Nairobi')::date > $1::date - 14
      group by 1 order by 1`,
    [today],
  );
  return {
    mode: await etimsMode(sql),
    today,
    canSend: actor.can('invoices', 'create'),
    summary: { waiting: sum[0]!.waiting, failed: sum[0]!.failed, sent: sum[0]!.sent, sentToday: sum[0]!.sent_today },
    days,
    submissions: rows.map((r) => ({
      ...shapeSubmission(r),
      document: r.doc_number,
      invoice: { id: r.invoice_id, number: r.invoice_number },
      creditNoteId: r.credit_note_id,
      client: r.client,
      gross: Number(r.gross_minor),
    })),
  };
}

/** Home: documents that haven't reached KRA, for the owner and whoever keeps the books of sales. */
export async function etimsAttention(sql: Sql, deps: Deps, actor: Actor): Promise<Record<string, unknown>[]> {
  if (!(actor.isOwner || (actor.can('invoices', 'create') && actor.can('invoices', 'edit')))) return [];
  const { rows } = await sql.query<{ waiting: number; failed: number; sent_today: number }>(
    `select count(*) filter (where status = 'queued' and last_error is null)::int as waiting,
            count(*) filter (where status = 'queued' and last_error is not null)::int as failed,
            count(*) filter (where status = 'sent' and (sent_at at time zone 'Africa/Nairobi')::date = $1::date)::int as sent_today
       from etims_submissions where company_id = app_company_id()`,
    [kenyaDate(deps.now())],
  );
  const r = rows[0]!;
  if (r.waiting + r.failed === 0) return [];
  return [{ kind: 'etims_waiting', tone: r.failed ? 'critical' : 'warning', count: r.waiting + r.failed, failed: r.failed, sentToday: r.sent_today }];
}

// ------------------------------------------------------------------ the sender

class BuildError extends Error {
  constructor(readonly code: string, message: string, readonly retryMinutes: number | null = null) {
    super(message);
  }
}

/** A line as the document keeps it. Goods carry their catalogue item (services/stock.ts); a credit note's line names the invoice line it credits. */
interface DocLine { description: string; quantity?: number; net: number; vat: VatCode; vatMinor?: number; itemId?: string; sourceLine?: number }

/** Cents in the document's currency as KES cents at a rate with up to six decimals, rounded half up. */
function toKes(cents: number, rate: string | null): number {
  if (rate === null) return cents;
  const [whole, frac = ''] = rate.split('.');
  const micro = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6));
  return Number((BigInt(cents) * micro + 500_000n) / 1_000_000n);
}

const money = (cents: number) => `${Math.floor(cents / 100).toLocaleString('en-KE')}.${String(cents % 100).padStart(2, '0')}`;

interface Prepared {
  submission: SubmissionRow;
  documentNumber: string;
  creds: Credentials;
  baseUrl: string;
  request: Record<string, unknown>;
  items: ItemRegistration[];
  qrTemplate: string;
  sdcId: string;
  mrcNo: string | null;
  reported: Record<string, unknown>;
}

/** Build what KRA is sent for one submission, from the document as issued. Throws BuildError when it can't go yet. */
async function prepare(sql: Sql, deps: Deps, companyId: string, sub: SubmissionRow): Promise<Prepared> {
  const s = await settingsRow(sql);
  if (!s || s.mode === 'off') throw new BuildError('ETIMS_OFF', 'eTIMS is off, so this wasn’t sent. It goes when the owner turns eTIMS back on.');
  if (s.mode !== sub.mode) {
    throw new BuildError('MODE_CHANGED', `This was queued while eTIMS was in ${MODE_NAME[sub.mode]}; it is in ${MODE_NAME[s.mode]} now, so it stays unsent.`);
  }
  const c = await credentials(sql, deps, companyId, sub.mode);
  if (!c) throw new BuildError('NOT_INITIALISED', 'The eTIMS device isn’t set up for the PIN, branch and serial number saved now. The owner checks Settings › eTIMS.');

  const { rows: inv } = await sql.query<{
    number: string; issue_date: string; currency: string; lines: DocLine[]; client: string; client_details: { name?: string; kraPin?: string | null } | null;
    issuer_details: { tradingName?: string | null; legalName?: string | null; address?: string | null } | null; net_minor: string; vat_minor: string; gross_minor: string;
    fx_rate: string | null; fx_rate_source: string | null; fx_rate_date: string | null; created_at: string;
  }>(
    `select number, issue_date::text as issue_date, currency, lines, client, client_details, issuer_details, net_minor::text as net_minor, vat_minor::text as vat_minor,
            gross_minor::text as gross_minor, fx_rate::text as fx_rate, fx_rate_source, fx_rate_date::text as fx_rate_date, to_json(created_at)#>>'{}' as created_at
       from invoices where id = $1::uuid`,
    [sub.invoice_id],
  );
  const invoice = inv[0];
  if (!invoice) throw new BuildError('NO_DOCUMENT', 'The invoice could not be found.');
  let doc = { number: invoice.number, date: invoice.issue_date, lines: invoice.lines, net: Number(invoice.net_minor), vat: Number(invoice.vat_minor), gross: Number(invoice.gross_minor), at: invoice.created_at };
  let orgInvcNo = 0;
  if (sub.kind === 'credit_note') {
    const { rows: sale } = await sql.query<{ status: string }>(
      `select status from etims_submissions where company_id = app_company_id() and kind = 'sale' and invoice_id = $1::uuid and mode = $2 and invc_no = $3::bigint`,
      [sub.invoice_id, sub.mode, sub.org_invc_no],
    );
    if (sale[0]?.status !== 'sent') throw new BuildError('WAITING_FOR_SALE', `Waiting for ${invoice.number} to reach KRA first: a credit note names the sale it reduces.`, 5);
    orgInvcNo = Number(sub.org_invc_no);
    const { rows: cn } = await sql.query<{ number: string; issue_date: string; lines: DocLine[]; net_minor: string; vat_minor: string; gross_minor: string; created_at: string }>(
      `select number, issue_date::text as issue_date, lines, net_minor::text as net_minor, vat_minor::text as vat_minor, gross_minor::text as gross_minor,
              to_json(created_at)#>>'{}' as created_at from credit_notes where id = $1::uuid`,
      [sub.credit_note_id],
    );
    if (!cn[0]) throw new BuildError('NO_DOCUMENT', 'The credit note could not be found.');
    doc = { number: cn[0].number, date: cn[0].issue_date, lines: cn[0].lines, net: Number(cn[0].net_minor), vat: Number(cn[0].vat_minor), gross: Number(cn[0].gross_minor), at: cn[0].created_at };
  }

  // Another currency goes to KRA in KES, at the rate on the invoice. Never a guessed one.
  const foreign = invoice.currency !== 'KES';
  if (foreign && !invoice.fx_rate) {
    throw new BuildError('NEEDS_RATE', `${invoice.number} is in ${invoice.currency}. KRA takes invoices in Kenya shillings: enter the rate on the invoice (your own, or the Central Bank’s for the day) and it will go.`);
  }
  const rate = foreign ? invoice.fx_rate : null;

  const { rows: company } = await sql.query<{ vat_registered: boolean }>(`select vat_registered from companies`);
  const vatRegistered = !!company[0]?.vat_registered;
  // VAT follows the rule pack of the invoice's date, as its posting did (a credit note follows its invoice).
  const pack = rulesFor(ruleDate(invoice.issue_date));
  const { rows: catalogue } = await sql.query<CatalogueEtimsRow & { kind: string }>(
    `select ${CATALOGUE_ETIMS}, kind from catalogue_items where etims_item_code is not null or kind <> 'service'`);
  const byId = new Map(catalogue.map((r) => [r.id, r]));
  const byName = new Map(catalogue.filter((r) => r.etims_item_code).map((r) => [r.name.trim().toLowerCase(), r]));
  const today = kenyaDate(deps.now());

  const items = new Map<string, ItemRegistration>();
  let net = 0;
  let vat = 0;
  const lines: SaleLine[] = doc.lines.map((l, i) => {
    const name = String(l.description ?? '').split('\n')[0]!.trim();
    const lineVat = creditedVat(l, pack);
    net += l.net;
    vat += lineVat;
    if (!vatRegistered && lineVat > 0) {
      throw new BuildError('VAT_NOT_REGISTERED', `${doc.number} charges VAT, but Company details say the company isn’t VAT-registered. Correct one of them; nothing was sent.`);
    }
    const taxType = taxTypeFor(l.vat, vatRegistered);
    // A line that names its catalogue item (goods do) goes under that item's own codes; a credit note's line follows the invoice line it credits.
    const itemId = l.itemId ?? (Number.isInteger(l.sourceLine) ? invoice.lines[l.sourceLine!]?.itemId : undefined);
    const own = itemId ? byId.get(itemId) : undefined;
    if (own && own.kind !== 'service' && !own.etims_item_code) {
      // Goods are never reported as "other services": the document waits for the item's codes.
      throw new BuildError('NEEDS_ITEM_CODES', `Line ${i + 1} (“${name.slice(0, 60)}”) is goods with no KRA item code. Add KRA’s codes to the item in Stock, and it will go.`);
    }
    const known = own?.etims_item_code ? own : byName.get(name.toLowerCase());
    let item: ItemRegistration;
    if (known) item = registrationOf(known, today);
    else if (s.default_item_class) {
      item = { itemCode: defaultItemCode(s.default_pkg_unit, s.default_qty_unit, taxType), itemClass: s.default_item_class, itemType: '3', name: `Other services (tax type ${taxType})`,
        origin: 'KE', pkgUnit: s.default_pkg_unit, qtyUnit: s.default_qty_unit, taxType, price: 0 };
    } else {
      throw new BuildError('NEEDS_ITEM_CODES', `Line ${i + 1} (“${name.slice(0, 60)}”) has no KRA item code. Add KRA’s codes to it in Sales › Services, or ask the owner to set the default KRA item in Settings › eTIMS.`);
    }
    items.set(item.itemCode, item);
    const grossKes = toKes(l.net, rate) + toKes(lineVat, rate);
    // Quantity and unit price only when they multiply back to the line exactly; otherwise one unit at the line's total.
    const q100 = Math.round((l.quantity ?? 1) * 100);
    const exact = q100 > 0 && (grossKes * 100) % q100 === 0;
    return {
      itemCode: item.itemCode, itemClass: item.itemClass, name, pkgUnit: item.pkgUnit, qtyUnit: item.qtyUnit,
      quantity: exact ? q100 / 100 : 1, unitPrice: exact ? (grossKes * 100) / q100 : grossKes, gross: grossKes, vat: toKes(lineVat, rate), taxType,
    };
  });
  // What goes to KRA is the document's own figures, to the cent.
  if (net !== doc.net || vat !== doc.vat || net + vat !== doc.gross) {
    throw new BuildError('TOTALS_DIFFER', `The lines of ${doc.number} don’t add up to its totals, so it wasn’t sent. Tell Axyon support.`);
  }
  const pin = invoice.client_details?.kraPin?.trim().toUpperCase() ?? '';
  const reported = {
    currency: invoice.currency, net: lines.reduce((t, l) => t + l.gross - l.vat, 0), vat: lines.reduce((t, l) => t + l.vat, 0), gross: lines.reduce((t, l) => t + l.gross, 0),
    ...(foreign ? { rate: Number(rate), rateSource: invoice.fx_rate_source, rateDate: invoice.fx_rate_date, documentGross: doc.gross } : {}),
  };
  const sale: SaleInput = {
    traderNumber: doc.number,
    invcNo: Number(sub.invc_no),
    orgInvcNo,
    receiptType: sub.kind === 'sale' ? 'S' : 'R',
    creditReason: sub.reason_code,
    saleDate: doc.date,
    confirmedAt: new Date(doc.at),
    customerPin: KRA_PIN.test(pin) ? pin : null,
    customerName: invoice.client_details?.name ?? invoice.client,
    tradeName: invoice.issuer_details?.tradingName ?? invoice.issuer_details?.legalName ?? null,
    address: invoice.issuer_details?.address ?? null,
    remark: foreign
      ? `${invoice.currency} ${money(doc.gross)} at ${Number(rate)} KES (${invoice.fx_rate_source === 'cbk' ? 'Central Bank of Kenya rate' : 'rate entered'} for ${invoice.fx_rate_date})`
      : null,
    lines,
    rates: { A: 0, B: vatRate(pack, 'standard') / 100, C: 0, D: 0, E: vatRate(pack, 'reduced') / 100 },
  };
  // Only items KRA doesn't have yet in this mode, or has with other details.
  const { rows: registered } = await sql.query<{ item_code: string; fingerprint: string }>(
    `select item_code, fingerprint from etims_registered_items where company_id = app_company_id() and mode = $1`, [sub.mode]);
  const have = new Map(registered.map((r) => [r.item_code, r.fingerprint]));
  return {
    submission: sub, documentNumber: doc.number, creds: c.creds, baseUrl: c.baseUrl, request: saleRequest(sale),
    items: [...items.values()].filter((i) => have.get(i.itemCode) !== itemFingerprint(i)),
    qrTemplate: c.verifyTemplate, sdcId: c.d.sdc_id!, mrcNo: c.d.mrc_no, reported,
  };
}

export interface SendOptions {
  /** The person who pressed "Send now" or "Retry"; absent for the background worker. */
  userId?: string;
  /** Only this submission. */
  only?: string;
  /** A person asked: also send what waits for a person. The worker sends only what is due. */
  manual?: boolean;
  limit?: number;
  /** The worker's run has a time budget: once it is spent no further submission is started, and the rest stay due. */
  budget?: RunBudget;
}

export interface SendResult {
  sent: number;
  failed: number;
  results: { id: string; document: string; ok: boolean; error?: string }[];
  /** KRA gave no answer at all (unreachable, timed out, a server error), so the rest of the queue was left for the next pass. */
  stopped?: boolean;
}

/**
 * Send what is queued for one company. Each submission is claimed in one transaction (so two
 * senders never take the same one), sent to KRA outside any transaction, and its answer recorded
 * in another. A submission KRA accepted is never sent again; one that failed stays queued.
 * The background worker calls this for each company `etimsCompaniesDue` names; "Send now" calls it
 * for the person's own company.
 *
 * A failure belongs to its own document, and never holds the others back:
 *   - KRA answered with an error for it: the reason is kept on that document, with its own next
 *     try if KRA said to try again (1, 5, 15, 60 … minutes), and the pass goes on to the next one.
 *   - KRA gave no answer at all (unreachable, timed out, a 5xx): that document keeps its own next
 *     try too, and the pass ends there for this run only, because each further document would cost
 *     another wait. Nothing else is put off: the rest are still due for the next pass.
 * Documents go in the order of their numbers, except that those whose last try got no answer go
 * after the others, the one the worker has tried most last of all. So a document that never gets
 * an answer is stepped past and can't stand at the head of the queue.
 *
 * "Send now" tries every queued document once, ends only after two of them got no answer (one
 * that never answers shouldn't stop a person), and never lengthens anyone's wait: only the
 * worker's own tries set the back-off (`worker_tries`), and a person's try never moves a
 * document's next try later than it was.
 */
export async function sendEtimsQueue(deps: Deps, companyId: string, opts: SendOptions = {}): Promise<SendResult> {
  const ctx = { companyId, ...(opts.userId ? { userId: opts.userId } : {}) };
  const userId = opts.userId ?? null;
  const tried: string[] = [];
  const out: SendResult = { sent: 0, failed: 0, results: [] };
  const limit = Math.min(Math.max(opts.limit ?? SEND_LIMIT, 1), 100);

  const fail = async (sql: Sql, sub: SubmissionRow, document: string, code: string, message: string, retryMinutes: number | null) => {
    const now = deps.now();
    if (!document) {
      const { rows } = await sql.query<{ number: string }>(
        `select coalesce(c.number, i.number) as number from etims_submissions s join invoices i on i.id = s.invoice_id left join credit_notes c on c.id = s.credit_note_id where s.id = $1::uuid`,
        [sub.id],
      );
      document = rows[0]?.number ?? '';
    }
    // A person's try never puts off a next try that was already set for later.
    await sql.query(
      `update etims_submissions set claimed_until = null, last_error_code = $2, last_error = $3,
              next_attempt_at = case when $5::boolean and $4::timestamptz is not null and next_attempt_at > $6::timestamptz and next_attempt_at < $4::timestamptz
                                     then next_attempt_at else $4::timestamptz end
        where id = $1::uuid and status = 'queued'`,
      [sub.id, code.slice(0, 40), message.slice(0, 600), retryMinutes === null ? null : new Date(now.getTime() + retryMinutes * 60_000).toISOString(), userId !== null, now.toISOString()],
    );
    await auditRow(sql, userId, 'etims.send_failed', 'etims_submission', sub.id, { kind: sub.kind, mode: sub.mode, document, invcNo: Number(sub.invc_no), code, attempt: sub.attempts });
    out.failed += 1;
    out.results.push({ id: sub.id, document, ok: false, error: message });
  };

  // How many documents may go unanswered before the pass ends: the worker's run stops at the first, a person's at the second.
  const unansweredLimit = opts.manual ? 2 : 1;
  let noAnswer = 0;
  for (let n = 0; n < limit; n++) {
    if (opts.budget?.expired()) break;
    // Claim the next one and build its request.
    const prepared = await deps.db.run('axyon_app', ctx, async (sql): Promise<Prepared | 'none' | 'next'> => {
      const now = deps.now();
      const { rows } = await sql.query<SubmissionRow>(
        `select ${SUBMISSION} from etims_submissions s
          where s.company_id = app_company_id() and s.status = 'queued' and (s.claimed_until is null or s.claimed_until < $1::timestamptz)
            and ($2::uuid is null or s.id = $2::uuid) and ($3::boolean or (s.next_attempt_at is not null and s.next_attempt_at <= $1::timestamptz))
            and not (s.id = any($4::uuid[]))
          order by ${UNANSWERED} is true, (case when ${UNANSWERED} then s.worker_tries else 0 end), s.invc_no limit 1 for update`,
        [now.toISOString(), opts.only ?? null, !!opts.manual, tried],
      );
      const sub = rows[0];
      if (!sub) return 'none';
      tried.push(sub.id);
      // Every try is counted; the worker's own are counted apart, and they alone set the back-off.
      // The claim is cut to what the database allows by its own clock (five minutes), so an API
      // clock that runs ahead shortens a claim instead of having every claim refused.
      const own = userId === null ? 1 : 0;
      sub.attempts += 1;
      sub.worker_tries += own;
      await sql.query(
        `update etims_submissions set claimed_until = least($2::timestamptz, now() + interval '5 minutes'), attempts = attempts + 1, worker_tries = worker_tries + $4::int,
                last_attempt_at = $3::timestamptz where id = $1::uuid`,
        [sub.id, new Date(now.getTime() + CLAIM_MS).toISOString(), now.toISOString(), own]);
      try {
        return await prepare(sql, deps, companyId, sub);
      } catch (err) {
        if (!(err instanceof BuildError)) throw err;
        await fail(sql, sub, '', err.code, err.message, err.retryMinutes);
        return 'next';
      }
    });
    if (prepared === 'none') break;
    if (prepared === 'next') continue;

    // Talk to KRA, holding no transaction: first any item it doesn't have, then the document.
    const sub = prepared.submission;
    const registered: ItemRegistration[] = [];
    let control: ReturnType<typeof controlData> | null = null;
    let error: OscuError | null = null;
    try {
      for (const item of prepared.items) {
        await oscuOk(deps, prepared.baseUrl, PATHS.saveItem, prepared.creds, itemRequest(item));
        registered.push(item);
      }
      control = controlData(await oscuOk(deps, prepared.baseUrl, PATHS.saveSale, prepared.creds, prepared.request));
    } catch (err) {
      if (!(err instanceof OscuError)) {
        // Something of ours: release the claim, and let it surface.
        await deps.db.run('axyon_app', ctx, (sql) => sql.query(`update etims_submissions set claimed_until = null where id = $1::uuid and status = 'queued'`, [sub.id])).catch(() => undefined);
        throw err;
      }
      error = err;
    }

    if (control) {
      // KRA accepted it: record that first, before anything else can fail. Marking a row sent is not
      // the app role's to do (a person's SQL could otherwise invent a receipt): the database gives
      // it to the worker's role alone, through one function that also writes the audit entry
      // (etims_record_sent, migrations 0026 and 0027). A person who pressed Send now is named as the sender.
      const c = control;
      const creds = prepared.creds;
      await deps.db.run('axyon_worker', ctx, (sql) => sql.query(
        `select etims_record_sent($1::uuid, $2::bigint, $3::bigint, $4, $5, $6, $7, $8::timestamptz, $9, $10::jsonb, $11::timestamptz)`,
        [sub.id, c.rcptNo, c.totalRcptNo, c.internalData, c.signature, prepared.sdcId, prepared.mrcNo, c.sdcTime.toISOString(),
          verifyUrl(prepared.qrTemplate, creds.pin, creds.branch, c.signature), JSON.stringify(prepared.reported), deps.now().toISOString()],
      ));
      out.sent += 1;
      out.results.push({ id: sub.id, document: prepared.documentNumber, ok: true });
    }
    await deps.db.run('axyon_app', ctx, async (sql) => {
      const now = deps.now();
      if (registered.length) await markRegistered(sql, sub.mode, registered, now);
      if (control) return;
      const e = error!;
      // KRA has the number already: the first try may have landed. A person checks the portal; Axyon never sends a second sale.
      const message = e.resultCd === '994' || e.resultCd === '921'
        ? `${e.message} An earlier try may have reached KRA. Check ${prepared.documentNumber} on the eTIMS portal before anything else.`
        : e.message;
      const retryMinutes = e.transient ? BACKOFF_MIN[Math.min(Math.max(sub.worker_tries, 1), BACKOFF_MIN.length) - 1]! : null;
      await fail(sql, sub, prepared.documentNumber, e.code, message, retryMinutes);
      // No answer at all (nothing from KRA to read): that is KRA's side, not this document's.
      if (unanswered(e.code)) noAnswer += 1;
    });
    if (noAnswer >= unansweredLimit) {
      out.stopped = true;
      break;
    }
  }
  return out;
}

/** "Send now": everything queued for the company, for someone who may issue invoices. */
export async function sendEtimsNow(run: Run, deps: Deps) {
  const who = await run(async (sql, actor) => {
    assertCan(actor, 'invoices', 'create');
    if ((await etimsMode(sql)) === 'off') throw conflict('ETIMS_OFF', 'eTIMS is off, so nothing is sent to KRA. The owner turns it on in Settings › eTIMS.');
    return actor;
  });
  return sendEtimsQueue(deps, who.companyId, { userId: who.userId, manual: true });
}

/** "Retry": one submission that failed, now. */
export async function retryEtimsSubmission(run: Run, deps: Deps, id: string) {
  const who = await run(async (sql, actor) => {
    assertCan(actor, 'invoices', 'create');
    if (!isUuid(id)) throw notFound('That eTIMS submission');
    const { rows } = await sql.query<{ status: string }>(`select status from etims_submissions where company_id = app_company_id() and id = $1::uuid`, [id]);
    if (!rows[0]) throw notFound('That eTIMS submission');
    if (rows[0].status === 'sent') throw conflict('ALREADY_SENT', 'KRA already has this one. Nothing was sent again.');
    return actor;
  });
  const result = await sendEtimsQueue(deps, who.companyId, { userId: who.userId, only: id, manual: true, limit: 1 });
  const first = result.results[0];
  if (!first) throw unprocessable('ETIMS_BUSY', 'This one is being sent right now. Look again in a moment.');
  return { ...first, submission: await run(async (sql) => {
    const { rows } = await sql.query<SubmissionRow>(`select ${SUBMISSION} from etims_submissions s where s.company_id = app_company_id() and s.id = $1::uuid`, [id]);
    return shapeSubmission(rows[0]!);
  }) };
}

const companiesDue = async (sql: Sql, deps: Deps): Promise<string[]> =>
  (await sql.query<{ id: string }>(`select etims_companies_due($1::timestamptz) as id`, [deps.now().toISOString()])).rows.map((r) => r.id);

/**
 * Companies with a submission due (ids only; migration 0026). Asked as the worker's role, which
 * can read no table: the app role, which serves signed-in people, may not ask it (migration 0027).
 */
export async function etimsCompaniesDue(deps: Deps): Promise<string[]> {
  return deps.db.run('axyon_worker', {}, (sql) => companiesDue(sql, deps));
}

/**
 * The eTIMS sender as a job of the background worker (worker.ts, jobs.ts): every minute, each
 * company with a document due sends its queue. Nothing is due for a company whose eTIMS is off.
 * A document KRA refuses, or that waits for a person, is counted as failed for the run's record and
 * is not due again until its own next try. Should a run ever outlive its lease, a second runner
 * sends nothing twice: each submission is claimed on its own before it is sent.
 */
export const etimsSenderJob: JobSpec = {
  name: 'etims.send',
  whileClosed: 'run',
  everySeconds: 60,
  leaseSeconds: 600,
  // A run starts nothing new after 40 seconds, each company gets its share of them (worker.ts), and
  // a company KRA gave no answer to is left at once (sendEtimsQueue). So a KRA that answers nothing
  // costs a run two or three waits, not one for every queued document of every company.
  budgetSeconds: SEND_BUDGET_SECONDS,
  due: async (sql, deps) => (await companiesDue(sql, deps)).map((companyId) => ({ companyId })),
  handle: async (deps, companyId, _items, _inCompany, budget) => {
    const r = await sendEtimsQueue(deps, companyId, { budget });
    return { changed: r.sent, errors: r.failed };
  },
};

/**
 * One pass of the sender without the worker's claim: send what is due, company by company. One
 * company's trouble never stops the next. The worker runs the same steps as `etimsSenderJob`, on
 * its schedule; nothing here starts a timer.
 */
export async function runEtimsSender(deps: Deps): Promise<{ companies: number; sent: number; failed: number }> {
  const total = { companies: 0, sent: 0, failed: 0 };
  for (const companyId of await etimsCompaniesDue(deps)) {
    total.companies += 1;
    try {
      const r = await sendEtimsQueue(deps, companyId);
      total.sent += r.sent;
      total.failed += r.failed;
    } catch {
      total.failed += 1;
    }
  }
  return total;
}
