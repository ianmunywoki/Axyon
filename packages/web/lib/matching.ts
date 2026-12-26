import type { StatementAccount } from './statements';

// Matching statement lines to the books (G2-12): what the API sends, and its words.

export interface MatchLine { id: string; date: string; time: string | null; amount: number; description: string; reference: string | null; bankId: string | null; payer: string | null }
/** Why Axyon left money in for a person, and didn't make a payment waiting to be confirmed from it. */
export type Held = 'books' | 'code' | 'transfer' | 'opening';
export interface BookMove { key: string; arrivalId: string | null; entryId: string | null; lineNo: number | null; date: string; amount: number; what: string; detail: string | null; href: string | null; waiting: boolean }
export interface MadeMatch { id: string; at: string; by: string; note: string | null; lines: MatchLine[]; moves: BookMove[] }
/** What Axyon thinks a line is, when it isn't sure enough to match it by itself. `key`: the thing in the books, by BookMove.key. */
export interface Looks { sure: boolean; what: string; detail: string | null; date: string | null; key: string | null }
export type OpenLine = MatchLine & { held: Held | null; looks: Looks | null };
export type WaitingLine = MatchLine & { arrivalId: string; asked: boolean };

export interface AccountMatching {
  account: StatementAccount & { archived: boolean };
  canMatch: boolean; seesPayments: boolean; asOf: string;
  counts: { openIn: number; openOut: number; inAmount: number; outAmount: number; waiting: number; answered: number };
  open: OpenLine[]; waiting: WaitingLine[]; matches: MadeMatch[]; matchCount: number;
  /** Matched by Axyon, on the bank's reference or a Paystack payout. */
  linked: MadeMatch[]; linkedCount: number;
}
export interface LineChoices { line: MatchLine & { state: string }; held: Held | null; looks: Looks | null; waits: { arrivalId: string; cleared: boolean } | null; canMatch: boolean; same: BookMove[]; other: BookMove[]; lines: MatchLine[] }
export interface MatchPlan { amount: number; needsNote: boolean; words: string[]; stamp: string }

export const HELD: Record<Held, string> = {
  books: 'The same amount is already in your books, near this day.',
  code: 'A payment with this reference is already in Axyon.',
  transfer: 'The same amount left another of your accounts, near this day.',
  opening: 'Already in your opening balances. Nothing to do.',
};

/** "Looks like a bill payment of 3 Dec 2026: Siri Traders". Said before the plainer reasons, which it explains. */
export function noteOn(l: OpenLine, day: (iso: string) => string): string | null {
  if (l.held === 'opening') return HELD.opening;
  if (l.looks) return `${l.looks.sure ? 'Looks like' : 'Could be'} ${l.looks.what.replace(/^A/, 'a').replace(/^M/, 'm')}${l.looks.date ? ` of ${day(l.looks.date)}` : ''}${l.looks.detail ? `: ${l.looks.detail}` : ''}.`;
  return l.held && HELD[l.held];
}

/** What a line says under its details. */
export const lineSays = (l: MatchLine) => [l.bankId, l.reference, l.payer].filter(Boolean).join(' · ');

/** What the chosen things come to beside the line: "KES 400.00 still to find". */
export function difference(line: number, chosen: number): { even: boolean; left: number } {
  const left = Math.abs(line) - Math.abs(chosen);
  return { even: left === 0, left };
}

/** What is sent to match: the ids of what was chosen, and nothing about amounts or days. */
export const asked = (lineIds: readonly string[], moves: readonly BookMove[]) => ({
  lineIds: [...lineIds], moves: moves.map((m) => (m.arrivalId ? { arrivalId: m.arrivalId } : { entryId: m.entryId!, lineNo: m.lineNo! })),
});
