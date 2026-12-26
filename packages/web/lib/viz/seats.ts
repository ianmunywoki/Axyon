import type { SeatPerson } from '@/lib/api';

export interface SeatMark { kind: 'taken' | 'invited' | 'free'; person?: SeatPerson }
/** Past this, marks are left out and the words carry the number. */
export const MOST_MARKS = 120;

/** A mark for each seat: people first, then invitations, then what is free. The number of taken marks is always `used`. */
export function seatMarks(used: number, limit: number | null, people: SeatPerson[] | null): SeatMark[] {
  const seated = (people ?? []).filter((p) => p.why === 'seat');
  const marks: SeatMark[] = [...seated.filter((p) => !p.invited).map((person) => ({ kind: 'taken' as const, person })), ...seated.filter((p) => p.invited).map((person) => ({ kind: 'invited' as const, person }))].slice(0, used);
  // Someone who may not see the team gets the count without the names.
  while (marks.length < used) marks.push({ kind: 'taken' });
  while (limit !== null && marks.length < limit) marks.push({ kind: 'free' });
  return marks.slice(0, MOST_MARKS);
}

export const seatsInWords = (used: number, limit: number | null) => (limit === null ? `${used} ${used === 1 ? 'seat' : 'seats'} in use` : `${used} of ${limit} ${limit === 1 ? 'seat' : 'seats'} in use`);
