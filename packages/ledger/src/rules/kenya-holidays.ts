import { LedgerError } from '../errors.js';

/**
 * Kenyan public holidays for 2026 and 2027, as data, so "working day" means the same thing
 * everywhere (the housing levy is due on the ninth working day of the following month).
 *
 * STATUS: draft-unreviewed. Read by the build agent on 17 Dec 2026 from the sources below. The
 * Public Holidays Act's own text on Kenya Law could not be opened (the site answered without a
 * page), so the days and the Sunday rule are from the summaries listed, which agree with each other.
 *
 * Only days that are certain are counted: a day fixed by the Act, a day gazetted by the Cabinet
 * Secretary, or the Monday after a holiday that falls on a Sunday. A holiday whose date is not yet
 * gazetted (the 2027 Idd days, the 2027 election day) is listed under `KENYA_HOLIDAYS_PENDING` and
 * NOT counted. That is the safe side: counting fewer holidays can only make a due date earlier,
 * never later. Add each one here when its gazette notice is published.
 */
export interface PublicHoliday {
  /** The day off. For a holiday on a Sunday, the Monday that follows is a second row. */
  date: string;
  name: string;
  /**
   * act: named in the Public Holidays Act's schedule; gazetted: declared by gazette notice for that
   * year; sunday_rule: the day after a holiday that fell on a Sunday.
   */
  basis: 'act' | 'gazetted' | 'sunday_rule';
  note?: string;
}

export interface HolidaySource {
  topic: string;
  title: string;
  url: string;
  /** The date the build agent read the page. */
  checked: string;
  note: string;
}

const CHECKED = '2026-12-17';

export const KENYA_HOLIDAY_SOURCES: readonly HolidaySource[] = [
  {
    topic: 'The days the Act names, and the Sunday rule',
    title: 'Public Holidays Act (Cap. 110), Kenya Law, version of 26 April 2024',
    url: 'https://new.kenyalaw.org/akn/ke/act/1912/21/eng@2024-04-26',
    checked: CHECKED,
    note: 'The law itself. NOT READ: Kenya Law answered without a page on 17 Dec 2026. The Ministry of Interior’s copy (interior.go.ke) would not open either.',
  },
  {
    topic: 'The days the Act names, and the Sunday rule (summary)',
    title: 'WageIndicator Kenya, “Annual leave and holidays”',
    url: 'https://wageindicator.org/en-ke/work-in-kenya/labour-law/annual-leave-and-holidays',
    checked: CHECKED,
    note: 'Lists New Year’s Day, Good Friday, Easter Monday, Labour Day, Madaraka Day, Idd-ul-Fitr, Mazingira Day (10 Oct), Mashujaa Day (20 Oct), Jamhuri Day, Christmas Day and Boxing Day; a holiday on a Sunday gives the next working day off; the minister may declare others by notice.',
  },
  {
    topic: 'Dates for 2026 and 2027, and the gazette notices of 2026',
    title: 'Business Radar Kenya, “Kenya public holidays 2026 and 2027” (19 Oct 2026, updated 1 Nov 2026)',
    url: 'https://businessradar.co.ke/kenya-public-holidays-2026-and-2027-mashujaa-jamhuri-christmas/',
    checked: CHECKED,
    note: 'Not official. Gives Gazette Notice No. 3955 of 18 Mar 2026 (Idd-ul-Fitr, 20 Mar) and No. 7653 of 25 May 2026 (Idd-ul-Adha, 27 May); says the Act moves a holiday on a Sunday to the next day and has no such rule for Saturdays.',
  },
  {
    topic: 'Idd-ul-Fitr 2026 declared for Friday 20 March',
    title: 'The Standard, “Murkomen declares March 20 public holiday for Idd-ul-Fitr” (March 2026)',
    url: 'https://www.standardmedia.co.ke/national/article/2001543369/murkomen-declares-march-20-public-holiday-for-idd-ul-fitr',
    checked: CHECKED,
    note: 'News report of the gazette notice. The Kenya Gazette itself was not read.',
  },
  {
    topic: 'Idd-ul-Adha 2026 declared for Wednesday 27 May',
    title: 'The Standard, “Wednesday declared public holiday for Eid-ul-Adha” (25 May 2026)',
    url: 'https://www.standardmedia.co.ke/national/article/2001548672/wednesday-declared-public-holiday-for-eid-ul-adha',
    checked: CHECKED,
    note: 'News report: declared by the Interior Cabinet Secretary by gazette notice of 25 May 2026 under the Public Holidays Act. The Kenya Gazette itself was not read.',
  },
  {
    topic: '10 October is Mazingira Day',
    title: 'Citizen Digital, “Utamaduni Day renamed to Mazingira Day as Ruto signs new law” (April 2024)',
    url: 'https://citizen.digital/article/utamaduni-day-renamed-to-mazingira-day-as-ruto-signs-new-law-n340968',
    checked: CHECKED,
    note: 'News report: the Statute Law (Miscellaneous Amendments) Act 2024, signed 24 Apr 2024, amended the Public Holidays Act.',
  },
  {
    topic: 'Cross-check of the 2026 dates',
    title: 'Office Holidays, “Public holidays in Kenya 2026”',
    url: 'https://www.officeholidays.com/countries/kenya/2026',
    checked: CHECKED,
    note: 'Not official. The same twelve days for 2026.',
  },
];

