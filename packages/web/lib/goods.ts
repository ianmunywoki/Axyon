// Goods and mileage on an invoice: what the API sends the editor, and the words the page prints.
// The same words as services/stock.ts (goodsDetail) puts on the invoice when it is issued.

import { formatDate } from './money';

export interface GoodsPlace { id: string; name: string; main: boolean; onHand: number; serials: string[] }
/** Where one item can leave from (GET /invoices/goods). */
export interface GoodsInfo { stocked: boolean; trackSerials: boolean; unit: string | null; places: GoodsPlace[]; print: { serials: boolean; location: boolean } }

export interface TripLine {
  vehicle: string; projectId: string; project: string; projectCode: string; rate: number; km: number; amount: number; from: string; to: string;
  trips: { id: string; date: string; km: number; amount: number; purpose: string }[];
}

export function goodsDetail(print: GoodsInfo['print'], goods: { serials?: string[]; location?: string }): string | undefined {
  const parts: string[] = [];
  if (print.serials && goods.serials?.length) parts.push(`Serial number${goods.serials.length === 1 ? '' : 's'}: ${goods.serials.join(', ')}`);
  if (print.location && goods.location) parts.push(`From ${goods.location}`);
  return parts.length ? parts.join('\n') : undefined;
}

export const kmText = (n: number) => `${n.toLocaleString('en-KE')} km`;

/** What a mileage line says to the client: the vehicle and project, then the trips. It can be changed. */
export function mileageWords(t: Pick<TripLine, 'vehicle' | 'project' | 'from' | 'to'> & { trips: unknown[] }): string {
  const when = t.from === t.to ? formatDate(t.from) : `${formatDate(t.from)} to ${formatDate(t.to)}`;
  return `Mileage, ${t.vehicle}: ${t.project}\n${t.trips.length} ${t.trips.length === 1 ? 'trip' : 'trips'}, ${when}. Quantity in km`;
}
