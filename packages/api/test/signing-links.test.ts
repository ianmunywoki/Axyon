import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMessage, SECRET_MARK } from '../src/mail/layouts.js';
import { SESSION_COOKIE } from '../src/app.js';
import { asApp, refusal } from './gate2-kit.js';
import { rawSend, signingKit, type SigningKit } from './signing-kit.js';

// Documents out for signature, part 2 (DOC-3): what goes out by email and to whom, the page behind a link, and what
// is on record at the end. Two mail servers, both fakes: the company's, which links go through, and the platform's,
// which codes go through. The migrations run as an ordinary owner, as in production.
let k: SigningKit;
vi.setConfig({ testTimeout: 60_000 });
/* eslint-disable @typescript-eslint/no-explicit-any */
const AMINA = 'amina@kilima.example';
const BRIAN = 'brian@kilima.example';
const all = async <T = any>(text: string, params: unknown[] = []) => (await k.kit.pg.query<T>(text, params)).rows;
const one = async <T = any>(text: string, params: unknown[] = []) => (await all<T>(text, params))[0]!;
const why = (res: { status: number; body: any }) => [res.status, res.body?.error?.code];
/** Past the triggers: time gone by, or what somebody with the whole database might write. */
const byHand = async (text: string, params: unknown[] = []) => {
  await k.kit.pg.exec(`set session_replication_role = replica`);
  try { await k.kit.pg.query(text, params); } finally { await k.kit.pg.exec(`set session_replication_role = origin`); }
};
const status = async (id: string) => (await one(`select status from sign_envelopes where id = $1`, [id])).status;
const events = async (id: string) => (await all(`select kind from sign_events where envelope_id = $1 order by seq`, [id])).map((r) => r.kind);
const told = async (id: string, kind: string) => (await all(`select user_id from notices where subject_id = $1 and kind = $2`, [id, kind])).map((r) => r.user_id).sort();
/** Out to Amina then Brian, by the clerk unless said, without drawing anything; then whatever Axyon does by itself. */
const go = async (o: { user?: string; signers?: Record<string, unknown>[]; turns?: string; message?: string; title?: string; work?: boolean } = {}) => {
  const id = k.kit.deps.newId();
  const said = await rawSend(k, o.user ?? k.who.Clerk!.id, await k.copy(), {
    id, envelope: { turns: o.turns ?? 'in_turn', ...(o.message ? { message: o.message } : {}), ...(o.title ? { title: o.title } : {}) }, signers: o.signers ?? [{ who: 'contact', contact_id: k.amina }, { who: 'contact', contact_id: k.brian }] });
  if (said) throw new Error(said.message);
  if (o.work !== false) await k.work();
  return { id, signers: (await all(`select id from sign_signers where envelope_id = $1 order by position`, [id])).map((r) => r.id as string) };
};
/** Nothing left over from the test before. */
const clear = async () => { await byHand(`update sign_envelopes set status = 'voided', ended_at = now() - interval '9 days', ended_by = sent_by, end_reason = 'Over' where status = 'sent'`);
  // Ten an hour to one address is the outbox's own limit.
  await byHand(`update outbound_messages set queued_at = queued_at - interval '2 days', tried_at = tried_at - interval '2 days', created_at = created_at - interval '2 days'`);
};

