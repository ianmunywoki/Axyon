import { ConfigError } from './tenancy.js';

/**
 * AXYON_AGENTS: whether AI agents may read here with a token (/v1/agent/…). Off unless it says `on`.
 * Anything else stops the server, so a slip is noticed. While off those addresses are not served at all, no
 * token can be made, and Settings › AI agents says so.
 */
export function agentsFromEnv(env: NodeJS.ProcessEnv, fallback = false): boolean {
  const raw = env.AXYON_AGENTS;
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new ConfigError('AXYON_AGENTS must be "on" or "off" (or left unset, which is off).');
}

export const describeAgents = (on: boolean) =>
  on ? 'AI agents: on (AXYON_AGENTS=on). An agent with a token may read what its company’s owner chose.' : 'AI agents: off. No token opens anything (set AXYON_AGENTS=on to let agents read).';
