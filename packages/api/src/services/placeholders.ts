// The names a saved reply may ask Axyon to fill in. A module of its own, because writing a reply
// (services/desk.ts) checks for them as saved replies (services/canned-replies.ts) do.

/** What a saved reply may ask Axyon to fill in, and nothing else. The database holds the same list (0049). */
export const PLACEHOLDERS = ['client.name', 'ticket.number', 'my.name'] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];
export const MARK = /\{\{(client\.name|ticket\.number|my\.name)\}\}/g;

/** The first name still to be filled in, if any: a reply holding one isn't ready for a client. */
export const unfilled = (text: string): string | null => text.match(MARK)?.[0] ?? null;

/**
 * Put the names in. Once over the text, so a client whose own name reads like a placeholder is written as
 * it is. A name there is none of (a request with no client) stays marked, and is listed, so the writer sees it.
 */
export function fillReply(body: string, values: Record<Placeholder, string | null>): { text: string; missing: Placeholder[] } {
  const missing = new Set<Placeholder>();
  const filled = body.replace(MARK, (mark, name: Placeholder) => {
    const v = values[name];
    if (v) return v;
    missing.add(name);
    return mark;
  });
  return { text: filled, missing: [...missing] };
}