beforeAll(async () => { k = await signingKit(); await k.copy(); }, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(async () => { k.kit.clock.ms += 61_000; k.mail.gone.length = 0; k.mail.answer = () => undefined; await clear(); });

describe('an email that carries a link (review of c821b57, M2)', () => {
  const OUT = `insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, related_type, related_id, status, secret_sealed) values ($1, $2, $3, 'Amina', 'Please sign', $4, $5, $6, $7, $8)`;
  const forged = (kind: string, over: { to?: string; body?: string; status?: string; id?: string } = {}) => {
    const secret = ['portal_sign_in', 'portal_invite', 'signing_request', 'signing_reminder', 'ticket_rating'].includes(kind);
    return [k.A.companyId, kind, over.to ?? 'victim@bank.example', over.body ?? `Click here: https://evil.example/sign/${secret ? SECRET_MARK : ''}`, 'sign_signer', over.id ?? k.amina, over.status ?? 'queued', secret && over.status !== 'draft' ? 'v1.a.b.c' : null];
  };
  const asTables = (text: string, params: unknown[] = []) => refusal(() => k.asOwner(async (q) => { await q(`select set_config('app.mail', 'on', true)`); return q(text, params); }));

  it('of any kind says nothing of anybody’s own: not the owner’s, not system work’s, not the tables’ owner’s', async () => {
    const kinds = (await all<{ kind: string }>(`select kind from message_kinds order by kind`)).map((r) => r.kind);
    expect(kinds).toHaveLength(11);
    const before = (await all(`select 1 from outbound_messages`)).length;
    for (const kind of kinds) {
      for (const state of ['queued', 'draft']) {
        for (const user of [k.A.userId, k.who.Clerk!.id, null]) expect((await k.sql(user, OUT, forged(kind, { status: state })))?.code, `${kind} ${state} ${user}`).toMatch(/^(42501|23514)$/);
        // A draft goes nowhere: what counts is that it can't be sent.
        const id = k.kit.deps.newId();
        const said = await refusal(() => k.asOwner(async (q) => {
          await q(`select set_config('app.mail', 'on', true)`);
          await q(OUT.replace('(company_id', '(id, company_id').replace('($1', `('${id}', $1`), forged(kind, { status: state }));
          return q(`update outbound_messages set status = 'queued' where id = $1 and status = 'draft'`, [id]);
        }));
        expect(said, `${kind} ${state}`).not.toBeNull();
      }
    }
    expect((await all(`select 1 from outbound_messages`)).length).toBe(before);
    // No kind is left for a person to write by a permission alone.
    expect(await all(`select kind from message_kinds where person_module is not null`)).toEqual([]);
  });

  it('isn’t sent while nothing says what it may say, and says so; nor by the back door of a draft', async () => {
    for (const kind of ['portal_sign_in', 'portal_invite', 'signing_done', 'statement']) for (const run of [(p: unknown[]) => k.sql(k.A.userId, OUT, p), (p: unknown[]) => k.sql(null, OUT, p), (p: unknown[]) => asTables(OUT, p)]) {
      expect((await run(forged(kind)))?.message, kind).toMatch(/nothing says what it may say/);
    }
    // One already there, written before this was the rule.
    const id = k.kit.deps.newId();
    await byHand(`insert into outbound_messages (id, company_id, kind, to_address, subject, body_text, status, needs_secret) values ($1, $2, 'statement', 'v@bank.example', 'S', 'Mine', 'draft', false)`, [id, k.A.companyId]);
    for (const said of [await k.sql(k.A.userId, `update outbound_messages set status = 'queued' where id = $1`, [id]), await asTables(`update outbound_messages set status = 'queued' where id = $1`, [id])]) expect(said?.code).toBe('42501');
    expect((await one(`select status from outbound_messages where id = $1`, [id])).status).toBe('draft');
    await byHand(`delete from outbound_messages where id = $1`, [id]);
  });

  it('isn’t sent if its check is missing or switched off', async () => {
    const said = async () => (await asTables(OUT, forged('ticket_reply')))?.message;
    expect(await said()).not.toMatch(/nothing says/);
    await k.kit.pg.exec(`alter table outbound_messages disable trigger outbound_messages_ticket`);
    try { expect(await said()).toMatch(/nothing says/); } finally { await k.kit.pg.exec(`alter table outbound_messages enable trigger outbound_messages_ticket`); }
    // Every kind that names a check names one that is there.
    expect(await all(`select kind from message_kinds m where checked_by is not null and not exists (select 1 from pg_trigger t where t.tgrelid = 'outbound_messages'::regclass and t.tgname = m.checked_by)`)).toEqual([]);
    for (const user of [k.A.userId, null]) expect((await k.sql(user, `update message_kinds set checked_by = 'outbound_messages_guard'`))?.code).toBe('42501');
  });

  it('to sign goes to the signer alone, in Axyon’s words, with one link, once for each link made', async () => {
    const e = await go({ work: false });
    await k.asOwner((q) => q(`insert into sign_checks (envelope_id, company_id, same, checked_at) values ($1, $2, true, now())`, [e.id, k.A.companyId]));
    const words = (over: Record<string, string> = {}) => buildMessage('signing_request', 'Duka Works Limited', `https://axyon.example.test/sign/${SECRET_MARK}`, { sender: 'clerk', document: 'By hand', draft: 'Draft wording. No advocate has read it.', ...over });
    const queue = (user: string | null, o: { to?: string; toName?: string; signer?: string; body?: string; subject?: string; kind?: string } = {}) => refusal(() => asApp(k.kit, k.A.companyId, user, (q) => q(
      `insert into outbound_messages (company_id, kind, to_address, to_name, subject, body_text, related_type, related_id, status, secret_sealed) values ($1, $2, $3, $4, $5, $6, 'sign_signer', $7, 'queued', 'v1.a.b.c')`,
      [k.A.companyId, o.kind ?? 'signing_request', o.to ?? AMINA, o.toName ?? 'Amina Wanjirũ', o.subject ?? words().subject, o.body ?? words().body, o.signer ?? e.signers[0]])));
    // Not without a link that the worker has just made.
    expect((await queue(null))?.code).toBe('42501');
    const taken = await k.kit.deps.db.run('axyon_worker', { companyId: k.A.companyId }, async (sql) => (await sql.query<any>(`select * from sign_link_take($1::bytea)`, [randomBytes(32)])).rows);
    expect(taken).toMatchObject([{ signer_id: e.signers[0], kind: 'request', to_address: AMINA, title: 'By hand' }]);
    const body = words().body;
    const wrong: Parameters<typeof queue>[1][] = [{ to: 'victim@bank.example' }, { to: BRIAN }, { toName: 'Somebody' }, { signer: e.signers[1]! }, { signer: k.amina }, { kind: 'signing_reminder' }, { subject: 'Urgent' }, { subject: `${words().subject.slice(0, 20)}…` },
      { body: body.replace('Read it here', 'Pay here first') }, { body: `${body}\nAnd pay.` }, { body: `Hello\n${body}` }, { body: body.replace('/sign/', '/pay/') }, { body: body.replace('https://axyon.example.test', 'Go to https://evil.example or https://axyon.example.test') },
      { body: body.replace('https:', 'javascript:') }, { body: body.replace('example.test/', 'example.test/?x=') }, { body: body.replace('Draft wording. No advocate has read it.', '') }];
    for (const w of wrong) expect((await queue(null, w))?.code, JSON.stringify(w)).toMatch(/^(42501|23514)$/);
    // The very thing, but from a person: the owner, or whoever sent the document.
    for (const user of [k.A.userId, k.who.Clerk!.id]) expect((await queue(user))?.code).toBe('42501');
    expect(await queue(null)).toBeNull();
    expect((await queue(null))?.code).toBe('42501');
    // Nobody but the outbox may ask what one would say, whoever's rights they have.
    for (const user of [k.A.userId, null]) for (const f of [`select * from sign_mail('${e.signers[0]}', 'signing_request', gen_random_uuid())`, `select * from sign_words('${e.signers[0]}', 'signing_request')`]) expect((await k.sql(user, f))?.code).toBe('42501');
  });

  it('is in the layouts’ words exactly, whatever people typed', async () => {
    const title = `${'Long “name” '.repeat(12)}é😀`.slice(0, 149);
    const e = await go({ title, message: `Two lines\n\nand a mark: ${SECRET_MARK}, [${SECRET_MARK}] [[axyon:[[axyon:secret]]secret]]` });
    expect(k.links(AMINA)).toHaveLength(1);
    const text = k.mail.gone[0]!.message.text;
    expect(text).toContain('(axyon:secret)');
    expect(text.match(/\/sign\//g)).toHaveLength(1);
    await k.sql(k.who.Clerk!.id, `select sign_void($1, 'Because')`, [e.id]);
    await k.work();
    expect(k.mail.gone.at(-1)!.message.text).toMatch(/It was called off\.\n\nYou don’t need to do anything/);
    expect(await all(`select kind, status from outbound_messages where related_id = $1 order by created_at`, [e.signers[0]])).toEqual([{ kind: 'signing_request', status: 'sent' }, { kind: 'signing_ended', status: 'sent' }]);
  });
});

describe('before the first link (review of c821b57, M1)', () => {
  it('the document is drawn again and compared, and only then is anyone asked', async () => {
    const s = await k.sent(k.who.Clerk!.c, k.ask(await k.doc(), { signers: [{ who: 'contact', contactId: k.amina }] }));
    expect(k.mail.gone).toEqual([]);
    expect((await one(`select link_made_at from attachments where id = $1`, [s.fileId])).link_made_at).toBeNull();
    // At once after sending, not a minute later.
    await k.kit.flush();
    await k.work();
    expect(k.links(AMINA)).toHaveLength(1);
    expect(await events(s.id)).toEqual(['sent', 'drawn_same', 'link_made']);
    expect((await k.A.c.post(`${k.A.base}/attachments/${s.fileId}/take-back`)).body.error.code).toBe('FILE_SENT');
    expect((await one(`select link_made_at from attachments where id = $1`, [s.fileId])).link_made_at).not.toBeNull();
  });

  it('a file that isn’t what its record says never gets a link, and its sender and the owner are told', async () => {
    // The forgery the first part couldn't stop by SQL alone: an uploaded PDF, honestly fingerprinted, passed off as made from a template.
    const file = await k.copy();
    const bytes = Buffer.from('%PDF-1.4\nPay Mallory one million\n%%EOF');
    await byHand(`update attachment_blobs set bytes = $2 where attachment_id = $1`, [file, bytes]);
    await byHand(`update attachments set sha256 = sha256($2::bytea), size_bytes = $3 where id = $1`, [file, bytes, bytes.length]);
    const id = k.kit.deps.newId();
    expect(await rawSend(k, k.who.Clerk!.id, file, { id })).toBeNull();
    for (let n = 0; n < 3; n++) await k.work();
    expect(k.mail.gone).toEqual([]);
    expect(await all(`select 1 from sign_links where envelope_id = $1`, [id])).toEqual([]);
    expect(await events(id)).toEqual(['sent', 'drawn_other']);
    expect(await told(id, 'signing_drawn_other')).toEqual([k.who.Clerk!.id, k.A.userId].sort());
    expect((await one(`select link_made_at from attachments where id = $1`, [file])).link_made_at).toBeNull();
    // Nobody changes that answer, or gives one that wasn't asked for.
    expect((await k.owns(`update sign_checks set same = true where envelope_id = $1`, [id]))?.code).toBe('42501');
    const says = (env: string, same: boolean | null) => refusal(() => k.kit.deps.db.run('axyon_worker', { companyId: k.A.companyId }, (sql) => sql.query(`select sign_check_done($1::uuid, $2::boolean)`, [env, same])));
    expect((await says(id, true))?.code).toBe('42501');
    expect((await says(k.A.userId, true))?.code).toBe('42501');
  });

  it('a document whose record is no document gets none either; and one whose drawing was cut short is drawn again', async () => {
    const broken = await go({ work: false });
    await byHand(`update generated_documents g set resolved = '{"doc": 5}' from sign_envelopes s where s.generated_id = g.id and s.id = $1`, [broken.id]);
    await k.work();
    expect((await one(`select same from sign_checks where envelope_id = $1`, [broken.id])).same).toBe(false);
    expect(k.mail.gone).toEqual([]);
    await clear();
    const e = await go({ work: false });
    const take = () => k.kit.deps.db.run('axyon_worker', { companyId: k.A.companyId }, async (sql) => (await sql.query(`select * from sign_check_take()`)).rows);
    // A worker that took it and stopped there. Nobody takes it for a minute, then five, then every half hour.
    for (const minutes of [1, 5, 30, 30]) {
      expect(await take()).toMatchObject([{ envelope_id: e.id }]);
      expect(await take()).toEqual([]);
      expect((await one(`select round(extract(epoch from next_at - now()) / 60)::int as m from sign_checks where envelope_id = $1`, [e.id])).m).toBe(minutes);
      await k.work();
      expect(k.mail.gone).toEqual([]);
      await k.kit.pg.query(`update sign_checks set next_at = now() where envelope_id = $1`, [e.id]);
    }
    await k.work();
    expect(k.links(AMINA)).toHaveLength(1);
  });
});

describe('links', () => {
  it('go to whoever’s turn it is, once; the token is in the email and nowhere else', async () => {
    const e = await go({ message: 'Clause 2, please.' });
    await k.work();
    expect(k.mail.gone.map((m) => [m.message.to.address, m.server.host, m.message.from.address])).toEqual([[AMINA, 'mail.example.co.ke', 'accounts@duka.co.ke']]);
    const text = k.mail.gone[0]!.message.text;
    expect(text).toContain('clerk at Duka Works Limited asks you to read and sign “By hand”.\n\nClause 2, please.\n\nRead it here:\n\nhttps://axyon.example.test/sign/');
    const token = k.links(AMINA)[0]!;
    for (const t of await all<{ t: string }>(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'`)) {
      expect((await one<{ n: number }>(`select count(*)::int as n from "${t.t}" x where to_jsonb(x)::text like '%' || $1 || '%'`, [token])).n, t.t).toBe(0);
    }
    const seen = JSON.stringify([(await k.A.c.get(`${k.A.base}/signing/${e.id}`)).body, (await k.A.c.get(`${k.A.base}/settings/email/messages`)).body]);
    expect(seen).not.toContain(token);
    const any = await go({ turns: 'any' });
    expect(k.links(BRIAN)).toHaveLength(1);
    expect(any.signers).toHaveLength(2);
  });

  it('are made again if their email couldn’t go: three times, an hour apart, then the sender hears', async () => {
    k.mail.answer = () => { throw new Error('no'); };
    const e = await go();
    const later = () => byHand(`update sign_links set made_at = made_at - interval '61 minutes' where envelope_id = $1`, [e.id]);
    const fail = () => byHand(`update outbound_messages set status = 'failed', secret_sealed = null, next_attempt_at = null where related_id = $1`, [e.signers[0]]);
    const made = async () => (await all(`select 1 from sign_links where envelope_id = $1`, [e.id])).length;
    expect(await made()).toBe(1);
    await fail(); await k.work();
    expect(await made()).toBe(1);
    for (const n of [2, 3]) { await later(); await k.work(); expect(await made()).toBe(n); await fail(); }
    await later();
    expect(await told(e.id, 'signing_link_trouble')).toEqual([]);
    for (let n = 0; n < 2; n++) await k.work();
    expect(await made()).toBe(3);
    expect(await told(e.id, 'signing_link_trouble')).toEqual([k.who.Clerk!.id]);
    expect((await events(e.id)).filter((x) => x === 'link_failed')).toHaveLength(1);
  });

  it('remind after three days and seven, and no more; a reminder’s own link works, and so does the first', async () => {
    const e = await go();
    const age = (days: number) => byHand(`update sign_links set made_at = made_at - make_interval(days => $2) where envelope_id = $1`, [e.id, days]);
    await age(2); await k.work();
    expect(k.links(AMINA)).toHaveLength(1);
    await age(1.0 as number); await byHand(`update sign_links set made_at = made_at - interval '1 minute' where envelope_id = $1`, [e.id]);
    await k.work(); await k.work();
    expect(k.links(AMINA)).toHaveLength(2);
    expect(k.mail.gone.at(-1)!.message.subject).toBe('Reminder to sign: By hand');
    await age(4); await k.work(); await k.work();
    expect(k.links(AMINA)).toHaveLength(3);
    await age(20); await k.work();
    expect(k.links(AMINA)).toHaveLength(3);
    expect(k.links(BRIAN)).toHaveLength(0);
    expect(await events(e.id)).toEqual(['sent', 'drawn_same', 'link_made', 'reminded', 'reminded']);
    for (const t of k.links(AMINA)) expect((await k.browser(t).open()).status).toBe(200);
  });

  it('end with the document, and whoever was asked hears that it is over, once', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    expect((await k.browser(token).open()).status).toBe(200);
    expect((await k.who.Clerk!.c.post(`${k.A.base}/signing/${e.id}/call-off`, { reason: 'Wrong price' })).status).toBe(200);
    expect(why(await k.browser(token).open())).toEqual([404, 'NOT_FOUND']);
    await k.work(); await k.work();
    // Not why it was called off, and nothing to Brian, who was never asked.
    expect(k.mail.gone.slice(1).map((m) => [m.message.to.address, m.message.subject])).toEqual([[AMINA, 'No longer for signing: By hand']]);
    expect(k.mail.gone.at(-1)!.message.text).not.toMatch(/Wrong price|\/sign\//);
  });

  it('end when time runs out, by the database’s clock, before the worker has come round', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    await byHand(`update sign_envelopes set expires_at = now() - interval '1 second' where id = $1`, [e.id]);
    expect((await k.browser(token).open()).status).toBe(404);
    expect(await status(e.id)).toBe('sent');
    await k.work();
    expect(await status(e.id)).toBe('expired');
    expect(await told(e.id, 'signing_expired')).toEqual([k.who.Clerk!.id]);
    expect(k.mail.gone.at(-1)!.message.text).toContain('Its time ran out.');
  });

  it('end for good when the address changes, the contact is archived or the mail server does; and the waiting email is called off', async () => {
    const zed = async (name: string) => { const id = await k.contact(k.client, name, `${name.toLowerCase()}@kilima.example`); return { id, ask: [{ who: 'contact', contact_id: id }] }; };
    const url = (id: string) => `${k.A.base}/clients/${k.client}/contacts/${id}`;
    const moved = await zed('Moved');
    const one_ = await go({ signers: moved.ask });
    const token = k.links('moved@kilima.example')[0]!;
    // A corrected name alone changes nothing.
    expect((await k.A.c.put(url(moved.id), { name: 'Moved Again', email: 'moved@kilima.example' })).status).toBe(200);
    expect((await k.browser(token).open()).status).toBe(200);
    expect((await k.A.c.put(url(moved.id), { name: 'Moved Again', email: 'elsewhere@kilima.example' })).status).toBe(200);
    expect((await k.browser(token).open()).status).toBe(404);
    for (let n = 0; n < 2; n++) await k.work();
    expect(k.links('elsewhere@kilima.example')).toEqual([]);
    expect(await told(one_.id, 'signing_stopped')).toEqual([k.who.Clerk!.id]);
    expect(await one(`select stopped, status from sign_signers where id = $1`, [one_.signers[0]])).toEqual({ stopped: 'address_changed', status: 'waiting' });
    // And back again: still off (review, L2: it is called off and sent again).
    expect((await k.A.c.put(url(moved.id), { name: 'Moved Again', email: 'moved@kilima.example' })).status).toBe(200);
    await k.work();
    expect((await k.browser(token).open()).status).toBe(404);

    const gone = await zed('Gone');
    k.mail.answer = () => { throw new Error('later'); };
    const two = await go({ signers: gone.ask });
    k.mail.answer = () => undefined;
    expect(await k.sql(k.A.userId, `update client_contacts set archived_at = now() where id = $1`, [gone.id])).toBeNull();
    expect(await all(`select status, secret_sealed from outbound_messages where related_id = $1`, [two.signers[0]])).toEqual([{ status: 'cancelled', secret_sealed: null }]);

    const three = await go();
    const waiting = three.signers[1];
    await k.kit.pg.query(`update mail_settings set from_name = 'Duka again' where company_id = $1`, [k.A.companyId]);
    expect((await one(`select stopped from sign_signers where id = $1`, [three.signers[0]])).stopped).toBeNull();
    await k.kit.pg.query(`update mail_settings set host = 'mail.elsewhere.co.ke' where company_id = $1`, [k.A.companyId]);
    try {
      expect((await one(`select stopped from sign_signers where id = $1`, [three.signers[0]])).stopped).toBe('mail_changed');
      // Whoever has no link yet loses nothing by it.
      expect((await one(`select stopped from sign_signers where id = $1`, [waiting])).stopped).toBeNull();
      expect((await k.browser(k.links(AMINA).at(-1)!).open()).status).toBe(404);
    } finally { await k.kit.pg.query(`update mail_settings set host = 'mail.example.co.ke' where company_id = $1`, [k.A.companyId]); }
  });
});

describe('the page', () => {
  it('opened, does nothing and names neither the document nor anybody', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    const b = k.browser(token);
    const before = await events(e.id);
    for (let n = 0; n < 3; n++) {
      const res = await b.open();
      expect(res.body).toEqual({ company: 'Duka Works Limited', to: 'am…@kilima.example', draft: true, canSend: true, code: null, actionColor: null });
      expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      expect(res.cookies).toEqual([]);
    }
    await k.kit.flush();
    expect(await events(e.id)).toEqual(before);
    expect(k.codes(AMINA)).toEqual([]);
    // Unknown, badly made, somebody else's kind of token: one answer, and the same one.
    const nope = await k.browser(randomBytes(32).toString('base64url')).open();
    expect(why(nope)).toEqual([404, 'NOT_FOUND']);
    for (const t of ['x', 'a'.repeat(300), `${token}x`]) expect((await k.browser(t).open()).body.error).toEqual(nope.body.error);
    // Without a code: nothing of it, by any of its doors.
    for (const res of [await b.page(), await b.file(), await b.sign({ kind: 'typed', text: 'Amina', authorised: true, consentVersion: 1, sha256: '0'.repeat(64) }), await b.decline('Not for me')]) expect(why(res)).toEqual([401, 'CODE_NEEDED']);
    expect(await status(e.id)).toBe('sent');
  });

  it('sends a code from the platform’s server and no other, and gives the document for it', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    const b = k.browser(token);
    expect((await b.ask()).body).toEqual({ sent: true });
    await k.kit.flush();
    const mail = k.mail.gone.at(-1)!;
    expect([mail.server.host, mail.message.from.address, mail.message.to.address]).toEqual(['mail.platform.example', 'codes@platform.example', AMINA]);
    expect(mail.message.text).not.toMatch(/https?:|By hand/);
    const code = k.codes(AMINA)[0]!;
    // Not in the outbox, a table, an answer or a cookie.
    expect(await all(`select 1 from outbound_messages where body_text like '%' || $1 || '%' or subject like '%' || $1 || '%'`, [code])).toEqual([]);
    const row = await one(`select to_jsonb(c)::text as t, code_mac from sign_codes c where signer_id = $1`, [e.signers[0]]);
    for (const plain of [code, `${token}${code}`]) expect(row.t).not.toContain(createHash('sha256').update(plain).digest('hex'));
    // The page can be opened again and knows that a code is on its way; asking again sends no second one.
    expect((await b.open()).body.code).toMatchObject({ unsent: false });
    expect((await b.ask()).body).toEqual({ sent: false });
    const wrong = code === '000000' ? '111111' : '000000';
    expect(why(await b.check(wrong))).toEqual([400, 'WRONG_CODE']);
    expect(why(await b.check('12'))).toEqual([400, 'INVALID_CODE']);
    const right = await b.check(`${code.slice(0, 3)} ${code.slice(3)}`);
    expect([right.status, right.body]).toEqual([200, { ok: true }]);
    expect(right.cookies).toEqual([expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/v1/public/signing', maxAge: 3600 })]);
    expect(right.cookies[0]!.name).toMatch(/^axyon_sign_[0-9a-f]{16}$/);
    expect(await all(`select 1 from sign_passes p where to_jsonb(p)::text like '%' || $1 || '%'`, [right.cookies[0]!.value])).toEqual([]);
    expect(why(await k.browser(token).check(code))).toEqual([400, 'NO_CODE']);
    const page = (await b.page()).body;
    expect(page).toMatchObject({ title: 'By hand', sender: 'clerk', message: null, name: 'Amina Wanjirũ', forName: 'Kilima Ltd', others: [{ name: 'Brian Otieno', state: 'waiting' }], consent: { version: 1 } });
    expect(JSON.stringify(page)).not.toMatch(/@|sha256/);
    expect(page.consent.body).toContain('Amina Wanjirũ');
    const file = await b.file();
    expect(createHash('sha256').update(file.raw).digest('hex')).toBe((await one(`select encode(document_sha256, 'hex') as h from sign_envelopes where id = $1`, [e.id])).h);
    expect(file.headers).toMatchObject({ 'content-type': 'application/pdf', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': expect.stringContaining('sandbox') });
    await b.file();
    expect((await events(e.id)).slice(2)).toEqual(['link_made', 'code_asked', 'code_wrong', 'code_right', 'document_sent']);
  });

  it('is one link’s: another link’s pass, another browser, a pass that has run out, all ask for a code', async () => {
    await go({ turns: 'any' });
    const a = await k.inside(AMINA);
    const b = await k.inside(BRIAN);
    const [name, value] = [...a.jar][0]!;
    const other = [...b.jar][0]![0];
    expect(name).not.toBe(other);
    for (const cookie of [`${other}=${value}`, `${name}=${value}`, `${other}=x`]) for (const res of [await k.browser(b.token, { cookie }).page(), await k.browser(b.token, { cookie }).file(), await k.browser(b.token, { cookie }).sign(b.typed())]) expect(why(res), cookie).toEqual([401, 'CODE_NEEDED']);
    // Side by side, each keeps its own.
    expect([(await a.page()).status, (await b.page()).status]).toEqual([200, 200]);
    await byHand(`update sign_passes set expires_at = now() - interval '1 second'`);
    expect(why(await a.sign(a.typed()))).toEqual([401, 'CODE_NEEDED']);
    // An hour from the code, and nothing makes it longer.
    expect((await one(`select count(*)::int as n from sign_passes where expires_at > made_at + interval '61 minutes'`)).n).toBe(0);
  });

  it('is closed to whoever works at the company that sent it, and open to someone signed in elsewhere', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    const a = await k.inside(AMINA);
    for (const cookie of [k.A.c.cookie, k.who.Viewer!.c.cookie]) {
      const b = k.browser(token, { cookie: `${SESSION_COOKIE}=${cookie}; ${[...a.jar].map(([x, y]) => `${x}=${y}`).join('; ')}` });
      expect(why(await b.open())).toEqual([403, 'INSIDE']);
      expect(why(await b.ask(true))).toEqual([403, 'INSIDE']);
      for (const res of [await b.check('123456'), await b.sign(a.typed()), await b.decline('Not for me')]) expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(await status(e.id)).toBe('sent');
    expect((await one(`select status from sign_signers where id = $1`, [e.signers[0]])).status).toBe('waiting');
    expect((await k.browser(token, { cookie: `${SESSION_COOKIE}=${k.B.c.cookie}` }).open()).status).toBe(200);
  });
});

describe('how many codes', () => {
  const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');
  const older = (by: string) => { k.kit.clock.ms += 61_000; return byHand(`update sign_codes set asked_at = asked_at - $1::interval`, [by]); };

  it('one at a time, half a minute between, five in an hour, ten in a day; each good for ten minutes', async () => {
    const e = await go();
    const b = k.browser(k.links(AMINA)[0]!);
    expect((await b.ask()).body).toEqual({ sent: true });
    expect((await b.ask(true)).status).toBe(429);
    await older('31 seconds');
    expect((await b.ask(true)).body).toEqual({ sent: true });
    await k.kit.flush();
    // Another ends the one before.
    const [first, second] = k.codes(AMINA);
    if (first !== second) expect(why(await b.check(first!))).toEqual([400, 'WRONG_CODE']);
    await byHand(`update sign_codes set expires_at = now() - interval '1 second' where signer_id = $1`, [e.signers[0]]);
    expect(why(await b.check(second!))).toEqual([400, 'NO_CODE']);
    for (let n = 3; n <= 5; n++) { await older('31 seconds'); expect((await b.ask(true)).status, String(n)).toBe(200); }
    await older('31 seconds');
    expect((await b.ask(true)).status).toBe(429);
    // Not by another link either: it is the signer's count. An hour later there are five more, and then none until tomorrow.
    for (let n = 6; n <= 10; n++) { await older(n === 6 ? '61 minutes' : '31 seconds'); expect((await b.ask(true)).status, String(n)).toBe(200); }
    await older('61 minutes');
    expect((await b.ask(true)).status).toBe(429);
    await older('24 hours');
    expect((await b.ask(true)).status).toBe(200);
    await k.kit.flush();
  });

  it('three hundred in a day for a company', async () => {
    const e = await go();
    await byHand(`insert into sign_codes (company_id, signer_id, link_id, code_mac, asked_at) select company_id, gen_random_uuid(), id, $2, now() - interval '1 hour' from sign_links, generate_series(1, 300) where envelope_id = $1`, [e.id, randomBytes(32)]);
    expect((await k.browser(k.links(AMINA)[0]!).ask()).status).toBe(429);
    await k.kit.pg.exec(`set session_replication_role = replica; delete from sign_codes; set session_replication_role = origin`);
  });

  it('five tries at each, right or wrong; fifteen wrong in all, and the signer’s links are off for good', async () => {
    const e = await go();
    const b = k.browser(k.links(AMINA)[0]!);
    for (let round = 1; round <= 3; round++) {
      await older('31 seconds');
      expect((await b.ask(true)).status).toBe(200);
      await k.kit.flush();
      const code = k.codes(AMINA).at(-1)!;
      for (let n = 1; n <= 5; n++) {
        const res = await b.check(wrongFor(code));
        expect(why(res), `${round}.${n}`).toEqual(n < 5 ? [400, 'WRONG_CODE'] : round < 3 ? [400, 'NO_CODE'] : [404, 'NOT_FOUND']);
      }
      // The right one is too late now.
      expect((await b.check(code)).status).toBe(round < 3 ? 400 : 404);
    }
    expect((await one(`select stopped from sign_signers where id = $1`, [e.signers[0]])).stopped).toBe('too_many_codes');
    expect(await told(e.id, 'signing_stopped')).toEqual([k.who.Clerk!.id]);
    expect((await b.open()).status).toBe(404);
    await k.work();
    expect(k.links(AMINA)).toHaveLength(1);
    // Every try is on record, although each was refused.
    expect((await events(e.id)).filter((x) => x === 'code_wrong')).toHaveLength(15);
  });

  it('one that couldn’t be sent is said to be so, and another can be asked for at once', async () => {
    const e = await go();
    const b = k.browser(k.links(AMINA)[0]!);
    k.mail.answer = (server) => { if (server.host === 'mail.platform.example') throw new Error('refused for amina@kilima.example'); };
    expect((await b.ask()).body).toEqual({ sent: true });
    await k.kit.flush();
    expect((await b.open()).body.code).toMatchObject({ unsent: true });
    expect((await events(e.id)).at(-1)).toBe('code_unsent');
    k.mail.answer = () => undefined;
    expect((await b.ask()).body).toEqual({ sent: true });
    const { buildApp } = await import('../src/app.js');
    const none = buildApp({ ...k.kit.deps, codeMail: null });
    try {
      const url = `/v1/public/signing/${k.links(AMINA)[0]}`;
      expect((await none.inject({ url })).json().canSend).toBe(false);
      const asked = await none.inject({ method: 'POST', url: `${url}/code`, payload: {} });
      expect([asked.statusCode, asked.json().error.code]).toEqual([503, 'NO_CODES']);
    } finally { await none.close(); }
    await k.kit.flush();
  });
});

describe('a decision', () => {
  it('signed by everyone in turn: each hears when it is theirs, and what is on record says no more than is known', async () => {
    const e = await go();
    const a = await k.inside(AMINA);
    // The wrong document, older words, nobody's agreement, no signature.
    expect(why(await a.sign(a.typed({ sha256: '0'.repeat(64) })))).toEqual([409, 'LOOK_AGAIN']);
    expect(why(await a.sign(a.typed({ consentVersion: 7 })))).toEqual([409, 'LOOK_AGAIN']);
    expect(why(await a.sign(a.typed({ authorised: false })))).toEqual([400, 'AGREE_FIRST']);
    for (const more of [{ text: ' ' }, { text: 'x'.repeat(121) }, { kind: 'drawn', strokes: [[[1, 1]]] }, { kind: 'photo' }]) expect(why(await a.sign(a.typed(more)))).toEqual([400, 'SIGNATURE_NEEDED']);
    const signed = await a.sign(a.typed());
    expect([signed.status, signed.body]).toEqual([200, { signed: true }]);
    expect(a.jar.size).toBe(0);
    // Once: the link is over with it.
    for (const res of [await a.open(), await a.sign(a.typed()), await a.decline('No, after all')]) expect(res.status).toBeGreaterThanOrEqual(401);
    expect((await a.open()).status).toBe(404);
    await k.kit.flush(); await k.work();
    expect(k.links(BRIAN)).toHaveLength(1);
    const b = await k.inside(BRIAN);
    expect(b.view.others).toEqual([{ name: 'Amina Wanjirũ', state: 'signed' }]);
    expect((await b.sign({ ...b.typed(), kind: 'drawn', text: undefined, strokes: [[[10, 10], [300, 200]], [[400, 20], [500, 90]]] })).status).toBe(200);
    expect(await status(e.id)).toBe('signed');
    expect(await told(e.id, 'signing_all_signed')).toEqual([k.who.Clerk!.id, k.A.userId].sort());

    const url = `${k.A.base}/signing/${e.id}`;
    const res = await k.who.Clerk!.c.get(`${url}/record`);
    expect(res.status).toBe(200);
    const raw = await one(`select certificate, evidence, encode(evidence_sha256, 'hex') as eh, encode(certificate_sha256, 'hex') as ch from sign_envelopes where id = $1`, [e.id]);
    const record = JSON.parse(raw.certificate);
    expect(record).toMatchObject({ title: 'By hand', sentBy: 'clerk', company: { legalName: 'Duka Works Limited' }, readByAnAdvocate: false, statementVersion: 2, evidenceSha256: raw.eh,
      signers: [{ position: 1, name: 'Amina Wanjirũ', address: AMINA, addressGivenBy: 'Ian Owner', signature: { typed: 'Amina Wanjirũ' } }, { position: 2, name: 'Brian Otieno', signature: { drawn: [[[10, 10], [300, 200]], [[400, 20], [500, 90]]] } }] });
    const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    expect([hash(raw.evidence), hash(raw.certificate)]).toEqual([raw.eh, raw.ch]);
    // Everyone who signed will get this one: no network address or browser in it, and no claim that isn't so.
    const ip = (await one(`select host(ip) as ip from sign_signers where id = $1`, [e.signers[0]])).ip;
    expect(ip).toMatch(/^41\.90\./);
    expect(raw.certificate).not.toMatch(new RegExp(`${ip.replaceAll('.', '\\.')}|Firefox|mail\\.example`));
    const plain = raw.certificate.replace(/doesn't prove/g, '').replace('whatThisDoesNotProve', '').replace(/does not claim that this is an \\"advanced electronic signature\\"/, '');
    expect(plain).not.toMatch(/binding|\bvalid|\bproof\b|\bproves?\b|verified|authenticated|tamper-proof|\bsecure|compliant|guaranteed|\boriginal\b|advanced|legally|\breceived\b|\bdelivered\b/i);
    expect(plain).not.toContain('<company>');
    const proof = JSON.parse(raw.evidence);
    expect(proof.signers[0]).toMatchObject({ networkAddress: ip, browser: 'Firefox on a phone', links: [{ kind: 'request', mailServer: 'mail.example.co.ke', mailFrom: 'accounts@duka.co.ke', handedOverAt: expect.any(String) }], codes: [{ tries: 1 }] });
    expect(proof.events.map((x: any) => x.kind).slice(-3)).toEqual(['document_sent', 'signed', 'all_signed']);
    for (const secret of [a.token, b.token, ...k.codes(AMINA)]) expect(`${raw.evidence}`.split('"').includes(secret)).toBe(false);
    // The evidence is for documents:admin, and each look at it is on record. The record isn't another company's.
    for (const name of ['Clerk', 'Viewer', 'Editor']) expect((await k.who[name]!.c.get(`${url}/evidence`)).status, name).toBe(403);
    expect((await k.A.c.get(`${url}/evidence`)).status).toBe(200);
    expect((await events(e.id)).at(-1)).toBe('evidence_read');
    expect((await k.who['No clients']!.c.get(`${url}/record`)).status).toBe(404);
    for (const what of ['certificate', 'evidence']) for (const [user, co] of [[k.B.userId, k.B.companyId], [null, k.A.companyId], [k.who['No clients']!.id, k.A.companyId], [k.who.Nothing!.id, k.A.companyId]] as const) {
      expect((await k.sql(user, `select sign_read($1, $2)`, [e.id, what], co))?.code, `${what} ${user}`).toBe('42501');
    }
    expect((await k.sql(k.who.Clerk!.id, `select sign_read($1, 'evidence')`, [e.id]))?.code).toBe('42501');
    // The owner's audit log says it happened, without anybody's name or address.
    const log = JSON.stringify(await all(`select * from audit_log where action = 'signing.signed' and target_id = $1`, [e.id]));
    expect(log).not.toMatch(/amina|kilima|41\.90/i);
  });

  it('declined ends it for everyone; the sender hears why, the others only that it is over', async () => {
    const e = await go({ turns: 'any' });
    const a = await k.inside(AMINA);
    const b = await k.inside(BRIAN);
    expect(why(await a.decline(' '))).toEqual([400, 'REASON_NEEDED']);
    expect((await a.decline('My name is wrong')).body).toEqual({ declined: true });
    expect(await status(e.id)).toBe('declined');
    expect((await b.sign(b.typed())).status).toBe(404);
    expect((await b.file()).status).toBe(404);
    expect(await told(e.id, 'signing_declined')).toEqual([k.who.Clerk!.id]);
    expect((await k.who.Clerk!.c.get(`${k.A.base}/signing/${e.id}`)).body.signers[0]).toMatchObject({ state: 'declined', reason: 'My name is wrong' });
    k.mail.gone.length = 0;
    await k.kit.flush(); await k.work();
    expect(k.mail.gone.map((m) => m.message.to.address)).toEqual([BRIAN]);
    expect(k.mail.gone[0]!.message.text).toContain('Someone who was asked to sign declined.');
    expect(k.mail.gone[0]!.message.text).not.toContain('My name is wrong');
  });

  it('needs the document to have been sent to that browser; one called off between two steps stops them all', async () => {
    const e = await go();
    const token = k.links(AMINA)[0]!;
    const b = k.browser(token);
    await b.ask(); await k.kit.flush();
    await b.check(k.codes(AMINA)[0]!);
    const sha256 = (await one(`select encode(document_sha256, 'hex') as h from sign_envelopes where id = $1`, [e.id])).h;
    const body = { kind: 'typed', text: 'Amina', authorised: true, consentVersion: 1, sha256 };
    expect(why(await b.sign(body))).toEqual([401, 'CODE_NEEDED']);
    expect((await b.page()).status).toBe(200);
    expect((await b.sign(body)).status).toBe(401);
    expect(await k.sql(k.A.userId, `select sign_void($1, 'Because')`, [e.id])).toBeNull();
    for (const res of [await b.page(), await b.file(), await b.sign(body), await b.check('123456'), await b.ask(true)]) expect(why(res)).toEqual([404, 'NOT_FOUND']);
  });

  it('by SQL, as whoever owns the tables, rests on a pass that was shown the document, on a live link, spent on it now', async () => {
    const SIGN = `status = 'signed', signature_kind = 'typed', signature_text = 'A', authorised = true, consent_version = 1, seen_sha256 = (select document_sha256 from sign_envelopes e where e.id = envelope_id)`;
    const e = await go({ turns: 'any', work: false });
    const [amina, brian] = e.signers as [string, string];
    const sign = (id: string, first?: string) => refusal(() => k.asOwner(async (q) => { if (first) await q(first); return q(`update sign_signers set ${SIGN} where id = $1`, [id]); }));
    const spend = `update sign_passes set spent_at = now() where signer_id = '${amina}' and spent_at is null`;
    expect((await sign(amina))?.message).toMatch(/through their own link/);
    await k.ready(amina);
    expect((await sign(amina))?.message).toMatch(/through their own link/);
    expect((await sign(brian, spend))?.message).toMatch(/through their own link/);
    // Spent before, out of time, or never shown the document.
    await k.owns(spend);
    expect((await sign(amina, spend))?.message).toMatch(/through their own link/);
    for (const spoil of [`expires_at = now() - interval '1 second'`, `shown_at = null`]) {
      await k.ready(amina);
      await byHand(`update sign_passes set ${spoil} where signer_id = $1 and spent_at is null`, [amina]);
      expect((await sign(amina, spend))?.message, spoil).toMatch(/through their own link/);
      await byHand(`delete from sign_passes where signer_id = $1 and spent_at is null`, [amina]);
    }
    await k.ready(amina);
    await k.owns(`update sign_links set ended_at = now(), ended_why = 'over' where signer_id = $1`, [amina]);
    expect((await sign(amina, spend))?.message).toMatch(/through their own link/);
    expect(await k.decides(amina, SIGN)).toBeNull();
    // For the company nobody can yet, not even with a pass.
    const inside = await go({ work: false, turns: 'any', signers: [{ who: 'contact', contact_id: k.amina }, { who: 'member', user_id: k.A.userId }] });
    expect((await k.decides(inside.signers[1]!, SIGN))?.message).toMatch(/for the company yet/);
  });
});

describe('the tables behind it', () => {
  const TABLES = ['sign_checks', 'sign_links', 'sign_codes', 'sign_passes'];
  const PUBLIC = ['public_sign_open', 'public_sign_ask', 'public_sign_check', 'public_sign_page', 'public_sign_file', 'public_sign', 'public_sign_decline'];

  it('are open to no role of the API, whatever it switches on', async () => {
    for (const t of TABLES) for (const role of ['axyon_app', 'axyon_auth', 'axyon_public', 'axyon_worker', 'axyon_provisioner']) {
      expect(await one(`select has_table_privilege($1, $2, 'select, insert, update, delete, truncate') or has_any_column_privilege($1, $2, 'select, insert, update') as any`, [role, t]), `${role} ${t}`).toEqual({ any: false });
    }
    // The public role: these seven of this part's functions, and the worker's are the worker's.
    const mine = async (role: string) => (await all(`select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and (p.proname like 'sign\\_%' or p.proname like 'public\\_sign%') and has_function_privilege($1, p.oid, 'execute') order by 1`, [role])).map((r) => r.f);
    expect(await mine('axyon_public')).toEqual(expect.arrayContaining([...PUBLIC].sort()));
    for (const f of ['sign_enter', 'sign_freeze', 'sign_read', 'sign_mail', 'sign_words', 'sign_event', 'sign_void', 'sign_link_take', 'sign_stop', 'sign_tell', 'sign_end_links', 'sign_inside', 'sign_pass_for']) expect(await mine('axyon_public'), f).not.toContain(f);
    for (const f of [...PUBLIC, 'sign_link_take', 'sign_check_done', 'sign_tick', 'sign_enter', 'sign_freeze', 'sign_words']) expect(await mine('axyon_app'), f).not.toContain(f);
  });

  it('keep what was written: nothing goes, nothing opens again, for any writer', async () => {
    const e = await go();
    await k.inside(AMINA);
    for (const t of TABLES) for (const text of [`delete from ${t}`, `truncate ${t} cascade`]) expect((await refusal(() => k.kit.pg.query(text)))?.message, text).toMatch(/not allowed|never/);
    const no = async (text: string) => expect((await k.owns(text))?.code, text).toMatch(/^(42501|23514)$/);
    for (const set of [`token_hash = sha256('x')`, `signer_id = '${e.signers[1]}'`, `made_at = now()`, `mail_host = 'x'`, `message_id = gen_random_uuid()`]) await no(`update sign_links set ${set} where envelope_id = '${e.id}'`);
    for (const set of [`code_mac = sha256('x')`, `tries = 0`, `used_at = null`, `expires_at = now() + interval '1 day'`]) await no(`update sign_codes set ${set} where signer_id = '${e.signers[0]}'`);
    for (const set of [`shown_at = null`, `expires_at = now() + interval '1 day'`, `link_id = gen_random_uuid()`]) await no(`update sign_passes set ${set} where signer_id = '${e.signers[0]}'`);
    expect(await k.owns(`update sign_links set ended_at = now(), ended_why = 'over' where envelope_id = $1`, [e.id])).toBeNull();
    await no(`update sign_links set ended_at = null, ended_why = null where envelope_id = '${e.id}'`);
  });

  it('answer the public role nothing for a wrong, short or missing token, and leave nothing switched on', async () => {
    await go();
    const asPublic = (text: string, params: unknown[]) => k.kit.pg.transaction(async (tx) => {
      await tx.query('set local role axyon_public');
      const r = (await tx.query<any>(text, params)).rows[0]!;
      const left = (await tx.query<any>(`select current_setting('app.signing', true) as s, current_setting('app.company_id', true) as c`)).rows[0]!;
      return { r: r.r, left };
    });
    const good = createHash('sha256').update(k.links(AMINA)[0]!).digest();
    for (const hash of [randomBytes(32), Buffer.alloc(0), Buffer.alloc(31), null, good]) {
      const pass = randomBytes(32);
      for (const [text, params] of [[`select public_sign_open($1::bytea, null) as r`, [hash]], [`select public_sign_page($1::bytea, $2::bytea) as r`, [hash, pass]], [`select public_sign_file($1::bytea, $2::bytea, null, null) as r`, [hash, pass]],
        [`select public_sign($1::bytea, $2::bytea, '{}'::jsonb, null, null, null) as r`, [hash, pass]], [`select public_sign($1::bytea, null, '{}'::jsonb, null, null, null) as r`, [hash]], [`select public_sign_decline($1::bytea, $2::bytea, 'Because', null, null, null) as r`, [hash, pass]],
        [`select public_sign_check($1::bytea, $2::bytea, $2::bytea, null, null, null) as r`, [hash, pass]], [`select public_sign_ask($1::bytea, $2::bytea, true, null, null, null) as r`, [hash, pass]]] as [string, unknown[]][]) {
        const { r, left } = await asPublic(text, params);
        if (hash !== good) expect(r, text).toBeNull();
        else if (!/open|ask|check/.test(text)) expect(r, text).toBeNull();
        expect([left.s ?? '', left.c ?? ''], text).toEqual(['', '']);
      }
    }
    // The one that says where the email goes says it to the API, for a good link; no page repeats it.
    expect((await asPublic(`select public_sign_open($1::bytea, null)::text as r`, [good])).r).not.toContain(AMINA);
  });
});
