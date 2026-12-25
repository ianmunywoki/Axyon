// Assets, small items, custody and vehicles: what the API sends, and the words the pages use.

import { parseMoney } from './money';

export type AssetKind = 'computers' | 'furniture' | 'vehicles' | 'machinery' | 'office_equipment' | 'other';
export type Condition = 'new' | 'good' | 'fair' | 'poor' | 'broken';
export type Method = 'straight_line' | 'reducing_balance';
export type RenewalWhat = 'insurance' | 'inspection' | 'service' | 'warranty';

export interface Renewal { assetId: string; tag: string; name: string; what: RenewalWhat; date: string | null; days: number | null; km?: number }
export interface Holder { custodyId: string; employeeId: string; name: string; since: string }

export interface Category {
  id: string; name: string; kind: AssetKind; method: Method; lifeMonths: number | null; rateBp: number | null;
  assetAccount: string; accumulatedAccount: string; expenseAccount: string; taxClass: string | null; standard: boolean; archived: boolean; assets: number;
}

export interface Asset {
  id: string; tag: string; name: string; categoryId: string; category: string; kind: AssetKind; serialNumber: string | null;
  cost: number; residual: number; accumulated: number; bookValue: number; acquiredOn: string; origin: 'bill' | 'opening' | 'owner' | 'paid'; location: string | null; condition: Condition;
  warrantyEnd: string | null; insuranceEnd: string | null; status: 'active' | 'disposed'; disposedOn: string | null; depreciatedThrough: string | null;
  holder: Holder | null; registration: string | null; disposalPending: boolean; renewals: Renewal[];
}

export interface BillLineToRegister { billId: string; billNumber: string; billDate: string; supplier: string; line: number; description: string; account: string; cost: number }

export interface AssetList {
  today: string;
  assets: Asset[];
  categories: Category[];
  totals: { count: number; cost: number; accumulated: number; bookValue: number };
  books: { account: string; name: string; register: number; ledger: number; agrees: boolean }[];
  limit: number;
  toRegister: BillLineToRegister[];
  disposalsWaiting: number;
  can: { add: boolean; addOpening: boolean; edit: boolean; approve: boolean };
}

/** An asset with no bill: the owners put it in, or it was paid for straight from a money account. */
export interface Addition {
  id: string; kind: 'owner' | 'paid'; name: string; category: string; cost: number; residual: number; acquiredOn: string; entryDate: string; paidFrom: string | null; reference: string | null;
  reason: string; serialNumber: string | null; status: 'pending' | 'approved' | 'declined' | 'withdrawn'; requestedBy: string; requestedAt: string; decidedBy: string | null; decidedAt: string | null;
  note: string | null; assetId: string | null; mine: boolean; canDecide: boolean; canWithdraw: boolean;
}
export interface AdditionList {
  additions: Addition[]; accounts: { id: string; name: string }[]; limit: number;
  /** The first day still open in the books, or null. */
  openFrom: string | null;
  /** Recorded at once (the company's owner), or sent for someone else to approve. */
  alone: boolean; can: { add: boolean };
}

export interface CategoryList {
  categories: Category[];
  accounts: Record<'asset' | 'accumulated' | 'expense', { code: string; name: string }[]>;
  taxClasses: { key: string; name: string; rateBp: number; firstYearBp: number | null }[];
  can: { edit: boolean };
}

export interface BillLine {
  billId: string; billNumber: string; billDate: string; supplierId: string; supplier: string; line: number; description: string; account: string; cost: number;
  alreadyAsset: boolean; limit: number;
}

export interface Disposal {
  id: string; assetId: string; kind: 'sale' | 'write_off'; date: string; proceeds: number; vat: string; channel: 'bank' | 'mpesa' | null; reason: string;
  status: 'pending' | 'approved' | 'declined' | 'withdrawn'; requestedBy: string; requestedAt: string; decidedBy: string | null; decidedAt: string | null; note: string | null;
  bookValue: number | null; gain: number | null; vatAmount: number | null; mine: boolean; canDecide: boolean; canWithdraw: boolean;
}