export const KENYA_PUBLIC_HOLIDAYS: readonly PublicHoliday[] = [
  // ------------------------------------------------------------------ 2026
  { date: '2026-01-01', name: 'New Year’s Day', basis: 'act' },
  { date: '2026-03-20', name: 'Idd-ul-Fitr', basis: 'gazetted', note: 'Gazette Notice No. 3955 of 18 Mar 2026 (number as reported; the Gazette was not read).' },
  { date: '2026-04-03', name: 'Good Friday', basis: 'act' },
  { date: '2026-04-06', name: 'Easter Monday', basis: 'act' },
  { date: '2026-05-01', name: 'Labour Day', basis: 'act' },
  { date: '2026-05-27', name: 'Idd-ul-Adha', basis: 'gazetted', note: 'Gazette notice of 25 May 2026, reported as No. 7653 (the Gazette was not read).' },
  { date: '2026-06-01', name: 'Madaraka Day', basis: 'act' },
  { date: '2026-10-10', name: 'Mazingira Day', basis: 'act', note: 'A Saturday: no day in its place.' },
  { date: '2026-10-20', name: 'Mashujaa Day', basis: 'act' },
  { date: '2026-12-12', name: 'Jamhuri Day', basis: 'act', note: 'A Saturday: no day in its place.' },
  { date: '2026-12-25', name: 'Christmas Day', basis: 'act' },
  { date: '2026-12-26', name: 'Boxing Day', basis: 'act', note: 'A Saturday: no day in its place.' },
  // ------------------------------------------------------------------ 2027
  { date: '2027-01-01', name: 'New Year’s Day', basis: 'act' },
  { date: '2027-03-26', name: 'Good Friday', basis: 'act' },
  { date: '2027-03-29', name: 'Easter Monday', basis: 'act' },
  { date: '2027-05-01', name: 'Labour Day', basis: 'act', note: 'A Saturday: no day in its place.' },
  { date: '2027-06-01', name: 'Madaraka Day', basis: 'act' },
  { date: '2027-10-10', name: 'Mazingira Day', basis: 'act', note: 'A Sunday: Monday 11 October is the day off.' },
  { date: '2027-10-11', name: 'Mazingira Day (day in place of Sunday)', basis: 'sunday_rule' },
  { date: '2027-10-20', name: 'Mashujaa Day', basis: 'act' },
  { date: '2027-12-12', name: 'Jamhuri Day', basis: 'act', note: 'A Sunday: Monday 13 December is the day off.' },
  { date: '2027-12-13', name: 'Jamhuri Day (day in place of Sunday)', basis: 'sunday_rule' },
  { date: '2027-12-25', name: 'Christmas Day', basis: 'act', note: 'A Saturday: no day in its place.' },
  { date: '2027-12-26', name: 'Boxing Day', basis: 'act', note: 'A Sunday: Monday 27 December is the day off.' },
  { date: '2027-12-27', name: 'Boxing Day (day in place of Sunday)', basis: 'sunday_rule' },
];

/** Holidays expected but not certain on 17 Dec 2026. Not counted until gazetted. */
export const KENYA_HOLIDAYS_PENDING: readonly string[] = [
  '2027 Idd-ul-Fitr: depends on the moon, expected around 9 or 10 March 2027. Add the date from the gazette notice.',
  '2027 Idd-ul-Adha: depends on the moon, expected around 16 or 17 May 2027; a holiday for everyone only if gazetted, as in 2026.',
  '2027 general election: Tuesday 10 August 2027 (Constitution, Art. 101). A holiday when the election is held; add it when it is gazetted.',
  'Any other day the Interior Cabinet Secretary declares by gazette notice.',
];

/** The years this list covers in full (apart from the pending days above). */
export const KENYA_HOLIDAY_YEARS: readonly number[] = [2026, 2027];

const ISO = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const BY_DATE = new Map(KENYA_PUBLIC_HOLIDAYS.map((h) => [h.date, h]));

function assertCovered(date: string): void {
  const time = ISO.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new LedgerError('INVALID_DATE', `Not a date: ${date}`);
  }
  if (!KENYA_HOLIDAY_YEARS.includes(Number(date.slice(0, 4)))) {
    throw new LedgerError('NO_RULE_PACK', `Axyon has no list of Kenyan public holidays for ${date.slice(0, 4)}`);
  }
}

/**
 * One year's public holidays, in date order: the one function for anything that needs the list
 * (the housing levy's due date today; leave and the service desk's working hours next). Where each
 * day comes from is in `KENYA_HOLIDAY_SOURCES`, and days expected but not yet gazetted are in
 * `KENYA_HOLIDAYS_PENDING` and are not in the answer. Refuses a year the list does not cover, so
 * nobody counts working days against an empty list.
 */
export function kenyaPublicHolidays(year: number): readonly PublicHoliday[] {
  if (!Number.isInteger(year) || !KENYA_HOLIDAY_YEARS.includes(year)) {
    throw new LedgerError('NO_RULE_PACK', `Axyon has no list of Kenyan public holidays for ${String(year).slice(0, 12)}`);
  }
  return KENYA_PUBLIC_HOLIDAYS.filter((h) => h.date.startsWith(`${year}-`));
}

/** The public holiday on a date, if there is one. Refuses a year the list does not cover. */
export function kenyanPublicHoliday(date: string): PublicHoliday | null {
  assertCovered(date);
  return BY_DATE.get(date) ?? null;
}

/** A working day: Monday to Friday and not a public holiday. Refuses a year the list does not cover. */
export function isKenyanWorkingDay(date: string): boolean {
  assertCovered(date);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6 && !BY_DATE.has(date);
}

/** The nth working day of a month (`month` is YYYY-MM), counting neither weekends nor public holidays. */
export function nthKenyanWorkingDay(month: string, n: number): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError('INVALID_DATE', `Not a month: ${month}`);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new LedgerError('INVALID_DATE', `Not a working day of a month: ${n}`);
  const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  let seen = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    if (isKenyanWorkingDay(date) && ++seen === n) return date;
  }
  throw new LedgerError('INVALID_DATE', `${month} has no working day number ${n}`);
}
