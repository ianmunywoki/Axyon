import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { MailMessage } from '../src/mail/sender.js';
import { mailOutJob, queueMessage, sendMailQueue } from '../src/services/messages.js';
import { runJobBody } from '../src/worker.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Email out with several senders at the same moment, on real connections (part W2-01). Runs only
// against a real PostgreSQL (race-kit.ts); skipped on the embedded database.

describe.skipIf(!RACE_PG_URL)('email out, on PostgreSQL', () => {
  let db: RaceDb;
  const sent: MailMessage[] = [];
  let companyId: string;
  let owner: string;

  beforeAll(async () => {
    db = await makeRaceDb();
    db.deps.now = () => new Date();
    db.deps.mail = { send: async (_server, m) => { await new Promise((r) => setTimeout(r, 30)); sent.push(m); } };
    const app = buildApp(db.deps);
    const signup = await app.inject({ method: 'POST', url: '/v1/signup', payload: { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'ian@race.co.ke', password: 'Nairobi rains in November' } });
    ({ companyId, userId: owner } = signup.json());
    await app.close();
    // Statements aren't sent yet (0067a): here they stand for any email.
    await db.pool.query(`update message_kinds set checked_by = 'outbound_messages_guard' where kind = 'statement'`);
    await db.pool.query(`insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ($1, 'smtp', 'mail.race.co.ke', 465, 'u', $2, 'Race', 'a@race.co.ke')`,
      [companyId, db.deps.box.seal('made-up', `mail:${companyId}:password`)]);
  }, 120_000);
  afterAll(async () => { await db?.close(); });

  const queue = (address: string) => db.deps.db.run('axyon_app', { companyId }, (sql) =>
    queueMessage(sql, db.deps, { kind: 'statement', to: { address }, params: { period: 'x' } }));

  it('sends each message once with several workers going at the same moment', async () => {
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push((await queue(`c${i}@client.co.ke`)).id);
    await Promise.all([runJobBody(db.deps, mailOutJob), runJobBody(db.deps, mailOutJob), sendMailQueue(db.deps, companyId), sendMailQueue(db.deps, companyId)]);
    expect(sent.map((m) => m.messageId.slice(1, 37)).sort()).toEqual([...ids].sort());
    const { rows } = await db.pool.query(`select count(*)::int as n from outbound_messages where status = 'sent' and attempts = 1`);
    expect(rows[0].n).toBe(12);
  });

  // Review of pull request 55, L4: in repeatable read all thirty were let in.
  it('counts the limits whatever the transactions: thirty from three sessions at once let in ten, and an old picture of the data lets in none', async () => {
    const session = async (isolation: string, address: string) => {
      const cl = await db.pool.connect();
      const got: string[] = [];
      try {
        for (let i = 0; i < 10; i++) {
          await cl.query(`begin isolation level ${isolation}`);
          await cl.query(`set local role axyon_app`);
          await cl.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, owner]);
          await cl.query(`select count(*) from outbound_messages`);
          try {
            got.push((await cl.query(`insert into outbound_messages (company_id, kind, to_address, subject, body_text, status) values ($1, 'statement', $2, 'Hi', 'Hi', 'queued') returning status`, [companyId, address])).rows[0].status);
            await cl.query('commit');
          } catch (err) {
            got.push((err as { code: string }).code);
            await cl.query('rollback');
          }
        }
      } finally {
        cl.release();
      }
      return got;
    };
    const three = async (isolation: string, address: string) => (await Promise.all([1, 2, 3].map(() => session(isolation, address)))).flat();
    const rc = await three('read committed', 'rc@client.co.ke');
    expect([rc.filter((s) => s === 'queued').length, rc.filter((s) => s === 'held').length]).toEqual([10, 20]);
    for (const level of ['repeatable read', 'serializable']) expect(new Set(await three(level, 'rr@client.co.ke'))).toEqual(new Set(['0A000']));
  });

  // Review of pull request 55, L7: a row lock held by the company's own SQL kept the run waiting without end.
  it('doesn’t wait on a locked row: the run ends, the others go, and the message isn’t sent again once it is free', async () => {
    const held = await queue('locked@client.co.ke');
    const other = await queue('free@client.co.ke');
    const copies = () => sent.filter((m) => m.to.address === 'locked@client.co.ke').length;
    const cl = await db.pool.connect();
    const plainSend = db.deps.mail.send;
    try {
      // The lock is taken while the message is with the mail server.
      db.deps.mail.send = async (server, m) => {
        if (m.to.address === 'locked@client.co.ke') {
          await cl.query('begin');
          await cl.query('set local role axyon_app');
          await cl.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`, [companyId, owner]);
          await cl.query(`select id from outbound_messages where id = $1 for update`, [held.id]);
        }
        await plainSend(server, m);
      };
      const at = Date.now();
      const r = await sendMailQueue(db.deps, companyId);
      expect(Date.now() - at).toBeLessThan(15_000);
      expect(r.results).toContainEqual({ id: held.id, ok: false, code: 'NOT_RECORDED' });
      expect(r.results).toContainEqual({ id: other.id, ok: true });
      await cl.query('rollback');
    } finally {
      cl.release();
      db.deps.mail.send = plainSend;
    }
    expect(copies()).toBe(1);
    await db.pool.query(`update outbound_messages set claimed_until = now() - interval '1 second' where id = $1`, [held.id]);
    expect(await sendMailQueue(db.deps, companyId)).toMatchObject({ sent: 1 });
    expect(copies()).toBe(1);
    expect((await db.pool.query(`select status from outbound_messages where id = $1`, [held.id])).rows[0].status).toBe('sent');
  }, 60_000);

  it('gives the last place under a limit to one of many asking at once', async () => {
    const all = await Promise.all(Array.from({ length: 15 }, () => queue('same@client.co.ke')));
    expect(all.filter((m) => m.status === 'queued')).toHaveLength(10);
    expect(all.filter((m) => m.heldReason === 'address_limit')).toHaveLength(5);
    const { rows } = await db.pool.query(`select kind from notices where user_id = $1`, [owner]);
    expect(rows).toEqual([{ kind: 'mail_over_limit' }]);
  });
});
