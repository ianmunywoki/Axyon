import { ConfigError } from './tenancy.js';

/**
 * AXYON_ONLINE_PAYMENTS: whether clients may pay online on this deployment (Paystack, and the M-Pesa
 * prompt). Off unless it says `on`; `off` says so explicitly. Anything else stops the server, so a
 * slip ("yes", "On ") is noticed rather than read one way or the other.
 *
 * While off, the five public pay routes, both provider webhooks and the demo checkout are not
 * served (they answer the same 404 as any unknown address, before any payment code runs), and the
 * owner cannot save provider keys. Gate 1 goes live with it off (H-021 question 6; security review
 * of 10 Dec 2026, H1): test and sandbox payments would otherwise post to the real books.
 */
export function onlinePaymentsFromEnv(env: NodeJS.ProcessEnv, fallback = false): boolean {
  const raw = env.AXYON_ONLINE_PAYMENTS;
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new ConfigError('AXYON_ONLINE_PAYMENTS must be "on" or "off" (or left unset, which is off).');
}

export const describeOnlinePayments = (on: boolean) =>
  on ? 'Online payments: on (AXYON_ONLINE_PAYMENTS=on).' : 'Online payments: off. The pay routes and webhooks are not served (set AXYON_ONLINE_PAYMENTS=on to serve them).';
