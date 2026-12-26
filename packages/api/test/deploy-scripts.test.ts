import { spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_LOGINS } from '../src/db-logins.js';

/**
 * The deployment scripts (deploy/*.sh), run for real with age, openssl and flock, and with stand-ins
 * for docker (the Postgres container) and curl. What the stand-ins answer is set per test.
 * They need bash, age and openssl; CI installs age for them.
 */

const deploy = resolve(dirname(fileURLToPath(import.meta.url)), '../../../deploy');
const which = (tool: string) => spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
const haveTools = ['bash', 'age', 'age-keygen', 'openssl', 'flock', 'mkfifo'].every((t) => which(t) !== '');
// In CI the tools must be there: skipping would hide a broken backup.
const run = haveTools || process.env.CI ? describe : describe.skip;

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const DAY = 86_400_000;
const stamp = (t: number, time = '230000') => `${new Date(t).toISOString().slice(0, 10).replace(/-/g, '')}T${time}Z`;
/** ISO week of a YYYYMMDD date, as `date +%G-W%V` gives it. */
function isoWeek(yyyymmdd: string): string {
  const d = new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8)));
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - firstThursday.getTime()) / DAY - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** The Postgres container, as far as the scripts can tell. */
const DOCKER = `#!/bin/bash
all="$*"
printf '%s\\n' "docker $all" >> "$STUB/docker.log"
case "$all" in
  *"exec -T postgres pg_dump"*) [ -n "$STUB_DUMP_FAILS" ] && { echo "pg_dump: error: connection failed" >&2; head -c 300 "$STUB/dump.bin"; exit 1; }; cat "$STUB/dump.bin" ;;
  *"exec -T postgres pg_restore"*) cat > "$STUB/restored.bin" ;;
  *"exec -T postgres psql"*|*"exec -T postgres env -u AXYON_OWNER_DB_PASSWORD -u AXYON_API_DB_PASSWORD psql"*)
    case "$all" in
      *"coalesce((select max(name)"*) echo "8 0008_second_step_hardening.sql 41" ;;
      *"from pg_roles"*) echo "\${STUB_ROLES:-15}" ;;
      *"from pg_database"*) echo 0 ;;
      *"coalesce(max(name), 'none')"*) echo "8 0008_second_step_hardening.sql" ;;
      *"'axyon_owner'::regrole"*) echo "\${STUB_STRANGERS:-0}" ;;
      *"relforcerowsecurity"*) echo "\${STUB_RLS:-41}" ;;
      *"companies, "*) echo "1 companies, 2 people, 3 invoices, 4 journal entries" ;;
      *"journal_lines"*) echo "\${STUB_UNBALANCED:-0}" ;;
      *" -c "*) : ;;
      *) [ -n "$STUB_PSQL_FAILS" ] && exit 2; cat > "$STUB/stdin.sql"
         # The question whether every login keeps to its role (deploy/postgres/check-logins.sql).
         grep -q '^with expected (role, login)' "$STUB/stdin.sql" && printf '%s' "$STUB_LOOSE"; exit 0 ;;
    esac ;;
  *) echo "unexpected docker call: $all" >&2; exit 9 ;;
esac
`;
/** curl, recording its arguments and the config it was given (where the URL should be). */
const CURL = `#!/bin/bash
printf 'curl %s\\n' "$*" >> "$STUB/curl.log"
prev=''
for a in "$@"; do [ "$prev" = "-K" ] && cat "$a" >> "$STUB/curl.log"; prev=$a; done
exit 0
`;

