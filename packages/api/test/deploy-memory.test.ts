import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PASSWORD_THREADS } from '../src/security/password-pool.js';
import { DB_LOGINS, DEFAULT_DB_CONNECTIONS } from '../src/db-logins.js';
import { connectionsMegabytes, dbConnectionsFromEnv, MEMORY, memoryWarnings } from '../src/startup.js';

// The memory sums of docs/DEPLOY.md, "Memory", held to the files they describe, so that raising one
// number without the others fails here and not on the server.

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const compose = read('deploy/docker-compose.yml');
const example = read('deploy/.env.example');
const guide = read('docs/DEPLOY.md');

/** The sizes, in MB, of what a service holds in memory as a disk (tmpfs, /dev/shm). */
const inMemory = (name: string) => [...service(name).matchAll(/:size=(\d+)m|^ {4}shm_size: (\d+)mb$/gm)].reduce((sum, m) => sum + Number(m[1] ?? m[2]), 0);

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
    for (const name of ['AXYON_DB_CONNECTIONS', 'AXYON_PASSWORD_THREADS', 'AXYON_POSTGRES_MEMORY', 'AXYON_API_MEMORY', 'AXYON_API_HEAP_MB', 'AXYON_WEB_MEMORY', 'AXYON_WEB_HEAP_MB']) {
      expect(fallbacks(name).length, name).toBeGreaterThan(0);
      for (const f of fallbacks(name)) expect(f, name).toBe(setting(name));
    }
    expect(Number(setting('AXYON_DB_CONNECTIONS'))).toBe(DEFAULT_DB_CONNECTIONS);
    expect(Number(setting('AXYON_PASSWORD_THREADS'))).toBe(DEFAULT_PASSWORD_THREADS);
  });

  it('each container’s parts fit under its ceiling, and the guide gives the same total', () => {
    // Disks held in memory are part of the sums (review of 2529817, L2).
    expect([inMemory('postgres'), inMemory('api'), inMemory('web'), inMemory('edge')]).toEqual([64, 16, 48, 16]);
    const parts = {
      postgres: connectionsMegabytes(DEFAULT_DB_CONNECTIONS) + MEMORY.postgresRest,
      api: Number(setting('AXYON_API_HEAP_MB')) + DEFAULT_PASSWORD_THREADS * MEMORY.passwordThread + MEMORY.apiRest,
      web: Number(setting('AXYON_WEB_HEAP_MB')) + 130 + 45 + inMemory('web'),
      edge: 160 + inMemory('edge'),
    };
    for (const [name, mb] of Object.entries(parts)) expect(mb, name).toBeLessThanOrEqual(CEILINGS[name as keyof typeof CEILINGS]);
    for (const name of ['postgres', 'api', 'web'] as const) expect(guide).toContain(`${parts[name]} in all, ${CEILINGS[name] - parts[name]} spare`);
    // Password work no longer runs on Node's shared threads, so nothing holds those to two.
    expect(compose).not.toContain('UV_THREADPOOL_SIZE');
    expect(service('postgres')).toContain('"max_parallel_workers_per_gather=0"');
    const all = CEILINGS.postgres + CEILINGS.api + CEILINGS.web + CEILINGS.edge;
    expect(guide).toContain(`**${all.toLocaleString('en-GB')}**`);
    // Every ceiling reached, the system, and a build with new packages: within memory and swap.
    expect(all + 350 + 2000).toBeLessThanOrEqual(3900 + 2048);
  });
});

describe('settings that must move together (review of 2529817, L3)', () => {
  const asDeployed = { NODE_OPTIONS: '--max-old-space-size=384', AXYON_DB_CONNECTIONS: '15', AXYON_PASSWORD_THREADS: '2', AXYON_POSTGRES_MEMORY: '1024m' };

  it('says nothing about the defaults, or where there is no ceiling to pass', () => {
    expect(memoryWarnings(asDeployed, CEILINGS.api)).toEqual([]);
    expect(memoryWarnings({ ...asDeployed, NODE_OPTIONS: '--max-old-space-size=4096' }, null)).toEqual([]);
    expect(memoryWarnings({}, CEILINGS.api)).toEqual([]);
  });

  it('shares the connections out: the guide has the same table, and people are never left with fewer than three', () => {
    for (const l of DB_LOGINS) expect(guide, l.login).toContain(`| \`${l.login}\` | ${l.connections} | ${l.megabytes} | ${l.connections * l.megabytes} |`);
    expect(guide).toContain(`| **All** | **${DEFAULT_DB_CONNECTIONS}** | | **${connectionsMegabytes(DEFAULT_DB_CONNECTIONS)}** |`);
    expect([dbConnectionsFromEnv({}), dbConnectionsFromEnv({ AXYON_DB_CONNECTIONS: '13' }), dbConnectionsFromEnv({ AXYON_DB_CONNECTIONS: '50' })]).toEqual([15, 13, 50]);
    // The value every server had before (10) is refused, and the message says how to raise it.
    for (const v of ['10', '12', '51', 'ten', '1.5']) expect(() => dbConnectionsFromEnv({ AXYON_DB_CONNECTIONS: v }), v).toThrow(/from 13 to 50 .*db-logins\.sh --make raises that line/);
  });

  it('warns when more connections, threads or JavaScript memory are asked for than a ceiling carries', () => {
    expect(memoryWarnings({ ...asDeployed, AXYON_DB_CONNECTIONS: '50' }, CEILINGS.api)).toEqual([expect.stringContaining('50 connections can need 2744')]);
    expect(memoryWarnings({ ...asDeployed, AXYON_DB_CONNECTIONS: '50', AXYON_POSTGRES_MEMORY: '3g' }, CEILINGS.api)).toEqual([]);
    expect(memoryWarnings({ ...asDeployed, AXYON_PASSWORD_THREADS: '4' }, CEILINGS.api)).toEqual([expect.stringContaining('its settings can need 1125')]);
    expect(memoryWarnings({ ...asDeployed, NODE_OPTIONS: '--max-old-space-size=900' }, CEILINGS.api)).toHaveLength(1);
  });
});

describe('swap on the server is encrypted (review of 2529817, M3)', () => {
  const unit = read('deploy/systemd/axyon-swap.service');

  it('opens the file with a new random key at each start, before it is used as swap', () => {
    const steps = [...unit.matchAll(/^ExecStart=(.*)$/gm)].map((m) => m[1]);
    expect(steps).toEqual([
      '/usr/sbin/cryptsetup open --type plain --cipher aes-xts-plain64 --key-size 512 --key-file /dev/urandom /swapfile axyon-swap',
      '/usr/sbin/mkswap /dev/mapper/axyon-swap',
      '/usr/sbin/swapon /dev/mapper/axyon-swap',
    ]);
  });

  it('the guide installs that and no plain swap, and gives the checks', () => {
    expect(guide).toContain('systemctl enable --now axyon-swap.service');
    expect(guide).not.toMatch(/(mkswap|swapon) \/swapfile|\/swapfile none swap/);
    for (const check of ['swapon --show=NAME --noheadings', 'cryptsetup status axyon-swap', 'memory.swap.max', 'grep -i "swap limit"']) expect(guide).toContain(check);
  });
});
