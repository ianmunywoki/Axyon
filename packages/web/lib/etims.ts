// eTIMS (KRA) in the web app: the shapes the API sends, and the words for them.

export type EtimsMode = 'sandbox' | 'production';
export const MODE_LABEL: Record<'off' | EtimsMode, string> = { off: 'Off', sandbox: 'Sandbox', production: 'Production' };

/** What KRA returned for a document: printed on it, with the QR code. */
export interface EtimsControl {
  receiptNo: number;
  totalReceipts: number | null;
  internalData: string;
  signature: string;
  sdcId: string;
  mrcNo: string | null;
  time: string;
  qrUrl: string;
}

export interface EtimsSubmission {
  id: string;
  mode: EtimsMode;
  kind: 'sale' | 'credit_note';
  status: 'queued' | 'sent';
  invcNo: number;
  attempts: number;
  lastError: string | null;
  lastErrorCode: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  queuedAt: string;
  sentAt: string | null;
  control: EtimsControl | null;
  reported: { currency: string; net: number; vat: number; gross: number; rate?: number; rateSource?: string; rateDate?: string } | null;
}

/** eTIMS as an invoice or credit note carries it. */
export interface EtimsOnDocument {
  mode: 'off' | EtimsMode;
  submission: EtimsSubmission | null;
  manualNumber: string | null;
  currency: string;
  rate: { rate: number; source: 'entered' | 'cbk'; date: string } | null;
}

/** As printed: from the API's document, or from the client's link. */
export interface DocEtims {
  mode?: EtimsMode;
  receiptNo?: number;
  totalReceipts?: number | null;
  internalData?: string;
  signature?: string;
  sdcId?: string;
  mrcNo?: string | null;
  time?: string;
  qrUrl?: string;
  manualNumber?: string | null;
}

/** What a document prints about eTIMS, or null when there is nothing yet. */
export function docEtims(e: EtimsOnDocument | null | undefined): DocEtims | null {
  if (!e) return null;
  if (e.submission?.control) return { mode: e.submission.mode, ...e.submission.control };
  return e.manualNumber ? { manualNumber: e.manualNumber } : null;
}

export interface KraCodes {
  itemCode: string;
  itemClass: string;
  itemType: '1' | '2' | '3';
  pkgUnit: string;
  qtyUnit: string;
  taxType: 'A' | 'B' | 'C' | 'D' | 'E';
  origin: string;
}

export interface EtimsCodes {
  mode: 'off' | EtimsMode;
  fromKra: boolean;
  fetchedAt: string | null;
  itemClasses: number;
  taxTypes: { code: string; name: string }[];
  pkgUnits: { code: string; name: string }[];
  qtyUnits: { code: string; name: string }[];
  productTypes: { code: string; name: string }[];
  creditReasons: { code: string; name: string }[];
}

export interface EtimsDevice {
  hasKey: boolean;
  keySource: 'initialised' | 'entered' | null;
  ready: boolean;
  stale: boolean;
  sdcId: string | null;
  mrcNo: string | null;
  taxpayerName: string | null;
  branchName: string | null;
  initialisedAt: string | null;
}

export interface EtimsSettings {
  mode: 'off' | EtimsMode;
  kraPin: string | null;
  companyPin: string | null;
  vatRegistered: boolean;
  branchId: string;
  deviceSerial: string | null;
  urls: Record<EtimsMode, string>;
  verifyUrls: Record<EtimsMode, string>;
  defaults: { urls: Record<EtimsMode, string>; verifyUrls: Record<EtimsMode, string> };
  defaultItem: { itemClass: string | null; pkgUnit: string; qtyUnit: string };
  devices: Record<EtimsMode, EtimsDevice>;
  codes: Partial<Record<'codes' | 'itemClasses', { fetchedAt: string; mode: string; count: number }>>;
  queue: { waiting: number; failed: number; sent: number };
}

export interface EtimsQueue {
  mode: 'off' | EtimsMode;
  today: string;
  canSend: boolean;
  summary: { waiting: number; failed: number; sent: number; sentToday: number };
  days: { day: string; sent: number; waiting: number }[];
  submissions: (EtimsSubmission & { document: string; invoice: { id: string; number: string }; creditNoteId: string | null; client: string; gross: number })[];
}

/** KRA's reasons for a credit note (OSCU specification, section 4.17). */
export const CREDIT_REASONS: { code: string; name: string }[] = [
  { code: '06', name: 'Refund' }, { code: '02', name: 'Missing data (a detail on the invoice was wrong)' }, { code: '01', name: 'Missing quantity' },
  { code: '03', name: 'Damaged' }, { code: '04', name: 'Wasted' }, { code: '05', name: 'Raw material shortage' },
];

/** When, in Kenya, to the minute: 17 Dec 2026, 11:05. */
export function kenyaDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
}
