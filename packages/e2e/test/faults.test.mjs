import assert from 'node:assert/strict';
import { test } from 'node:test';
import { faults } from '../src/faults.mjs';

const page = { path: '/clients', name: '/clients', allowed: true };
const fine = () => ({ status: 200, settled: true, now: '/clients', seen: { crashed: false, text: 'Clients and everything about them', images: [], odd: [] }, log: { api: [], errors: [], outside: [] } });
const whats = (over, at = page) => faults({ ...fine(), ...over }, at).map((f) => `${f.kind}: ${f.what}`);

test('a page that opened well has no faults', () => {
  assert.deepEqual(whats({}), []);
});

test('a 5xx answer and a crash are faults, on a page the role may open or not', () => {
  const log = { api: [{ method: 'GET', path: '/clients', status: 500 }], errors: ['Unhandled: boom'], outside: [] };
  for (const at of [page, { ...page, allowed: false }]) {
    const got = whats({ status: 500, seen: { ...fine().seen, crashed: true }, log }, at).join('\n');
    for (const want of [/The page answered 500/, /The page crashed/, /GET \/clients answered 500/, /Console error: Unhandled: boom/]) assert.match(got, want);
  }
});

test('refused data, a redirect and an empty page fail only where the role may open it', () => {
  const over = { now: '', seen: { ...fine().seen, text: '' }, log: { api: [{ method: 'GET', path: '/clients', status: 403 }], errors: [], outside: [] } };
  assert.equal(whats(over).length, 3);
  assert.match(whats(over)[0], /^Access: /);
  assert.deepEqual(whats(over, { ...page, allowed: false }), []);
});
