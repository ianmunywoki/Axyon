import { ConfigError } from './tenancy.js';

/**
 * AXYON_RULES: whether this server runs companies' own rules ("when this happens, tell these people").
 * Off unless it says `on`. Anything else stops the server, so a slip is noticed. While off, rules can be
 * written and switched on, the pages say that nothing runs, and no run starts.
 */
export function rulesFromEnv(env: NodeJS.ProcessEnv, fallback = false): boolean {
  const raw = env.AXYON_RULES;
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new ConfigError('AXYON_RULES must be "on" or "off" (or left unset, which is off).');
}

export const describeRules = (on: boolean) =>
  on ? 'Rules: on (AXYON_RULES=on). Companies’ own rules run every minute.' : 'Rules: off. No company’s rules run (set AXYON_RULES=on to run them).';
