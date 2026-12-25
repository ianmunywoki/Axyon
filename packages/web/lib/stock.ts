// Goods and stock, and purchase orders: what the API sends (services/stock.ts and purchasing.ts).
// Prices, costs and values are present only for people who see money; the storekeeper gets quantities.

export interface StockItemRow {
  id: string; name: string; sku: string | null; description: string | null; unit: string | null; kind: 'stocked' | 'non_stocked'; active: boolean;
  reorderLevel: number | null; reorderQuantity: number | null; trackBatches: boolean; trackExpiry: boolean; trackSerials: boolean;
  onHand: number; locations: { locationId: string; quantity: number }[]; onOrder: number; soldInWindow: number; daysLeft: number | null; belowReorder: boolean;
  salePrice?: number; purchasePrice?: number | null; vat?: string; incomeAccount?: string; inventoryAccount?: string | null; costAccount?: string | null; value?: number;
  /** KRA's codes for eTIMS, once set (the same shape services carry). */
  kra?: import('./etims').KraCodes | null;
}
export interface StockCan { edit: boolean; move: boolean; approve: boolean; opening: boolean }
export interface StockList { items: StockItemRow[]; windowDays: number; seesMoney: boolean; totalValue?: number; can: StockCan }
export interface StockMovement {
  id: string; itemId: string; item: string; locationId: string; location: string; kind: string; quantity: number; batch: string | null; expiresOn: string | null;
  serial: string | null; sourceType: string; sourceId: string; date: string; by: string; value?: number;
}
export interface StockItemDetail extends StockItemRow {
  lots: { locationId: string; batch: string | null; serial: string | null; expiresOn: string | null; quantity: number }[];
  movements: StockMovement[]; seesMoney: boolean; can: StockCan;
}
export interface StockLocation { id: string; name: string; kind: string; main: boolean; active: boolean; itemsHeld: number }
/** "Wanjiru", "Wanjiru and Otieno", "Wanjiru, Otieno and Amina". */
export const nameList = (names: string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export interface StockSettings { enabled: boolean; valuation: 'average' | 'fifo'; allowNegative: boolean; valuationFixed: boolean; canChange: boolean;
  /** Only the company's registered owner lets stock go below zero. */
  canAllowNegative: boolean;
  /** What an invoice prints about its goods. */
  invoiceSerials: boolean; invoiceLocation: boolean }

export interface CountLine {
  itemId: string; item: string; sku: string | null; unit: string | null; batch: string | null; serial: string | null; expiresOn: string | null;
  expected: number | null; counted: number | null; difference: number; value?: number;
}
export interface StockCount {
  id: string; number: string; kind: 'count' | 'adjustment'; locationId: string; location: string; status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled';
  date: string; reason: string | null; countedBy: string;
  /** You started it, changed it, or handed it in. */
  mine: boolean;
  /** Everyone other than the starter who has changed the draft; and who handed it in, when that is not the starter. */
  changedBy: string[]; handedInBy: string | null;
  submittedAt: string | null; decidedBy: string | null; decidedAt: string | null; note: string | null;
  differences: number; lineCount: number; value?: number; netValue?: number; overLimit: boolean; canEdit: boolean; canDecide: boolean; lines?: CountLine[];
}
export interface CountList { counts: StockCount[]; limit: number; canStart: boolean; canApprove: boolean }

export interface OrderSummary {
  id: string; number: string; supplierId: string; supplier: string; supplierCode: string; locationId: string; deliverTo: string; status: OrderStatus;
  orderDate: string; expectedOn: string | null; net: number; vat: number; gross: number; raisedBy: string; lineCount: number;
}
export type OrderStatus = 'draft' | 'approved' | 'sent' | 'part_received' | 'received' | 'billed' | 'cancelled';
export interface OrderLine {
  line: number; itemId: string | null; stocked: boolean; description: string; quantity: number; unitPrice: number; vat: string; account: string; net: number;
  received: number; billed: number;
}
export interface OrderDetail extends OrderSummary {
  notes: string | null; approvedBy: string | null; approvedAt: string | null; sentAt: string | null; cancelReason: string | null; raisedByYou: boolean;
  /** Everyone other than the raiser who has changed the draft; none of them can approve it either. */
  changedBy: string[]; changedByYou: boolean;
  lines: OrderLine[];
  receipts: { id: string; number: string; date: string; location: string; value: number; by: string; lines: { line: number; quantity: number }[] }[];
  bills: { id: string; number: string; date: string; gross: number; status: string; matchStatus: string }[];
  can: { edit: boolean; approve: boolean; send: boolean; cancel: boolean; receive: boolean; bill: boolean };
}
export interface OrderList { orders: OrderSummary[]; canRaise: boolean; canApprove: boolean }
export interface OrderOptions {
  suppliers: { id: string; name: string; code: string; defaultAccount: string | null }[];
  items: { id: string; name: string; sku: string | null; unit: string | null; kind: string; purchasePrice: number | null; vat: string; wholeUnits: boolean }[];
  locations: { id: string; name: string; main: boolean }[];
  accounts: { code: string; name: string }[];
}
export interface ReceivingOrder {
  id: string; number: string; supplier: string; status: OrderStatus; orderDate: string; expectedOn: string | null; locationId: string; deliverTo: string;
  lines: {
    line: number; itemId: string | null; description: string; sku: string | null; unit: string | null; stocked: boolean; ordered: number; received: number; toCome: number;
    trackBatches: boolean; trackExpiry: boolean; trackSerials: boolean;
  }[];
}

export const ORDER_STATUS: Record<OrderStatus, { label: string; tone: '' | 'tone-success' | 'tone-warning' | 'tone-critical' | 'tone-axis' }> = {
  draft: { label: 'Waiting for approval', tone: 'tone-warning' },
  approved: { label: 'Approved', tone: 'tone-axis' },
  sent: { label: 'Sent', tone: 'tone-axis' },
  part_received: { label: 'Part received', tone: 'tone-warning' },
  received: { label: 'Received', tone: 'tone-success' },
  billed: { label: 'Billed', tone: 'tone-success' },
  cancelled: { label: 'Cancelled', tone: '' },
};
export const ORDER_RANK: Record<OrderStatus, number> = { draft: 0, approved: 1, sent: 2, part_received: 3, received: 4, billed: 5, cancelled: 6 };

export const COUNT_STATUS: Record<StockCount['status'], { label: string; tone: string }> = {
  draft: { label: 'Being counted', tone: '' },
  submitted: { label: 'Waiting for approval', tone: 'tone-warning' },
  approved: { label: 'Approved', tone: 'tone-success' },
  rejected: { label: 'Rejected', tone: 'tone-critical' },
  cancelled: { label: 'Cancelled', tone: '' },
};

export const MOVEMENT_WORDS: Record<string, string> = {
  opening: 'Opening stock', received: 'Received', sold: 'Sold', returned: 'Returned by a client', transferred: 'Moved', adjusted: 'Adjusted', counted: 'Count difference',
};
export const LOCATION_KINDS: Record<string, string> = { store: 'Store', shop: 'Shop', van: 'Van', other: 'Other' };

/** A quantity as people write it: up to three decimal places, none when whole. */
export const qty = (n: number) => n.toLocaleString('en-KE', { maximumFractionDigits: 3 });
/** Things people count one by one. Units are typed freely; any other (kg, litres, a word of the company's own) stays as typed. */
const COUNTED = new Set(['piece', 'card', 'ream', 'box', 'bag', 'sack', 'set', 'roll', 'pack', 'packet', 'carton', 'crate', 'bottle', 'unit', 'item', 'pair', 'sheet', 'drum', 'tin', 'bundle', 'licence', 'metre', 'litre', 'kilogram', 'gram', 'tonne']);
/** The unit as said of this many: "piece" for 1, "pieces" for 12, "kg" for either. */
export const unitFor = (n: number, unit: string) => (n !== 1 && COUNTED.has(unit.toLowerCase()) ? `${unit}${unit.toLowerCase() === 'box' ? 'es' : 's'}` : unit);
/** The number and its unit: "1 piece", "12 pieces", "2.5 kg", or just the number where the item has no unit. */
export const qtyUnit = (n: number, unit: string | null | undefined): string => (unit ? `${qty(n)} ${unitFor(n, unit)}` : qty(n));
/** A quantity typed into a form: a number of zero or more with at most three decimal places, or null. */
export function parseQuantity(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  if (!t || !/^\d+(\.\d{1,3})?$/.test(t)) return null;
  return Number(t);
}

/** "9 days", "about 3 weeks", "about 4 months": how long stock will last. */
export function coverWords(days: number): string {
  if (days <= 0) return 'none left';
  if (days < 14) return `${days} day${days === 1 ? '' : 's'}`;
  if (days < 60) return `about ${Math.round(days / 7)} weeks`;
  if (days < 730) return `about ${Math.round(days / 30)} months`;
  return 'over 2 years';
}
