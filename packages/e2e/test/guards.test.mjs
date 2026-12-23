import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertThisMachine, claimFolder, exitCodeFor, MARKER, refuseProduction, removeOwn, workerCount } from '../src/guards.mjs';

test('only this machine, on the expected port, is accepted', () => {
  for (const a of ['http://127.0.0.1:18080/v1/:path*', 'http://localhost:18080/v1/:path*', 'http://[::1]:18080/v1/:path*']) {
    assert.doesNotThrow(() => assertThisMachine(a, 18080, 'The API address'), a);
  }
  for (const a of [
    'http://api.example.com:18080/v1/:path*',
    'https://api.example.com:18080/v1/:path*',
    'http://localhost.example.com:18080/v1/:path*',
    'http://127.0.0.1.example.com:18080/v1/:path*',
    'http://localhost:18080@example.com/v1/:path*',
    'http://example.com/?to=:18080/',
    'http://192.168.1.10:18080/v1/:path*',
    'http://0.0.0.0:18080/v1/:path*',
    'http://127.0.0.1:443/v1/:path*',
    'https://127.0.0.1:18080/v1/:path*',
    '',
  ]) assert.throws(() => assertThisMachine(a, 18080, 'The API address'), /only runs against/, a);
  assert.throws(() => assertThisMachine('http://localhost:NaN', NaN, 'The web address'), /only runs against/);
});

test('--workers is a whole number from 1 to the maximum', () => {
  assert.equal(workerCount('1'), 1);
  assert.equal(workerCount('8'), 8);
  for (const w of ['0', '9', '-1', '1.5', '', ' ', 'two', 'NaN', 'Infinity', '1e1', '0x2']) assert.throws(() => workerCount(w), /whole number/, w);
});

test('a run fails when it opened nothing, or found more than looks', () => {
  assert.equal(exitCodeFor({ checks: [], findings: [] }), 1);
  assert.equal(exitCodeFor({ checks: [{}], findings: [] }), 0);
  assert.equal(exitCodeFor({ checks: [{}], findings: [{ kind: 'Looks wrong' }] }), 0);
  assert.equal(exitCodeFor({ checks: [{}], findings: [{ kind: 'Broken' }] }), 1);
  assert.equal(exitCodeFor({ checks: [{}], findings: [{ kind: 'Access' }] }), 1);
});

/** A throwaway folder holding a repository that ignores .axyon-dev/, as this one does. */
function scratch(t) {
  const at = mkdtempSync(join(tmpdir(), 'axyon-e2e-'));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  const repo = join(at, 'repo');
  mkdirSync(join(repo, 'packages'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  writeFileSync(join(repo, '.gitignore'), '.axyon-dev/\n');
  return { at, repo };
}

test('a folder among the repository’s files is refused, an ignored or outside one is taken', (t) => {
  const { at, repo } = scratch(t);
  symlinkSync(repo, join(at, 'link'));
  for (const d of [repo, join(repo, 'packages'), join(repo, 'new'), join(repo, '.git', 'e2e'), join(at, 'link', 'new')]) {
    assert.throws(() => claimFolder(d, 'AXYON_E2E_DIR'), /git repository/, d);
    assert.equal(existsSync(join(d, MARKER)), false, d);
  }
  for (const d of [join(repo, '.axyon-dev'), join(repo, '.axyon-dev', 'e2e', 'out'), join(at, 'elsewhere')]) {
    claimFolder(d, 'AXYON_E2E_DIR');
    assert.equal(existsSync(join(d, MARKER)), true, d);
    claimFolder(d, 'AXYON_E2E_DIR'); // its own, the next time
  }
});

test('a folder with someone else’s things is refused, and nothing is deleted without the marker', (t) => {
  const { at } = scratch(t);
  const theirs = join(at, 'theirs');
  mkdirSync(join(theirs, 'actions'), { recursive: true });
  assert.throws(() => claimFolder(theirs, 'AXYON_E2E_DIR'), /not empty/);
  assert.throws(() => removeOwn(theirs, 'actions'), /Not deleting/);
  assert.equal(existsSync(join(theirs, 'actions')), true);
  const mine = join(at, 'mine');
  claimFolder(mine, 'AXYON_E2E_DIR');
  mkdirSync(join(mine, 'actions'));
  removeOwn(mine, 'actions');
  assert.equal(existsSync(join(mine, 'actions')), false);
});

test('NODE_ENV=production is refused', () => {
  assert.throws(() => refuseProduction({ NODE_ENV: 'production' }), /NODE_ENV is production/);
  for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }]) assert.doesNotThrow(() => refuseProduction(env));
});
