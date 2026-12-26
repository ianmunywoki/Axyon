import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from '@axyon/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteDatabase } from '../src/db.js';
import { defaultDeps } from '../src/deps.js';
import { SecretBox } from '../src/security/crypto.js';
import { provisionCompany } from '../src/services/onboarding.js';

// The production entry point itself (Fable review of pull request 10, L3): server.ts is loaded as it
// runs, with its database driver standing in for an embedded database, so that dropping either of its
// two start-up safeguards fails a test. Also the development server's refusal to run on a server.

const state = vi.hoisted(() => ({ db: null as null | { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }, pools: 0, max: 0 }));

// node-postgres, as server.ts uses it, backed by whichever embedded database the test chose.
vi.mock('pg', () => {
  class Pool {
    constructor(options: { max: number }) {
      state.pools += 1;
      state.max = options.max;
    }
    on() {
      return this;
    }
    async end() {}
    async connect() {
      const db = state.db;
      if (!db) throw new Error('no database');
      return { query: (text: string, params?: unknown[]) => db.query(text, params), release() {} };
    }
  }
  return { default: { Pool } };
});

// The development server must refuse before it opens (or creates) its database folder and key.
vi.mock('../src/dev-db.js', () => ({
  openDevDatabase: () => {
    throw new Error('The development database was opened');
  },
}));

class Exit extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

const SETTINGS = ['AXYON_DEPLOYMENT', 'AXYON_OWNER_EMAIL', 'AXYON_ALLOWED_EMAIL_DOMAINS', 'DATABASE_URL', 'AXYON_SECRET_KEY', 'NODE_ENV', 'PORT', 'AXYON_TRUST_PROXY', 'AXYON_DB_CONNECTIONS', 'AXYON_PASSWORD_THREADS', 'AXYON_SIGNING', 'AXYON_PUBLIC_URL',
  'AXYON_CODE_MAIL_HOST', 'AXYON_CODE_MAIL_PORT', 'AXYON_CODE_MAIL_USER', 'AXYON_CODE_MAIL_PASSWORD', 'AXYON_CODE_MAIL_FROM'];
const saved: Record<string, string | undefined> = {};
let errors: string[] = [];
let privateDb: PGlite;
let openDb: PGlite;

async function freshDb() {
  const pg = new PGlite();
  for (const m of migrations()) await pg.exec(m.sql);
  return pg;
}

/** Load the entry point with these settings; what it printed, and the exit code it stopped with (or none). */
async function start(entry: '../src/server.js' | '../src/dev.js', env: Record<string, string>): Promise<{ code: number | undefined | 'running'; printed: string }> {
  for (const name of SETTINGS) delete process.env[name];
  Object.assign(process.env, { NODE_ENV: 'test', PORT: '0', ...env });
  vi.resetModules();
  try {
    await import(entry);
    return { code: 'running', printed: errors.join('\n') };
  } catch (err) {
    if (err instanceof Exit) return { code: err.code, printed: errors.join('\n') };
    throw err;
  }
}

const server = (env: Record<string, string>) =>
  start('../src/server.js', { DATABASE_URL: 'postgres://axyon_api@localhost/axyon', AXYON_SECRET_KEY: randomBytes(32).toString('base64'), ...env });

beforeAll(async () => {
  for (const name of SETTINGS) saved[name] = process.env[name];
  privateDb = await freshDb();
  openDb = await freshDb();
  const deps = defaultDeps(pgliteDatabase(privateDb), new SecretBox(randomBytes(32)), {
    passwordParams: { N: 2 ** 10, r: 8, p: 1 },
    tenancy: { allowedEmailDomains: ['radd.co.ke'], ownerEmail: 'ian@radd.co.ke' },
  });
  await provisionCompany(deps, { companyName: 'RADD Limited', ownerName: 'Ian Munywoki', password: 'Jacaranda blooms by October' });
});

beforeEach(() => {
  errors = [];
  state.pools = 0;
  state.db = null;
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(code);
  }) as never);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of SETTINGS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

afterAll(async () => {
  await privateDb.close();
  await openDb.close();
});

