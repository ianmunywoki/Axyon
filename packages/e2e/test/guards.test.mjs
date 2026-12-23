import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertThisMachine } from '../src/guards.mjs';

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
