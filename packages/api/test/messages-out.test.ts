import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isMailHost, isPublicAddress } from '../src/mail/address.js';
import { buildMessage, messageKinds, SECRET_MARK } from '../src/mail/layouts.js';
import { MailError, type MailMessage, type MailServer } from '../src/mail/sender.js';
import { mailOutJob, queueMessage, sendMailQueue, type OutgoingMessage } from '../src/services/messages.js';
import { NOTICE_KINDS, notify } from '../src/services/notices.js';
import { registerJob, runJobBody } from '../src/worker.js';
import { asApp, makeKit, member, onboard, refusal, type Client, type Kit } from './gate2-kit.js';

// Messages out and notices (part W2-01, migration 0031). The mail server is a fake that keeps what it
// is given and answers what the test tells it to; no test reaches a real one. Every refusal is tried
// through the API and again as the app's own database role with plain SQL.

const MIN = 60_000;
const PASSWORD = randomBytes(12).toString('hex');
type Co = Awaited<ReturnType<typeof onboard>>;
let kit: Kit;
let a: Co;
let b: Co;
let c: Co;
let viewer: { c: Client; id: string };
let billing: { c: Client; id: string };

const mail = {
  sent: [] as { server: MailServer; message: MailMessage }[],
  asked: 0,
  /** What the server does with a message: nothing (accepts it), or throws. */
  answer: (() => undefined) as (m: MailMessage, patienceMs?: number) => void | Promise<void>,
};
const dns = { answers: new Map<string, string[]>(), asked: 0 };

const SETTINGS = { host: 'mail.duka.co.ke', port: 465, username: 'accounts@duka.co.ke', password: PASSWORD, fromName: 'Duka Ltd', fromAddress: 'accounts@duka.co.ke' };
const token = () => randomBytes(24).toString('base64url');
const all = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await kit.pg.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0]!;
const row = (id: string) => one<{ status: string; held_reason: string | null; attempts: number; secret_sealed: string | null; last_error: string | null; next_attempt_at: Date | null; sent_at: Date | null; body_text: string }>(
  `select * from outbound_messages where id = $1`, [id]);
/** Queue as a person, or (null) as system work. */
const queue = (co: Co, userId: string | null, m: Partial<OutgoingMessage> = {}) =>
  kit.deps.db.run('axyon_app', { companyId: co.companyId, ...(userId ? { userId } : {}) }, (sql) =>
    queueMessage(sql, kit.deps, { kind: 'statement', to: { address: `client${Math.random().toString(36).slice(2)}@client.co.ke`, name: 'Wanjiru' }, params: { period: 'June' }, ...m }));
const signIn = (co: Co, secret = token()) => ({ secret, q: queue(co, null, { kind: 'portal_sign_in', params: { minutes: 15 }, path: '/portal/sign-in/', secret }) });
const work = () => runJobBody(kit.deps, mailOutJob);
const asWorker = <T>(companyId: string, sql: string, params: unknown[] = []) => kit.deps.db.run('axyon_worker', { companyId }, async (tx) => (await tx.query<T>(sql, params)).rows);
/** Plain SQL as the app's role, refused with this code. */
const refused = async (co: Co, userId: string | null, sql: string, params: unknown[] = []) => (await refusal(() => asApp(kit, co.companyId, userId, (q) => q(sql, params))))?.code;
const clear = async () => {
  await kit.pg.exec(`update mail_settings set paused_until = null, trouble = null, trouble_count = 0, trouble_message = null, last_turn_at = null`);
  await kit.pg.exec(`alter table outbound_messages disable trigger user; delete from outbound_messages; alter table outbound_messages enable trigger user;
                     alter table notices disable trigger user; delete from notices; alter table notices enable trigger user;`);
};

beforeAll(async () => {
  // Email is dated by the database's own clock where it matters (limits, claims), so the test's clock starts at the real time.
  kit = await makeKit(Date.now(), {
    mail: { send: async (server, message, patienceMs) => { mail.asked += 1; await mail.answer(message, patienceMs); mail.sent.push({ server, message }); } },
    resolveHost: async (host) => { dns.asked += 1; const r = dns.answers.get(host); if (!r) throw new Error('ENOTFOUND'); return r; },
  }, { ordinaryOwner: true });
  dns.answers.set('mail.duka.co.ke', ['8.8.8.8']).set('mail.other.co.ke', ['8.8.4.4', '2001:4860:4860::8844']);
  a = await onboard(kit, 'owner@duka.co.ke', 'Duka Ltd');
  b = await onboard(kit, 'owner@other.co.ke', 'Other Ltd');
  c = await onboard(kit, 'owner@third.co.ke', 'Third Ltd');
  dns.answers.set('mail.third.co.ke', ['1.1.1.1']);
  viewer = await member(kit, a.companyId, 'viewer@duka.co.ke', 'Viewer');
  billing = await member(kit, a.companyId, 'billing@duka.co.ke', 'Billing');
  registerJob(mailOutJob);
  // These tests are of the outbox itself. As a part that sends such a kind will, in its own migration: name the trigger that checks it.
  await kit.pg.exec(`update message_kinds set checked_by = 'outbound_messages_guard' where kind in ('statement', 'portal_sign_in', 'portal_invite')`);
}, 120_000);
afterAll(async () => { await kit.close(); });
beforeEach(() => {
  // Ten saves or tests a minute for each person: every test starts in a new minute.
  kit.clock.ms += 61_000;
  mail.sent.length = 0;
  mail.asked = 0;
  mail.answer = () => undefined;
});

