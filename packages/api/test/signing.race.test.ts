import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
      // The document first, as every function of ours holds it.
      await c.query(`select 1 from sign_envelopes where id = (select envelope_id from sign_signers where id = $1) for update`, [signer]);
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
  // Fifty a person in a day: each test starts a new one.
  beforeEach(async () => {
    const c = await db.pool.connect();
    try { await c.query(`begin; set local session_replication_role = replica; update sign_envelopes set sent_at = sent_at - interval '2 days'; commit`); } finally { c.release(); }
  });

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

  // What is behind a link (part 2). A signer with a link, a code and a pass, each a hash made up here.
  type Pass = { link: Buffer; mac: Buffer; pass: Buffer };
  const ready = async (signer: string, how: 'code' | 'pass'): Promise<Pass> => {
    const p = { link: randomBytes(32), mac: randomBytes(32), pass: randomBytes(32) };
    await db.pool.query(`with l as (insert into sign_links (company_id, envelope_id, signer_id, kind, token_hash, mail_version, mail_host, mail_from, mail_set_at) select company_id, envelope_id, id, 'request', $2, 1, 'm.example', 'a@b.example', now() from sign_signers where id = $1 returning *)
      insert into sign_codes (company_id, signer_id, link_id, code_mac) select company_id, signer_id, id, $3 from l`, [signer, p.link, p.mac]);
    if (how === 'pass') {
      expect(await check(p)).toBe('right');
      await pub(`select public_sign_file($1::bytea, $2::bytea, null, null) is not null as r`, [p.link, p.pass]);
    }
    return p;
  };
  const pub = async (text: string, params: unknown[]) => db.deps.db.run('axyon_public', {}, async (sql) => (await sql.query<{ r: unknown }>(text, params)).rows[0]!.r);
  const check = (p: Pass, mac = p.mac) => pub(`select public_sign_check($1::bytea, $2::bytea, $3::bytea, null, null, null) as r`, [p.link, mac, p.pass]);
  const signs = async (p: Pass, e: string) => {
    const { rows: [d] } = await db.pool.query<{ h: string }>(`select encode(document_sha256, 'hex') as h from sign_envelopes where id = $1`, [e]);
    return pub(`select public_sign($1::bytea, $2::bytea, $3::jsonb, null, null, null) ->> 'result' as r`, [p.link, p.pass, JSON.stringify({ kind: 'typed', text: 'N', authorised: true, consentVersion: 1, sha256: d!.h })]);
  };
  const asked = async (id: string) => (await db.pool.query<{ status: string; stopped: string | null }>(`select status, stopped from sign_signers where envelope_id = $1 order by position`, [id])).rows;

  it('gives one pass for a code, however many hold it, and counts every wrong try', async () => {
    for (let n = 0; n < 4; n++) {
      const [s] = await signersOf(await send(await copy()));
      const p = await ready(s!, 'code');
      const said = await Promise.all(Array.from({ length: 5 }, () => check({ ...p, pass: randomBytes(32) })));
      expect(said.sort()).toEqual(['none', 'none', 'none', 'none', 'right']);
      const [t] = await signersOf(await send(await copy()));
      const q = await ready(t!, 'code');
      const wrong = await Promise.all(Array.from({ length: 9 }, () => check(q, randomBytes(32))));
      expect(wrong.sort()).toEqual([...Array(5).fill('none'), ...Array(4).fill('wrong')]);
      expect((await db.pool.query(`select tries from sign_codes where signer_id = $1`, [t])).rows).toEqual([{ tries: 5 }]);
    }
  });

  it('is finished once when its last two sign together, with both in the record', async () => {
    for (let n = 0; n < 6; n++) {
      const e = await send(await copy(), undefined, 2);
      const ps = await Promise.all((await signersOf(e)).map((s) => ready(s, 'pass')));
      // Each presses twice.
      const said = await Promise.all([...ps, ...ps].map((p) => signs(p, e)));
      expect(said.filter((x) => x === 'signed')).toHaveLength(2);
      const { rows: [row] } = await db.pool.query<{ status: string; n: number; events: number }>(`select status, jsonb_array_length(certificate::jsonb -> 'signers') as n, (select count(*)::int from sign_events v where v.envelope_id = e.id and v.kind = 'all_signed') as events from sign_envelopes e where id = $1`, [e]);
      expect(row).toEqual({ status: 'signed', n: 2, events: 1 });
      expect((await db.pool.query<{ ok: boolean }>(`select bool_and(x ->> 'signedAt' is not null) as ok from sign_envelopes e, jsonb_array_elements(e.certificate::jsonb -> 'signers') x where e.id = $1`, [e])).rows).toEqual([{ ok: true }]);
    }
  });

  it('signed or called off, and never both; nor signed after its signer was stopped', async () => {
    const ends = new Set<string>();
    for (let n = 0; n < 10; n++) {
      const e = await send(await copy());
      const [s] = await signersOf(e);
      const p = await ready(s!, 'pass');
      const [signed, off] = await Promise.allSettled([signs(p, e), new Promise((r) => setTimeout(r, n)).then(() => callOff(e))]);
      const was = await status(e);
      ends.add(was!);
      expect([signed.status === 'fulfilled' && signed.value === 'signed', off.status === 'fulfilled']).toEqual([was === 'signed', was === 'voided']);
      expect((await asked(e))[0]!.status).toBe(was === 'signed' ? 'signed' : 'waiting');
    }
    expect([...ends].every((x) => x === 'signed' || x === 'voided')).toBe(true);
    for (let n = 0; n < 10; n++) {
      const client = randomUUID(), contact = randomUUID(), e = randomUUID();
      await db.pool.query(`insert into clients (id, company_id, name, code, joined_year, seq, kra_pin, created_by) values ($1, $2, $3, $4, 2026, $5, 'P0510009' || lpad($5::text, 2, '0') || 'A', $6)`, [client, companyId, `C ${client}`, `CL-26-00${10 + n}`, 10 + n, userId]);
      await db.pool.query(`insert into client_contacts (id, company_id, client_id, name, email, created_by) values ($1, $2, $3, 'K', $4, $5)`, [contact, companyId, client, `k${n}@x.example`, userId]);
      const f = await copy();
      await app(async (sql) => {
        await sql.query(`insert into sign_envelopes (id, company_id, title, attachment_id, turns, limits_version, expires_days) values ($1, $2, 'One', $3, 'any', 1, 30)`, [e, companyId, f]);
        await sql.query(`insert into sign_signers (id, company_id, envelope_id, position, who, contact_id) values ($1, $2, $3, 1, 'contact', $4)`, [randomUUID(), companyId, e, contact]);
      });
      const p = await ready((await signersOf(e))[0]!, 'pass');
      const [signed, moved] = await Promise.allSettled([signs(p, e), new Promise((r) => setTimeout(r, n)).then(() => app((sql) => sql.query(`update client_contacts set email = 'new@x.example' where id = $1`, [contact])))]);
      expect(moved.status).toBe('fulfilled');
      const [one] = await asked(e);
      expect([one!.status, one!.stopped]).toEqual(signed.status === 'fulfilled' && signed.value === 'signed' ? ['signed', null] : ['waiting', 'address_changed']);
    }
  });

  it('gets one link however many workers are at it, and none that a change of mail server missed', async () => {
    const worker = (text: string, params: unknown[] = []) => db.deps.db.run('axyon_worker', { companyId }, async (sql) => (await sql.query<{ n: number }>(text, params)).rows.length);
    const over = async () => { for (const { id } of (await db.pool.query<{ id: string }>(`select id from sign_envelopes where status = 'sent'`)).rows) await callOff(id); };
    await over();
    for (let n = 0; n < 6; n++) {
      const e = await send(await copy());
      const looks = await Promise.all(Array.from({ length: 3 }, () => worker(`select envelope_id from sign_check_take()`)));
      expect(looks.reduce((a, b) => a + b)).toBe(1);
      await db.deps.db.run('axyon_worker', { companyId }, (sql) => sql.query(`select sign_check_done($1::uuid, true)`, [e]));
      const change = n % 2 ? [new Promise((r) => setTimeout(r, n)).then(() => db.pool.query(`update mail_settings set host = $2 where company_id = $1`, [companyId, `mail${n}.example.co.ke`]))] : [];
      const [links] = await Promise.all([Promise.all(Array.from({ length: 3 }, () => worker(`select signer_id from sign_link_take($1::bytea)`, [randomBytes(32)]))), ...change]);
      expect(links.reduce((a, b) => a + b)).toBeLessThanOrEqual(1);
      const { rows } = await db.pool.query<{ ended: boolean; same: boolean }>(`select l.ended_at is not null as ended, l.mail_host = m.host as same from sign_links l join mail_settings m on m.company_id = l.company_id where l.envelope_id = $1`, [e]);
      expect(rows).toHaveLength(1);
      // Made for the old one: ended. Made for the new one: live.
      expect(rows[0]!.ended).toBe(!rows[0]!.same);
      await over();
    }
  });

  it('counts two at once toward the day’s limit', async () => {
    const files = await Promise.all(Array.from({ length: 4 }, copy));
    const { rows: [n] } = await db.pool.query<{ n: number }>(`select count(*)::int as n from sign_envelopes where company_id = $1 and sent_at > now() - interval '24 hours'`, [companyId]);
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
