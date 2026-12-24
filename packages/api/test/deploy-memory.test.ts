import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DB_CONNECTIONS } from '../src/startup.js';

// The memory sums of docs/DEPLOY.md, "Memory", held to the files they describe, so that raising one
// number without the others fails here and not on the server.

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const compose = read('deploy/docker-compose.yml');
const example = read('deploy/.env.example');
const guide = read('docs/DEPLOY.md');

const setting = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(example)?.[1];
/** The compose file's own default for a setting: ${NAME:-default}. */
const fallbacks = (name: string) => [...compose.matchAll(new RegExp(`\\$\\{${name}:-([^}]*)\\}`, 'g'))].map((m) => m[1]);
const service = (name: string) => {
  const all = compose.slice(compose.indexOf('\nservices:\n'), compose.indexOf('\nnetworks:\n'));
  return new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z]+:\\n|$)`).exec(all)![1]!;
};
const ceiling = (name: string, key: string) => Number(new RegExp(`^    ${key}: (?:\\$\\{[A-Z_]+:-)?(\\d+)m\\}?$`, 'm').exec(service(name))?.[1]);
const CEILINGS = { postgres: 1024, api: 896, web: 512, edge: 192, migrate: 256 };

describe('the memory of the production containers', () => {
  it.each(Object.entries(CEILINGS))('%s has its ceiling, and no swap beyond it', (name, mb) => {
    expect(ceiling(name, 'mem_limit')).toBe(mb);
    expect(ceiling(name, 'memswap_limit')).toBe(mb);
  });

  it('the settings file, the compose file and the API agree on every default', () => {
    for (const name of ['AXYON_DB_CONNECTIONS', 'AXYON_POSTGRES_MEMORY', 'AXYON_API_MEMORY', 'AXYON_API_HEAP_MB', 'AXYON_WEB_MEMORY', 'AXYON_WEB_HEAP_MB']) {
      expect(fallbacks(name).length, name).toBeGreaterThan(0);
      for (const f of fallbacks(name)) expect(f, name).toBe(setting(name));
    }
    expect(Number(setting('AXYON_DB_CONNECTIONS'))).toBe(DEFAULT_DB_CONNECTIONS);
  });

  it('each container’s parts fit under its ceiling, and the guide gives the same total', () => {
    expect(DEFAULT_DB_CONNECTIONS * 50 + 128 + 3 * 64 + 100).toBeLessThanOrEqual(CEILINGS.postgres);
    expect(Number(setting('AXYON_API_HEAP_MB')) + 2 * 128 + 120 + 45).toBeLessThanOrEqual(CEILINGS.api);
    expect(service('api')).toContain('UV_THREADPOOL_SIZE: "2"');
    expect(Number(setting('AXYON_WEB_HEAP_MB')) + 130 + 45 + 64).toBeLessThanOrEqual(CEILINGS.web);
    const all = CEILINGS.postgres + CEILINGS.api + CEILINGS.web + CEILINGS.edge;
    expect(guide).toContain(`**${all.toLocaleString('en-GB')}**`);
    // Every ceiling reached, the system, and a build with new packages: within memory and swap.
    expect(all + 350 + 2000).toBeLessThanOrEqual(3900 + 2048);
  });
});
