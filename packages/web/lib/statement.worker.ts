import { readStatementCsv, StatementFileProblem, type Separator } from './statementCsv';

// Reads a statement in a worker of its own: it has no page, no storage and no session, so the worst a
// hostile file can do is make it stop, and the page ends it after 20 seconds (readStatementFile.ts).

export type WorkerAnswer = { ok: true; rows: string[][]; separator: Separator; sha256: string } | { ok: false; problem: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<{ file: Blob; separator?: Separator }>) => void) | null; postMessage: (a: WorkerAnswer) => void };

scope.onmessage = async (e) => {
  try {
    const bytes = new Uint8Array(await e.data.file.arrayBuffer());
    const read = readStatementCsv(bytes, e.data.separator);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    scope.postMessage({ ok: true, ...read, sha256: Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('') });
  } catch (err) {
    scope.postMessage({ ok: false, problem: err instanceof StatementFileProblem ? err.message : 'This file could not be read. Download the statement again as CSV.' });
  }
};
