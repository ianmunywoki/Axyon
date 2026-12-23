// KRA's Online Sales Control Unit (OSCU), system to system: the calls Axyon makes, how each request
// is built, and what KRA's answers mean in plain words. Nothing here touches the database.
//
// Source: KRA, "Online Sales Control Unit (OSCU) Requirements & Communication Protocols", version 2.0,
// April 2023 (https://www.kra.go.ke/images/publications/OSCU_Specification_Document_v2.0.pdf), read
// 17 Dec 2026; and KRA's "eTIMS OSCU and VSCU Step-by-Step Guide", version 1.1, April 2023. Where the
// specification is unclear, the choice is noted here and in docs/DECISIONS.md (17 Dec 2026).

import type { Deps } from '../deps.js';

export type EtimsMode = 'sandbox' | 'production';

/** KRA's published addresses (specification v2.0, section 1.2). Editable in the settings, but only on kra.go.ke. */
export const DEFAULT_URLS: Record<EtimsMode, string> = {
  sandbox: 'https://etims-api-sbx.kra.go.ke/etims-api/',
  production: 'https://etims-api.kra.go.ke/etims-api/',
};

/**
 * Where an invoice's QR code points. Not in KRA's published OSCU documents: this is the receipt page
 * integrators use, filled with the PIN, branch and receipt signature. Editable in the settings.
 */
export const DEFAULT_VERIFY_URLS: Record<EtimsMode, string> = {
  sandbox: 'https://etims-sbx.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data={pin}{branch}{signature}',
  production: 'https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data={pin}{branch}{signature}',
};

/** The API paths used (specification v2.0, section 3.3). */
export const PATHS = {
  init: 'selectInitOsdcInfo',
  codes: 'selectCodeList',
  itemClasses: 'selectItemClsList',
  saveItem: 'saveItem',
  saveSale: 'saveTrnsSalesOsdc',
} as const;

const TIMEOUT_MS = 20_000;
/** The item classification list is large; everything else is small. */
const MAX_BYTES: Record<string, number> = { [PATHS.itemClasses]: 40 * 1024 * 1024 };
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/** Only https, and only KRA's own hosts: the communication key is never sent anywhere else. */
export function isKraUrl(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && (host === 'kra.go.ke' || host.endsWith('.kra.go.ke'));
}

/** A base address as stored: https on kra.go.ke, ending in a slash, no query. */
export function isBaseUrl(value: string): boolean {
  return /^https:\/\/([a-z0-9-]+\.)*kra\.go\.ke\/([A-Za-z0-9._~-]+\/)*$/.test(value) && value.length <= 200 && isKraUrl(value);
}

/**
 * Sandbox and Production are held apart: the two addresses are on different hosts, and neither is
 * on the other mode's published host. So pointing Sandbox at KRA's live service (and sending it
 * test documents), or Production at the test one, is refused: when the settings are saved, by the
 * table itself (etims_settings_modes_apart), and again before a call.
 */
export function modesApart(sandboxUrl: string, productionUrl: string): boolean {
  const host = (url: string) => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return '';
    }
  };
  const [sandbox, production] = [host(sandboxUrl), host(productionUrl)];
  return sandbox !== '' && production !== '' && sandbox !== production && sandbox !== host(DEFAULT_URLS.production) && production !== host(DEFAULT_URLS.sandbox);
}

export function isVerifyTemplate(value: string): boolean {
  return value.length <= 300 && /^https:\/\/([a-z0-9-]+\.)*kra\.go\.ke\/[!-~]*$/.test(value) && value.includes('{signature}') && isKraUrl(value.replace(/\{[a-z]+\}/g, 'x'));
}

/** The QR code's address for a receipt. */
export function verifyUrl(template: string, pin: string, branch: string, signature: string): string {
  return template.replace('{pin}', encodeURIComponent(pin)).replace('{branch}', encodeURIComponent(branch)).replace('{signature}', encodeURIComponent(signature));
}

