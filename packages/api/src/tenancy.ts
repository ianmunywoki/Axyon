/**
 * Who may hold an account on this deployment, and whether it is private to one company.
 *
 * Read once at start-up from the environment:
 *   AXYON_DEPLOYMENT             "private" or "open". Says outright which kind of deployment this is,
 *                                so that a missing or mistyped setting can never turn a private
 *                                deployment into the open platform.
 *                                  private  one company, public sign-up closed. Needs both settings
 *                                           below. The company is created by `npm run provision`,
 *                                           with a subscription that is never charged.
 *                                  open     the platform: public sign-up. AXYON_OWNER_EMAIL must not
 *                                           be set. AXYON_ALLOWED_EMAIL_DOMAINS may limit accounts.
 *                                The server (`npm start`) refuses to start without it. With it unset
 *                                and neither setting below present, development and the tests run as
 *                                the open platform.
 *   AXYON_ALLOWED_EMAIL_DOMAINS  Comma-separated email domains, for example "radd.co.ke". Only addresses
 *                                at exactly these domains can sign up, be invited, join or sign in.
 *                                Sub-domains count only if listed.
 *   AXYON_OWNER_EMAIL            The owner of a private deployment's one company.
 *
 * Every combination that is not clearly one of the two kinds stops start-up with a ConfigError: a
 * setting that is present but blank, one of the private settings without the other, an owner on a
 * deployment marked open, or either setting with AXYON_DEPLOYMENT missing. Nothing falls back to
 * open sign-up.
 */
export interface Tenancy {
  /** Email domains that may hold an account here, lower case. null: any domain. */
  readonly allowedEmailDomains: readonly string[] | null;
  /** The owner of a private deployment's one company. null: the open platform. */
  readonly ownerEmail: string | null;
}

export const OPEN_PLATFORM: Tenancy = Object.freeze({ allowedEmailDomains: null, ownerEmail: null });

/** A setting that cannot be used. The API refuses to start rather than guess. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN = new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`);
const ADDRESS = /^[^\s@]+@[^\s@]+$/;

/** A domain as written in a setting or an address: lower case, no surrounding spaces, no trailing dots. */
const normaliseDomain = (raw: string) => raw.trim().toLowerCase().replace(/\.+$/, '');

const isDomain = (d: string) => d.length <= 253 && DOMAIN.test(d);

/**
 * The domain of an email address, normalised for comparison. null when the text is not one address
 * (no @, more than one @, a space inside, nothing before the @).
 */
export function emailDomain(email: unknown): string | null {
  const s = String(email ?? '').trim().toLowerCase();
  if (!ADDRESS.test(s)) return null;
  const domain = normaliseDomain(s.slice(s.indexOf('@') + 1));
  return domain || null;
}

/** True when this address may hold an account here. The whole domain must match a listed one exactly. */
export function emailAllowed(tenancy: Tenancy, email: unknown): boolean {
  if (!tenancy.allowedEmailDomains) return true;
  const domain = emailDomain(email);
  return domain !== null && tenancy.allowedEmailDomains.includes(domain);
}

/**
 * True when a new account may be made for this address. Where domains are limited, a plus sign in the name is
 * refused: "ian+1@radd.co.ke" reaches ian@radd.co.ke, so one person could hold two accounts and approve their
 * own work (review of pull request 6, L-2). Asked when someone is invited or joins, never at sign-in, so nobody
 * who has an account loses it.
 */
export const emailIsOwnName = (tenancy: Tenancy, email: unknown): boolean =>
  !tenancy.allowedEmailDomains || !String(email ?? '').split('@')[0]!.includes('+');

/**
 * An address as stored and looked up: trimmed, lower case. Where domains are limited, a trailing dot
 * on the domain is dropped as well, so one mailbox is one account.
 */
export function canonicalEmail(tenancy: Tenancy, email: unknown): string {
  const s = String(email ?? '').trim().toLowerCase();
  return tenancy.allowedEmailDomains ? s.replace(/\.+$/, '') : s;
}

/**
 * What two addresses are compared by: a dot may end any domain ("a@radd.co.ke." is a@radd.co.ke), so
 * it never tells two apart. One address is one account (0057, users_one_address). In SQL: rtrim(email, '.').
 */
export const emailKey = (canonical: string): string => canonical.replace(/\.+$/, '');

/** "radd.co.ke" or "radd.co.ke or radd.africa", for messages to people already signed in. */
export function domainList(tenancy: Tenancy): string {
  const d = tenancy.allowedEmailDomains ?? [];
  return d.length <= 1 ? (d[0] ?? '') : `${d.slice(0, -1).join(', ')} or ${d[d.length - 1]}`;
}

const SETTINGS = ['AXYON_DEPLOYMENT', 'AXYON_ALLOWED_EMAIL_DOMAINS', 'AXYON_OWNER_EMAIL'] as const;
const KINDS = 'Set AXYON_DEPLOYMENT to private (one company, public sign-up closed) or to open (the platform, public sign-up).';

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

