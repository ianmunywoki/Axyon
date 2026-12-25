import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AGENT_AREAS as SERVED, ROWS_PER_DAY } from '../../api/src/services/agents';
import { AGENT_LISTS } from '../../api/src/services/agent-reads';
import { AGENT_AREAS, type AgentToken, agentBody, agentSentence, areaDetail, areaPick, byState, requestWords, seesWords, stoppedByWords, todayWords } from '../lib/agents';

const page = (f: string) => readFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), 'utf8');

describe('an AI agent in words', () => {
  it('has words for everything the API can let it see, and for every list it can ask for', () => {
    expect([...AGENT_AREAS].sort()).toEqual([...SERVED].sort());
    for (const a of SERVED) { expect(areaPick(a)).not.toBe(a); expect(areaDetail(a)).toMatch(/Not /); }
    for (const l of Object.keys(AGENT_LISTS)) expect(requestWords({ list: l, rows: 2, asked: {} })).toMatch(/^Read 2 /);
  });
  it('is one sentence', () => {
    expect(agentSentence({ sees: ['clients', 'invoices', 'bills'], setUpBy: 'Ian' })).toBe('Can read clients, invoices and bills and suppliers. Set up by Ian.');
    expect(seesWords(['payments'])).toBe('money that arrived');
    expect(todayWords({ requests: 0, rows: 0 })).toBe('nothing today');
    expect(todayWords({ requests: 3, rows: 1200 })).toBe('1,200 records today');
    expect(stoppedByWords({ at: '', by: 'Faith', reason: 'by_person' })).toMatch(/^Faith stopped it/);
    expect(stoppedByWords({ at: '', by: null, reason: 'person_left' })).toMatch(/set it up left/);
  });
  it('says what it asked for without naming a record', () => {
    expect(requestWords({ list: 'invoices', rows: 100, asked: { after: 'x', client: 'y' } })).toBe('Read 100 invoices, only some of them, from where it left off');
    expect(requestWords({ list: 'bills', rows: 0, asked: {} })).toBe('Asked for bills and found none');
    expect(requestWords({ list: 'arrivals', rows: 1, asked: {} })).toBe('Read 1 record from payments that arrived');
  });
  it('puts the tokens that work first', () => {
    const t = (id: string, state: AgentToken['state'], madeAt: string) => ({ id, state, madeAt }) as AgentToken;
    expect(byState([t('a', 'revoked', '3'), t('b', 'live', '1'), t('c', 'ended', '2'), t('d', 'live', '2')]).map((x) => x.id)).toEqual(['d', 'b', 'c', 'a']);
  });
  it('checks the form in the order it is read', () => {
    const ok = { name: ' Collections ', sees: ['clients'], rows: '2,000' };
    expect(agentBody(ok)).toEqual({ body: { name: 'Collections', sees: ['clients'], rowsPerDay: 2000 } });
    expect(agentBody({ ...ok, name: ' ' })).toHaveProperty('problem', 'Give the agent a name.');
    expect(agentBody({ ...ok, sees: [] })).toHaveProperty('problem', 'Choose what it may read.');
    for (const rows of ['', '99', '20001', 'many', '1.5']) expect(agentBody({ ...ok, rows })).toHaveProperty('problem');
    expect([ROWS_PER_DAY.least, ROWS_PER_DAY.most]).toEqual([100, 20_000]);
  });
});

describe('a new token', () => {
  it('is kept nowhere in the browser', () => {
    const code = page('components/AgentTokens.tsx');
    expect(code).not.toMatch(/localStorage|sessionStorage|document\.cookie|router\.|searchParams|console\./);
    expect(code).toMatch(/setFresh\(null\)/);
  });
});
