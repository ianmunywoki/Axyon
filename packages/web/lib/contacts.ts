/** The people at a client: one main contact, whose name, email and phone are the client's own. */

export type ContactGets = 'quotes' | 'invoices' | 'statements' | 'tickets';

export interface Contact {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  jobTitle: string | null;
  primary: boolean;
  gets: ContactGets[];
}

export interface ContactList { contacts: Contact[] }

export const GETS: { key: ContactGets; label: string }[] = [
  { key: 'quotes', label: 'Quotes' },
  { key: 'invoices', label: 'Invoices' },
  { key: 'statements', label: 'Statements' },
  { key: 'tickets', label: 'Support requests' },
];

/**
 * What a client form sends when saving: only what was changed. A changed contact name, email or phone
 * goes with what the form was opened with, so the server can refuse it if the main contact has changed.
 */
export function clientChanges<T extends object>(loaded: { contactName: string | null; email: string | null; phone: string | null }, body: T) {
  const before = loaded as unknown as Record<string, unknown>;
  const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => (v ?? null) !== (before[k] ?? null)));
  const contact = 'contactName' in changed || 'email' in changed || 'phone' in changed;
  return { ...changed, ...(contact ? { was: { contactName: loaded.contactName, email: loaded.email, phone: loaded.phone } } : {}) };
}

/** What a contact is sent, in words: "Gets quotes, invoices and statements". */
export function getsText(gets: ContactGets[]): string {
  const words = GETS.filter((g) => gets.includes(g.key)).map((g) => g.label.toLowerCase());
  if (words.length === 0) return 'Gets nothing by default';
  return `Gets ${words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`}`;
}