export interface CustodyRecord {
  id: string; kind: 'asset' | 'item'; assetId: string | null; itemId: string | null; tag: string | null; name: string; serialNumber: string | null;
  assignedOn: string; conditionOut: string; note: string | null; returnedOn: string | null; conditionIn: string | null; returnNote: string | null;
}

export interface VehicleDetails {
  registration: string; logbookNumber: string | null; makeModel: string | null; inspectionDue: string | null; serviceDueOn: string | null;
  serviceDueKm: number | null; odometerKm: number | null; ratePerKm: number | null;
}
export interface FuelEntry { id: string; date: string; litres: number; amount: number; odometerKm: number | null; claimId: string | null; voucherId: string | null; note: string | null }
export interface Trip {
  id: string; date: string; startKm: number; endKm: number; km: number; purpose: string; driver: string | null; projectId: string | null; project: string | null;
  billable: boolean; ratePerKm: number | null; amount: number;
  /** On an invoice already; which one, for people who see invoices. */
  billed: boolean; invoice: { id: string; number: string } | null; clientId: string | null;
}

export interface AssetDetail {
  asset: Asset & {
    notes: string | null; supplier: string | null; bill: { id: string; number: string; line: number } | null; method: Method; lifeMonths: number | null; rateBp: number | null;
    openingAccumulated: number; fullyDepreciatedIn: string | null;
  };
  charged: { month: string; amount: number; postedOn: string; atDisposal: boolean }[];
  upcoming: { month: string; amount: number; bookValue: number }[];
  custody: { id: string; employeeId: string; name: string; assignedOn: string; conditionOut: string; note: string | null; returnedOn: string | null; conditionIn: string | null; returnNote: string | null }[];
  disposals: Disposal[];
  vehicle: { details: VehicleDetails | null; fuel: FuelEntry[]; trips: Trip[] } | null;
  isVehicle: boolean;
  can: { edit: boolean; log: boolean; seeBill: boolean; seeProjects: boolean; billMileage: boolean };
}

export interface DepreciationData {
  thisMonth: string;
  latest: string | null;
  next: string | null;
  preview: { month: string; total: number; assets: { id: string; tag: string; name: string; category: string; amount: number; months: number }[]; locked: boolean } | null;
  lockedThrough: string | null;
  runs: {
    id: string; month: string; status: 'posted' | 'undone'; total: number; assets: number; by: string; at: string;
    undoneBy: string | null; undoneAt: string | null; undoReason: string | null; posted: boolean; canUndo: boolean;
  }[];
  can: { run: boolean };
}

export interface TaxLine {
  id: string; tag: string; name: string; category: string; acquiredOn: string; cost: number; disposedOn: string | null;
  taxClass: { key: string; name: string; rateBp: number; firstYearBp: number | null } | null;
  bookDepreciation: number; bookGain: number | null; writtenDownStart: number | null; allowance: number | null; writtenDownEnd: number | null; balancing: number | null;
}
export interface TaxData {
  year: number;
  years: number[];
  lines: TaxLine[];
  totals: { bookDepreciation: number; allowance: number; balancing: number; bookGain: number; difference: number };
  unclassified: number;
  smallItems: { count: number; cost: number; rateBp: number };
  rules: { id: string; status: 'approved' | 'draft-unreviewed'; effectiveFrom: string; sources: { title: string; url: string; checked: string; note: string }[]; openQuestions: string[] };
}

export interface EquipmentItem {
  id: string; name: string; serialNumber: string | null; cost: number | null; acquiredOn: string | null; location: string | null; condition: Condition; notes: string | null;
  status: 'in_use' | 'retired'; holder: Holder | null;
}
export interface EquipmentList { items: EquipmentItem[]; limit: number; can: { add: boolean; edit: boolean } }

export interface VehicleRow {
  id: string; tag: string; name: string; status: 'active' | 'disposed'; registration: string | null; makeModel: string | null; insuranceEnd: string | null; inspectionDue: string | null;
  serviceDueOn: string | null; serviceDueKm: number | null; odometerKm: number | null; holder: string | null;
  fuelThisYear: number; litresThisYear: number; kmThisYear: number; billableThisYear: number;
  /** Billable trips not on an invoice yet, whatever the year. */
  toBill: number;
}
export interface VehicleList { today: string; vehicles: VehicleRow[]; can: { edit: boolean; log: boolean } }

