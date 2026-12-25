import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loosened, LOOSENED, prepare, proof, QUESTIONS, type Proof } from './portal-proof.js';

// The client portal's two database roles, on the embedded PostgreSQL 17 (portal-proof.ts says what is
// asked and why). The same questions on a real server: portal-roles.race.test.ts.
let pg: PGlite;
let p: Proof;
beforeAll(async () => {
  pg = new PGlite();
  p = proof({ query: (t, a) => pg.query(t, a) as never, exec: (s) => pg.exec(s) });
  await prepare(p);
}, 180_000);
afterAll(async () => { await pg?.close(); });

describe('what a client can read, and what a mistake can’t open', () => {
  it.each(QUESTIONS)('%s', async (_words, ask) => ask(p), 120_000);
});
describe('start-up refuses', () => {
  it.each(LOOSENED)('%s', async (_words, statement, says) => {
    expect((await loosened(p, statement)).join('\n')).toMatch(says);
  });
});