function domainsFrom(raw: string): string[] {
  const seen = new Set<string>();
  let n = 0;
  for (const part of raw.split(',')) {
    if (!part.trim()) continue;
    n += 1;
    const domain = normaliseDomain(part);
    if (!isDomain(domain)) {
      // Which entry, never what it holds: whatever was written there by mistake stays out of the logs.
      const which = ORDINAL[n - 1] ? `The ${ORDINAL[n - 1]} entry` : `Entry ${n}`;
      throw new ConfigError(`AXYON_ALLOWED_EMAIL_DOMAINS: ${which} is not an email domain. Write the domains only, separated by commas, for example: radd.co.ke`);
    }
    seen.add(domain);
  }
  if (seen.size === 0) throw new ConfigError('AXYON_ALLOWED_EMAIL_DOMAINS is set but lists no domain. Write the domains separated by commas, or remove the setting.');
  return [...seen];
}

function ownerFrom(raw: string): { email: string; domain: string } {
  const domain = emailDomain(raw);
  if (!domain || !isDomain(domain)) throw new ConfigError('AXYON_OWNER_EMAIL is not an email address. Write one address, for example: owner@example.com');
  const lower = raw.toLowerCase();
  return { email: `${lower.slice(0, lower.indexOf('@'))}@${domain}`, domain };
}

/**
 * Read the settings above. Throws ConfigError on anything that is not clearly one of the two kinds
 * of deployment: it never guesses, and it never falls back to open sign-up.
 *
 * `requireKind`: the server passes true, so it cannot start unless AXYON_DEPLOYMENT says which kind
 * it is. Without it, an environment that holds none of the three settings is the open platform
 * (local development and the tests).
 */
export function tenancyFromEnv(env: Record<string, string | undefined>, options: { requireKind?: boolean } = {}): Tenancy {
  // Present but blank is a slip (a line left half-written, a variable that failed to fill in), never
  // a choice. Reading it as "not set" is how a private deployment would open by accident.
  for (const name of SETTINGS) {
    if (env[name] !== undefined && env[name].trim() === '') {
      throw new ConfigError(`${name} is set but empty. Give it a value, or remove it altogether.`);
    }
  }
  const kind = env.AXYON_DEPLOYMENT?.trim().toLowerCase();
  const rawDomains = env.AXYON_ALLOWED_EMAIL_DOMAINS?.trim();
  const rawOwner = env.AXYON_OWNER_EMAIL?.trim();

  if (kind === undefined) {
    const present = [rawOwner !== undefined && 'AXYON_OWNER_EMAIL', rawDomains !== undefined && 'AXYON_ALLOWED_EMAIL_DOMAINS'].filter(Boolean);
    if (present.length > 0) throw new ConfigError(`${present.join(' and ')} ${present.length > 1 ? 'are' : 'is'} set, but AXYON_DEPLOYMENT is not. ${KINDS}`);
    if (options.requireKind) throw new ConfigError(`AXYON_DEPLOYMENT is not set. ${KINDS}`);
    return OPEN_PLATFORM;
  }

  if (kind === 'open') {
    if (rawOwner !== undefined) {
      throw new ConfigError('AXYON_OWNER_EMAIL is set, but AXYON_DEPLOYMENT is open. An owner belongs to a private deployment: set AXYON_DEPLOYMENT to private, or remove AXYON_OWNER_EMAIL.');
    }
    return Object.freeze({ allowedEmailDomains: rawDomains === undefined ? null : Object.freeze(domainsFrom(rawDomains)), ownerEmail: null });
  }

  if (kind === 'private') {
    const missing = [rawOwner === undefined && 'AXYON_OWNER_EMAIL', rawDomains === undefined && 'AXYON_ALLOWED_EMAIL_DOMAINS'].filter(Boolean);
    if (missing.length > 0) {
      throw new ConfigError(`AXYON_DEPLOYMENT is private, but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set. A private deployment needs the owner’s address and the email domains its people use.`);
    }
    const allowedEmailDomains = domainsFrom(rawDomains!);
    const owner = ownerFrom(rawOwner!);
    if (!allowedEmailDomains.includes(owner.domain)) {
      // The domain is not repeated: what the settings hold stays out of the logs.
      throw new ConfigError('AXYON_OWNER_EMAIL is at a domain that AXYON_ALLOWED_EMAIL_DOMAINS does not list. The owner could not sign in. Add the domain or correct the address.');
    }
    return Object.freeze({ allowedEmailDomains: Object.freeze(allowedEmailDomains), ownerEmail: owner.email });
  }

  // The value is not repeated: whatever was written there by mistake stays out of the logs.
  throw new ConfigError(`AXYON_DEPLOYMENT is neither private nor open. ${KINDS}`);
}

/** One line for the start-up log, so whoever runs the server can see which rules are in force. */
export function describeTenancy(t: Tenancy): string {
  const who = t.allowedEmailDomains ? `accounts limited to ${t.allowedEmailDomains.join(', ')}` : 'accounts at any email domain';
  return t.ownerEmail ? `Private deployment for ${t.ownerEmail}: public sign-up closed, ${who}.` : `Open platform: public sign-up open, ${who}.`;
}