/** Date and time as KRA writes it, in Kenya time (UTC+3): yyyyMMddHHmmss. */
export function kraTime(d: Date): string {
  return new Date(d.getTime() + 3 * 3_600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}
/** yyyyMMdd. */
export const kraDate = (iso: string) => iso.replace(/-/g, '');
/** KRA's yyyyMMddHHmmss (Kenya time) as an instant, or null. */
export function fromKraTime(value: unknown): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(value ?? ''));
  if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - 3 * 3_600_000;
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Cents as KRA's NUMBER(18,2). */
export const amount = (cents: number) => Math.round(cents) / 100;

// ------------------------------------------------------------------ answers

export interface OscuReply {
  resultCd: string;
  resultMsg: string;
  resultDt: string | null;
  data: Record<string, unknown> | null;
}

/** Why a call didn't succeed: `transient` is worth trying again on its own; the rest needs a person. */
export class OscuError extends Error {
  constructor(readonly code: string, message: string, readonly transient: boolean, readonly resultCd?: string) {
    super(message);
  }
}

/** KRA's own words, cut short and stripped of anything but plain text. */
function kraSaid(msg: unknown): string {
  const text = String(msg ?? '').replace(/[^\p{L}\p{N} .,:;'()/%-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return text ? ` KRA said: “${text}”.` : '';
}

/** Specification v2.0, section 4.18, in plain words. */
const RESULTS: Record<string, { words: string; transient: boolean }> = {
  '900': { words: 'KRA didn’t receive the PIN, branch or communication key. Check the eTIMS settings.', transient: false },
  '901': { words: 'KRA doesn’t recognise this device. Check the KRA PIN, branch ID and device serial number in the eTIMS settings.', transient: false },
  '902': { words: 'KRA says this device is already initialised. Enter the communication key from the first initialisation, or ask KRA to reset the device.', transient: false },
  '903': { words: 'KRA says only an OSCU device can be initialised this way. Check that KRA approved OSCU for this PIN and branch.', transient: false },
  '910': { words: 'KRA refused a detail of this document.', transient: false },
  '911': { words: 'KRA received an empty request.', transient: false },
  '912': { words: 'KRA refused the way the request was sent.', transient: false },
  '921': { words: 'KRA already has this sale and can’t take it again.', transient: false },
  '922': { words: 'KRA needs the sale before its invoice data.', transient: false },
  '990': { words: 'KRA’s limit on lookups was reached. Try again later.', transient: true },
  '991': { words: 'KRA had a problem saving it. Axyon will try again.', transient: true },
  '992': { words: 'KRA had a problem changing it. Axyon will try again.', transient: true },
  '993': { words: 'KRA had a problem removing it. Axyon will try again.', transient: true },
  '994': { words: 'KRA already has a document with this eTIMS invoice number.', transient: false },
  '995': { words: 'KRA had nothing to download.', transient: false },
  '999': { words: 'KRA had an unknown problem. Axyon will try again.', transient: true },
};

export function resultError(reply: OscuReply): OscuError {
  const known = RESULTS[reply.resultCd];
  const words = known?.words ?? `KRA answered with code ${reply.resultCd.replace(/[^0-9A-Za-z]/g, '').slice(0, 6) || 'none'}.`;
  return new OscuError(`KRA_${reply.resultCd.replace(/[^0-9A-Za-z]/g, '').slice(0, 6) || 'UNKNOWN'}`, `${words}${kraSaid(reply.resultMsg)}`, known?.transient ?? false, reply.resultCd);
}

// ------------------------------------------------------------------ calls

export interface Credentials {
  pin: string;
  branch: string;
  /** Absent only for initialisation, which is what returns it. */
  cmcKey?: string;
}

async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new OscuError('TOO_LARGE', 'KRA’s answer was larger than expected. Nothing was changed.', true);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One POST to OSCU. The PIN, branch and communication key travel as headers (the specification's
 * code 900 is "There is no Header information"); the PIN and branch are also in the body, as in its
 * samples. Redirects are refused, so nothing is ever passed on to another host.
 */
export async function oscuCall(deps: Pick<Deps, 'etimsFetch'>, baseUrl: string, path: string, creds: Credentials, body: Record<string, unknown>): Promise<OscuReply> {
  if (!isBaseUrl(baseUrl)) throw new OscuError('BAD_URL', 'The KRA address in the eTIMS settings isn’t an https address on kra.go.ke.', false);
  const url = new URL(path, baseUrl).toString();
  if (!isKraUrl(url)) throw new OscuError('BAD_URL', 'The KRA address in the eTIMS settings isn’t an https address on kra.go.ke.', false);
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', tin: creds.pin, bhfId: creds.branch };
  if (creds.cmcKey) headers.cmcKey = creds.cmcKey;
  const send = deps.etimsFetch ?? ((u: string, init: RequestInit) => fetch(u, init));
  let res: Response;
  try {
    res = await send(url, { method: 'POST', headers, body: JSON.stringify({ tin: creds.pin, bhfId: creds.branch, ...body }), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch (err) {
    const timeout = (err as { name?: string })?.name === 'TimeoutError';
    throw new OscuError(timeout ? 'TIMEOUT' : 'UNREACHABLE', timeout ? 'KRA didn’t answer in time. Axyon will try again.' : 'Axyon couldn’t reach KRA. Axyon will try again.', true);
  }
  const text = await readCapped(res, MAX_BYTES[path] ?? DEFAULT_MAX_BYTES);
  if (res.status >= 500 || res.status === 429 || res.status === 408) {
    throw new OscuError(`HTTP_${res.status}`, `KRA’s server answered with an error (${res.status}). Axyon will try again.`, true);
  }
  if (res.status !== 200) throw new OscuError(`HTTP_${res.status}`, `KRA refused the request (${res.status}). Check the eTIMS settings.`, false);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new OscuError('UNREADABLE', 'KRA’s answer couldn’t be read. Axyon will try again.', true);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.resultCd !== 'string') {
    throw new OscuError('UNREADABLE', 'KRA’s answer couldn’t be read. Axyon will try again.', true);
  }
  const data = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : null;
  return { resultCd: parsed.resultCd, resultMsg: String(parsed.resultMsg ?? ''), resultDt: typeof parsed.resultDt === 'string' ? parsed.resultDt : null, data };
}

/** A call that must succeed (000; 001 "no search result" counts for lookups). */
export async function oscuOk(deps: Pick<Deps, 'etimsFetch'>, baseUrl: string, path: string, creds: Credentials, body: Record<string, unknown>, opts: { emptyOk?: boolean } = {}) {
  const reply = await oscuCall(deps, baseUrl, path, creds, body);
  if (reply.resultCd === '000' || (opts.emptyOk && reply.resultCd === '001')) return reply;
  throw resultError(reply);
}

// ------------------------------------------------------------------ codes

/** Code classes used (specification v2.0, section 4). */
export const CODE_CLASSES = { taxType: '04', qtyUnit: '10', pkgUnit: '17', productType: '24', creditReason: '32' } as const;

/**
 * The lists Axyon needs, as printed in specification v2.0, section 4: used until the company fetches
 * KRA's own (which take over once fetched).
 */
export const BUILT_IN_CODES: Record<string, { code: string; name: string; extra?: string }[]> = {
  [CODE_CLASSES.taxType]: [
    { code: 'A', name: 'A-Exempt', extra: '0' }, { code: 'B', name: 'B-16.00%', extra: '16' }, { code: 'C', name: 'C-0%', extra: '0' },
    { code: 'D', name: 'D-Non-VAT', extra: '0' }, { code: 'E', name: 'E-8%', extra: '8' },
  ],
  [CODE_CLASSES.productType]: [{ code: '1', name: 'Raw Material' }, { code: '2', name: 'Finished Product' }, { code: '3', name: 'Service without stock' }],
  [CODE_CLASSES.creditReason]: [
    { code: '01', name: 'Missing quantity' }, { code: '02', name: 'Missing data' }, { code: '03', name: 'Damaged' },
    { code: '04', name: 'Wasted' }, { code: '05', name: 'Raw material shortage' }, { code: '06', name: 'Refund' },
  ],
  [CODE_CLASSES.pkgUnit]: [
    ['AM', 'Ampoule'], ['BA', 'Barrel'], ['BC', 'Bottlecrate'], ['BE', 'Bundle'], ['BF', 'Balloon, non-protected'], ['BG', 'Bag'], ['BJ', 'Bucket'],
    ['BK', 'Basket'], ['BL', 'Bale'], ['BQ', 'Bottle, protected cylindrical'], ['BR', 'Bar'], ['BV', 'Bottle, bulbous'], ['BZ', 'Bag'], ['CA', 'Can'],
    ['CH', 'Chest'], ['CJ', 'Coffin'], ['CL', 'Coil'], ['CR', 'Wooden box, wooden case'], ['CS', 'Cassette'], ['CT', 'Carton'], ['CTN', 'Container'],
    ['CY', 'Cylinder'], ['DR', 'Drum'], ['GT', 'Extra countable item'], ['HH', 'Hand baggage'], ['IZ', 'Ingots'], ['JR', 'Jar'], ['JU', 'Jug'],
    ['JY', 'Jerry can, cylindrical'], ['KZ', 'Canester'], ['LZ', 'Logs, in bundle'], ['NT', 'Net'], ['OU', 'Non-exterior packaging unit'],
    ['PD', 'Poddon'], ['PG', 'Plate'], ['PI', 'Pipe'], ['PO', 'Pilot'], ['PU', 'Traypack'], ['RL', 'Reel'], ['RO', 'Roll'], ['RZ', 'Rods, in bundle'],
    ['SK', 'Skeletoncase'], ['TY', 'Tank, cylindrical'], ['VG', 'Bulk, gas'], ['VL', 'Bulk, liquid'], ['VO', 'Bulk, solid, large particles'],
    ['VQ', 'Bulk, gas (liquefied)'], ['VR', 'Bulk, solid, granular particles'], ['VT', 'Extra bulk item'], ['VY', 'Bulk, fine particles'],
    ['ML', 'Mills'], ['TN', 'TAN'],
  ].map(([code, name]) => ({ code: code!, name: name! })),
  [CODE_CLASSES.qtyUnit]: [
    ['4B', 'Pair'], ['AV', 'Cap'], ['BA', 'Barrel'], ['BE', 'Bundle'], ['BG', 'Bag'], ['BL', 'Block'], ['BLL', 'Barrel (petroleum)'], ['BX', 'Box'],
    ['CA', 'Can'], ['CEL', 'Cell'], ['CMT', 'Centimetre'], ['CR', 'Carat'], ['DR', 'Drum'], ['DZ', 'Dozen'], ['GLL', 'Gallon'], ['GRM', 'Gram'],
    ['GRO', 'Gross'], ['KG', 'Kilogram'], ['KTM', 'Kilometre'], ['KWT', 'Kilowatt'], ['L', 'Litre'], ['LBR', 'Pound'], ['LK', 'Link'], ['LTR', 'Litre'],
    ['M', 'Metre'], ['M2', 'Square metre'], ['M3', 'Cubic metre'], ['MGM', 'Milligram'], ['MTR', 'Metre'], ['MWT', 'Megawatt hour'], ['NO', 'Number'],
    ['NX', 'Part per thousand'], ['PA', 'Packet'], ['PG', 'Plate'], ['PR', 'Pair'], ['RL', 'Reel'], ['RO', 'Roll'], ['SET', 'Set'], ['ST', 'Sheet'],
    ['TNE', 'Tonne'], ['TU', 'Tube'], ['U', 'Pieces/item'], ['YRD', 'Yard'],
  ].map(([code, name]) => ({ code: code!, name: name! })),
};

// ------------------------------------------------------------------ sales

export type TaxType = 'A' | 'B' | 'C' | 'D' | 'E';

export interface SaleLine {
  itemCode: string;
  itemClass: string;
  name: string;
  pkgUnit: string;
  qtyUnit: string;
  /** Quantity sold; with `unitPrice` (VAT included, cents), or 1 with the line total. */
  quantity: number;
  unitPrice: number;
  /** The line's total with VAT, in KES cents. */
  gross: number;
  /** The VAT in it, in KES cents. */
  vat: number;
  taxType: TaxType;
}

export interface SaleInput {
  /** Axyon's number, as printed (INV-2026-0012). */
  traderNumber: string;
  invcNo: number;
  /** The sale's invcNo, for a credit note; 0 for a sale. */
  orgInvcNo: number;
  receiptType: 'S' | 'R';
  creditReason: string | null;
  /** yyyy-mm-dd: the invoice's date (for a credit note, the credit note's). */
  saleDate: string;
  /** When the document was confirmed (issued) and published. */
  confirmedAt: Date;
  customerPin: string | null;
  customerName: string;
  tradeName: string | null;
  address: string | null;
  remark: string | null;
  lines: SaleLine[];
  /** Rate per tax type, in percent. */
  rates: Record<TaxType, number>;
}

const TAX_TYPES: TaxType[] = ['A', 'B', 'C', 'D', 'E'];
const cut = (s: string | null | undefined, n: number) => (s ? s.replace(/\s+/g, ' ').trim().slice(0, n) || null : null);

/**
 * TrnsSalesSaveWrReq (specification v2.0, section 3.3.6.1). Amounts include VAT, as in KRA's sample:
 * each line's taxable amount is its total with VAT, and its tax is the VAT in it.
 */
export function saleRequest(s: SaleInput): Record<string, unknown> {
  const by = Object.fromEntries(TAX_TYPES.map((t) => [t, { taxable: 0, tax: 0 }])) as Record<TaxType, { taxable: number; tax: number }>;
  for (const l of s.lines) {
    by[l.taxType].taxable += l.gross;
    by[l.taxType].tax += l.vat;
  }
  const totalTaxable = s.lines.reduce((t, l) => t + l.gross, 0);
  const totalTax = s.lines.reduce((t, l) => t + l.vat, 0);
  const at = kraTime(s.confirmedAt);
  const credit = s.receiptType === 'R';
  return {
    trdInvcNo: s.traderNumber.slice(0, 50),
    invcNo: s.invcNo,
    orgInvcNo: s.orgInvcNo,
    custTin: s.customerPin,
    custNm: cut(s.customerName, 60),
    salesTyCd: 'N',
    rcptTyCd: s.receiptType,
    // Issued on credit: the client pays later (specification 4.11, 02).
    pmtTyCd: '02',
    salesSttsCd: '02',
    cfmDt: at,
    salesDt: kraDate(s.saleDate),
    stockRlsDt: null,
    cnclReqDt: null,
    cnclDt: null,
    rfdDt: credit ? at : null,
    rfdRsnCd: credit ? s.creditReason : null,
    totItemCnt: s.lines.length,
    ...Object.fromEntries(TAX_TYPES.flatMap((t) => [[`taxblAmt${t}`, amount(by[t].taxable)], [`taxRt${t}`, s.rates[t]], [`taxAmt${t}`, amount(by[t].tax)]])),
    totTaxblAmt: amount(totalTaxable),
    totTaxAmt: amount(totalTax),
    totAmt: amount(totalTaxable),
    prchrAcptcYn: 'N',
    remark: cut(s.remark, 400),
    // The person is not named to KRA: the system that issued it is.
    regrId: 'axyon',
    regrNm: 'Axyon',
    modrId: 'axyon',
    modrNm: 'Axyon',
    receipt: {
      custTin: s.customerPin,
      custMblNo: null,
      rcptPbctDt: at,
      trdeNm: cut(s.tradeName, 20),
      adrs: cut(s.address, 200),
      topMsg: null,
      btmMsg: null,
      prchrAcptcYn: 'N',
    },
    itemList: s.lines.map((l, i) => ({
      itemSeq: i + 1,
      itemClsCd: l.itemClass,
      itemCd: l.itemCode,
      itemNm: cut(l.name, 200) ?? l.itemCode,
      bcd: null,
      pkgUnitCd: l.pkgUnit,
      pkg: l.quantity,
      qtyUnitCd: l.qtyUnit,
      qty: l.quantity,
      prc: amount(l.unitPrice),
      splyAmt: amount(l.gross),
      dcRt: 0,
      dcAmt: 0,
      isrccCd: null,
      isrccNm: null,
      isrcRt: null,
      isrcAmt: null,
      taxTyCd: l.taxType,
      taxblAmt: amount(l.gross),
      taxAmt: amount(l.vat),
      totAmt: amount(l.gross),
    })),
  };
}

export interface ItemRegistration {
  itemCode: string;
  itemClass: string;
  itemType: string;
  name: string;
  origin: string;
  pkgUnit: string;
  qtyUnit: string;
  taxType: TaxType;
  /** Default price with VAT, cents. */
  price: number;
}

/** ItemSaveReq (specification v2.0, section 3.3.3.2). */
export function itemRequest(i: ItemRegistration): Record<string, unknown> {
  return {
    itemCd: i.itemCode,
    itemClsCd: i.itemClass,
    itemTyCd: i.itemType,
    itemNm: cut(i.name, 200) ?? i.itemCode,
    itemStdNm: null,
    orgnNatCd: i.origin,
    pkgUnitCd: i.pkgUnit,
    qtyUnitCd: i.qtyUnit,
    taxTyCd: i.taxType,
    btchNo: null,
    bcd: null,
    dftPrc: amount(i.price),
    grpPrcL1: null,
    grpPrcL2: null,
    grpPrcL3: null,
    grpPrcL4: null,
    grpPrcL5: null,
    addInfo: null,
    sftyQty: null,
    isrcAplcbYn: 'N',
    useYn: 'Y',
    regrId: 'axyon',
    regrNm: 'Axyon',
    modrId: 'axyon',
    modrNm: 'Axyon',
  };
}

/** What changes an item at KRA: registered again when any of it differs. */
export const itemFingerprint = (i: ItemRegistration) => [i.itemClass, i.itemType, i.origin, i.pkgUnit, i.qtyUnit, i.taxType, cut(i.name, 200), i.price].join('|').slice(0, 600);

/** Control data from a sale's answer (TrnsSalesSaveWrRes). Keys in KRA's sample carry stray spaces; both spellings are read. */
export function controlData(reply: OscuReply) {
  const d = reply.data ?? {};
  const get = (k: string) => d[k] ?? d[`${k} `];
  const rcptNo = Number(get('curRcptNo'));
  const totalNo = Number(get('totRcptNo'));
  const internal = String(get('intrlData') ?? '').trim();
  const signature = String(get('rcptSign') ?? '').trim();
  const time = fromKraTime(get('sdcDateTime'));
  const ok = Number.isSafeInteger(rcptNo) && rcptNo > 0 && /^[A-Za-z0-9+/=_-]{1,100}$/.test(internal) && /^[A-Za-z0-9+/=_-]{1,100}$/.test(signature) && time;
  if (!ok) throw new OscuError('NO_CONTROL_DATA', 'KRA accepted the request but its answer had no complete receipt data. Axyon will try again.', true);
  return { rcptNo, totalRcptNo: Number.isSafeInteger(totalNo) && totalNo > 0 ? totalNo : null, internalData: internal, signature, sdcTime: time };
}
