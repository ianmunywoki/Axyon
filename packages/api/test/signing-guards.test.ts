import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asApp, refusal } from './gate2-kit.js';
import { out, rawSend, signingKit, type SigningKit } from './signing-kit.js';

// Documents out for signature, by plain SQL: as the app's own role, as the public one, and as the role that owns the
// tables, which the signing pages of part 2 will run as. What the plan calls "for every writer" is tried as that one.
let k: SigningKit;
beforeAll(async () => { k = await signingKit(); }, 180_000);
afterAll(async () => { await k?.kit.close(); });

const TABLES = ['sign_envelopes', 'sign_signers', 'sign_events', 'sign_texts'];
const state = async (id: string) => (await k.kit.pg.query<{ status: string }>(`select status from sign_envelopes where id = $1`, [id])).rows[0]!.status;
const SHA = `(select document_sha256 from sign_envelopes e where e.id = envelope_id)`;
const SIGN = `status = 'signed', decided_at = now(), signature_kind = 'typed', signature_text = 'Amina', authorised = true, consent_version = 1, seen_sha256 = ${SHA}`;

describe('sending, as the app’s role', () => {
  it('takes the sender, the time, the fingerprint, names and addresses from nobody', async () => {
    const file = await k.copy();
    expect(await rawSend(k, k.who.Clerk!.id, file, { signers: [{ who: 'contact', contact_id: k.amina, name: 'Mallory', for_name: 'Evil', address: 'm@evil.example' }, { who: 'member', user_id: k.A.userId, name: 'X', address: 'x@evil.example' }] })).toBeNull();
    const { rows: [e] } = await k.kit.pg.query<Record<string, unknown>>(`select id, status, sent_by, client_id, document_sha256 = (select sha256(b.bytes) from attachment_blobs b where b.attachment_id = e.attachment_id) as same from sign_envelopes e where attachment_id = $1`, [file]);
    expect(e).toMatchObject({ status: 'sent', sent_by: k.who.Clerk!.id, client_id: k.client, same: true });
    const { rows } = await k.kit.pg.query(`select name, for_name, address, address_set_by from sign_signers where envelope_id = $1 order by position`, [e!.id]);
    expect(rows).toEqual([{ name: 'Amina Wanjirũ', for_name: 'Kilima Ltd', address: 'amina@kilima.example', address_set_by: k.A.userId }, { name: 'Ian Owner', for_name: 'Duka Works Limited', address: 'ian@duka.example', address_set_by: null }]);
    for (const [column, value] of [['status', 'sent'], ['sent_by', k.A.userId], ['document_sha256', new Uint8Array(32)], ['expires_at', '2030-01-01'], ['generated_id', k.A.userId], ['certificate', 'x'], ['cleared_at', '2026-01-01']]) {
      expect((await rawSend(k, k.A.userId, await k.copy(), { envelope: { [column!]: value } }))?.code, column).toBe('42501');
    }
    for (const [column, value] of [['status', 'signed'], ['address_set_by', k.A.userId], ['stopped', 'archived'], ['signature_text', 'x']]) {
      expect((await rawSend(k, k.A.userId, await k.copy(), { signers: [{ who: 'contact', contact_id: k.amina, [column!]: value }] }))?.code, column).toBe('42501');
    }
  });

  it('refuses whoever may not, and whatever isn’t whole', async () => {
    const file = await k.copy();
    for (const name of ['Viewer', 'Signer', 'Nothing']) expect((await rawSend(k, k.who[name]!.id, file))?.code, name).toBe('42501');
    // A contact, without the right to see clients (and a client's file, which they can't see either).
    expect((await rawSend(k, k.who['No clients']!.id, file))?.code).toBe('42501');
    const cases: [Parameters<typeof rawSend>[3], RegExp][] = [
      [{ signers: [] }, /one to ten people/], [{ signers: [{ who: 'member', user_id: k.A.userId }] }, /at least one of them from outside/],
      [{ signers: [{ who: 'contact', contact_id: k.amina, position: 2 }] }, /in order/],
      [{ signers: [{ who: 'contact', contact_id: k.stranger }] }, /another client/], [{ signers: [{ who: 'contact', contact_id: k.A.userId }] }, /no such contact/],
      [{ signers: [{ who: 'member', user_id: k.who.Clerk!.id }, { who: 'contact', contact_id: k.amina }] }, /may sign for the company/],
      [{ signers: [{ who: 'other', name: 'C', for_name: 'C', address: 'Clerk+me@duka.example' }] }, /someone in your company/],
      [{ signers: [{ who: 'contact', contact_id: k.amina }, { who: 'other', name: 'C', for_name: 'C', address: 'amina+b@kilima.example' }] }, /one_mailbox/],
      [{ signers: [{ who: 'other', name: 'C', for_name: 'C', address: 'a@b.example,c@d.example' }] }, /check constraint/], [{ signers: [{ who: 'other', address: 'a@b.example' }] }, /check constraint/],
      [{ signers: [{ who: 'contact', user_id: k.A.userId, contact_id: k.amina }] }, /check constraint/],
      [{ envelope: { limits_version: 0 } }, /what not to sign/], [{ envelope: { expires_days: 91 } }, /check constraint/], [{ envelope: { expires_days: 0 } }, /check constraint/],
      [{ envelope: { title: 'a\nb' } }, /check constraint/], [{ envelope: { title: null } }, /check constraint/], [{ envelope: { attachment_id: k.A.userId } }, /no such file/],
    ];
    for (const [change, says] of cases) expect((await rawSend(k, k.A.userId, file, change))?.message, JSON.stringify(change)).toMatch(says);
    expect((await k.kit.pg.query(`select 1 from sign_envelopes where attachment_id = $1`, [file])).rows).toEqual([]);
    expect((await k.kit.pg.query(`select 1 from sign_envelopes where status = 'new'`)).rows).toEqual([]);
  });

  it('refuses an uploaded PDF, a false fingerprint, another company’s file, and email that is off', async () => {
    const bytes = '\\x255044462d312e34';
    const add = (id: string, sha: string) => asApp(k.kit, k.A.companyId, k.A.userId, async (q) => {
      await q(`insert into attachments (id, company_id, in_library, name, kind, mime, size_bytes, sha256, uploaded_by) values ($1, $2, true, 'x.pdf', 'pdf', 'application/pdf', 8, ${sha}, $3)`, [id, k.A.companyId, k.A.userId]);
      return q(`insert into attachment_blobs (attachment_id, company_id, bytes) values ($1, $2, '${bytes}')`, [id, k.A.companyId]);
    });
    const mine = k.kit.deps.newId();
    await add(mine, `sha256('${bytes}')`);
    expect((await rawSend(k, k.A.userId, mine))?.message).toMatch(/made from a template/);
    // Said to be what it isn't, and passed off as Axyon's own work.
    const liar = k.kit.deps.newId();
    await k.kit.pg.exec(`alter table generated_documents disable trigger generated_documents_guard`);
    await add(liar, `sha256('other')`);
    await k.kit.pg.query(`insert into generated_documents (id, company_id, version_id, resolved, resolved_sha256, attachment_id, created_by) select gen_random_uuid(), company_id, version_id, resolved, resolved_sha256, $1, created_by from generated_documents where company_id = $2 limit 1`, [liar, k.A.companyId]);
    await k.kit.pg.exec(`alter table generated_documents enable trigger generated_documents_guard`);
    expect((await rawSend(k, k.A.userId, liar))?.message).toMatch(/isn't what it was/);
    const file = await k.copy();
    expect((await rawSend(k, k.B.userId, file, { companyId: k.B.companyId }))?.message).toMatch(/no such file/);
    expect((await rawSend(k, k.A.userId, file, { envelope: { company_id: k.B.companyId } }))?.code).toBe('42501');
    await k.mailOn(k.A.companyId, false);
    expect((await rawSend(k, k.A.userId, file))?.message).toMatch(/Turn on email/);
    await k.mailOn(k.A.companyId);
    await k.kit.pg.query(`update users set is_agent = true where id = $1`, [k.who.Clerk!.id]);
    expect((await rawSend(k, k.who.Clerk!.id, file))?.code).toBe('42501');
    await k.kit.pg.query(`update users set is_agent = false where id = $1`, [k.who.Clerk!.id]);
    expect(await rawSend(k, k.A.userId, file)).toBeNull();
    expect((await rawSend(k, k.A.userId, file))?.message).toMatch(/sign_envelopes_one_open/);
  });

  it('refuses a signer added later, to somebody else’s, or to nothing', async () => {
    const s = await out(k);
    const add = (user: string, envelope: string) => k.sql(user, `insert into sign_signers (id, company_id, envelope_id, position, who, contact_id) values (gen_random_uuid(), $1, $2, 3, 'contact', $3)`, [k.A.companyId, envelope, k.brian]);
    for (const [user, envelope] of [[k.A.userId, s.id], [k.who.Clerk!.id, s.id], [k.A.userId, k.A.userId]]) expect((await add(user!, envelope!))?.message).toMatch(/named as a document is sent/);
  });

  it('holds at 50 a person and 100 a company in a day', async () => {
    const file = await k.copy();
    const fill = (n: number, by: string) => k.kit.pg.query(
      `insert into sign_envelopes (id, company_id, title, attachment_id, document_sha256, document_bytes, generated_id, turns, limits_version, expires_days, expires_at, sent_by, status, ended_at)
       select gen_random_uuid(), company_id, 'Filler', attachment_id, document_sha256, document_bytes, generated_id, turns, 1, 1, now(), $2, 'expired', now() from (select * from sign_envelopes limit 1) e, generate_series(1, $1::int)`, [n, by]);
    await k.kit.pg.exec('begin; set local session_replication_role = replica;');
    try {
      const mine = Number((await k.kit.pg.query<{ n: number }>(`select count(*)::int as n from sign_envelopes where sent_by = $1`, [k.who.Editor!.id])).rows[0]!.n);
      await fill(50 - mine, k.who.Editor!.id);
      await k.kit.pg.exec('commit');
      expect((await rawSend(k, k.who.Editor!.id, file))?.message).toMatch(/as many documents/);
      expect(await rawSend(k, k.who.Clerk!.id, file)).toBeNull();
    } finally {
      await k.kit.pg.exec(`rollback; set session_replication_role = replica; delete from sign_envelopes where title = 'Filler'; set session_replication_role = origin;`);
    }
  });
});

describe('afterwards, nothing changes but as it may', () => {
  it('gives no role of the API an update, a delete or a truncate, nor sight of what it shouldn’t read', async () => {
    const s = await out(k);
    for (const t of TABLES) {
      for (const text of [`update ${t} set company_id = company_id`, `delete from ${t}`, `truncate ${t} cascade`]) {
        const said = await k.sql(k.A.userId, t === 'sign_texts' ? text.replace('company_id = company_id', 'body = body') : text);
        expect(said?.code, text).toBe('42501');
      }
    }
    expect((await k.sql(k.A.userId, `insert into sign_events (company_id, envelope_id, kind) values ($1, $2, 'signed')`, [k.A.companyId, s.id]))?.code).toBe('42501');
    expect((await k.sql(k.A.userId, `insert into sign_texts (kind, version, body) values ('consent', 9, 'x')`))?.code).toBe('42501');
    expect((await k.sql(k.A.userId, `insert into sign_envelopes (id, company_id, title, attachment_id, turns, limits_version, expires_days) values ($1, $2, 'x', $3, 'any', 1, 5) on conflict (id) do update set title = 'y'`, [s.id, k.A.companyId, s.fileId]))?.code).toBe('42501');
    for (const text of ['select evidence from sign_envelopes', 'select certificate from sign_envelopes', 'select ip from sign_signers', 'select signature_strokes from sign_signers', 'select user_agent from sign_events', `select sign_event('${s.id}', null, 'signed', null, null, null, null)`]) {
      expect((await k.sql(k.A.userId, text))?.code, text).toBe('42501');
    }
    for (const role of ['axyon_public', 'axyon_auth', 'axyon_worker', 'axyon_provisioner']) {
      for (const text of ['select 1 from sign_envelopes', 'select 1 from sign_signers', 'select 1 from sign_events', `select sign_void('${s.id}', 'Because')`]) {
        expect((await refusal(() => k.kit.pg.transaction(async (tx) => { await tx.exec(`set local role ${role}`); await tx.query(text); })))?.code, `${role}: ${text}`).toBe('42501');
      }
    }
  });

  it('refuses the owner of the tables every move that isn’t one, and every other change', async () => {
    const s = await out(k);
    const env = (set: string) => k.owns(`update sign_envelopes set ${set} where id = $1`, [s.id]);
    for (const set of [`title = 'Other'`, `document_sha256 = sha256('x')`, `expires_at = now() + interval '1 year'`, `sent_by = '${k.who.Clerk!.id}'`, `status = 'new'`, `status = 'expired'`, `status = 'declined'`,
      `status = 'completed', certificate = 'c', evidence = 'e', certificate_sha256 = sha256('c'), evidence_sha256 = sha256('e')`, `status = 'signed', certificate = 'c', evidence = 'e', certificate_sha256 = sha256('c'), evidence_sha256 = sha256('e')`,
      `status = 'voided', ended_by = '${k.A.userId}', end_reason = 'Because', ended_at = now(), title = 'Other'`, `cleared_at = now(), cleared_why = 'x', title = null`]) expect((await env(set))?.code, set).toBe('42501');
    const [first, second] = s.signers;
    const signer = (id: string, set: string) => k.owns(`update sign_signers set ${set} where id = $1`, [id]);
    for (const set of [`name = 'Mallory'`, `address = 'm@evil.example'`, `position = 5`, `stopped = null`, `cleared = true, name = null, for_name = null, address = null`,
      SIGN.replace(SHA, `sha256('another')`), SIGN.replace('consent_version = 1', 'consent_version = 2'), SIGN.replace('authorised = true', 'authorised = false'), `${SIGN}, name = 'Mallory'`]) expect((await signer(first!.id, set))?.code, set).toBe('42501');
    expect((await signer(second!.id, SIGN))?.message).toMatch(/turn yet/);
    expect((await signer(second!.id, `status = 'declined', decided_at = now(), decline_reason = 'Not me'`))?.message).toMatch(/turn yet/);
    for (const text of [`update sign_events set kind = 'signed'`, `update sign_events set at = now() - interval '1 day'`, `update sign_events set detail = null, ip = null`]) expect((await k.owns(`${text} where envelope_id = $1`, [s.id]))?.code, text).toBe('42501');
    for (const t of TABLES) for (const text of [`delete from ${t}`, `truncate ${t} cascade`]) {
      // Past the policies as well.
      expect((await refusal(() => k.kit.pg.query(text)))?.message, text).toMatch(/is not allowed|never change/);
    }
    expect((await refusal(() => k.kit.pg.query(`update sign_texts set body = 'Other words' where kind = 'consent'`)))?.code).toBe('42501');
    expect(await state(s.id)).toBe('sent');
  });

  it('takes one decision each, in turn, and ends as it must', async () => {
    const s = await out(k);
    const [first, second] = s.signers;
    // Links switched off stop a decision; and once off they stay.
    const stopped = await out(k);
    expect(await k.owns(`update sign_signers set stopped = 'archived' where id = $1`, [stopped.signers[0]!.id])).toBeNull();
    expect((await k.owns(`update sign_signers set ${SIGN} where id = $1`, [stopped.signers[0]!.id]))?.message).toMatch(/links are off/);
    expect((await k.owns(`update sign_signers set stopped = null where id = $1`, [stopped.signers[0]!.id]))?.code).toBe('42501');

    expect(await k.owns(`update sign_signers set ${SIGN} where id = $1`, [first!.id])).toBeNull();
    for (const set of [SIGN, `status = 'declined', decline_reason = 'No, after all'`, `signature_text = 'B'`, `status = 'waiting'`]) expect((await k.owns(`update sign_signers set ${set} where id = $1`, [first!.id]))?.message, set).toMatch(/made once/);
    const texts = `status = 'signed', certificate = 'c', evidence = 'e', certificate_sha256 = sha256('c'), evidence_sha256 = sha256('e')`;
    expect((await k.owns(`update sign_envelopes set ${texts} where id = $1`, [s.id]))?.message).toMatch(/everyone has signed/);
    expect(await k.owns(`update sign_signers set ${SIGN} where id = $1`, [second!.id])).toBeNull();
    for (const set of [`status = 'signed'`, texts.replace(`evidence = 'e'`, `evidence = 'f'`), texts.replace(`certificate = 'c'`, 'certificate = null')]) expect((await k.owns(`update sign_envelopes set ${set} where id = $1`, [s.id]))?.code, set).toBe('23514');
    expect(await k.owns(`update sign_envelopes set ${texts} where id = $1`, [s.id])).toBeNull();
    // Everyone has agreed: it can't be called off, by anyone. (Finished is part 4's.)
    expect((await k.sql(k.A.userId, `select sign_void($1, 'Changed my mind')`, [s.id]))?.code).toBe('P0001');
    for (const set of [`status = 'voided', ended_by = '${k.A.userId}', end_reason = 'Because', ended_at = now()`, `status = 'sent'`, `status = 'completed'`, `certificate = 'd', certificate_sha256 = sha256('d')`]) expect((await k.owns(`update sign_envelopes set ${set} where id = $1`, [s.id]))?.code, set).toBe('42501');

    const no = await out(k);
    expect(await k.owns(`update sign_signers set status = 'declined', decline_reason = 'My name is wrong' where id = $1`, [no.signers[0]!.id])).toBeNull();
    expect(await k.owns(`update sign_envelopes set status = 'declined', ended_at = now() where id = $1`, [no.id])).toBeNull();
    expect((await k.owns(`update sign_signers set ${SIGN} where id = $1`, [no.signers[1]!.id]))?.message).toMatch(/no longer out/);
  });

  it('refuses a signature past its time, by the database’s own clock', async () => {
    const s = await out(k);
    await k.kit.pg.exec(`set session_replication_role = replica`);
    await k.kit.pg.query(`update sign_envelopes set expires_at = now() - interval '1 second' where id = $1`, [s.id]);
    await k.kit.pg.exec(`set session_replication_role = origin`);
    expect((await k.owns(`update sign_signers set ${SIGN} where id = $1`, [s.signers[0]!.id]))?.message).toMatch(/no longer out/);
    expect(await k.owns(`update sign_envelopes set status = 'expired', ended_at = '2020-01-01' where id = $1`, [s.id])).toBeNull();
    expect((await k.kit.pg.query(`select 1 from sign_envelopes where id = $1 and ended_at > now() - interval '1 minute'`, [s.id])).rows).toHaveLength(1);
  });

  it('takes a drawing only as points: whole, inside the box, not too many, more than a dot', async () => {
    const ok = async (p: unknown) => (await k.kit.pg.query<{ ok: boolean }>(`select sign_strokes_ok($1::jsonb) as ok`, [JSON.stringify(p)])).rows[0]!.ok;
    expect(await ok([[[0, 0], [100, 50]], [[1000, 300]]])).toBe(true);
    for (const p of [[], [[]], [[[1, 1]]], [[[1, 1], [2, 2]]], [[[0, 0], [1001, 5]]], [[[0, 0], [50.5, 5]]], [[[0, 0], [-1, 90]]], [[['0', 0], [100, 5]]], [[[0, 0, 0], [100, 5]]], 'x', { a: 1 }, [[Array(2), [100, 5]]],
      [Array.from({ length: 2001 }, (_, i) => [i % 1000, 5])], Array.from({ length: 201 }, () => [[0, 0], [100, 5]])]) expect(await ok(p), JSON.stringify(p).slice(0, 40)).toBe(false);
  });
});

describe('calling off, by SQL', () => {
  it('has one answer for "no such thing" and "not yours", and can’t be talked round', async () => {
    const s = await out(k);
    const off = (user: string | null, id = s.id, companyId = k.A.companyId, reason = 'Because') => k.sql(user, `select sign_void($1, $2)`, [id, reason], companyId);
    const none = await off(k.A.userId, k.A.userId);
    expect(none?.code).toBe('42501');
    for (const [who, said] of Object.entries({ clerk: await off(k.who.Clerk!.id), viewer: await off(k.who.Viewer!.id), nobody: await off(null), B: await off(k.B.userId, s.id, k.B.companyId) })) expect(said, who).toEqual(none);
    // Switching on what our own functions switch on doesn't let someone reach a file they can't see (its client isn't theirs to see).
    const { rows } = await k.kit.pg.query<{ id: string }>(`insert into roles (company_id, name) values ($1, 'Blind editor') returning id`, [k.A.companyId]);
    for (const g of ['view', 'create', 'edit']) await k.kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, 'documents', $3)`, [k.A.companyId, rows[0]!.id, g]);
    await k.kit.pg.query(`update memberships set role_id = $1 where user_id = $2`, [rows[0]!.id, k.who.Signer!.id]);
    const talked = (id: string) => refusal(() => asApp(k.kit, k.A.companyId, k.who.Signer!.id, async (q) => { await q(`select set_config('app.attachment_usage', 'on', true), set_config('app.signing', 'on', true), set_config('app.attachment_space', 'on', true)`); return q(`select sign_void($1, 'Because')`, [id]); }));
    expect(await talked(s.id)).toEqual(none);
    // Each of the two rules alone: on a client's record, filled from nothing; and in the library, filled from a client.
    const alone = async (set: string) => {
      const x = await out(k);
      await k.kit.pg.exec(`set session_replication_role = replica`);
      await k.kit.pg.query(`update attachments set ${set} where id = $1`, [x.fileId]);
      await k.kit.pg.exec(`set session_replication_role = origin`);
      return talked(x.id);
    };
    expect(await alone(`drawn_from = '{}'`)).toEqual(none);
    expect(await alone(`client_id = null, in_library = true`)).toEqual(none);
    expect(await alone(`client_id = null, in_library = true, drawn_from = '{}'`)).toBeNull();
    expect((await off(k.A.userId, s.id, k.A.companyId, 'no'))?.code).toBe('23514');
    expect(await off(k.A.userId)).toBeNull();
    expect((await off(k.A.userId))?.code).toBe('P0001');
  });
});

describe('who gave an address', () => {
  it('is the database’s to say: at first, on a change, through the client, and by nobody’s hand', async () => {
    const by = async (id: string) => (await k.kit.pg.query<{ email_set_by: string | null; recent: boolean }>(`select email_set_by, email_set_at > now() - interval '1 minute' as recent from client_contacts where id = $1`, [id])).rows[0];
    const id = await k.contact(k.client, 'Zawadi', 'z@kilima.example', k.who.Editor!.c);
    expect(await by(id)).toEqual({ email_set_by: k.who.Editor!.id, recent: true });
    expect((await k.A.c.put(`${k.A.base}/clients/${k.client}/contacts/${id}`, { name: 'Zawadi M', email: 'z@kilima.example' })).status).toBe(200);
    expect((await by(id))!.email_set_by).toBe(k.who.Editor!.id);
    expect((await k.A.c.put(`${k.A.base}/clients/${k.client}/contacts/${id}`, { name: 'Zawadi M', email: 'z2@kilima.example' })).status).toBe(200);
    expect((await by(id))!.email_set_by).toBe(k.A.userId);
    expect((await k.sql(k.A.userId, `update client_contacts set email_set_by = $2 where id = $1`, [id, k.who.Editor!.id]))?.code).toBe('42501');
    const mine = k.kit.deps.newId();
    expect(await k.sql(k.A.userId, `insert into client_contacts (id, company_id, client_id, name, email, created_by, email_set_by, email_set_at) values ($1, $2, $3, 'F', 'f@x.example', $4, $5, '2020-01-01')`, [mine, k.A.companyId, k.client, k.A.userId, k.who.Editor!.id])).toBeNull();
    expect(await by(mine)).toEqual({ email_set_by: k.A.userId, recent: true });
  });
});

describe('the names go with the file, and only then', () => {
  it('not while it is out, on hold, or still there; nor for one that everyone signed', async () => {
    const s = await out(k);
    const why = `cleared_at = now(), cleared_why = 'x', title = null, message = null, end_reason = null`;
    await k.sql(k.A.userId, `select sign_void($1, 'Because')`, [s.id]);
    expect((await k.owns(`update sign_envelopes set ${why} where id = $1`, [s.id]))?.message).toMatch(/only with its file/);
    expect((await k.owns(`update sign_events set ip = null, user_agent = null, detail = null where envelope_id = $1`, [s.id]))?.code).toBe('42501');
    const still = await out(k);
    // By the tables' owner too, straight past the functions that take files out.
    for (const set of [`deleted_at = now(), deleted_by = '${k.A.userId}'`, `erased = true`, `space_freed_at = now()`]) expect((await k.owns(`update attachments set ${set} where id = $1`, [still.fileId]))?.code, set).toBe('PSIGN');
  });

  it('empties addresses and browsers once, in the same step, and nothing else', async () => {
    const s = await out(k);
    await k.asOwner((q) => q(`select sign_event($1, $2, 'code_asked', null, '41.90.1.2', 'Firefox', 'am…@kilima.example')`, [s.id, s.signers[0]!.id]));
    // Not before the envelope's own names go.
    expect((await k.owns(`update sign_events set ip = null, user_agent = null, detail = null where envelope_id = $1 and ip is not null`, [s.id]))?.code).toBe('42501');
    await k.sql(k.A.userId, `select sign_void($1, 'Because')`, [s.id]);
    expect(await k.sql(k.A.userId, `select erase_mistaken_file($1, 'Personal', false)`, [s.fileId])).toBeNull();
    const { rows } = await k.kit.pg.query<{ kind: string; at: unknown }>(`select kind, host(ip) as ip, user_agent, detail from sign_events where envelope_id = $1 order by seq`, [s.id]);
    expect(rows).toEqual(['sent', 'code_asked', 'voided', 'cleared'].map((kind) => ({ kind, ip: null, user_agent: null, detail: null })));
    expect((await k.owns(`update sign_envelopes set cleared_why = 'Another story' where id = $1`, [s.id]))?.code).toBe('42501');
    expect((await k.owns(`update sign_signers set name = 'Back', for_name = 'B', address = 'b@b.example', cleared = false where id = $1`, [s.signers[0]!.id]))?.code).toBe('42501');
  });
});
