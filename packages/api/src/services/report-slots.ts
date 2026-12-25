import { ApiError, tooMany } from '../errors.js';

/**
 * How many reports run at once: one for each person, and a few for the whole server, so slow ones can never
 * hold every connection the API has. A turn is waited for a little while, holding nothing. What runs is
 * counted in this process: the API is one (docs/DEPLOY.md).
 */
export interface Slots { run<T>(person: string | null, work: () => Promise<T>): Promise<T> }

const WAIT_MS = 3_000;
/** Waiting for the same person's turn. One more is refused at once. */
const IN_LINE = 5;

export function reportSlots(atOnce: number, waitMs = WAIT_MS): Slots {
  let running = 0;
  const busy = new Set<string>();
  const line: { person: string | null; go: () => void }[] = [];
  const free = (person: string | null) => running < atOnce && !(person !== null && busy.has(person));
  const take = (person: string | null) => { running++; if (person !== null) busy.add(person); };
  const next = () => {
    for (let i = 0; i < line.length && running < atOnce; ) {
      const w = line[i]!;
      if (free(w.person)) { line.splice(i, 1); take(w.person); w.go(); } else i++;
    }
  };
  return {
    async run(person, work) {
      if (!line.length && free(person)) take(person);
      else {
        if (person !== null && line.filter((w) => w.person === person).length >= IN_LINE) throw tooMany('Your last report is still running. Wait for it, then try again.');
        await new Promise<void>((resolve, reject) => {
          const w = { person, go: () => { clearTimeout(timer); resolve(); } };
          const timer = setTimeout(() => {
            line.splice(line.indexOf(w), 1);
            reject(person !== null && busy.has(person) ? tooMany('Your last report is still running. Wait for it, then try again.')
              : new ApiError(503, 'BUSY', 'Axyon is busy with other reports. Wait a few seconds and try again.'));
          }, waitMs);
          line.push(w);
          next();
        });
      }
      try {
        return await work();
      } finally {
        running--;
        if (person !== null) busy.delete(person);
        next();
      }
    },
  };
}