export interface EmployeeCustody { holding: CustodyRecord[]; returned: CustodyRecord[]; canManage: boolean }
export interface MyEquipment { linked: boolean; holding: CustodyRecord[] }

// ------------------------------------------------------------------ words

type Tone = 'success' | 'warning' | 'neutral' | 'critical';
export const CONDITION: Record<Condition, { label: string; tone: Tone }> = {
  new: { label: 'New', tone: 'success' },
  good: { label: 'Good', tone: 'success' },
  fair: { label: 'Fair', tone: 'neutral' },
  poor: { label: 'Poor', tone: 'warning' },
  broken: { label: 'Broken', tone: 'critical' },
};
/** A recorded condition in the words the page uses; one from a list since changed stays as recorded. */
export const conditionWord = (c: string) => (Object.hasOwn(CONDITION, c) ? CONDITION[c as Condition].label : c);
export const CONDITIONS = Object.keys(CONDITION) as Condition[];

export const KIND: Record<AssetKind, string> = {
  computers: 'Computers', furniture: 'Furniture', vehicles: 'Vehicles', machinery: 'Machinery', office_equipment: 'Office equipment', other: 'Other',
};

export const RENEWAL: Record<RenewalWhat, string> = { insurance: 'Insurance', inspection: 'Inspection', service: 'Service', warranty: 'Warranty' };

/** "Insurance ends in 13 days", "Inspection was due 7 days ago", "Service due in 650 km". */
export function renewalWords(r: Pick<Renewal, 'what' | 'days' | 'km'>): string {
  const ends = r.what === 'insurance' || r.what === 'warranty';
  if (r.days === null) return `${RENEWAL[r.what]} due in ${(r.km ?? 0) <= 0 ? '0' : (r.km ?? 0).toLocaleString('en-KE')} km`;
  const n = Math.abs(r.days);
  const days = `${n} ${n === 1 ? 'day' : 'days'}`;
  if (r.days < 0) return ends ? `${RENEWAL[r.what]} ended ${days} ago` : `${RENEWAL[r.what]} was due ${days} ago`;
  if (r.days === 0) return ends ? `${RENEWAL[r.what]} ends today` : `${RENEWAL[r.what]} is due today`;
  return ends ? `${RENEWAL[r.what]} ends in ${days}` : `${RENEWAL[r.what]} due in ${days}`;
}

/** Status only: red once overdue, amber within 30 days or by mileage, plain after that. */
export const renewalTone = (r: Pick<Renewal, 'days'>): 'critical' | 'warning' | 'neutral' =>
  r.days === null ? 'warning' : r.days < 0 ? 'critical' : r.days <= 30 ? 'warning' : 'neutral';

/** "Straight line over 3 years", "Straight line over 30 months", "Reducing balance at 30% a year". */
export function methodWords(c: { method: Method; lifeMonths: number | null; rateBp: number | null }): string {
  if (c.method === 'reducing_balance') return `Reducing balance at ${Number(((c.rateBp ?? 0) / 100).toFixed(2))}% a year`;
  const m = c.lifeMonths ?? 0;
  if (m > 0 && m % 12 === 0) return `Straight line over ${m / 12} ${m === 12 ? 'year' : 'years'}`;
  return `Straight line over ${m} ${m === 1 ? 'month' : 'months'}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2026-11" → "November 2026". Anything else comes back as it was. */
export function monthName(ym: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  const name = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && name ? `${name} ${m[1]}` : ym;
}

/** A typed amount in shillings as cents, or null when it is empty or not an amount above zero. */
export function toCents(input: string): number | null {
  if (!input.trim()) return null;
  const c = parseMoney(input);
  return c !== null && c > 0 ? c : null;
}

/** A whole number of kilometres from a typed reading ("59,200"), or null. */
export function toKm(input: string): number | null {
  const t = input.replace(/[,\s]/g, '');
  return /^\d{1,7}$/.test(t) ? Number(t) : null;
}
