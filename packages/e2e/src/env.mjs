import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertThisMachine } from './guards.mjs';

// Where the click-through runs: its own ports, its own development databases, its own output.
// Nothing here reads the development database's secret.key: the app makes it and reads it.

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const API_PORT = Number(process.env.AXYON_E2E_API_PORT ?? 18080);
export const WEB_PORT = Number(process.env.AXYON_E2E_WEB_PORT ?? 13000);
/** localhost, not 127.0.0.1: the address people open in development, and the one cookies belong to. */
export const WEB = `http://localhost:${WEB_PORT}`;
/** Databases and test credentials. Under .axyon-dev, which git ignores. */
export const STATE = resolve(process.env.AXYON_E2E_DIR ?? join(ROOT, '.axyon-dev', 'e2e'));
export const OUT = resolve(process.env.AXYON_E2E_OUT ?? join(STATE, 'out'));
export const SHOTS = join(OUT, 'shots');
export const COMPANY = 'RADD ltd';

/**
 * Three databases, so the passes never disturb each other: `plain` is a services firm (no goods),
 * `goods` also holds stock, and `actions` is the one the Owner's action test writes to.
 */
export const SETS = { plain: { goods: false }, goods: { goods: true }, actions: { goods: true } };

export const dirOf = (set) => join(STATE, set);
export const peopleFile = (set) => join(dirOf(set), 'people.json');
export const readPeople = (set) => JSON.parse(readFileSync(peopleFile(set), 'utf8'));
/** Generated test sign-ins, for this machine's development database only. Readable by you alone. */
export function writePeople(set, data) {
  writeFileSync(peopleFile(set), JSON.stringify(data, null, 1), { mode: 0o600 });
}
export const newPassword = () => `quiet kettle ${randomBytes(12).toString('hex')}`;

// ------------------------------------------------------------------ servers

const running = [];

/** The environment of the servers: no real settings leak in, no online payments, no outside calls. */
function serverEnv(set) {
  const { PATH, HOME, LANG } = process.env;
  return {
    PATH, HOME, LANG, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1',
    AXYON_DEV_DIR: dirOf(set), AXYON_ONLINE_PAYMENTS: 'off', AXYON_PUBLIC_URL: WEB, PORT: String(API_PORT),
  };
}

async function free(port) {
  await new Promise((ok, no) => {
    const s = createServer().once('error', () => no(new Error(`Port ${port} is in use. Set AXYON_E2E_API_PORT and AXYON_E2E_WEB_PORT, and build the web app again for the API's port (README).`)));
    s.listen(port, () => s.close(ok));
  });
}

async function up(url, child, name) {
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`${name} stopped at start-up. See ${join(OUT, `${name}.log`)}`);
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not answer in two minutes`);
}

function run(name, args, cwd, env) {
  mkdirSync(OUT, { recursive: true });
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(join(OUT, `${name}.log`), { flags: 'a' });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  running.push(child);
  return child;
}

export async function startApi(set) {
  await free(API_PORT);
  const child = run(`api-${set}`, [join(ROOT, 'packages/api/dist/dev.js')], ROOT, serverEnv(set));
  await up(`http://127.0.0.1:${API_PORT}/health`, child, `api-${set}`);
  return child;
}

/** Serves the build (next start), which is what people get. */
export async function startWeb() {
  await free(WEB_PORT);
  const web = join(ROOT, 'packages/web');
  if (!existsSync(join(web, '.next/BUILD_ID'))) throw new Error('Build first: AXYON_API_URL=http://127.0.0.1:18080 npm run build');
  // /v1 is passed to the API's address as it was when the web app was built.
  const routes = JSON.parse(readFileSync(join(web, '.next/routes-manifest.json'), 'utf8'));
  const rules = [routes.rewrites].flatMap((r) => (Array.isArray(r) ? r : Object.values(r).flat()));
  const to = rules.find((r) => r.source === '/v1/:path*')?.destination ?? '';
  assertThisMachine(to, API_PORT, `Where this build of the web app sends /v1 (build again with AXYON_API_URL=http://127.0.0.1:${API_PORT} npm run build)`);
  assertThisMachine(WEB, WEB_PORT, 'The web address');
  const child = run('web', [join(ROOT, 'node_modules/next/dist/bin/next'), 'start', '-H', 'localhost', '-p', String(WEB_PORT)], web,
    { ...serverEnv('plain'), NODE_ENV: 'production', AXYON_API_URL: `http://127.0.0.1:${API_PORT}` });
  await up(`${WEB}/sign-in`, child, 'web');
  return child;
}

export async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}
export const stopAll = () => Promise.all(running.map(stop));

/** Run a script of the app to its end (the seed). */
export async function script(name, args, set, extra = {}) {
  const child = run(name, args, ROOT, { ...serverEnv(set), ...extra });
  const code = await new Promise((r) => child.once('exit', r));
  if (code !== 0) throw new Error(`${name} stopped with ${code}. See ${join(OUT, `${name}.log`)}`);
}

// ------------------------------------------------------------------ signing in

/** The code an authenticator app would show (RFC 6238), from the key the set-up step hands out. */
export function code(secret, now = Date.now()) {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/[\s=]/g, '')) bits += abc.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const mac = createHmac('sha1', key).update(msg).digest();
  const at = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0');
}

/** One person's session with the API, as their browser would hold it. */
export class Session {
  cookies = new Map();
  constructor(base = `http://127.0.0.1:${API_PORT}`) {
    this.base = base;
  }
  async req(method, path, body) {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const c of res.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
      if (v) this.cookies.set(k, v);
      else this.cookies.delete(k);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    return { status: res.status, body: data };
  }
  async ok(method, path, body) {
    const r = await this.req(method, path, body);
    if (r.status >= 400) throw new Error(`${method} ${path.replace(/invitations\/[^/]+/, 'invitations/[token]')} answered ${r.status}: ${r.body?.error?.message ?? ''}`);
    return r.body;
  }
  /**
   * Password, then the authenticator step, exactly as the sign-in pages do it. The first time, the
   * authenticator is set up and its key kept in `person` (saved in the git-ignored people.json).
   */
  async signIn(person) {
    const { next } = await this.ok('POST', '/v1/auth/login', { email: person.email, password: person.password });
    if (next === 'mfa_setup') person.secret = (await this.ok('POST', '/v1/auth/mfa/setup', {})).secret;
    let r = await this.req('POST', '/v1/auth/mfa/verify', { code: code(person.secret) });
    if (r.status >= 400) {
      // A code works once: signing in twice within 30 seconds needs the next one.
      await new Promise((ok) => setTimeout(ok, 30_500 - (Date.now() % 30_000)));
      r = await this.req('POST', '/v1/auth/mfa/verify', { code: code(person.secret) });
    }
    if (r.status >= 400) throw new Error(`Two-step sign-in for ${person.role} answered ${r.status}`);
    return this;
  }
  /** For Playwright. */
  browserCookies() {
    return [...this.cookies].map(([name, value]) => ({ name, value, url: WEB, httpOnly: true, sameSite: 'Strict' }));
  }
}