describe('Settings › Email', () => {
  it('is the owner’s alone, in the API and in the database', async () => {
    for (const who of [viewer, billing]) {
      for (const res of [await who.c.get(`${a.base}/settings/email`), await who.c.put(`${a.base}/settings/email`, SETTINGS), await who.c.post(`${a.base}/settings/email/test`), await who.c.get(`${a.base}/settings/email/messages`)]) {
        expect(res.status).toBe(403);
      }
    }
    expect(dns.asked).toBe(0);
    expect((await b.c.get(`${a.base}/settings/email`)).status).toBe(404);
    for (const id of [viewer.id, billing.id, null]) expect(await refused(a, id, `insert into mail_settings (company_id) values ($1)`, [a.companyId])).toBe('42501');
    expect(await refused(a, a.userId, `insert into mail_settings (company_id) values ($1)`, [b.companyId])).toBe('42501');
  });

  it('refuses what isn’t a public mail server, a wrong port, line breaks and more than one address', async () => {
    dns.answers.set('inside.duka.co.ke', ['10.0.0.5']).set('mixed.duka.co.ke', ['8.8.8.8', '169.254.169.254']);
    const put = async (more: Record<string, unknown>) => { kit.clock.ms += 7_000; const r = await a.c.put(`${a.base}/settings/email`, { ...SETTINGS, ...more }); return r.status === 200 ? 200 : r.body.error.code; };
    for (const host of ['127.0.0.1', '8.8.8.8', '2130706433', '0x7f.1', '[::1]', 'localhost', 'db', 'postgres.internal', 'printer.local', 'mail.duka.co.ke:25', 'https://mail.duka.co.ke', 'mail.duka.co.ke\r\nX: y']) expect(await put({ host }), host).toBe('INVALID_HOST');
    // The same words for a name that leads inside, one that has no address, and one the name server can't answer for (review of pull request 55, L1).
    dns.answers.set('empty.duka.co.ke', []);
    const answers = [];
    for (const host of ['inside', 'mixed', 'empty', 'nowhere']) { kit.clock.ms += 7_000; const r = await a.c.put(`${a.base}/settings/email`, { ...SETTINGS, host: `${host}.duka.co.ke` }); answers.push(JSON.stringify([r.status, r.body])); }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain('HOST_NOT_USABLE');
    for (const port of [25, 2525, 22, 0, '465', 465.5]) expect(await put({ port }), String(port)).toBe('INVALID_PORT');
    expect(await put({ fromName: 'Duka\r\nBcc: all@client.co.ke' })).toBe('INVALID_TEXT');
    expect(await put({ username: 'me\nRCPT TO:<x@y.co>' })).toBe('INVALID_TEXT');
    for (const fromAddress of ['a@b.co.ke, c@d.co.ke', 'A <a@b.co.ke>', 'a@b.co.ke\r\nBcc: c@d.co.ke', 'a@b.co.ke\n', '"a b"@c.co.ke', 'a@localhost', 'a(x)@b.co.ke']) expect(await put({ fromAddress }), fromAddress).toBe('INVALID_EMAIL');
    expect(await put({ mode: 'smtp', password: '' })).toBe('DETAILS_REQUIRED');
    expect(await all(`select * from mail_settings`)).toEqual([]);
    // The database says the same to plain SQL, as the owner.
    const sql = (col: string) => `insert into mail_settings (company_id, ${col}) values ($1, $2)`;
    for (const [col, v] of [['host', '10.0.0.1'], ['host', 'db.internal'], ['host', 'mail.duka.co.ke\n'], ['port', 25], ['from_name', 'a\r\nb'], ['from_address', 'a@b.co.ke\n'], ['from_address', 'a@b.co.ke,c@d.co.ke'],
      ['username', 'a\u0000b'.replace('\u0000', '\u0001')], ['password_sealed', 'a plain password']] as const) expect(await refused(a, a.userId, sql(col), [a.companyId, v]), col).toBe('23514');
  });

  it('saves sealed, and never gives the password back', async () => {
    const saved = await a.c.put(`${a.base}/settings/email`, SETTINGS);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ mode: 'off', host: 'mail.duka.co.ke', port: 465, username: 'accounts@duka.co.ke', hasPassword: true, fromName: 'Duka Ltd', fromAddress: 'accounts@duka.co.ke', replyTo: null, verifiedAt: null, trouble: null, testTo: 'owner@duka.co.ke' });
    const kept = await one<{ password_sealed: string }>(`select password_sealed from mail_settings where company_id = $1`, [a.companyId]);
    expect(kept.password_sealed).toMatch(/^v1\./);
    expect(kept.password_sealed).not.toContain(PASSWORD);
    expect(kit.deps.box.open(kept.password_sealed, `mail:${a.companyId}:password`)).toBe(PASSWORD);
    expect(() => kit.deps.box.open(kept.password_sealed, `mail:${b.companyId}:password`)).toThrow();
    expect(JSON.stringify((await a.c.get(`${a.base}/settings/email`)).body)).not.toMatch(new RegExp(`${PASSWORD}|v1\\.`));
    // The audit entry says what changed, by name: no password, nobody's address.
    expect(await all(`select detail from audit_log where action = 'mail.settings_updated'`))
      .toEqual([{ detail: { mode: 'off', host: 'mail.duka.co.ke', changed: ['host', 'port', 'username', 'fromName', 'fromAddress', 'password'] } }]);
    // Not even the sealed value, not even to the owner; and to anyone else the row isn't there.
    expect(await refused(a, a.userId, `select password_sealed from mail_settings`)).toBe('42501');
    expect(await refused(a, a.userId, `select * from mail_settings`)).toBe('42501');
    for (const id of [viewer.id, null]) expect((await asApp(kit, a.companyId, id, (q) => q(`select mode from mail_settings`))).rows).toEqual([]);
    expect((await asApp(kit, b.companyId, b.userId, (q) => q(`select mode from mail_settings`))).rows).toEqual([]);
    // A member's own SQL changes nothing; nobody removes the row or marks it verified.
    await asApp(kit, a.companyId, viewer.id, (q) => q(`update mail_settings set from_name = 'Mine'`));
    expect((await one<{ from_name: string }>(`select from_name from mail_settings`)).from_name).toBe('Duka Ltd');
    expect(await refused(a, a.userId, `delete from mail_settings`)).toBe('42501');
    expect(await refused(a, a.userId, `update mail_settings set verified_at = now()`)).toBe('42501');
  });

  it('asks for the password again before using it with another server or username', async () => {
    const put = async (body: object) => { const r = await a.c.put(`${a.base}/settings/email`, body); return r.status === 200 ? 200 : r.body.error.code; };
    expect(await put({ host: 'mail.other.co.ke' })).toBe('PASSWORD_AGAIN');
    expect(await put({ username: 'someone@duka.co.ke' })).toBe('PASSWORD_AGAIN');
    expect(await refused(a, a.userId, `update mail_settings set host = 'mail.other.co.ke'`)).toBe('42501');
    expect(await put({ host: 'mail.other.co.ke', password: PASSWORD })).toBe(200);
    expect(await put(SETTINGS)).toBe(200);
  });

  it('sends a test to the owner’s own address before email is on, and says what the server answered', async () => {
    mail.answer = () => { throw new MailError('setup', 'LOGIN_REFUSED'); };
    expect((await a.c.post(`${a.base}/settings/email/test`)).body).toEqual({ ok: false, message: 'Not sent. The mail server refused the username or password.' });
    mail.answer = () => undefined;
    expect((await a.c.post(`${a.base}/settings/email/test`)).body.ok).toBe(true);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]).toMatchObject({ server: { host: 'mail.duka.co.ke', port: 465, username: 'accounts@duka.co.ke', password: PASSWORD }, message: { to: { address: 'owner@duka.co.ke' }, from: { address: 'accounts@duka.co.ke' } } });
    expect((await a.c.get(`${a.base}/settings/email`)).body.verifiedAt).not.toBeNull();
    // A failed test is tried once, and tells nobody but the person who pressed the button.
    expect(await all(`select status, attempts from outbound_messages order by created_at`)).toEqual([{ status: 'failed', attempts: 1 }, { status: 'sent', attempts: 1 }]);
    expect(await all(`select * from notices`)).toEqual([]);
    // A change to the connection means testing again; a change of the sender's name doesn't.
    await a.c.put(`${a.base}/settings/email`, { fromName: 'Duka' });
    expect((await a.c.get(`${a.base}/settings/email`)).body.verifiedAt).not.toBeNull();
    await a.c.put(`${a.base}/settings/email`, { port: 587 });
    expect((await a.c.get(`${a.base}/settings/email`)).body.verifiedAt).toBeNull();
    // Nobody's SQL sends a "test" to someone else.
    const insert = `insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, 'mail_test', $2, 'x', 'x', 'queued')`;
    expect(await refused(a, a.userId, insert, [a.companyId, 'client@client.co.ke'])).toBe('42501');
    expect(await refused(a, viewer.id, insert, [a.companyId, 'viewer@duka.co.ke'])).toBe('42501');
    expect((await b.c.post(`${b.base}/settings/email/test`)).body.error.code).toBe('DETAILS_REQUIRED');
    await clear();
  });
});

