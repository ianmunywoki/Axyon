import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertThisMachine, exitCodeFor, workerCount } from '../src/guards.mjs';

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