describe('server.ts refuses to start', () => {
  it('without AXYON_DEPLOYMENT, before it touches the database', async () => {
    state.db = openDb;
    const r = await server({});
    expect(r.code).toBe(1);
    expect(r.printed).toContain('AXYON_DEPLOYMENT is not set');
    expect(state.pools).toBe(0);
  });

  it('with a setting that is there but blank', async () => {
    state.db = openDb;
    const r = await server({ AXYON_DEPLOYMENT: '  ' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('AXYON_DEPLOYMENT is set but empty');
    expect(state.pools).toBe(0);
  });

  it('with a number of database connections it cannot use, and otherwise opens as many as it says', async () => {
    state.db = openDb;
    for (const bad of ['1', '0', '51', '-5', '10.5', 'ten']) {
      const r = await server({ AXYON_DEPLOYMENT: 'open', AXYON_DB_CONNECTIONS: bad });
      expect(r.code).toBe(1);
      expect(r.printed).toContain('AXYON_DB_CONNECTIONS must be a whole number from 2 to 50');
    }
    expect(state.pools).toBe(0);
    state.db = privateDb; // stops after the pool is made, so nothing is left listening
    for (const [set, max] of [[undefined, 10], ['', 10], ['25', 25]] as const) {
      await server({ AXYON_DEPLOYMENT: 'open', ...(set === undefined ? {} : { AXYON_DB_CONNECTIONS: set }) });
      expect(state.max).toBe(max);
    }
  });

  it('with a number of password threads it cannot use', async () => {
    state.db = openDb;
    for (const bad of ['0', '9', '1.5', 'two', '16']) {
      const r = await server({ AXYON_DEPLOYMENT: 'open', AXYON_PASSWORD_THREADS: bad });
      expect(r.code).toBe(1);
      expect(r.printed).toContain('AXYON_PASSWORD_THREADS must be a whole number from 1 to 8');
    }
    expect(state.pools).toBe(0);
  });

  it('with signing on before it is whole and an advocate has read its words, or set to anything unclear', async () => {
    state.db = openDb;
    const unclear = await server({ AXYON_DEPLOYMENT: 'open', AXYON_SIGNING: 'yes' });
    expect([unclear.code, unclear.printed]).toEqual([1, expect.stringContaining('AXYON_SIGNING must be "on" or "off"')]);
    expect(state.pools).toBe(0);
    errors = [];
    const on = await server({ NODE_ENV: 'production', PORT: '8080', AXYON_DEPLOYMENT: 'open', AXYON_PUBLIC_URL: 'https://axyon.radd.co.ke', AXYON_SIGNING: 'on' });
    expect(on.code).toBe(1);
    expect(on.printed).toContain('signing isn’t finished');
    expect(on.printed).toContain('no mail server for the codes');
    expect(on.printed).toContain('no advocate has read the words people sign under (consent, limits, statement)');
  });

  it('with open settings on a database set up as private', async () => {
    state.db = privateDb;
    const r = await server({ AXYON_DEPLOYMENT: 'open' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('This database belongs to a private deployment');
    expect(r.printed).not.toContain('ian@radd.co.ke');
  });

  it('with private settings that name another owner', async () => {
    state.db = privateDb;
    const r = await server({ AXYON_DEPLOYMENT: 'private', AXYON_OWNER_EMAIL: 'janice@radd.co.ke', AXYON_ALLOWED_EMAIL_DOMAINS: 'radd.co.ke' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('AXYON_OWNER_EMAIL does not name the owner');
    expect(r.printed).not.toContain('ian@radd.co.ke');
  });

  it('when the database cannot be read, without printing why', async () => {
    state.db = { query: async () => { throw Object.assign(new Error('connect ECONNREFUSED postgres://axyon_api:secret@db'), { name: 'Error' }); } };
    const r = await server({ AXYON_DEPLOYMENT: 'open' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('The database could not be read');
    expect(r.printed).not.toContain('secret');
  });
});

describe('dev.ts refuses to run on a server', () => {
  it('when NODE_ENV is production', async () => {
    const r = await start('../src/dev.js', { NODE_ENV: 'production' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('npm run dev:api is for development on your own computer');
  });

  it('when DATABASE_URL is set', async () => {
    const r = await start('../src/dev.js', { DATABASE_URL: 'postgres://axyon_api@localhost/axyon' });
    expect(r.code).toBe(1);
    expect(r.printed).toContain('Nothing was started');
  });
});
