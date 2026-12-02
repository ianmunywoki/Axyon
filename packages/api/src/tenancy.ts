/**
 * Who may hold an account on this deployment, and whether it is private to one company.
 *
 * Read once at start-up from the environment:
 *   AXYON_ALLOWED_EMAIL_DOMAINS  Comma-separated email domains, for example "radd.co.ke". Only addresses
 *                                at exactly these domains can sign up, be invited, join or sign in.
 *                                Sub-domains count only if listed. Unset: any domain.
 *   AXYON_OWNER_EMAIL            Makes the deployment private: public sign-up is closed, and its one
 *                                company is created for this address by `npm run provision`, with a
 *                                subscription that is never charged. Unset: the open platform.
 *
 * With neither set, nothing here changes how Axyon behaves.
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
 * An address as stored and looked up: trimmed, lower case. Where domains are limited, a trailing dot
 * on the domain is dropped as well, so one mailbox is one account.
 */
export function canonicalEmail(tenancy: Tenancy, email: unknown): string {
  const s = String(email ?? '').trim().toLowerCase();
  return tenancy.allowedEmailDomains ? s.replace(/\.+$/, '') : s;
}

/** "radd.co.ke" or "radd.co.ke or radd.africa", for messages to people already signed in. */
export function domainList(tenancy: Tenancy): string {
  const d = tenancy.allowedEmailDomains ?? [];
  return d.length <= 1 ? (d[0] ?? '') : `${d.slice(0, -1).join(', ')} or ${d[d.length - 1]}`;
}

/** Read the settings above. Throws ConfigError on anything that is not clearly a domain or an address. */
export function tenancyFromEnv(env: Record<string, string | undefined>): Tenancy {
  const rawDomains = env.AXYON_ALLOWED_EMAIL_DOMAINS?.trim();
  let allowedEmailDomains: string[] | null = null;
  if (rawDomains) {
    const seen = new Set<string>();
    for (const part of rawDomains.split(',')) {
      if (!part.trim()) continue;
      const domain = normaliseDomain(part);
      if (!isDomain(domain)) {
        throw new ConfigError(`AXYON_ALLOWED_EMAIL_DOMAINS: "${part.trim()}" is not an email domain. Write the domains only, separated by commas, for example: radd.co.ke`);
      }
      seen.add(domain);
    }
    if (seen.size === 0) throw new ConfigError('AXYON_ALLOWED_EMAIL_DOMAINS is set but lists no domain. Write the domains separated by commas, or remove the setting.');
    allowedEmailDomains = [...seen];
  }

  const rawOwner = env.AXYON_OWNER_EMAIL?.trim();
  let ownerEmail: string | null = null;
  if (rawOwner) {
    const domain = emailDomain(rawOwner);
    if (!domain || !isDomain(domain)) throw new ConfigError('AXYON_OWNER_EMAIL is not an email address. Write one address, for example: owner@example.com');
    const lower = rawOwner.toLowerCase();
    ownerEmail = `${lower.slice(0, lower.indexOf('@'))}@${domain}`;
    if (allowedEmailDomains && !allowedEmailDomains.includes(domain)) {
      throw new ConfigError(`AXYON_OWNER_EMAIL is at ${domain}, which AXYON_ALLOWED_EMAIL_DOMAINS does not list. The owner could not sign in. Add the domain or correct the address.`);
    }
  }

  return Object.freeze({ allowedEmailDomains: allowedEmailDomains ? Object.freeze(allowedEmailDomains) : null, ownerEmail });
}

/** One line for the start-up log, so whoever runs the server can see which rules are in force. */
export function describeTenancy(t: Tenancy): string {
  const who = t.allowedEmailDomains ? `accounts limited to ${t.allowedEmailDomains.join(', ')}` : 'accounts at any email domain';
  return t.ownerEmail ? `Private deployment for ${t.ownerEmail}: public sign-up closed, ${who}.` : `Open platform: public sign-up open, ${who}.`;
}
