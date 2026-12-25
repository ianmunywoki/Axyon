// Settings › AI agents: what each code from the API means in words. The API
// (packages/api/src/services/agents.ts) sends codes; every word a person reads is here.

export type AgentState = 'off' | 'on' | 'stopped';
export interface AgentToken { id: string; name: string; prefix: string; sees: string[]; endsAt: string; madeAt: string; lastUsedAt: string | null; lastAddress: string | null; state: 'live' | 'ended' | 'revoked'; revokedAt: string | null }
export interface Agent {
  id: string; name: string; status: AgentState; sees: string[]; rowsPerDay: number; setUpBy: string; madeAt: string;
  stopped: { at: string; by: string | null; reason: string } | null;
  today: { requests: number; rows: number };
  tokens: AgentToken[];
  /** May switch it off, stop it and revoke its tokens. */
  canRun: boolean;
  /** May let it do more: whoever set it up, while they are the owner. */
  canOwn: boolean;
}
export interface AgentList { agents: Agent[]; allStopped: boolean; running: boolean; canMake: boolean; canStopAll: boolean; canStart: boolean; areas: string[]; most: number }
export interface AgentRequest { at: string; list: string; asked: Record<string, string>; rows: number; address: string | null; token: string }
export interface AgentDetail extends Agent {
  days: { day: string; requests: number; rows: number }[]; requests: AgentRequest[]; allStopped: boolean; running: boolean; areas: string[];
  tokenDays: { usual: number; most: number }; tokensMost: number;
}

const own = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const and = (list: string[]) => (list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/** What an agent may be let see: how it is ticked, what exactly that is, and how it reads in a sentence. */
const AREAS: Record<string, { pick: string; detail: string; short: string }> = {
  clients: { pick: 'Clients', detail: 'Names, client numbers and payment terms. Not tax numbers, phones, emails, addresses or notes.', short: 'clients' },
  invoices: { pick: 'Invoices', detail: 'Numbers, clients, dates, totals and what is still owed. Not the lines or the notes.', short: 'invoices' },
  bills: { pick: 'Bills and suppliers', detail: 'Suppliers’ names, and each bill’s number, dates and total. Not the lines, tax numbers or phones.', short: 'bills and suppliers' },
  payments: { pick: 'Money that arrived', detail: 'Amounts, dates and whether each is matched. Not who paid, or what they wrote.', short: 'money that arrived' },
};
export const AGENT_AREAS = Object.keys(AREAS);
export const areaPick = (a: string) => own(AREAS, a)?.pick ?? a;
export const areaDetail = (a: string) => own(AREAS, a)?.detail ?? '';
export const seesWords = (areas: string[]) => and(areas.map((a) => own(AREAS, a)?.short ?? a));

/** The whole agent: "Can read clients and invoices. Set up by Ian." */
export const agentSentence = (a: Pick<Agent, 'sees' | 'setUpBy'>) => `Can read ${seesWords(a.sees)}. Set up by ${a.setUpBy}.`;

export const AGENT_CHIP: Record<AgentState, { label: string; tone: 'success' | 'neutral' | 'critical' }> = {
  on: { label: 'On', tone: 'success' }, off: { label: 'Off', tone: 'neutral' }, stopped: { label: 'Stopped', tone: 'critical' },
};
export const stoppedByWords = (s: NonNullable<Agent['stopped']>) =>
  s.reason === 'person_left' ? 'It stopped when the person who set it up left. Its tokens are gone.' : `${s.by ?? 'Someone who has left'} stopped it. Its tokens are gone.`;

const LISTS: Record<string, string> = { clients: 'clients', invoices: 'invoices', suppliers: 'suppliers', bills: 'bills', arrivals: 'payments that arrived' };
const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-KE')} ${n === 1 ? one : many}`;
export const records = (n: number) => count(n, 'record', 'records');
/** One request: "Read 100 invoices, from where it left off". */
export function requestWords(r: Pick<AgentRequest, 'list' | 'rows' | 'asked'>): string {
  const what = own(LISTS, r.list) ?? r.list;
  const narrowed = Object.keys(r.asked).some((k) => k !== 'after');
  const got = r.rows === 0 ? `Asked for ${what} and found none` : `Read ${r.rows.toLocaleString('en-KE')} ${r.rows === 1 ? `record from ${what}` : what}`;
  return `${got}${narrowed ? ', only some of them' : ''}${r.asked.after ? ', from where it left off' : ''}`;
}
export const todayWords = (t: Agent['today']) => (t.requests === 0 ? 'nothing today' : `${records(t.rows)} today`);

const LIVE_ORDER = { live: 0, ended: 1, revoked: 2 } as const;
export const byState = (tokens: AgentToken[]) => [...tokens].sort((a, b) => LIVE_ORDER[a.state] - LIVE_ORDER[b.state] || b.madeAt.localeCompare(a.madeAt));

/** What the form sends, or the first thing that is missing. The API checks all of it again. */
export function agentBody(d: { name: string; sees: string[]; rows: string }): { body: Record<string, unknown> } | { problem: string } {
  if (!d.name.trim()) return { problem: 'Give the agent a name.' };
  if (d.sees.length === 0) return { problem: 'Choose what it may read.' };
  const rows = Number(d.rows.replace(/[ ,]/g, ''));
  if (!Number.isInteger(rows) || rows < 100 || rows > 20_000) return { problem: 'Choose from 100 to 20,000 records a day.' };
  return { body: { name: d.name.trim(), sees: d.sees, rowsPerDay: rows } };
}