run('deploy scripts', () => {
  let root: string;
  let stub: string;
  let keys: string;
  let recipient: string;
  const dump = Buffer.concat([Buffer.from('PGDMP-FAKE-'), randomBytes(6000)]);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'axyon-scripts-'));
    stub = join(root, 'stub');
    keys = join(root, 'keys');
    mkdirSync(stub);
    mkdirSync(keys);
    writeFileSync(join(stub, 'docker'), DOCKER, { mode: 0o755 });
    writeFileSync(join(stub, 'curl'), CURL, { mode: 0o755 });
    writeFileSync(join(stub, 'dump.bin'), dump);
    execFileSync('age-keygen', ['-o', join(keys, 'age.key')], { stdio: 'ignore' });
    recipient = execFileSync('age-keygen', ['-y', join(keys, 'age.key')], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, 'etc'), { mode: 0o700 });
    execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', join(root, 'etc', 'signing.key')]);
    execFileSync('openssl', ['pkey', '-in', join(root, 'etc', 'signing.key'), '-pubout', '-out', join(keys, 'signing.pub')]);
    execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', join(keys, 'other.key')]);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const env = (extra: Record<string, string> = {}) => ({
    PATH: `${stub}:${process.env.PATH}`,
    HOME: root,
    STUB: stub,
    BACKUP_AGE_RECIPIENT: recipient,
    BACKUP_SIGNING_KEY: join(root, 'etc', 'signing.key'),
    BACKUP_DIR: join(root, 'backups'),
    ...extra,
  });
  const sh = (script: string, args: string[], extra: Record<string, string> = {}, input?: Buffer) =>
    spawnSync('bash', [join(deploy, script), ...args], { env: env(extra), encoding: 'utf8', ...(input ? { input } : {}) });
  const clean = () => {
    rmSync(join(root, 'backups'), { recursive: true, force: true });
    for (const f of ['docker.log', 'curl.log', 'restored.bin']) rmSync(join(stub, f), { force: true });
  };
  const files = (sub: string) => (existsSync(join(root, 'backups', sub)) ? readdirSync(join(root, 'backups', sub)).sort() : []);
  const newest = (sub = 'daily') => join(root, 'backups', sub, files(sub).filter((f) => f.endsWith('.dump.age')).at(-1)!);
  const manifestOf = (file: string) =>
    Object.fromEntries(readFileSync(`${file}.manifest`, 'utf8').trim().split('\n').slice(1).map((l) => l.split(' ') as [string, string]));
  const restore = (args: string[], extra: Record<string, string> = {}, input?: Buffer) => {
    for (const f of ['restored.bin', 'docker.log']) rmSync(join(stub, f), { force: true });
    return sh('restore.sh', args, extra, input);
  };
  const restored = () => (existsSync(join(stub, 'restored.bin')) ? readFileSync(join(stub, 'restored.bin')) : null);

  describe('gen-secrets.sh', () => {
    it('fills the empty secrets once, root-only, without a secret ever on a command line, and never changes one', () => {
      // Every command the script runs goes through a wrapper that records its arguments.
      const wrap = join(root, 'wrap');
      mkdirSync(wrap, { recursive: true });
      for (const tool of ['od', 'tr', 'head', 'tail', 'base64', 'cp', 'chmod', 'mktemp', 'mv', 'mkdir', 'dirname', 'basename', 'realpath', 'stat', 'id', 'openssl', 'cat']) {
        writeFileSync(join(wrap, tool), `#!/bin/bash\nprintf '%s\\n' "${tool} $*" >> "${join(root, 'argv.log')}"\nexec ${which(tool)} "$@"\n`, { mode: 0o755 });
      }
      const envFile = join(root, 'gen', '.env');
      mkdirSync(dirname(envFile), { recursive: true });
      const gen = () =>
        spawnSync(which('bash'), [join(deploy, 'gen-secrets.sh')], {
          env: { PATH: wrap, HOME: root, AXYON_ENV_FILE: envFile, BACKUP_SIGNING_KEY: join(root, 'gen', 'etc', 'signing.key') },
          encoding: 'utf8',
        });

      const first = gen();
      expect(first.status, first.stderr).toBe(0);
      const values = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      const passwords = ['POSTGRES_PASSWORD', 'AXYON_OWNER_DB_PASSWORD', ...DB_LOGINS.map((l) => l.password)];
      for (const k of passwords) expect(values[k], k).toMatch(/^[0-9a-f]{64}$/);
      expect(Buffer.from(values.AXYON_SECRET_KEY!, 'base64')).toHaveLength(32);
      expect(new Set(passwords.map((k) => values[k])).size).toBe(8);
      expect(values.AXYON_DOMAIN).toBe('axyon.radd.co.ke');
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, 'gen', 'etc', 'signing.key')).mode & 0o777).toBe(0o600);
      expect(first.stdout).toMatch(/BEGIN PUBLIC KEY/);

      const argv = readFileSync(join(root, 'argv.log'), 'utf8');
      for (const k of [...passwords, 'AXYON_SECRET_KEY']) {
        expect(argv).not.toContain(values[k]);
        expect(first.stdout + first.stderr).not.toContain(values[k]);
      }

      // The kind of deployment is set; whose it is stays for a person to fill in, and the script says so.
      expect(values.AXYON_DEPLOYMENT).toBe('private');
      expect(values.AXYON_OWNER_EMAIL).toBe('');
      expect(values.AXYON_ALLOWED_EMAIL_DOMAINS).toBe('');
      expect(first.stdout).toMatch(/Fill in yourself[\s\S]*sudoedit[\s\S]*AXYON_OWNER_EMAIL AXYON_ALLOWED_EMAIL_DOMAINS\n/);
      expect(first.stdout).not.toMatch(/AXYON_DEPLOYMENT/);

      // Filled in by the operator: kept as written, and nothing left to ask for.
      writeFileSync(
        envFile,
        readFileSync(envFile, 'utf8')
          .replace(/^AXYON_OWNER_EMAIL=$/m, 'AXYON_OWNER_EMAIL=owner@radd.co.ke')
          .replace(/^AXYON_ALLOWED_EMAIL_DOMAINS=$/m, 'AXYON_ALLOWED_EMAIL_DOMAINS=radd.co.ke'),
      );
      const before = readFileSync(envFile, 'utf8');
      const second = gen();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toMatch(/nothing was changed/);
      expect(second.stdout).not.toMatch(/Fill in yourself/);
      expect(readFileSync(envFile, 'utf8')).toBe(before);
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
    });

    it('adds the passwords that came since to a file from an earlier version, and never a new application key', () => {
      const dir = join(root, 'gen-older');
      mkdirSync(dir, { recursive: true });
      const envFile = join(dir, '.env');
      const gen = () =>
        spawnSync(which('bash'), [join(deploy, 'gen-secrets.sh')], { env: { PATH: process.env.PATH!, HOME: root, AXYON_ENV_FILE: envFile, BACKUP_SIGNING_KEY: join(dir, 'keys', 'signing.key') }, encoding: 'utf8' });
      // Made up here; no line for the five that came with separate logins, and no newline at the end.
      const old = `AXYON_DB_CONNECTIONS=10\nPOSTGRES_PASSWORD=one\nAXYON_OWNER_DB_PASSWORD=two\nAXYON_API_DB_PASSWORD=three\nAXYON_SECRET_KEY=four`;
      writeFileSync(envFile, old, { mode: 0o600 });
      const r = gen();
      expect(r.status, r.stderr).toBe(0);
      const now = readFileSync(envFile, 'utf8');
      expect(now.startsWith(`${old}\n`)).toBe(true);
      const added = DB_LOGINS.map((l) => l.password).filter((k) => k !== 'AXYON_API_DB_PASSWORD');
      expect(now.slice(old.length + 1).trimEnd().split('\n').map((l) => l.replace(/=[0-9a-f]{64}$/, ''))).toEqual(added);
      for (const k of added) expect(r.stdout + r.stderr).not.toContain(new RegExp(`^${k}=(.*)$`, 'm').exec(now)![1]);
      expect(gen().stdout).toMatch(/nothing was changed/);
      expect(readFileSync(envFile, 'utf8')).toBe(now);

      const keyless = 'POSTGRES_PASSWORD=one\n';
      writeFileSync(envFile, keyless);
      const stopped = gen();
      expect(stopped.status).toBe(1);
      expect(stopped.stderr).toMatch(/no AXYON_SECRET_KEY line[\s\S]*offline vault[\s\S]*Nothing was changed/);
      expect(readFileSync(envFile, 'utf8')).toBe(keyless);
    });

    it('makes the signing key where backup.sh will look for it: the environment first, then the env file', () => {
      const dir = join(root, 'gen-key');
      const envFile = join(dir, '.env');
      const inFile = join(dir, 'from-env-file', 'signing.key');
      mkdirSync(dir, { recursive: true });
      // Two lines, the last one counts (as in backup.sh), with the quotes an editor might add.
      writeFileSync(
        envFile,
        readFileSync(join(deploy, '.env.example'), 'utf8').replace(
          /^BACKUP_SIGNING_KEY=.*$/m,
          `BACKUP_SIGNING_KEY=${join(dir, 'ignored.key')}\nBACKUP_SIGNING_KEY="${inFile}"`,
        ),
      );
      const gen = (extra: Record<string, string> = {}) =>
        spawnSync(which('bash'), [join(deploy, 'gen-secrets.sh')], {
          env: { PATH: process.env.PATH!, HOME: root, AXYON_ENV_FILE: envFile, ...extra },
          encoding: 'utf8',
        });

      const fromFile = gen();
      expect(fromFile.status, fromFile.stderr).toBe(0);
      expect(statSync(inFile).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dir, 'ignored.key'))).toBe(false);
      expect(existsSync('/etc/axyon/backup-signing.key') && statSync('/etc/axyon/backup-signing.key').mtimeMs > Date.now() - 60_000).toBe(false);
      expect(fromFile.stdout).toContain(readFileSync(`${inFile}.pub`, 'utf8').trim());

      // The environment wins over the file.
      const fromEnv = join(dir, 'from-environment', 'signing.key');
      const second = gen({ BACKUP_SIGNING_KEY: fromEnv });
      expect(second.status, second.stderr).toBe(0);
      expect(existsSync(fromEnv)).toBe(true);

      // A relative path is refused, before any key is made.
      writeFileSync(envFile, readFileSync(envFile, 'utf8').replace(/^BACKUP_SIGNING_KEY="[^"]*"$/m, 'BACKUP_SIGNING_KEY=keys/signing.key'));
      const relative = gen();
      expect(relative.status).not.toBe(0);
      expect(relative.stderr).toMatch(/BACKUP_SIGNING_KEY must be a full path/);
      expect(existsSync(join(dir, 'keys'))).toBe(false);
    });

    it('never changes the mode of a folder that was already there, and refuses a system folder (Fable N2)', () => {
      const dir = join(root, 'gen-dir');
      const shared = join(dir, 'shared');
      mkdirSync(shared, { recursive: true, mode: 0o755 });
      chmodSync(shared, 0o755);
      const envFile = join(dir, '.env');
      writeFileSync(envFile, readFileSync(join(deploy, '.env.example'), 'utf8'));
      const gen = (key: string) =>
        spawnSync(which('bash'), [join(deploy, 'gen-secrets.sh')], {
          env: { PATH: process.env.PATH!, HOME: root, AXYON_ENV_FILE: envFile, BACKUP_SIGNING_KEY: key },
          encoding: 'utf8',
        });

      const existing = gen(join(shared, 'signing.key'));
      expect(existing.status, existing.stderr).toBe(0);
      expect(statSync(shared).mode & 0o777).toBe(0o755);
      expect(statSync(join(shared, 'signing.key')).mode & 0o777).toBe(0o600);

      const made = gen(join(dir, 'new', 'deeper', 'signing.key'));
      expect(made.status, made.stderr).toBe(0);
      expect(statSync(join(dir, 'new', 'deeper')).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'new')).mode & 0o777).toBe(0o700);

      // System folders, however they are spelled. Run only where a mistake here can't write into
      // them: not as root (Fable PR 18 I6).
      if (process.getuid?.() !== 0) {
        for (const key of ['/etc/axyon-backup.key', '/backup-signing.key', '/root/signing.key', '/var/signing.key', '//etc/k.key', '/etc/./k.key', '/tmp/../etc/k.key', '/var/tmp/k.key']) {
          const refused = gen(key);
          expect(refused.status, key).not.toBe(0);
          expect(refused.stderr).toMatch(/a folder of its own/);
        }
      }

      // A folder others can write to, or one owned by someone else: refused, nothing made in it.
      const open = join(dir, 'open');
      mkdirSync(open);
      chmodSync(open, 0o777);
      const loose = gen(join(open, 'signing.key'));
      expect(loose.status).not.toBe(0);
      expect(loose.stderr).toMatch(/can be written by others/);
      expect(readdirSync(open)).toEqual([]);

      // A link where the key goes: refused, nothing written through it.
      const linked = join(dir, 'linked');
      mkdirSync(linked, { mode: 0o700 });
      symlinkSync(join(dir, 'elsewhere.key'), join(linked, 'signing.key'));
      const viaLink = gen(join(linked, 'signing.key'));
      expect(viaLink.status).not.toBe(0);
      expect(viaLink.stderr).toMatch(/is a link/);
      expect(existsSync(join(dir, 'elsewhere.key'))).toBe(false);

      // Odd spellings of a good folder still land in it.
      const odd = gen(`${shared}/./../shared//signing2.key`);
      expect(odd.status, odd.stderr).toBe(0);
      expect(existsSync(join(shared, 'signing2.key'))).toBe(true);
    });
  });

  describe('rotate-db-password.sh', () => {
    it('changes the password in Postgres and in the env file together, never on a command line', () => {
      const wrap = join(root, 'wrap-rotate');
      mkdirSync(wrap, { recursive: true });
      for (const tool of ['od', 'tr', 'mktemp', 'chmod', 'mv', 'dirname', 'sort', 'paste', 'sed']) {
        writeFileSync(join(wrap, tool), `#!/bin/bash\nprintf '%s\\n' "${tool} $*" >> "${join(root, 'argv-rotate.log')}"\nexec ${which(tool)} "$@"\n`, { mode: 0o755 });
      }
      // The stand-in Postgres gets the full PATH; the script under test does not.
      writeFileSync(join(wrap, 'docker'), `#!/bin/bash\nprintf '%s\\n' "docker $*" >> "${join(root, 'argv-rotate.log')}"\nPATH="${process.env.PATH}" exec "${join(stub, 'docker')}" "$@"\n`, { mode: 0o755 });
      const envFile = join(root, 'rotate.env');
      writeFileSync(envFile, 'AXYON_DOMAIN=axyon.radd.co.ke\nAXYON_API_DB_PASSWORD=old-value\nAXYON_OWNER_DB_PASSWORD=owner-value\n', { mode: 0o600 });
      const rotate = (role: string, extra: Record<string, string> = {}) =>
        spawnSync(which('bash'), [join(deploy, 'rotate-db-password.sh'), role], { env: { PATH: wrap, STUB: stub, AXYON_ENV_FILE: envFile, ...extra }, encoding: 'utf8' });

      rmSync(join(stub, 'stdin.sql'), { force: true });
      const r = rotate('axyon_api');
      expect(r.status, r.stderr).toBe(0);
      const fresh = /^AXYON_API_DB_PASSWORD=([0-9a-f]{64})$/m.exec(readFileSync(envFile, 'utf8'))![1]!;
      expect(readFileSync(join(stub, 'stdin.sql'), 'utf8')).toBe(
        `begin;\nset local log_min_error_statement = 'panic';\nset local log_statement = 'none';\nset local log_min_duration_statement = -1;\nalter role axyon_api password '${fresh}';\ncommit;\n`);
      expect(readFileSync(envFile, 'utf8')).toContain('AXYON_OWNER_DB_PASSWORD=owner-value\n');
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(root, 'argv-rotate.log'), 'utf8')).not.toContain(fresh);
      expect(r.stdout + r.stderr).not.toContain(fresh);

      const before = readFileSync(envFile, 'utf8');
      const failed = rotate('axyon_owner', { STUB_PSQL_FAILS: '1' });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toMatch(/Postgres did not take the new password\. Nothing was changed/);
      expect(readFileSync(envFile, 'utf8')).toBe(before);
      expect(rotate('postgres').status).toBe(1);
      expect(rotate('axyon_backup').stderr).toMatch(/say which login: axyon_owner, axyon_api, axyon_auth_api, axyon_joining_api, axyon_public_api, axyon_system_api, axyon_worker_api\./);
    });
  });

  describe('backup.sh', () => {
    it('writes the encrypted dump with a signed manifest that describes it, and pings when done', () => {
      clean();
      const r = sh('backup.sh', [], { BACKUP_PING_URL: 'https://hc.example/ping/secret-uuid' });
      expect(r.status, r.stderr).toBe(0);
      const file = newest();
      const m = manifestOf(file);
      expect(m).toMatchObject({
        file: file.split('/').at(-1),
        bytes: String(statSync(file).size),
        sha256: sha256(readFileSync(file)),
        'dump-sha256': sha256(dump),
        migrations: '8',
        'newest-migration': '0008_second_step_hardening.sql',
        'rls-forced-tables': '41',
        kind: 'daily',
      });
      execFileSync('openssl', ['pkeyutl', '-verify', '-pubin', '-rawin', '-inkey', join(keys, 'signing.pub'), '-in', `${file}.manifest`, '-sigfile', `${file}.manifest.sig`]);
      expect(execFileSync('age', ['--decrypt', '--identity', join(keys, 'age.key'), file]).equals(dump)).toBe(true);
      expect(files('weekly')).toEqual(files('daily'));
      expect(readdirSync(join(root, 'backups', 'daily')).filter((f) => f.startsWith('.'))).toEqual([]);
      // The ping's address went in a config file, not on curl's command line.
      const curl = readFileSync(join(stub, 'curl.log'), 'utf8');
      expect(curl.split('\n').filter((l) => l.startsWith('curl ')).join('\n')).not.toContain('secret-uuid');
      expect(curl).toContain('url = "https://hc.example/ping/secret-uuid"');
    });

    it('asks every night whether each database login keeps to its role: if not it fails, and keeps the backup', () => {
      clean();
      const loose = 'axyon_api can take axyon_auth, and must not. Run: revoke axyon_auth from axyon_api;';
      const r = sh('backup.sh', [], { STUB_LOOSE: loose, BACKUP_PING_URL: 'https://hc.example/ping/secret-uuid' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(loose);
      expect(files('daily').filter((f) => f.endsWith('.dump.age'))).toHaveLength(1);
      expect(existsSync(join(root, 'backups', 'last-success'))).toBe(false);
      // The ping service hears of a failure, never of a success.
      expect([...readFileSync(join(stub, 'curl.log'), 'utf8').matchAll(/^url = "(.*)"$/gm)].map((m) => m[1])).toEqual(['https://hc.example/ping/secret-uuid/fail']);
      // In the middle of an update the logins may still be joined: a run by hand doesn't ask.
      expect(sh('backup.sh', ['--manual'], { STUB_LOOSE: loose }).status).toBe(0);
      // Nothing here is done as the administrator.
      expect(readFileSync(join(stub, 'docker.log'), 'utf8')).not.toContain('--username=postgres');
    });

    it('keeps the newest backup of each of the last 14 days and of each of the last 8 weeks, however many runs a day', () => {
      clean();
      const now = Date.now();
      for (const sub of ['daily', 'weekly']) mkdirSync(join(root, 'backups', sub), { recursive: true });
      for (let d = 1; d <= 70; d++) {
        for (const time of ['010000', '120000', '230000']) {
          const name = `axyon-${stamp(now - d * DAY, time)}.dump.age`;
          for (const sub of d <= 20 ? ['daily', 'weekly'] : ['weekly']) {
            for (const suffix of ['', '.manifest', '.manifest.sig']) writeFileSync(join(root, 'backups', sub, name + suffix), 'old');
          }
        }
      }
      const r = sh('backup.sh', []);
      expect(r.status, r.stderr).toBe(0);
      const kept = (sub: string) => files(sub).filter((f) => f.endsWith('.dump.age'));
      // Expected, worked out independently: newest per day / per ISO week, newest first.
      const pick = (names: string[], period: (n: string) => string, keep: number) => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const n of [...names].sort().reverse()) {
          const p = period(n.slice(6, 14));
          if (seen.has(p) || out.length >= keep) continue;
          seen.add(p);
          out.push(n);
        }
        return out.sort();
      };
      const today = kept('daily').at(-1)!;
      const pastDaily = Array.from({ length: 20 }, (_, i) => i + 1).flatMap((d) => ['010000', '120000', '230000'].map((t) => `axyon-${stamp(now - d * DAY, t)}.dump.age`));
      const pastWeekly = Array.from({ length: 70 }, (_, i) => i + 1).flatMap((d) => ['010000', '120000', '230000'].map((t) => `axyon-${stamp(now - d * DAY, t)}.dump.age`));
      expect(kept('daily')).toEqual(pick([...pastDaily, today], (d) => d, 14));
      expect(kept('weekly')).toEqual(pick([...pastWeekly, today], isoWeek, 8));
      expect(kept('daily')).toHaveLength(14);
      expect(kept('weekly')).toHaveLength(8);
      // Sidecars go with their backup.
      expect(files('daily')).toHaveLength(14 * 3);
    });

    it('keeps manual runs apart, so they never push a night out', () => {
      clean();
      expect(sh('backup.sh', []).status).toBe(0);
      const nightly = files('daily');
      for (let i = 0; i < 3; i++) expect(sh('backup.sh', ['--manual'], { BACKUP_KEEP_MANUAL: '2' }).status).toBe(0);
      expect(files('daily')).toEqual(nightly);
      expect(files('manual').filter((f) => f.endsWith('.dump.age')).length).toBeLessThanOrEqual(2);
      expect(manifestOf(newest('manual')).kind).toBe('manual');
    });

    it('removes nothing old when the off-site copy fails, and says so', () => {
      clean();
      mkdirSync(join(root, 'backups', 'daily'), { recursive: true });
      for (let d = 1; d <= 20; d++) writeFileSync(join(root, 'backups', 'daily', `axyon-${stamp(Date.now() - d * DAY)}.dump.age`), 'old');
      const hook = join(root, 'hook.sh');
      writeFileSync(hook, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
      const r = sh('backup.sh', [], { BACKUP_AFTER_HOOK: hook, BACKUP_PING_URL: 'https://hc.example/ping/x' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/BACKUP_AFTER_HOOK failed\. The backup is kept .*nothing old was removed/);
      expect(files('daily').filter((f) => f.endsWith('.dump.age'))).toHaveLength(21);
      expect(readFileSync(join(stub, 'curl.log'), 'utf8')).toContain('url = "https://hc.example/ping/x/fail"');
    });

    it('keeps nothing when the dump fails part-way', () => {
      clean();
      const r = sh('backup.sh', [], { STUB_DUMP_FAILS: '1' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/pg_dump or age failed/);
      expect(files('daily')).toEqual([]);
    });

    it('refuses to run without a signing key, or with one inside the backup folder', () => {
      clean();
      const missing = sh('backup.sh', [], { BACKUP_SIGNING_KEY: join(root, 'nope.key') });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/no backup signing key/);
      expect(existsSync(join(stub, 'docker.log')) ? readFileSync(join(stub, 'docker.log'), 'utf8') : '').not.toMatch(/pg_dump/);
      mkdirSync(join(root, 'backups'), { recursive: true });
      execFileSync('cp', [join(root, 'etc', 'signing.key'), join(root, 'backups', 'signing.key')]);
      const inside = sh('backup.sh', [], { BACKUP_SIGNING_KEY: join(root, 'backups', 'signing.key') });
      expect(inside.status).toBe(1);
      expect(inside.stderr).toMatch(/must not be inside BACKUP_DIR/);
    });
  });

  describe('restore.sh', () => {
    let file: string;
    const signer = () => join(keys, 'signing.pub');
    beforeAll(() => {
      clean();
      expect(sh('backup.sh', []).status).toBe(0);
      file = newest();
    });

    it('restores a signed backup, as axyon_restore, and checks the copy as axyon_restore too', () => {
      const r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), file]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Signature and checksum verified/);
      expect(r.stdout).toMatch(/Restore check passed/);
      expect(restored()!.equals(dump)).toBe(true);
      const log = readFileSync(join(stub, 'docker.log'), 'utf8').split('\n');
      expect(log.find((l) => l.includes('pg_restore'))).toMatch(/--username=axyon_restore/);
      // Nothing that reads the restored data runs as the administrator.
      for (const l of log.filter((x) => x.includes('--username=postgres'))) expect(l).not.toMatch(/companies|journal_lines|axyon_schema_migrations/);
    });

    it('counts every role and login first, and after a restore for real says when a login may take too much', () => {
      const args = ['--signer', signer(), '--identity', join(keys, 'age.key')];
      const missing = restore([...args, file], { STUB_ROLES: '9' });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/db-logins\.sh --make/);
      expect(restored()).toBeNull();
      const loose = 'axyon_api can take axyon_auth, and must not. Run: revoke axyon_auth from axyon_api;';
      const r = restore([...args, '--into', 'axyon', file], { STUB_LOOSE: loose });
      expect(r.stdout + r.stderr).toContain(loose);
    });

    it('refuses a changed backup, a forged manifest and a wrong signature, before decrypting anything', () => {
      const tampered = join(root, 'tampered.dump.age');
      const bytes = readFileSync(file);
      bytes[200] ^= 1;
      writeFileSync(tampered, bytes);
      writeFileSync(`${tampered}.manifest`, readFileSync(`${file}.manifest`, 'utf8').replace(/^file .*$/m, 'file tampered.dump.age'));
      execFileSync('cp', [`${file}.manifest.sig`, `${tampered}.manifest.sig`]);
      let r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), tampered]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/signature does not match/);

      // The manifest rewritten to fit the changed file: without the signing key, it can't be signed.
      writeFileSync(`${tampered}.manifest`, readFileSync(`${file}.manifest`, 'utf8').replace(/^file .*$/m, 'file tampered.dump.age').replace(/^sha256 .*$/m, `sha256 ${sha256(bytes)}`));
      execFileSync('openssl', ['pkeyutl', '-sign', '-rawin', '-inkey', join(keys, 'other.key'), '-in', `${tampered}.manifest`, '-out', `${tampered}.manifest.sig`]);
      r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), tampered]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/signature does not match/);

      // The real, signed manifest beside a changed file of the same name.
      const renamed = join(root, file.split('/').at(-1)!);
      writeFileSync(renamed, bytes);
      execFileSync('cp', [`${file}.manifest`, `${renamed}.manifest`]);
      execFileSync('cp', [`${file}.manifest.sig`, `${renamed}.manifest.sig`]);
      r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), renamed]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/does not match the SHA-256 in its signed manifest/);
      expect(restored()).toBeNull();
    });

    it('needs the signing key’s public half, or an explicit --unverified', () => {
      let r = restore(['--identity', join(keys, 'age.key'), file]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/--signer SIGNING\.pub .* is needed/);
      r = restore(['--unverified', '--identity', join(keys, 'age.key'), file]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/WARNING: --unverified/);
    });

    it('takes a decrypted stream only when it matches the signed manifest, holding it until then', () => {
      const ok = restore(['--signer', signer(), '--manifest', `${file}.manifest`, '--into', 'axyon', '-'], {}, dump);
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toMatch(/What arrived matches the signed manifest/);
      expect(restored()!.equals(dump)).toBe(true);

      const other = Buffer.concat([dump.subarray(0, 100), Buffer.from('x'), dump.subarray(101)]);
      const bad = restore(['--signer', signer(), '--manifest', `${file}.manifest`, '-'], {}, other);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toMatch(/is not the dump in the signed manifest\. Nothing was restored/);
      expect(restored()).toBeNull();

      const noManifest = restore(['-'], {}, dump);
      expect(noManifest.status).toBe(1);

      const shown = restore(['--signer', signer(), '--verify-only', file]);
      expect(shown.status).toBe(0);
      expect(shown.stdout).toContain(sha256(dump));
      const bySha = restore(['--sha256', sha256(dump), '-'], {}, dump);
      expect(bySha.status, bySha.stderr).toBe(0);
    });

    it('refuses a copy whose schema does not match the manifest, or has objects owned by anyone else', () => {
      let r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), file], { STUB_RLS: '40' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/has 40 tables with forced row-level security; the manifest says 41/);
      r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), file], { STUB_STRANGERS: '2' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/2 objects in the restored schema don't belong to axyon_owner/);
      r = restore(['--signer', signer(), '--identity', join(keys, 'age.key'), file], { STUB_UNBALANCED: '1' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/1 journal entries don't balance/);
    });
  });

  describe('alert.sh', () => {
    it('posts to the webhook without the address on a command line, and fails loudly when nothing is set', () => {
      rmSync(join(stub, 'curl.log'), { force: true });
      const r = spawnSync('bash', [join(deploy, 'alert.sh'), 'axyon-backup.service'], {
        env: { PATH: `${stub}:${process.env.PATH}`, STUB: stub, ALERT_WEBHOOK_URL: 'https://chat.example/hooks/secret-token' },
        encoding: 'utf8',
      });
      expect(r.status, r.stderr).toBe(0);
      const curl = readFileSync(join(stub, 'curl.log'), 'utf8');
      expect(curl.split('\n').filter((l) => l.startsWith('curl ')).join('\n')).not.toContain('secret-token');
      expect(curl).toContain('url = "https://chat.example/hooks/secret-token"');
      const none = spawnSync('bash', [join(deploy, 'alert.sh'), 'axyon-backup.service'], { env: { PATH: process.env.PATH! }, encoding: 'utf8' });
      expect(none.status).toBe(1);
      expect(none.stderr).toMatch(/only in the system log/);
    });
  });
});

