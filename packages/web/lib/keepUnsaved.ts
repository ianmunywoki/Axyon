/** A form's draft over newer saved values: each field the person changed stays, and the rest follow what was saved. */
export function keepUnsaved<T extends object>(draft: T, before: T, now: T): T {
  const next = { ...now };
  for (const k of Object.keys(draft) as (keyof T)[]) {
    if (draft[k] !== before[k]) next[k] = draft[k];
  }
  return next;
}
