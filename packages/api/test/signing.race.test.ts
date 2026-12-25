import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgCode, type Sql } from '../src/db.js';
import { makeDocument, previewDocument } from '../src/services/doc-merge.js';
import { createTemplate } from '../src/services/doc-templates.js';
import { signUp } from '../src/services/onboarding.js';
import { loadActor, type Actor } from '../src/services/permissions.js';
import { clientAddress } from '../src/security/client-address.js';
import { makeRaceDb, RACE_PG_URL, type RaceDb } from './race-kit.js';

// Several people at one document at the same moment, on real PostgreSQL: out once, called off once, one decision
// each, and never a file taken away from under people who are signing it.

describe.skipIf(!RACE_PG_URL)('a document out for signature, several people at once', () => {
  let db: RaceDb;
  let companyId: string;
  let userId: string;
  let file: string;
  const act = <T>(fn: (sql: Sql, a: Actor) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, async (sql) => fn(sql, await loadActor(sql, companyId, userId)));
  const app = <T>(fn: (sql: Sql) => Promise<T>) => db.deps.db.run('axyon_app', { companyId, userId }, fn);
  const settle = async (all: Promise<unknown>[]) => (await Promise.allSettled(all)).map((r) => (r.status === 'fulfilled' ? 'ok' : pgCode(r.reason) ?? String(r.reason)));
  /** The first document over again, copied in the database. */
  const copy = async () => {
    const id = randomUUID();
    const c = await db.pool.connect();
    try {
      await c.query('begin; set local session_replication_role = replica');
      const clone = (table: string, where: string, change: string) => c.query(`insert into ${table} select (jsonb_populate_record(t, to_jsonb(t) || ${change})).* from ${table} t where ${where} = $1`, [file]);
      await clone('attachments', 'id', `jsonb_build_object('id', '${id}', 'version_of', '${id}', 'added_at', now())`);
      await c.query(`insert into attachment_blobs (attachment_id, company_id, bytes) select $2, company_id, bytes from attachment_blobs where attachment_id = $1`, [file, id]);
      await clone('generated_documents', 'attachment_id', `jsonb_build_object('id', gen_random_uuid(), 'attachment_id', '${id}')`);
      await c.query('commit');
    } finally { c.release(); }
    return id;
  };
  const send = (f: string, id = randomUUID(), signers = 1) => app(async (sql) => {
    await sql.query(`insert into sign_envelopes (id, company_id, title, attachment_id, turns, limits_version, expires_days) values ($1, $2, 'One', $3, 'any', 1, 30)`, [id, companyId, f]);
    for (let n = 1; n <= signers; n++) await sql.query(`insert into sign_signers (id, company_id, envelope_id, position, who, name, for_name, address) values ($1, $2, $3, $4, 'other', 'N', 'N', $5)`, [randomUUID(), companyId, id, n, `n${n}@x.example`]);
    return id;
  });
  const status = async (id: string) => (await db.pool.query<{ status: string }>(`select status from sign_envelopes where id = $1`, [id])).rows[0]?.status;
  const callOff = (id: string) => app((sql) => sql.query(`select sign_void($1, 'Because')`, [id]));
  /** With a link and a pass of its own, spent on it, as the signing page does. */
  const decide = async (signer: string, how: string) => {
    const c = await db.pool.connect();
    try {
      await c.query('begin');
      const pass = randomBytes(32);
      await c.query(`with l as (insert into sign_links (company_id, envelope_id, signer_id, kind, token_hash, mail_version, mail_host, mail_from, mail_set_at) select company_id, envelope_id, id, 'request', $2, 1, 'm.example', 'a@b.example', now() from sign_signers where id = $1 returning *),
        c as (insert into sign_codes (company_id, signer_id, link_id, code_mac, used_at) select company_id, signer_id, id, $2, now() from l returning *) select 1 from l, c`, [signer, randomBytes(32)]);
      await c.query(`insert into sign_passes (pass_hash, company_id, link_id, signer_id, code_id, shown_at, spent_at) select $2, company_id, link_id, signer_id, id, now(), now() from sign_codes where signer_id = $1 and asked_at >= now() order by asked_at desc limit 1`, [signer, pass]);
      await c.query(`update sign_signers set ${how} where id = $1`, [signer]);
      await c.query('commit');
    } catch (err) { await c.query('rollback'); throw err; } finally { c.release(); }
  };
  const SIGN = `status = 'signed', signature_kind = 'typed', signature_text = 'N', authorised = true, consent_version = 1, seen_sha256 = (select document_sha256 from sign_envelopes e where e.id = envelope_id)`;
  const signersOf = async (id: string) => (await db.pool.query<{ id: string }>(`select id from sign_signers where envelope_id = $1 order by position`, [id])).rows.map((r) => r.id);

  beforeAll(async () => {
    db = await makeRaceDb();
    ({ companyId, userId } = await signUp(db.deps, { companyName: 'Race Ltd', plan: 'business', ownerName: 'Ian Owner', email: 'race@x.example', password: 'Nairobi rains in November' }, clientAddress('203.0.113.9')));
    await db.pool.query(`insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ($1, 'smtp', 'mail.example.co.ke', 465, 'x', 'v1.a.b.c', 'R', 'a@race.co.ke')`, [companyId]);
    const t = await act((sql, a) => createTemplate(sql, db.deps, a, { kind: 'letter', name: 'One', blocks: [{ type: 'paragraph', text: 'Hello' }] }));
    const look = await previewDocument(db.deps, act, { templateId: t.id });
    file = (await makeDocument(db.deps, act, { templateId: t.id, fingerprint: look.fingerprint, on: { type: 'library', id: null } })).file.id;
  }, 90_000);
  afterAll(async () => { await db?.close(); });

  it('goes out once, however many send it', async () => {
    for (let n = 0; n < 5; n++) {
      const f = await copy();
      const said = await settle(Array.from({ length: 5 }, () => send(f)));
      expect(said.filter((x) => x === 'ok')).toHaveLength(1);
      expect(said.filter((x) => x !== 'ok').every((x) => x === '23505')).toBe(true);
    }
  });

  it('is called off once, and never signed after', async () => {
    const id = await send(await copy());
    const said = await settle(Array.from({ length: 5 }, () => callOff(id)));
    expect(said.sort()).toEqual(['P0001', 'P0001', 'P0001', 'P0001', 'ok']);
    for (let n = 0; n < 8; n++) {
      const e = await send(await copy());
      const [s] = await signersOf(e);
      const [a, b] = await settle([callOff(e), decide(s!, SIGN)]);
      // Both may be kept only in the one order that makes sense: signed first, then called off before anyone finished it.
      expect([a, b].filter((x) => x === 'ok').length).toBeGreaterThan(0);
      expect(await status(e)).toBe(a === 'ok' ? 'voided' : 'sent');
      if (b === 'ok') expect((await db.pool.query(`select 1 from sign_signers s join sign_envelopes e on e.id = s.envelope_id where s.id = $1 and (e.ended_at is null or s.decided_at <= e.ended_at)`, [s])).rows).toHaveLength(1);
    }
  });

  it('takes one decision from each person', async () => {
    for (let n = 0; n < 6; n++) {
      const e = await send(await copy(), undefined, 2);
      const [s, t] = await signersOf(e);
      const said = await settle([decide(s!, SIGN), decide(s!, `status = 'declined', decline_reason = 'No thanks'`), decide(s!, SIGN), decide(t!, SIGN)]);
      expect(said.slice(0, 3).filter((x) => x === 'ok')).toHaveLength(1);
      expect(said[3]).toBe('ok');
    }
  });

  it('is never taken back while it goes out: one or the other', async () => {
    let out = 0;
    for (let n = 0; n < 12; n++) {
      const f = await copy();
      const [a, b] = await settle([send(f), new Promise((r) => setTimeout(r, n)).then(() => app((sql) => sql.query(`select take_back_file($1)`, [f])))]);
      expect([a, b].filter((x) => x === 'ok'), `${a} ${b}`).toHaveLength(1);
      const { rows: [left] } = await db.pool.query<{ gone: boolean; out: boolean }>(`select a.erased as gone, exists (select 1 from sign_envelopes e where e.attachment_id = a.id) as out from attachments a where a.id = $1`, [f]);
      expect(left!.gone).toBe(!left!.out);
      if (left!.out) out++;
    }
    expect(out).toBeGreaterThan(0);
  });

  it('counts two at once toward the day’s limit', async () => {
    const files = await Promise.all(Array.from({ length: 4 }, copy));
    const { rows: [n] } = await db.pool.query<{ n: number }>(`select count(*)::int as n from sign_envelopes where company_id = $1`, [companyId]);
    const c = await db.pool.connect();
    try {
      await c.query('begin; set local session_replication_role = replica');
      await c.query(`insert into sign_envelopes (id, company_id, title, attachment_id, document_sha256, document_bytes, generated_id, turns, limits_version, expires_days, expires_at, sent_by, status, ended_at)
        select gen_random_uuid(), company_id, 'Filler', attachment_id, document_sha256, document_bytes, generated_id, turns, 1, 1, now(), sent_by, 'expired', now() from (select * from sign_envelopes limit 1) e, generate_series(1, $1::int)`, [48 - n!.n]);
      await c.query('commit');
    } finally { c.release(); }
    expect((await settle(files.map((f) => send(f)))).sort()).toEqual(['23514', '23514', 'ok', 'ok']);
  });
});
