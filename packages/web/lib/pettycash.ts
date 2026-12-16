/** Petty cash and expense claims in the browser: the shapes the API sends, and receipt photos. */

import { api } from './api';

export interface PettyBox {
  id: string;
  name: string;
  custodianId: string;
  custodian: string;
  float: number;
  balance: number;
  toTopUp: number;
  archived: boolean;
}

export type VoucherStatus = 'awaiting_approval' | 'posted' | 'rejected' | 'void';

export interface Voucher {
  id: string;
  boxId: string;
  box: string;
  number: string;
  date: string;
  payee: string;
  description: string;
  account: string;
  accountName: string;
  amount: number;
  vat: number;
  etimsInvoiceNumber: string | null;
  supplierPin: string | null;
  receiptId: string | null;
  status: VoucherStatus;
  preparedBy: string;
  preparedById: string;
  approvedBy: string | null;
  rejectReason: string | null;
  voidReason: string | null;
}

export interface CashCount {
  id: string;
  date: string;
  counted: number;
  book: number;
  difference: number;
  reason: string | null;
  status: 'balanced' | 'awaiting_approval' | 'booked' | 'rejected';
  countedBy: string;
  countedById: string;
  approvedBy: string | null;
}

export interface Movement {
  id: string;
  date: string;
  kind: 'topup' | 'voucher' | 'void' | 'count' | 'claim';
  memo: string;
  /** The voucher, top-up, count or claim it came from. */
  sourceId: string;
  amount: number;
  balance: number;
}

export interface BoxDetail extends PettyBox {
  approvalThreshold: number;
  movements: Movement[];
  vouchers: Voucher[];
  counts: CashCount[];
}

export type ClaimStatus = 'submitted' | 'approved' | 'rejected' | 'paid';

export interface ClaimLine {
  date: string;
  description: string;
  account: string;
  accountName?: string;
  amount: number;
  receiptId: string | null;
}

export interface Claim {
  id: string;
  number: string;
  claimant: string;
  claimantId: string;
  mine: boolean;
  /** This person may approve or turn it down (never their own, unless they are the company's owner). */
  canDecide: boolean;
  title: string;
  lines: ClaimLine[];
  total: number;
  status: ClaimStatus;
  submittedAt: string;
  decidedBy: string | null;
  rejectReason: string | null;
  paidOn: string | null;
  paidFrom: 'bank' | 'mpesa' | 'petty_cash' | null;
  box: string | null;
  reference: string | null;
}

/** Status words and the one colour each may carry. */
export const VOUCHER_STATUS: Record<VoucherStatus, { label: string; tone: string }> = {
  awaiting_approval: { label: 'Waiting for approval', tone: 'warning' },
  posted: { label: 'Paid out', tone: 'success' },
  rejected: { label: 'Turned down', tone: 'critical' },
  void: { label: 'Void', tone: 'neutral' },
};

export const CLAIM_STATUS: Record<ClaimStatus, { label: string; tone: string }> = {
  submitted: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved, to pay', tone: 'axis' },
  rejected: { label: 'Turned down', tone: 'critical' },
  paid: { label: 'Paid', tone: 'success' },
};

export const PAID_FROM = { bank: 'Bank', mpesa: 'M-Pesa', petty_cash: 'Petty cash' } as const;

/**
 * Redraw a receipt photo as a JPEG at most 1,600 pixels wide and under 2 MB, as the background
 * picture is: only plain pixels reach the server, without the photo's location or anything hidden.
 */
export async function toReceiptJpeg(f: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) throw new Error('Use a photo: JPEG, PNG or WebP.');
  if (f.size > 25 * 1024 * 1024) throw new Error('That photo is over 25 MB. Choose a smaller one.');
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(f);
  } catch {
    throw new Error('That photo could not be read. Try a JPEG or PNG.');
  }
  if (bmp.width < 100 || bmp.height < 100) throw new Error('That photo is too small to read.');
  let width = Math.min(1600, bmp.width);
  for (let attempt = 0; attempt < 6; attempt++) {
    const height = Math.round((bmp.height * width) / bmp.width);
    if (height > 4000) {
      width = Math.floor((4000 * bmp.width) / bmp.height);
      continue;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bmp, 0, 0, width, height);
    const url = canvas.toDataURL('image/jpeg', attempt < 2 ? 0.82 : 0.7);
    if (url.length * 0.75 < 1.9 * 1024 * 1024) return url;
    width = Math.max(100, Math.round(width * 0.8));
  }
  throw new Error('That photo is too detailed to make small enough. Try another one.');
}

/** Send a receipt photo; the answer is its id, to attach to a voucher or claim line. */
export async function uploadReceipt(companyId: string, kind: 'voucher' | 'claim', f: File): Promise<string> {
  const dataUrl = await toReceiptJpeg(f);
  const r = await api<{ id: string }>(`/v1/companies/${companyId}/receipt-photos`, { method: 'POST', body: { kind, dataUrl } });
  return r.id;
}

export const receiptUrl = (companyId: string, id: string) => `/v1/companies/${companyId}/receipt-photos/${id}`;