// Review of pull request 55, M3: sixty saves in a row all reached the name server.
describe('how often the settings may be tried', () => {
  it('is ten times a minute for a person, saves and tests together, whatever the company', async () => {
    kit.clock.ms += 2 * MIN;
    const before = dns.asked;
    const got: number[] = [];
    for (let i = 0; i < 14; i++) got.push((await b.c.put(`${i % 2 ? a.base : b.base}/settings/email`, { ...SETTINGS, host: `h${i}.nowhere.co.ke` })).status);
    expect(got).toEqual([400, 404, 400, 404, 400, 404, 400, 404, 400, 404, 429, 429, 429, 429]);
    expect(dns.asked - before).toBe(5);
    expect((await b.c.post(`${b.base}/settings/email/test`)).status).toBe(429);
    // Someone else's tries are their own.
    expect((await viewer.c.put(`${a.base}/settings/email`, SETTINGS)).status).toBe(403);
    expect((await a.c.get(`${a.base}/settings/email`)).status).toBe(200);
    kit.clock.ms += 2 * MIN;
    expect((await b.c.post(`${b.base}/settings/email/test`)).status).toBe(400);
  });
});

describe('with email off', () => {
  it('holds a message, keeps no token, and sends nothing', async () => {
    const s = signIn(a);
    const q = await s.q;
    expect(q).toMatchObject({ status: 'held', heldReason: 'off' });
    expect((await row(q.id)).secret_sealed).toBeNull();
    expect((await queue(b, null)).heldReason).toBe('off');
    expect(await work()).toMatchObject({ companies: 0, changed: 0 });
    expect(mail.asked).toBe(0);
    const log = (await a.c.get(`${a.base}/settings/email/messages`)).body.messages;
    expect(log).toMatchObject([{ kind: 'portal_sign_in', status: 'held', heldReason: 'off', canSend: false, canCancel: true }]);
    await clear();
    const plain = await queue(a, null);
    expect((await a.c.post(`${a.base}/settings/email/messages/${plain.id}/send`)).body.error.code).toBe('EMAIL_OFF');
    expect((await a.c.put(`${a.base}/settings/email`, { mode: 'smtp' })).body.mode).toBe('smtp');
    // Turning email on sends nothing old by itself; the owner may.
    expect((await work()).changed).toBe(0);
    expect((await a.c.post(`${a.base}/settings/email/messages/${plain.id}/send`)).body.status).toBe('queued');
    expect((await work()).changed).toBe(1);
    expect((await row(plain.id)).status).toBe('sent');
    await clear();
  });

  it('holds what is still queued when it is turned off, and wipes its token', async () => {
    const q = await signIn(a).q;
    expect(q.status).toBe('queued');
    await a.c.put(`${a.base}/settings/email`, { mode: 'off' });
    expect(await row(q.id)).toMatchObject({ status: 'held', held_reason: 'off', secret_sealed: null });
    await a.c.put(`${a.base}/settings/email`, { mode: 'smtp' });
    expect((await work()).changed).toBe(0);
    await clear();
  });
});

