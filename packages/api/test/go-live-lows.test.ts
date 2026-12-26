import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailIsOwnName, OPEN_PLATFORM } from '../src/tenancy.js';
import { fxCompany, fxKit, kenyaDay, type FxCompany } from './fx-kit.js';
import { asApp, Client, makeKit, onboard, refusal, type Kit } from './gate2-kit.js';

/**
 * Small things the reviews left for before going live (the migration go_live_lows, and what needs none). The news
 * of an asset is tested where assets are approved (stock-asset-gaps.test.ts), days of leave in the ledger.
 */
let kit: Kit;
let co: FxCompany;
beforeAll(async () => {
  kit = await fxKit();
  co = await fxCompany(kit);
  await co.on();
});
afterAll(() => kit.close());

describe('a money account posts to an account that holds money', () => {
  const chart = (code: string, type: string, line: string, active = true) =>
    kit.pg.query(`insert into accounts (company_id, code, name, type, statement_line, is_active) values ($1, $2, $3, $4, $5, $6)`, [co.companyId, code, `Old ${code}`, type, line, active]);
  const point = (code: string, name = `Bank ${code}`) => co.sql(co.owner.userId, (q) =>
    q(`insert into money_accounts (company_id, kind, name, ledger_account, created_by) values ($1, 'bank', $2, $3, $4)`, [co.companyId, name, code, co.owner.userId]));

  it('never one of another kind that an older chart keeps under a bank’s number', async () => {
    await chart('1011', 'expense', 'Administrative expenses');
    await chart('1012', 'asset', 'Trade and other receivables');
    await chart('1013', 'asset', 'Cash and cash equivalents', false);
    for (const code of ['1011', '1012', '1013']) expect(await point(code)).toEqual({ code: 'P0052', message: 'Axyon: a money account posts to an account that holds money' });
    await chart('1014', 'asset', 'Cash and cash equivalents');
    expect(await point('1014')).toBeNull();
  });
  it('nor brings one back into use there', async () => {
    const id = (await co.one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1014'`, [co.companyId])).id;
    const set = (sql: string) => co.sql(co.owner.userId, (q) => q(`update money_accounts set ${sql}, updated_by = $2, updated_at = now() where id = $1`, [id, co.owner.userId]));
    expect(await set('archived_at = now()')).toBeNull();
    await kit.pg.query(`update accounts set type = 'expense' where company_id = $1 and code = '1014'`, [co.companyId]);
    expect((await set('archived_at = null'))?.code).toBe('P0052');
    await kit.pg.query(`update accounts set type = 'asset' where company_id = $1 and code = '1014'`, [co.companyId]);
    expect(await set('archived_at = null')).toBeNull();
  });
  it('and the accounts to choose from in a journal say which are archived', async () => {
    const at = async () => (await co.ok(co.accountant.c.get(`${co.base}/accounts`)) as { code: string; archived?: boolean }[]).find((a) => a.code === '1014');
    expect(await at()).not.toHaveProperty('archived');
    const id = (await co.one<{ id: string }>(`select id from money_accounts where company_id = $1 and ledger_account = '1014'`, [co.companyId])).id;
    await co.sql(co.owner.userId, (q) => q(`update money_accounts set archived_at = now(), updated_by = $2, updated_at = now() where id = $1`, [id, co.owner.userId]));
    expect(await at()).toMatchObject({ archived: true });
  });
});

describe('a session that has ended stays ended', () => {
  const signing = (sql: string, params: unknown[]) => refusal(() => kit.pg.transaction(async (tx) => { await tx.query('set local role axyon_auth'); await tx.query(sql, params); }));
  it('for the role that signs people in, whatever it writes', async () => {
    const id = (await co.one<{ id: string }>(`select id from sessions where user_id = $1 and revoked_at is null`, [co.viewer.id])).id;
    const ended = async () => (await co.one<{ t: string }>(`select revoked_at::text as t from sessions where id = $1`, [id])).t;
    expect((await co.viewer.c.get('/v1/me')).status).toBe(200);
    expect(await signing(`update sessions set revoked_at = now() - interval '1 hour' where id = $1`, [id])).toBeNull();
    const first = await ended();
    expect((await signing('update sessions set revoked_at = null where id = $1', [id]))?.message).toMatch(/a session that has ended is not brought back/);
    expect((await signing('update sessions set revoked_at = null, last_seen_at = now() where id = $1', [id]))?.code).toBe('42501');
    // Ended twice, by two requests at once, is no fault: the first end stands.
    expect(await signing(`update sessions set revoked_at = now() + interval '9 years' where id = $1`, [id])).toBeNull();
    expect(await signing('update sessions set last_seen_at = now() where id = $1', [id])).toBeNull();
    expect(await ended()).toBe(first);
    expect((await co.viewer.c.get('/v1/me')).status).toBe(401);
  });
});

describe('who typed a rate far from the days around it (review of pull request 79, N2)', () => {
  it('is named to whoever approves a journal by it, and whether it is the one asking', async () => {
    const day = kenyaDay();
    await co.rate('129', kenyaDay(-1));
    const code = (await co.account()).ledgerAccount;
    const ask = async (kes: number) => {
      const id = (await co.ok(co.accountant.c.post(`${co.base}/journals`, { date: day, memo: 'Dollars', lines: [{ account: code, debit: kes, foreign: { currency: 'USD', amount: 1000 } }, { account: '3400', credit: kes }] }), 202)).requestId as string;
      return async () => (await co.ok(co.owner.c.get(`${co.base}/journals/requests`)) as { id: string; dayRate: Record<string, unknown> }[]).find((j) => j.id === id)!.dayRate;
    };
    // 10% up, typed twice by the Accountant, who then asks for the journal it values.
    await co.ok(co.accountant.c.post(`${co.usd}/rates`, { rate: '141.9', rateAgain: '141.9', date: day, source: 'entered', note: 'Equity Bank, mean' }), 201);
    const seen = await ask(141_900);
    expect(await seen()).toMatchObject({ rate: '141.900000', typed: { by: 'books', byPreparer: true, near: { date: kenyaDay(-1), rate: '129.000000' } } });
    expect(JSON.stringify(await seen())).not.toContain(co.accountant.id);
    expect(Date.parse((await seen()).typed ? String((await seen() as { typed: { at: string } }).typed.at) : '')).toBeGreaterThan(Date.now() - 600_000);
    // Corrected to within 5%: nothing to say.
    await co.rate('130', day);
    expect(await seen()).not.toHaveProperty('typed');
    // Far again, by the owner this time: named, and not as the one asking.
    await co.rate('142', day);
    expect(await seen()).toMatchObject({ typed: { by: 'Ian Owner', byPreparer: false } });
  });
});

describe('one person, one account, where a deployment keeps to its own domains (review of pull request 6, L-2)', () => {
  const only = { allowedEmailDomains: ['radd.co.ke'], ownerEmail: null };
  it('no invitation to a second name for the same mailbox, and none already out is taken up', async () => {
    const k = await makeKit(Date.parse('2026-12-17T08:00:00Z'), { tenancy: only });
    try {
      const o = await onboard(k, 'ian@radd.co.ke', 'RADD Ltd');
      const roleId = (await o.c.get(`${o.base}/team`)).body.roles.find((r: { name: string }) => r.name === 'Viewer').id;
      const invite = (email: string) => o.c.post(`${o.base}/team/invitations`, { email, roleId });
      expect((await invite('ian+1@radd.co.ke')).body.error).toMatchObject({ code: 'EMAIL_NOT_ALLOWED', message: expect.stringMatching(/without the plus sign/) });
      const out = await invite('janice@radd.co.ke');
      expect(out.status).toBe(201);
      const join = () => new Client(k.app).get(`/v1/public/invitations/${out.body.token}`);
      expect((await join()).status).toBe(200);
      const waiting = async () => (await o.c.get(`${o.base}/team`)).body.invitations;
      expect((await waiting())[0]).not.toHaveProperty('closed');
      await k.pg.query(`update invitations set email = 'janice+2@radd.co.ke' where company_id = $1 and email = 'janice@radd.co.ke'`, [o.companyId]);
      expect((await join()).status).toBe(404);
      // Whoever sent it is told: the person invited only sees "not found".
      expect(await waiting()).toMatchObject([{ email: 'janice+2@radd.co.ke', closed: true }]);
      expect((await new Client(k.app).post(`/v1/public/invitations/${out.body.token}/accept`, { name: 'Janice', password: 'Long rains in Kisumu town' })).status).toBe(404);
    } finally {
      await k.close();
    }
  });
  it('and nothing changes on the open platform', () => {
    expect(emailIsOwnName(OPEN_PLATFORM, 'ian+1@radd.co.ke')).toBe(true);
    expect(emailIsOwnName(only, 'ian@radd.co.ke')).toBe(true);
  });
});

it('an ordinary company is still made, and its standard accounts with it', async () => {
  const other = await fxCompany(kit, 'Second Ltd');
  const { rows } = await asApp(kit, other.companyId, other.owner.userId, (q) => q(`select ledger_account from money_accounts order by 1`));
  expect(rows.map((r) => r.ledger_account)).toEqual(['1010', '1020', '1025', '1035']);
});
