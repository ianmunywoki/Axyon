import type { Database } from './db.js';
import { ConfigError } from './tenancy.js';

/**
 * AXYON_SIGNING: whether documents may go out for signature on this deployment. Off unless it says `on`;
 * anything but `on`, `off` or nothing stops the server, as with AXYON_ONLINE_PAYMENTS.
 *
 * While off, nothing can be sent for signature: those routes are not served. What is already out can still be
 * read and called off.
 */
export function signingFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.AXYON_SIGNING;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new ConfigError('AXYON_SIGNING must be "on" or "off" (or left unset, which is off).');
}

export const describeSigning = (on: boolean) =>
  on ? 'Signing: on (AXYON_SIGNING=on).' : 'Signing: off. No document can be sent for signature.';

/** Whether every part signing needs is built: links and codes from a mail server the platform runs, signing for the company, and the seal. The part that finishes it changes this. */
export const SIGNING_IS_WHOLE = false;

/** The texts people sign under whose newest version no advocate has read. */
export async function unreadSigningTexts(db: Database): Promise<string[]> {
  return db.run('axyon_app', {}, async (sql) => (await sql.query<{ kind: string }>(
    `select t.kind from sign_texts t where t.checked_by_advocate_on is null and t.version = sign_text_version(t.kind) order by t.kind`)).rows.map((r) => r.kind));
}

/**
 * Why a server that real people use may not start with signing on (review of the plan, M6): held here, and
 * not by anyone's memory. Never asked in development or the tests, where every page says the words are drafts.
 */
export async function signingProblems(db: Database, whole = SIGNING_IS_WHOLE): Promise<string[]> {
  const problems: string[] = [];
  if (!whole) problems.push('AXYON_SIGNING is on, but signing isn’t finished in this version of Axyon. Set it to off.');
  const unread = await unreadSigningTexts(db);
  if (unread.length) problems.push(`AXYON_SIGNING is on, but no advocate has read the words people sign under (${unread.join(', ')}). Set it to off until one has, and the day is on record.`);
  return problems;
}
