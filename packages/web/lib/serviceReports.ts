// The monthly service report in the web app: what the API sends, and the words for it. The figures are the
// database's own (desk_month); nothing here adds anything up again.

export interface ReportRequest { number: string; /** Null: raised by staff with nobody at the client named. */ title: string | null; raisedOn: string; closedOn: string | null; lateReply: boolean; lateEnd: boolean }
/** One client's month: exactly what the client is told. */
export interface MonthFigures {
  month: string; company: string; client: string; plan: string | null;
  raised: number; closed: number; merged: number; stillOpen: number; own: number; reopened: number; lowered: number;
  firstReply: { met: number; missed: number }; resolution: { met: number; missed: number };
  hours: { used: number; included: number } | null;
  ratings: { count: number; average: number } | null;
  requests: ReportRequest[];
  notListed: number;
}
export interface Issued { version: number; at: string; by: string }
export interface ReportList {
  month: string; over: boolean; can: { issue: boolean };
  rows: { clientId: string; figures: MonthFigures; issued: (Issued & { changed: boolean }) | null }[];
}
export type ReportRow = ReportList['rows'][number];
export interface ServiceReport {
  month: string; clientId: string; over: boolean; figures: MonthFigures;
  /** Null: the figures as they stand, not a report. */
  issued: (Issued & { intact: boolean }) | null;
  versions: Issued[];
  /** For staff: the address each rating of the month was asked at. */
  askedAt: { id: string; number: string; score: number; to: string | null }[];
  changed: boolean;
  seal: string | null;
  can: { issue: boolean };
}

/** "2026-11" and `by` months from it. */
export function monthShift(month: string, by: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 7);
}
/** The day a moment fell on in Kenya. */
export const dayOfMoment = (at: string) => new Date(Date.parse(at) + 3 * 3_600_000).toISOString().slice(0, 10);
export const isMonth = (v: string | null): v is string => !!v && /^20[2-9]\d-(0[1-9]|1[0-2])$/.test(v);
export const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
export const lastDay = (month: string) => { const d = new Date(`${monthShift(month, 1)}-01T00:00:00Z`); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
/** Whether a request missed a target in the month. */
export const isLate = (r: Pick<ReportRequest, 'lateReply' | 'lateEnd'>) => r.lateReply || r.lateEnd;
export const lateWords = (r: Pick<ReportRequest, 'lateReply' | 'lateEnd'>) => (r.lateReply && r.lateEnd ? 'First reply and resolving it' : r.lateReply ? 'First reply' : r.lateEnd ? 'Resolving it' : null);

const NUMBERS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const word = (n: number) => NUMBERS[n] ?? String(n);
const Cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const requests = (n: number) => `${word(n)} request${n === 1 ? '' : 's'}`;

/** Targets missed and met in the month, first replies and resolving together. */
export const targets = (f: Pick<MonthFigures, 'firstReply' | 'resolution'>) => ({ met: f.firstReply.met + f.resolution.met, missed: f.firstReply.missed + f.resolution.missed });
/** "5 of 6 met", or null when none was settled. */
export function targetWords(t: { met: number; missed: number }): string | null {
  const all = t.met + t.missed;
  return all === 0 ? null : t.missed === 0 ? (all === 1 ? 'Met' : `All ${all} met`) : `${t.met} of ${all} met`;
}
export const hoursWords = (h: { used: number; included: number }) => `${h.used} of ${h.included}`;

/** A request's subject, or what stands for it where staff raised it and named nobody at the client. */
export const titleOf = (r: Pick<ReportRequest, 'title'>) => r.title ?? 'Raised by our team';
/** "2 of the 5 requests, counted in every figure here". */
export const ownWords = (f: Pick<MonthFigures, 'own' | 'requests' | 'notListed'>) => { const all = f.requests.length + f.notListed; return `${f.own} of the ${all} request${all === 1 ? '' : 's'}, counted in every figure here`; };

/** The list's one sentence: "Five clients had requests in November 2026. Two targets were missed." */
export function monthSummary(month: string, over: boolean, rows: readonly Pick<ReportRow, 'figures'>[]): string {
  const busy = rows.filter((r) => r.figures.requests.length > 0).length;
  const when = `in ${monthName(month)}${over ? '' : ' so far'}`;
  if (busy === 0) return `No client has had a request ${when}.`;
  const missed = rows.reduce((n, r) => n + targets(r.figures).missed, 0);
  return `${Cap(word(busy))} client${busy === 1 ? '' : 's'} had requests ${when}. ${missed === 0 ? 'No target was missed.' : `${Cap(word(missed))} target${missed === 1 ? ' was' : 's were'} missed.`}`;
}

/** The report’s opening: "Three requests were raised, and two were closed. Two were open when the month ended." */
export function reportWords(f: MonthFigures, over: boolean): string {
  if (f.requests.length === 0) return `There were no requests ${over ? 'in the month' : 'so far this month'}.`;
  const open = f.stillOpen === 0 ? (over ? 'None was open when the month ended.' : 'None is open now.') : `${Cap(word(f.stillOpen))} ${over ? (f.stillOpen === 1 ? 'was open when the month ended.' : 'were open when the month ended.') : f.stillOpen === 1 ? 'is open now.' : 'are open now.'}`;
  return `${Cap(requests(f.raised))} ${f.raised === 1 ? 'was' : 'were'} raised, and ${f.closed === 0 ? 'none was' : f.closed === 1 ? 'one was' : `${word(f.closed)} were`} closed. ${open}`;
}