describe('sending', () => {
  it('sends once, puts the token in only then, and wipes it', async () => {
    const s = signIn(a);
    const q = await s.q;
    const before = await one(`select to_jsonb(m) as m from outbound_messages m where id = $1`, [q.id]);
    expect(JSON.stringify(before)).not.toContain(s.secret);
    expect((await row(q.id)).body_text).toContain(`https://axyon.example.test/portal/sign-in/${SECRET_MARK}`);
    expect(await work()).toMatchObject({ companies: 1, changed: 1, errors: 0 });
    expect(mail.sent[0]!.message.text).toContain(`https://axyon.example.test/portal/sign-in/${s.secret}\n`);
    expect(mail.sent[0]!.message.messageId).toBe(`<${q.id}@duka.co.ke>`);
    const after = await row(q.id);
    expect(after).toMatchObject({ status: 'sent', secret_sealed: null, attempts: 1 });
    expect(JSON.stringify(after)).not.toContain(s.secret);
    kit.clock.ms += 5 * MIN;
    await work();
    expect(mail.sent).toHaveLength(1);
    // The log and the audit entry say what kind and when: no text, no token, and in the audit no address.
    const log = await a.c.get(`${a.base}/settings/email/messages`);
    expect(Object.keys(log.body.messages[0]).sort()).toEqual(['at', 'attempts', 'canCancel', 'canSend', 'error', 'heldReason', 'id', 'kind', 'kindWords', 'nextAttemptAt', 'status', 'to']);
    expect(await one(`select detail from audit_log where action = 'mail.sent' and target_id = $1`, [q.id])).toEqual({ detail: { kind: 'portal_sign_in', attempt: 1 } });
    await clear();
  });

  it('binds a token to its message: moved to another row it does not open, and nothing is sent', async () => {
    const [x, y] = [await signIn(a).q, await signIn(a).q];
    await kit.pg.query(`update outbound_messages set secret_sealed = (select secret_sealed from outbound_messages where id = $1) where id = $2`, [x.id, y.id]);
    await work();
    expect((await row(x.id)).status).toBe('sent');
    expect(await row(y.id)).toMatchObject({ status: 'queued', last_error: 'TOKEN_UNREADABLE' });
    expect(mail.sent).toHaveLength(1);
    await clear();
  });

  it('tries again after 1, 5, 30 and 120 minutes, then fails, wipes the token and tells the owner once', async () => {
    mail.answer = () => { throw new MailError('message', 'SMTP_451'); };
    const q = await signIn(a).q;
    for (const [i, wait] of [1, 5, 30, 120].entries()) {
      await work();
      const r = await row(q.id);
      expect(r).toMatchObject({ status: 'queued', attempts: i + 1, last_error: 'SMTP_451' });
      expect(new Date(r.next_attempt_at!).getTime() - kit.clock.ms).toBe(wait * MIN);
      kit.clock.ms += wait * MIN - 1000;
      await work();
      expect((await row(q.id)).attempts).toBe(i + 1);
      kit.clock.ms += 1000;
    }
    await work();
    expect(await row(q.id)).toMatchObject({ status: 'failed', attempts: 5, secret_sealed: null, next_attempt_at: null });
    kit.clock.ms += 24 * 60 * MIN;
    await work();
    expect(mail.asked).toBe(5);
    expect((await a.c.get(`${a.base}/home`)).body.forYou).toMatchObject([{ kind: 'mail_failed', subject: { type: 'outbound_message', id: q.id } }]);
    expect((await viewer.c.get(`${a.base}/home`)).body.forYou).toEqual([]);
    const log = (await a.c.get(`${a.base}/settings/email/messages`)).body.messages;
    expect(log[0]).toMatchObject({ status: 'failed', error: 'The mail server said no (reply 451).', canSend: false });
    await clear();
  });

  it('lets a failing message hold up neither the company’s others nor another company', async () => {
    await b.c.put(`${b.base}/settings/email`, { ...SETTINGS, host: 'mail.other.co.ke', username: 'o@other.co.ke', fromAddress: 'o@other.co.ke', mode: 'smtp' });
    const bad = await queue(a, null, { to: { address: 'bad@client.co.ke' } });
    const good = [await queue(a, null), await queue(a, null), await queue(b, null)];
    mail.answer = (m) => { if (m.to.address === 'bad@client.co.ke') throw new MailError('message', 'SMTP_550'); };
    expect(await work()).toMatchObject({ companies: 2, changed: 3, errors: 1 });
    for (const g of good) expect((await row(g.id)).status).toBe('sent');
    expect((await row(bad.id)).status).toBe('queued');
    // Something that isn't the mail server's doing is this message's own trouble too.
    await clear();
    const odd = await queue(a, null, { to: { address: 'bad@client.co.ke' } });
    const next = await queue(a, null);
    mail.answer = (m) => { if (m.to.address === 'bad@client.co.ke') throw new TypeError('a mistake, naming bad@client.co.ke'); };
    await work();
    expect([(await row(odd.id)).last_error, (await row(next.id)).status]).toEqual(['NOT_SENT', 'sent']);
    await clear();
  });

  it('ends a company’s run only when its server gives no answer at all, and puts off nothing else', async () => {
    const first = await queue(a, null, { to: { address: 'first@client.co.ke' } });
    const rest = [await queue(a, null), await queue(a, null)];
    const other = await queue(b, null);
    mail.answer = (m) => { if (m.from.address === 'accounts@duka.co.ke') throw new MailError('no_answer', 'NO_ANSWER'); };
    await work();
    expect(mail.asked).toBe(2);
    expect((await row(other.id)).status).toBe('sent');
    expect(await row(first.id)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'NO_ANSWER' });
    for (const r of rest) expect(await row(r.id)).toMatchObject({ attempts: 0, next_attempt_at: null });
    // The server is back for all but the first: it goes last, so it can't stand in the way.
    kit.clock.ms += 2 * MIN;
    mail.answer = (m) => { if (m.to.address === 'first@client.co.ke') throw new MailError('no_answer', 'NO_ANSWER'); };
    await work();
    for (const r of rest) expect((await row(r.id)).status).toBe('sent');
    await clear();
  });

  // Review of pull request 55, M1: two silent servers kept every other company waiting for six runs and more.
  it('two companies whose servers stay silent take nothing from a third: it is served in the same run, and they wait longer each time', async () => {
    await c.c.put(`${c.base}/settings/email`, { ...SETTINGS, host: 'mail.third.co.ke', username: 'o@third.co.ke', fromAddress: 'o@third.co.ke', mode: 'smtp' });
    for (const co of [a, b]) for (let i = 0; i < 6; i++) await queue(co, null);
    const honest = await queue(c, null);
    let asked: string[] = [];
    // Connected, then silence for as long as the sender is willing to wait.
    mail.answer = (m, patienceMs) => { asked.push(m.from.address); if (m.from.address !== 'o@third.co.ke') { kit.clock.ms += patienceMs ?? 30_000; throw new MailError('no_answer', 'NO_ANSWER'); } };
    const start = kit.clock.ms;
    await work();
    expect((await row(honest.id)).status).toBe('sent');
    expect(asked).toHaveLength(3);
    // For the next two hours each silent company is asked after a minute, five minutes and then every thirty.
    asked = [];
    while (kit.clock.ms < start + 120 * MIN) { const at = kit.clock.ms; await work(); kit.clock.ms = Math.max(kit.clock.ms, at + MIN); }
    for (const who of ['accounts@duka.co.ke', 'o@other.co.ke']) expect(asked.filter((x) => x === who).length, who).toBeLessThanOrEqual(6);
    // Even when the wait of one given run is all 30 seconds, nobody new waits behind them.
    mail.answer = (m) => { asked.push(m.from.address); if (m.from.address !== 'o@third.co.ke') { kit.clock.ms += 30_000; throw new MailError('no_answer', 'NO_ANSWER'); } };
    kit.clock.ms += 31 * MIN;
    const late = await queue(c, null);
    asked = [];
    await work();
    kit.clock.ms += MIN;
    await work();
    expect((await row(late.id)).status).toBe('sent');
    // A server that answers again, or a changed connection, ends the wait.
    expect((await one<{ n: number }>(`select count(*)::int as n from mail_settings where paused_until is not null`)).n).toBe(2);
    await a.c.put(`${a.base}/settings/email`, { port: 465 });
    await a.c.put(`${a.base}/settings/email`, { port: 587 });
    expect(await one(`select paused_until, trouble, trouble_count from mail_settings where company_id = $1`, [a.companyId])).toEqual({ paused_until: null, trouble: null, trouble_count: 0 });
    kit.clock.ms += 31 * MIN;
    mail.answer = () => undefined;
    await work();
    expect(await one(`select paused_until, trouble_count from mail_settings where company_id = $1`, [b.companyId])).toEqual({ paused_until: null, trouble_count: 0 });
    await clear();
  });

  it('keeps one message that never gets an answer from holding the others back more than a minute', async () => {
    const odd = await queue(a, null, { to: { address: 'odd@client.co.ke' } });
    mail.answer = (m) => { if (m.to.address === 'odd@client.co.ke') throw new MailError('no_answer', 'NO_ANSWER'); };
    for (const wait of [1, 5, 30]) { await work(); kit.clock.ms += wait * MIN; }
    await work();
    expect((await row(odd.id)).attempts).toBe(4);
    const next = await queue(a, null);
    kit.clock.ms += MIN;
    await work();
    expect((await row(next.id)).status).toBe('sent');
    await clear();
  });

  // Review of pull request 55, L6: five bad runs failed every message due and wiped every token.
  it('keeps a refused password against the company: one sign-in a run, no message spends a try, and the owner is told once', async () => {
    const first = await signIn(a).q;
    const ids = [first, await queue(a, null), await queue(a, null)];
    mail.answer = () => { throw new MailError('setup', 'LOGIN_REFUSED'); };
    for (const [i, wait] of [1, 5, 30, 30, 30, 30].entries()) {
      expect(await work()).toMatchObject({ errors: 1 });
      expect(mail.asked).toBe(i + 1);
      kit.clock.ms += wait * MIN - 1000;
      expect((await work()).companies).toBe(0);
      kit.clock.ms += 1000;
    }
    for (const { id } of ids) expect(await row(id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect((await row(first.id)).secret_sealed).not.toBeNull();
    expect((await a.c.get(`${a.base}/settings/email`)).body.trouble).toMatchObject({ words: 'The mail server refused the username or password.' });
    expect((await a.c.get(`${a.base}/home`)).body.forYou).toMatchObject([{ kind: 'mail_trouble' }]);
    expect(await refused(a, a.userId, `select tell_owner('${a.companyId}', 'mail_failed', null, '{}')`)).toBe('42501');
    // The right password typed again: everything goes at the next run.
    mail.answer = () => undefined;
    await a.c.put(`${a.base}/settings/email`, { password: PASSWORD });
    expect(await work()).toMatchObject({ changed: 3 });
    expect((await a.c.get(`${a.base}/settings/email`)).body.trouble).toBeNull();
    await clear();
  });

  it('stops when its time is spent, and companies take turns', async () => {
    for (let i = 0; i < 6; i++) await queue(a, null);
    await queue(b, null);
    mail.answer = () => { kit.clock.ms += 10_000; };
    const r = await work();
    const by = await all<{ company_id: string; n: number }>(`select company_id, count(*)::int as n from outbound_messages where status = 'sent' group by 1`);
    expect(Object.fromEntries(by.map((x) => [x.company_id, x.n]))).toEqual({ [a.companyId]: 2, [b.companyId]: 1 });
    expect(r.errors).toBe(0);
    await clear();
  });

  it('records what the server accepted however late: after the claim ran out, a cancel, or email turned off', async () => {
    for (const meanwhile of [`claimed_until = now() - interval '1 minute'`, `status = 'cancelled', secret_sealed = null, claimed_until = null, claim_token = null`, `status = 'held', held_reason = 'off', secret_sealed = null`]) {
      const q = await signIn(a).q;
      mail.answer = async () => { await kit.pg.query(`update outbound_messages set ${meanwhile} where id = $1`, [q.id]); };
      await work();
      expect(await row(q.id), meanwhile).toMatchObject({ status: 'sent', secret_sealed: null, held_reason: null });
    }
    await clear();
  });

  it('holds a claim for five minutes, and lets only its holder record a failure', async () => {
    const q = await queue(a, null);
    const claim = async () => (await asWorker<{ m: { claim: string } | null }>(a.companyId, `select mail_claim($1::timestamptz, null, '{}') as m`, [new Date(kit.clock.ms).toISOString()]))[0]!.m;
    const mine = await claim();
    expect(mine).not.toBeNull();
    expect(await claim()).toBeNull();
    expect(await one(`select claimed_until <= now() + interval '5 minutes' and claimed_until > now() + interval '4 minutes' as ok from outbound_messages where id = $1`, [q.id])).toEqual({ ok: true });
    const fail = async (c: string) => (await asWorker<{ s: string | null }>(a.companyId, `select mail_record_failed($1, $2, 'SMTP_450', 'message', 1, now()) as s`, [q.id, c]))[0]!.s;
    // While it is held nobody moves it.
    expect((await a.c.post(`${a.base}/settings/email/messages/${q.id}/cancel`)).body.error.code).toBe('BEING_SENT');
    expect(await refused(a, a.userId, `update outbound_messages set status = 'cancelled' where id = $1`, [q.id])).toBe('55006');
    await kit.pg.query(`update outbound_messages set claimed_until = now() - interval '1 second' where id = $1`, [q.id]);
    const next = await claim();
    expect(await fail(mine!.claim)).toBeNull();
    expect(await fail(next!.claim)).toBe('queued');
    await clear();
  });
});

describe('what the app’s role may do to the outbox', () => {
  const INSERT = `insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, $2, $3, $4, $5, $6)`;
  const plain = (over: Partial<Record<'kind' | 'to' | 'subject' | 'body' | 'status', string>> = {}) =>
    [a.companyId, over.kind ?? 'statement', over.to ?? 'x@client.co.ke', over.subject ?? 'Hello', over.body ?? 'Hello', over.status ?? 'queued'];

  it('can’t claim, mark sent, record a failure, read the text or the token, or remove anything', async () => {
    const q = await signIn(a).q;
    for (const id of [a.userId, viewer.id, null]) {
      for (const sql of [`update outbound_messages set status = 'sent'`, `update outbound_messages set status = 'failed'`, `update outbound_messages set status = 'draft'`]) {
        // Someone who can't see the row changes nothing; anyone who can is refused.
        if (id === viewer.id) expect((await asApp(kit, a.companyId, id, (run) => run(`${sql} returning id`))).rows).toEqual([]);
        else expect(await refused(a, id, sql), sql).toBe('42501');
      }
      for (const sql of [`update outbound_messages set claimed_until = now() + interval '10 years'`, `update outbound_messages set sent_at = now()`, `update outbound_messages set to_address = 'me@evil.co.ke'`, `update outbound_messages set attempts = 9`,
        `select secret_sealed from outbound_messages`, `select body_text from outbound_messages`, `select claim_token from outbound_messages`, `delete from outbound_messages`, `truncate outbound_messages`,
        `select mail_claim(now(), null, '{}')`, `select mail_record_sent('${q.id}', 1, now())`, `select mail_record_failed('${q.id}', '${q.id}', 'X', 'message', 1, now())`, `select mail_companies_due(now())`, `select mail_expire()`, `select mail_admit('statement', 'x@client.co.ke')`,
        `update message_kinds set person_module = 'invoices', person_action = 'view'`, `insert into message_kinds (kind, secret) values ('spam', 'never')`]) expect(await refused(a, id, sql), sql).toBe('42501');
    }
    // Opening the functions' own policy by hand gives the app's role nothing.
    const seen = await asApp(kit, a.companyId, viewer.id, async (run) => { await run(`select set_config('app.mail', 'on', true)`); return (await run(`select id from outbound_messages`)).rows; });
    expect(seen).toEqual([]);
    expect((await row(q.id)).status).toBe('queued');
    expect((await refusal(() => kit.pg.query(`truncate outbound_messages`)))?.code).toBe('P0001');
    await clear();
  });

  it('needs the kind’s own permission from a person, and takes no other company’s', async () => {
    expect(await refused(a, viewer.id, INSERT, plain())).toBe('42501');
    expect(await refused(a, a.userId, INSERT, [b.companyId, ...plain().slice(1)])).toBe('42501');
    expect(await refused(a, null, INSERT, plain({ kind: 'newsletter' }))).toBe('23514');
    // As a later part will, in its own migration.
    await kit.pg.query(`update message_kinds set person_module = 'invoices', person_action = 'create' where kind = 'statement'`);
    expect(await refused(a, viewer.id, INSERT, plain())).toBe('42501');
    expect(await refused(a, billing.id, INSERT, plain())).toBeUndefined();
    const mine = await one<{ id: string; created_by: string }>(`select id, created_by from outbound_messages`);
    expect(mine.created_by).toBe(billing.id);
    expect((await asApp(kit, b.companyId, b.userId, (q) => q(`select id from outbound_messages`))).rows).toEqual([]);
    expect((await asApp(kit, b.companyId, b.userId, (q) => q(`update outbound_messages set status = 'cancelled' returning id`))).rows).toEqual([]);
    expect((await b.c.post(`${b.base}/settings/email/messages/${mine.id}/cancel`)).status).toBe(404);
    expect((await a.c.post(`${a.base}/settings/email/messages/${mine.id}/cancel`)).body.status).toBe('cancelled');
    await kit.pg.query(`update message_kinds set person_module = null, person_action = null where kind = 'statement'`);
    await work();
    expect(mail.asked).toBe(0);
    await clear();
  });

  it('refuses line breaks, more than one recipient, a stray token mark and a kind without its token', async () => {
    const bad: [Parameters<typeof plain>[0], string][] = [[{ subject: 'Hi\r\nBcc: all@client.co.ke' }, '23514'], [{ subject: 'Hi\u2028x' }, '23514'], [{ subject: 'Hi\u0085x' }, '23514'], [{ to: 'a@b.co.ke,c@d.co.ke' }, '23514'], [{ to: 'a@b.co.ke\n' }, '23514'], [{ to: 'A <a@b.co.ke>' }, '23514'],
      [{ body: `x ${SECRET_MARK}` }, '23514'], [{ kind: 'portal_sign_in' }, '23514'], [{ status: 'sent' }, '42501'], [{ status: 'held' }, '42501'], [{ body: 'x'.repeat(20_001) }, '23514'], [{ body: '' }, '23514'], [{ body: 'Hi\r.\rMAIL FROM:<x@y.co.ke>' }, '23514'], [{ body: 'Hi\r\n.\r\n' }, '23514'], [{ body: 'Hi\u0008' }, '23514'], [{ body: 'Hi\u0085x' }, '23514'], [{ to: `${'x'.repeat(65)}@client.co.ke` }, '23514'], [{ to: `x@${'y'.repeat(250)}.co.ke` }, '23514'], [{ subject: 'x'.repeat(201) }, '23514']];
    for (const [over, code] of bad) expect(await refused(a, null, INSERT, plain(over)), JSON.stringify(over)?.slice(0, 80)).toBe(code);
    for (const name of ['Ann\r\nBcc: x@y.co.ke', 'Ann\u2028x', '', 'x'.repeat(121)]) expect(await refused(a, null, `insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, status) values ($1, 'statement', 'x@client.co.ke', $2, 'Hi', 'Hi', 'queued')`, [a.companyId, name]), name).toBe('23514');
    // Lines and tabs are text.
    expect(await refused(a, null, INSERT, plain({ body: 'One\n\tTwo · Tatu – 😀' }))).toBeUndefined();
    await clear();
    const code = async (m: Partial<OutgoingMessage>) => (await refusal(() => queue(a, null, m)))?.code;
    expect(await code({ to: { address: 'a@b.co.ke\r\nBcc: c@d.co.ke' } })).toBe('INVALID_EMAIL');
    expect(await code({ to: { address: 'a@b.co.ke', name: 'A\r\nBcc: c@d.co.ke' } })).toBe('INVALID_TEXT');
    expect(await code({ params: { period: 'x\nBcc: c@d.co.ke' } })).toBe('INVALID_TEXT');
    await expect(queue(a, null, { path: '//evil.co.ke/?x=' })).rejects.toThrow('plain path');
    await expect(queue(a, null, { kind: 'portal_sign_in', params: { minutes: 5 }, path: '/p/', secret: 'has spaces and more' })).rejects.toThrow('token');
    expect(await all(`select id from outbound_messages`)).toEqual([]);
  });

  it('keeps a draft until a person sends it', async () => {
    const q = await queue(a, a.userId, { draft: true });
    expect(q.status).toBe('draft');
    expect((await work()).changed).toBe(0);
    await asApp(kit, a.companyId, a.userId, (run) => run(`update outbound_messages set status = 'queued' where id = $1`, [q.id]));
    expect((await work()).changed).toBe(1);
    expect(await refused(a, a.userId, `update outbound_messages set status = 'queued' where id = $1`, [q.id])).toBe('42501');
    await clear();
  });
});

describe('limits', () => {
  it('holds the eleventh message to one address in an hour, whatever its capitals, and tells the owner once', async () => {
    const to = { address: 'one@client.co.ke' };
    for (let i = 0; i < 10; i++) expect((await queue(a, null, { to })).status).toBe('queued');
    expect(await queue(a, null, { to: { address: 'ONE@Client.co.ke' } })).toMatchObject({ status: 'held', heldReason: 'address_limit' });
    expect((await queue(a, null, { to })).status).toBe('held');
    expect((await queue(a, null)).status).toBe('queued');
    expect((await queue(b, null, { to })).status).toBe('queued');
    const told = (await a.c.get(`${a.base}/home`)).body.forYou;
    expect(told).toMatchObject([{ kind: 'mail_over_limit', params: { limit: 10 } }]);
    // The hour passes: the owner may send it after all.
    const held = await one<{ id: string }>(`select id from outbound_messages where status = 'held' limit 1`);
    expect((await a.c.post(`${a.base}/settings/email/messages/${held.id}/send`)).status).toBe(429);
    await kit.pg.query(`update outbound_messages set queued_at = queued_at - interval '61 minutes' where status = 'queued'`);
    expect((await a.c.post(`${a.base}/settings/email/messages/${held.id}/send`)).body.status).toBe('queued');
    await clear();
  });

  it('holds the 501st message of a company in 24 hours, also for plain SQL', async () => {
    await kit.pg.query(`insert into outbound_messages (company_id, kind, to_address, subject, body_text, status, queued_at, tried_at, sent_at) select $1, 'statement', 'c' || g || '@client.co.ke', 's', 'b', 'sent', now(), now(), now() from generate_series(1, 499) g`, [a.companyId]);
    expect((await queue(a, null)).status).toBe('queued');
    expect(await queue(a, null)).toMatchObject({ status: 'held', heldReason: 'company_limit' });
    const r = await asApp(kit, a.companyId, a.userId, (q) => q(`insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, 'statement', 'z@client.co.ke', 's', 'b', 'queued') returning status, held_reason`, [a.companyId]));
    expect(r.rows).toEqual([{ status: 'held', held_reason: 'company_limit' }]);
    expect((await queue(b, null)).status).toBe('queued');
    expect(await all(`select kind, params from notices`)).toEqual([{ kind: 'mail_over_limit', params: { limit: 500 } }]);
    await clear();
  });
});

// Review of pull request 55, M2: a sign-in link went out 30 days late with its token, and a backlog
// left the limits behind.
describe('a message’s time', () => {
  const age = (interval: string, where = `status = 'queued'`) =>
    kit.pg.query(`update outbound_messages set queued_at = queued_at - $1::interval, send_before = send_before - $1::interval, tried_at = tried_at - $1::interval where ${where}`, [interval]);

  it('ends by the database’s clock: an old message is failed, its token wiped, and never sent', async () => {
    const old = await signIn(a).q;
    const cancelled = await queue(a, null);
    await a.c.post(`${a.base}/settings/email/messages/${cancelled.id}/cancel`);
    expect(await one(`select send_before - queued_at = interval '15 minutes' as ok from outbound_messages where id = $1`, [old.id])).toEqual({ ok: true });
    // As a restored backup has it: queued then, cancelled since.
    await kit.pg.query(`update outbound_messages set status = 'queued', queued_at = now(), send_before = now() + interval '24 hours' where id = $1`, [cancelled.id]);
    await age('30 days');
    await work();
    expect(mail.asked).toBe(0);
    expect(await row(old.id)).toMatchObject({ status: 'failed', last_error: 'EXPIRED', secret_sealed: null });
    expect((await row(cancelled.id)).status).toBe('failed');
    const log = (await a.c.get(`${a.base}/settings/email/messages`)).body.messages;
    expect(log.find((m: { id: string }) => m.id === old.id)).toMatchObject({ error: 'It waited too long to be worth sending.', canSend: false });
    await clear();
    // Also when asked for by name, and with a caller whose own clock is behind.
    const q = await queue(a, null);
    await age('30 days');
    expect(await asWorker(a.companyId, `select mail_claim(now() - interval '31 days', $1, '{}') as m`, [q.id])).toEqual([{ m: null }]);
    await clear();
  });

  it('is the kind’s own, shorter if the sender says so, never longer, and starts again when the owner sends it again', async () => {
    const left = async (id: string) => Math.round((await one<{ m: number }>(`select extract(epoch from send_before - now())::float / 60 as m from outbound_messages where id = $1`, [id])).m);
    expect(await left((await queue(a, null, { sendBefore: new Date(Date.now() + 60 * MIN) })).id)).toBe(60);
    expect(await left((await queue(a, null, { sendBefore: new Date(Date.now() + 60 * 24 * 60 * MIN) })).id)).toBe(48 * 60);
    expect(await refused(a, a.userId, `update outbound_messages set send_before = now() + interval '10 years'`)).toBe('42501');
    await age('30 days');
    await work();
    const { id } = await one<{ id: string }>(`select id from outbound_messages limit 1`);
    expect((await a.c.post(`${a.base}/settings/email/messages/${id}/send`)).body.status).toBe('queued');
    expect(await left(id)).toBe(48 * 60);
    await clear();
  });

  it('counts the limits again as messages are sent: ten to one address in an hour, however they piled up', async () => {
    const to = { address: 'one@client.co.ke' };
    for (let i = 0; i < 10; i++) await queue(a, null, { to });
    await age('2 hours');
    for (let i = 0; i < 10; i++) expect((await queue(a, null, { to: { address: 'One@client.co.ke' } })).status).toBe('queued');
    const other = await queue(a, null);
    await work();
    const to1 = () => mail.sent.filter((m) => m.message.to.address.toLowerCase() === to.address).length;
    expect(to1()).toBe(10);
    expect((await row(other.id)).status).toBe('sent');
    await work();
    expect(to1()).toBe(10);
    await kit.pg.query(`update outbound_messages set tried_at = tried_at - interval '61 minutes'`);
    await work();
    expect(to1()).toBe(20);
    await clear();
  });

  it('and 500 for a company in 24 hours; a message being tried again is not one more', async () => {
    await kit.pg.query(`insert into outbound_messages (company_id, kind, to_address, subject, body_text, status, queued_at, tried_at, sent_at) select $1, 'statement', 'c' || g || '@client.co.ke', 's', 'b', 'sent', now() - interval '25 hours', now(), now() from generate_series(1, 499) g`, [a.companyId]);
    const [x, y] = [await queue(a, null), await queue(a, null)];
    mail.answer = () => { throw new MailError('message', 'SMTP_451'); };
    await work();
    expect(mail.asked).toBe(1);
    mail.answer = () => undefined;
    kit.clock.ms += MIN;
    await work();
    expect([(await row(x.id)).status, (await row(y.id)).status].sort()).toEqual(['queued', 'sent']);
    await clear();
  });
});

describe('notices', () => {
  const tell = (co: Co, by: string | null, userId: string, n: Partial<Parameters<typeof notify>[1]> = {}) =>
    kit.deps.db.run('axyon_app', { companyId: co.companyId, ...(by ? { userId: by } : {}) }, (sql) => notify(sql, { userId, kind: 'mail_failed', ...n }));

  it('are read by the member they are for and by nobody else', async () => {
    await tell(a, null, viewer.id, { params: { count: 3, document: 'INV-2026-0001' } });
    const id = (await one<{ id: string }>(`select id from notices`)).id;
    expect((await viewer.c.get(`${a.base}/home`)).body.forYou).toMatchObject([{ id, params: { count: 3, document: 'INV-2026-0001' } }]);
    expect((await a.c.get(`${a.base}/home`)).body.forYou).toEqual([]);
    for (const [co, user] of [[a, a.userId], [a, billing.id], [a, null], [b, b.userId], [b, viewer.id]] as const) {
      expect((await asApp(kit, co.companyId, user, (q) => q(`select id from notices`))).rows).toEqual([]);
      expect((await asApp(kit, co.companyId, user, (q) => q(`update notices set read_at = now() returning id`))).rows).toEqual([]);
    }
    expect((await a.c.post(`${a.base}/notices/${id}/read`)).status).toBe(404);
    expect((await viewer.c.post(`${a.base}/notices/${id}/read`)).body).toEqual({ ok: true });
    expect((await viewer.c.get(`${a.base}/home`)).body.forYou).toEqual([]);
    // Read once is read: nothing else about it changes, and it is never removed.
    const was = await one<{ read_at: Date }>(`select read_at from notices`);
    await asApp(kit, a.companyId, viewer.id, (q) => q(`update notices set read_at = null`));
    expect((await one<{ read_at: Date }>(`select read_at from notices`)).read_at).toEqual(was.read_at);
    for (const sql of [`update notices set params = '{}'`, `update notices set user_id = '${a.userId}'`, `delete from notices`, `truncate notices`]) expect(await refused(a, viewer.id, sql), sql).toBe('42501');
    await clear();
  });

  it('go to active members only, hold ids and numbers only, and Axyon’s own can’t be made up by a person', async () => {
    const code = async (run: () => Promise<unknown>) => (await refusal(run))?.code;
    expect(await code(() => tell(a, null, b.userId))).toBe('42501');
    expect(await code(() => tell(a, viewer.id, a.userId))).toBe('42501');
    for (const params of [{ note: 'Call me' }, { name: 'Wanjiru' }, { x: 'a b 1' }]) expect(await code(() => tell(a, null, viewer.id, { params })), JSON.stringify(params)).toBe('23514');
    expect(await refused(a, null, `insert into notices (company_id, user_id, kind) values ($1, $2, 'gossip')`, [a.companyId, viewer.id])).toBe('23503');
    expect(await refused(a, null, `insert into notices (company_id, user_id, kind, params) values ($1, $2, 'mail_failed', '{"a": {"b": 1}}')`, [a.companyId, viewer.id])).toBe('23514');
    // Once a later part adds a kind people raise, it carries who raised it.
    await kit.pg.query(`insert into notice_kinds (kind, from_people) values ('for_test', true)`);
    await asApp(kit, a.companyId, viewer.id, (q) => q(`insert into notices (company_id, user_id, kind) values ($1, $2, 'for_test')`, [a.companyId, a.userId]));
    expect(await all(`select user_id, created_by from notices`)).toEqual([{ user_id: a.userId, created_by: viewer.id }]);
    await clear();
    await kit.pg.query(`delete from notice_kinds where kind = 'for_test'`);
  });

  it('show the ten newest on Home', async () => {
    for (let i = 1; i <= 12; i++) await kit.pg.query(`insert into notices (company_id, user_id, kind, params, created_at) values ($1, $2, 'mail_failed', $3, now() - make_interval(mins => $4))`, [a.companyId, a.userId, { n: i }, 12 - i]);
    expect((await a.c.get(`${a.base}/home`)).body.forYou.map((n: { params: { n: number } }) => n.params.n)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    await clear();
  });
});

describe('the lists and the checks they rest on', () => {
  it('keeps the kinds in the code and in the database the same', async () => {
    expect((await all<{ kind: string }>(`select kind from message_kinds order by kind`)).map((r) => r.kind)).toEqual([...messageKinds].sort());
    expect((await all<{ kind: string }>(`select kind from notice_kinds order by kind`)).map((r) => r.kind)).toEqual([...NOTICE_KINDS].sort());
  });

  it('builds plain text in which nobody’s words can stand in for the token', () => {
    const m = buildMessage('ticket_reply', 'Duka\r\nLtd', `https://x.co.ke/t/${SECRET_MARK}`, { number: 'T-9', title: `😀`.repeat(90) + 'x'.repeat(10), author: 'Ann', reply: `See ${SECRET_MARK}\r\n<script>alert(1)</script>\r\n.` });
    expect(m.body.split(SECRET_MARK)).toHaveLength(2);
    expect(m.body).toContain('<script>alert(1)</script>\n.');
    expect(m.subject.length).toBeLessThanOrEqual(200);
    expect(m.subject).toMatch(/^Reply from Duka Ltd \(T-9\): 😀/u);
    expect(m.subject.isWellFormed()).toBe(true);
  });

  it('knows a public host and a public address from every other kind', () => {
    for (const h of ['mail.radd.co.ke', 'smtp.example-mail.com', 'mail.xn--80ak6aa92e.com']) expect(isMailHost(h), h).toBe(true);
    for (const h of ['mail', '127.0.0.1', '1.2.3', 'a.b.internal', 'x.localhost', 'printer.lan', '-a.co.ke', 'a..co.ke', 'mail.radd.co.ke.', 'MAIL.radd.co.ke']) expect(isMailHost(h), h).toBe(false);
    for (const ip of ['8.8.8.8', '41.90.64.1', '2606:4700:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '192.0.0.192', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:10.0.0.1',
      '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '2002:a00:1::', '2001:0:a00:1::', '2001:db8::1', 'nonsense', '']) expect(isPublicAddress(ip), ip).toBe(false);
  });

  it('answers with ids alone to "what is due", and nothing for a company it isn’t set to', async () => {
    const q = await queue(a, null);
    expect(await asWorker(b.companyId, `select mail_claim(now(), $1, '{}') as m`, [q.id])).toEqual([{ m: null }]);
    expect((await refusal(() => kit.deps.db.run('axyon_worker', {}, (sql) => sql.query(`select mail_claim(now(), null, '{}')`))))?.code).toBe('42501');
    expect((await sendMailQueue(kit.deps, b.companyId)).sent).toBe(0);
    await clear();
  });
});
