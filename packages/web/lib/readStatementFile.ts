import type { WorkerAnswer } from './statement.worker';
import { MAX_FILE_BYTES, StatementFileProblem, type Separator } from './statementCsv';

const READ_MS = 20_000;

export interface StatementFileRows { name: string; size: number; sha256: string; rows: string[][]; separator: Separator }

/** Read the chosen file in a worker that is ended when it answers, fails or takes too long. */
export function readStatementFile(file: File, separator?: Separator): Promise<StatementFileRows> {
  if (file.size > MAX_FILE_BYTES) return Promise.reject(new StatementFileProblem('This file is larger than 10 MB. Download the statement for a shorter time.'));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./statement.worker.ts', import.meta.url), { type: 'module' });
    const end = (done: () => void) => {
      clearTimeout(timer);
      worker.terminate();
      done();
    };
    const fail = (why: string) => end(() => reject(new StatementFileProblem(why)));
    const timer = setTimeout(() => fail('This file took too long to read. Download the statement for a shorter time.'), READ_MS);
    worker.onerror = () => fail('This file could not be read here. Reload the page and try again.');
    worker.onmessage = (e: MessageEvent<WorkerAnswer>) => {
      const a = e.data;
      if (a.ok) end(() => resolve({ name: file.name, size: file.size, sha256: a.sha256, rows: a.rows, separator: a.separator }));
      else fail(a.problem);
    };
    worker.postMessage({ file, separator });
  });
}
