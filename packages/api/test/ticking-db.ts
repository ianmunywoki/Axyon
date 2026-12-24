import type { PGlite } from '@electric-sql/pglite';
import { vi } from 'vitest';
import { pgliteDatabase, type Database } from '../src/db.js';

/**
 * The embedded database under a set clock, a millisecond later at each transaction. With the clock still,
 * two transactions carry the same now(), and the database takes them for one (0060: one decision about a
 * payment at a time). On a real server a transaction's now() is its own.
 */
export function tickingDatabase(pg: PGlite): Database {
  const db = pgliteDatabase(pg);
  return { run: (role, ctx, fn) => { vi.advanceTimersByTime(1); return db.run(role, ctx, fn); } };
}
