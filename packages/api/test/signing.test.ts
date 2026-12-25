import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawsTheSame } from '../src/services/doc-merge.js';
import { loadActor } from '../src/services/permissions.js';
import { codeMailFromEnv, describeSigning, signingFromEnv, signingProblems, unreadSigningTexts } from '../src/signing-switch.js';
import { makeKit, onboard } from './gate2-kit.js';
import { signingKit, type SigningKit } from './signing-kit.js';

// Documents out for signature, part 1 (DOC-3): what the API says and refuses. The same rules by plain SQL are in
// signing-guards.test.ts. The migrations run as an ordinary owner, as in production.
let k: SigningKit;
// Some of these draw a dozen documents, on a busy machine.
vi.setConfig({ testTimeout: 30_000 });
const code = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body?.error?.code];
const get = (c: SigningKit['A']['c'], url: string) => c.get(`${k.A.base}${url}`);

beforeAll(async () => { k = await signingKit(); }, 180_000);
afterAll(async () => { await k?.kit.close(); });
beforeEach(() => { k.kit.clock.ms += 61_000; });

describe('the switch', () => {
  it('is off unless it says on, and anything else stops the server', () => {
    for (const env of [{}, { AXYON_SIGNING: '' }, { AXYON_SIGNING: 'off' }]) expect(signingFromEnv(env)).toBe(false);
    expect(signingFromEnv({ AXYON_SIGNING: 'on' })).toBe(true);
    for (const slip of ['yes', 'On', ' on', '1', 'true']) expect(() => signingFromEnv({ AXYON_SIGNING: slip })).toThrow(/AXYON_SIGNING/);
    expect(describeSigning(false)).toMatch(/off/);
  });

  it('can’t be on for real people while a part is missing, or while no advocate has read the words', async () => {
    const db = k.kit.deps.db;
    const codeMail = k.kit.deps.codeMail;
    expect(await signingProblems(db, null)).toEqual([expect.stringMatching(/isn’t finished/), expect.stringMatching(/no mail server for the codes/), expect.stringMatching(/no advocate has read .*consent, limits, statement/)]);
    expect(await signingProblems(db, codeMail)).toHaveLength(2);
    expect(await signingProblems(db, null, true)).toHaveLength(2);
    expect(await signingProblems(db, codeMail, true)).toEqual([expect.stringMatching(/no advocate/)]);
    await k.kit.pg.exec('begin');
    try {
      await k.kit.pg.exec(`update sign_texts set checked_by_advocate_on = current_date`);
      expect((await k.kit.pg.query(`select 1 from sign_texts where checked_by_advocate_on is null`)).rows).toEqual([]);
      // New wording is unread again, whatever was read before.
      await k.kit.pg.exec(`insert into sign_texts (kind, version, body) values ('consent', 2, 'New words')`);
      expect((await k.kit.pg.query<{ kind: string }>(`select t.kind from sign_texts t where t.checked_by_advocate_on is null and t.version = sign_text_version(t.kind)`)).rows).toEqual([{ kind: 'consent' }]);
    } finally { await k.kit.pg.exec('rollback'); }
    expect(await unreadSigningTexts(db)).toEqual(['consent', 'limits', 'statement']);
  });

  it('takes the whole of a mail server for codes, or none, and never repeats what it was given', () => {
    const env = { AXYON_CODE_MAIL_HOST: 'mail.axyon.example', AXYON_CODE_MAIL_PORT: '465', AXYON_CODE_MAIL_USER: 'codes', AXYON_CODE_MAIL_PASSWORD: 'made-up-word', AXYON_CODE_MAIL_FROM: 'codes@axyon.example' };
    expect(codeMailFromEnv({})).toBeNull();
    expect(codeMailFromEnv({ AXYON_CODE_MAIL_PORT: '465' })).toBeNull();
    expect(codeMailFromEnv(env)).toEqual({ server: { host: 'mail.axyon.example', port: 465, username: 'codes', password: 'made-up-word' }, from: 'codes@axyon.example' });
    for (const [name, value] of [['HOST', ''], ['HOST', '10.0.0.1'], ['PORT', '25'], ['PORT', ''], ['USER', ''], ['PASSWORD', ''], ['FROM', 'codes'], ['FROM', 'A <a@b.example>']] as const) {
      const said = (() => { try { codeMailFromEnv({ ...env, [`AXYON_CODE_MAIL_${name}`]: value }); return 'taken'; } catch (err) { return (err as Error).message; } })();
      expect(said, name).toMatch(/must all be set/);
      expect(said).not.toMatch(/made-up-word|10\.0/);
    }
  });

  it('off: nothing can be planned or sent, and what is out can still be read', async () => {
    const off = await makeKit(Date.now());
    try {
      const o = await onboard(off, 'x@off.example', 'Off Ltd');
      for (const url of ['/signing/plan', '/signing']) expect((await o.c.post(`${o.base}${url}`, {})).status, url).toBe(404);
      expect((await o.c.get(`${o.base}/signing`)).body).toEqual({ signings: [], more: false });
    } finally { await off.close(); }
  }, 120_000);
});

describe('the words', () => {
  it('never claim what isn’t settled, and say that they are drafts', async () => {
    const { rows } = await k.kit.pg.query<{ kind: string; body: string; checked_by_advocate_on: null }>(`select kind, body, checked_by_advocate_on from sign_texts`);
    expect(rows.map((r) => r.checked_by_advocate_on)).toEqual([null, null, null, null]);
    for (const { kind, body } of rows) {
      const plain = body.replace(/doesn't prove/g, '').replace('does not claim that this is an "advanced electronic signature"', '');
      expect(plain, kind).not.toMatch(/binding|\bvalid|\bproof\b|\bproves?\b|verified|authenticated|tamper-proof|\bsecure|compliant|guaranteed|\boriginal\b|advanced|legally|\breceived\b|\bdelivered\b/i);
    }
    const p = await k.plan(k.A.c, k.ask(await k.doc()));
    expect([p.body.limits.draft, p.body.consent.draft]).toEqual([true, true]);
  });
});

describe('planning', () => {
  it('shows who, at which address, and who gave it; takes nothing but the choice from the caller; writes nothing', async () => {
    const file = await k.doc();
    const res = await k.plan(k.A.c, { ...k.ask(file), signers: [{ who: 'contact', contactId: k.amina, name: 'Mallory', address: 'm@evil.example', forName: 'Evil' }, { who: 'member', userId: k.A.userId, address: 'x@y.example' }], status: 'signed', documentSha256: 'x' });
    expect(res.status).toBe(200);
    expect(res.body.signers).toMatchObject([
      { position: 1, who: 'contact', name: 'Amina Wanjirũ', forName: 'Kilima Ltd', address: 'amina@kilima.example', addressBy: 'Ian Owner' },
      { position: 2, who: 'member', name: 'Ian Owner', forName: 'Duka Works Limited', address: 'ian@duka.example' }]);
    expect(res.body).toMatchObject({ expiresDays: 30, unreviewed: false, warnings: [] });
    expect(JSON.stringify(res.body)).not.toMatch(/evil|mallory/i);
    expect((await get(k.A.c, '/signing')).body.signings).toEqual([]);
  });

  it('points out an address that is new, one’s own doing, typed, unknown, or at our own domain', async () => {
    const file = await k.doc();
    const fresh = await k.contact(k.client, 'New Person', 'new@kilima.example', k.who.Editor!.c);
    const warned = async (c: SigningKit['A']['c'], signer: object) => (await k.plan(c, k.ask(file, { signers: [signer] }))).body.signers[0].warnings;
    expect(await warned(k.who.Editor!.c, { who: 'contact', contactId: fresh })).toEqual(['address_new', 'address_yours']);
    expect(await warned(k.A.c, { who: 'contact', contactId: fresh })).toEqual(['address_new']);
    expect(await warned(k.who.Clerk!.c, { who: 'contact', contactId: k.amina })).toEqual([]);
    expect(await warned(k.A.c, { who: 'other', name: 'S', forName: 'S Ltd', address: 'accounts@duka.example' })).toEqual(['address_typed', 'address_like_ours']);
  });

  it('refuses, in words, whatever can’t be sent', async () => {
    const file = await k.doc();
    const no = async (more: object, c = k.A.c) => code(await k.plan(c, k.ask(file, more)));
    expect(await no({ signers: [] })).toEqual([400, 'SIGNERS_NEEDED']);
    expect(await no({ signers: Array.from({ length: 11 }, (_, i) => ({ who: 'other', name: 'N', forName: 'N', address: `n${i}@x.example` })) })).toEqual([400, 'SIGNERS_NEEDED']);
    expect(await no({ signers: [{ who: 'member', userId: k.A.userId }] })).toEqual([400, 'NOBODY_OUTSIDE']);
    expect(await no({ signers: [{ who: 'contact', contactId: k.stranger }] })).toEqual([400, 'OTHER_CLIENT']);
    expect(await no({ signers: [{ who: 'contact', contactId: k.amina }, { who: 'member', userId: k.who.Clerk!.id }] })).toEqual([400, 'CANT_SIGN']);
    // A member's own mailbox, however it is written, and the same person twice.
    for (const address of ['clerk@duka.example', 'Clerk+private@Duka.example']) expect(await no({ signers: [{ who: 'other', name: 'Client', forName: 'Kilima', address }] }), address).toEqual([400, 'OWN_PEOPLE']);
    expect(await no({ signers: [{ who: 'contact', contactId: k.amina }, { who: 'other', name: 'A', forName: 'A', address: 'amina+2@kilima.example' }] })).toEqual([400, 'TWICE']);
    for (const address of ['', 'no', 'a@b.example, c@d.example', 'a@b.example\nBcc: x@y.example', 'A <a@b.example>']) expect(await no({ signers: [{ who: 'other', name: 'A', forName: 'A', address }] }), address).toEqual([400, 'INVALID_EMAIL']);
    expect(await no({ signers: [{ who: 'other', name: 'A\nB', forName: 'A', address: 'a@b.example' }] })).toEqual([400, 'INVALID_TEXT']);
    expect(await no({ turns: 'both' })).toEqual([400, 'INVALID_ORDER']);
    for (const expiresDays of [0, 91, 1.5, '30']) expect(await no({ expiresDays }), String(expiresDays)).toEqual([400, 'INVALID_DAYS']);
    expect(await no({ message: 'x'.repeat(1001) })).toEqual([400, 'TOO_LONG']);
    expect(await no({ title: 'x'.repeat(151) })).toEqual([400, 'TOO_LONG']);
    const nobody = await k.contact(k.client, 'No Address', null);
    expect(await no({ signers: [{ who: 'contact', contactId: nobody }] })).toEqual([400, 'NO_ADDRESS']);
    expect(await no({ signers: [{ who: 'contact', contactId: k.A.userId }] })).toEqual([404, 'NOT_FOUND']);
    // Refused before the contact is looked for.
    expect(await no({ signers: [{ who: 'contact', contactId: k.A.userId }] }, k.who['No clients']!.c)).toEqual([403, 'FORBIDDEN']);
  });

  it('sends only what Axyon made, as it made it', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%%EOF').toString('base64');
    const mine = (await k.post('/attachments', { on: 'client', id: k.client, name: 'mine.pdf', data: pdf })).id;
    expect(code(await k.plan(k.A.c, k.ask(mine)))).toEqual([400, 'NOT_OURS']);
    // A version added by hand to one Axyon made.
    const file = await k.doc();
    const second = (await k.post('/attachments', { on: 'client', id: k.client, name: 'v2.pdf', data: pdf, versionOf: file })).id;
    expect(code(await k.plan(k.A.c, k.ask(second)))).toEqual([400, 'NOT_OURS']);
    expect((await k.plan(k.A.c, k.ask(file))).body.warnings).toEqual(['newer_version']);
    expect(code(await k.plan(k.A.c, k.ask(k.A.userId)))).toEqual([404, 'NOT_FOUND']);
  });

  it('draws the document again and refuses one that comes out differently', async () => {
    const file = await k.doc();
    const same = () => drawsTheSame((fn) => k.kit.deps.db.run('axyon_app', { companyId: k.A.companyId, userId: k.A.userId }, async (sql) => fn(sql, await loadActor(sql, k.A.companyId, k.A.userId))), file);
    expect(await same()).toBe(true);
    // Words stored by SQL that aren't the file's.
    await k.kit.pg.exec(`set session_replication_role = replica`);
    await k.kit.pg.query(`update generated_documents set resolved = jsonb_set(resolved, '{doc,blocks,0,text}', '"Between us and somebody else."') where attachment_id = $1`, [file]);
    await k.kit.pg.exec(`set session_replication_role = origin`);
    expect(await same()).toBe(false);
    expect(code(await k.plan(k.A.c, k.ask(file)))).toEqual([409, 'MAKE_IT_AGAIN']);
    expect(code(await k.send(k.A.c, k.ask(file)))).toEqual([409, 'MAKE_IT_AGAIN']);
  });

  it('needs the company’s email to be on', async () => {
    const file = await k.doc();
    await k.mailOn(k.A.companyId, false);
    try { expect(code(await k.plan(k.A.c, k.ask(file)))).toEqual([409, 'EMAIL_OFF']); } finally { await k.mailOn(k.A.companyId); }
  });
});

describe('sending', () => {
  it('records what was shown, once, and makes no link and no email while the sender waits', async () => {
    const file = await k.doc();
    const res = await k.send(k.A.c, k.ask(file, { message: 'Please read clause 2.' }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ state: 'sent', fileId: file, message: 'Please read clause 2.', sentBy: { name: 'Ian Owner' }, draftWording: true, canCallOff: true, ended: null,
      signers: [{ position: 1, name: 'Amina Wanjirũ', address: 'amina@kilima.example', state: 'waiting', next: true }, { position: 2, who: 'member', next: false }], events: [{ kind: 'sent', by: 'Ian Owner' }] });
    expect(code(await k.send(k.A.c, k.ask(file)))).toEqual([409, 'ALREADY_OUT']);
    expect((await k.kit.pg.query(`select 1 from outbound_messages`)).rows).toEqual([]);
    const { rows: [e] } = await k.kit.pg.query<{ same: boolean; none: boolean }>(
      `select e.document_sha256 = sha256(b.bytes) as same, a.link_made_at is null as none from sign_envelopes e join attachments a on a.id = e.attachment_id join attachment_blobs b on b.attachment_id = a.id where e.id = $1`, [res.body.id]);
    expect(e).toEqual({ same: true, none: true });
    const { rows: [log] } = await k.kit.pg.query<{ detail: object }>(`select detail from audit_log where action = 'signing.sent' and target_id = $1`, [res.body.id]);
    expect(JSON.stringify(log!.detail)).not.toMatch(/amina|kilima|agreement/i);
  });

  it('refuses when anything shown has changed, and without the list having been read', async () => {
    const file = await k.doc();
    const body = k.ask(file, { signers: [{ who: 'contact', contactId: k.brian }] });
    const p = (await k.plan(k.A.c, body)).body;
    const go = (more: object) => k.A.c.post(`${k.A.base}/signing`, { ...body, stamp: p.stamp, limitsRead: 1, ...more });
    expect(code(await go({ stamp: undefined }))).toEqual([400, 'LOOK_FIRST']);
    expect(code(await go({ limitsRead: undefined }))).toEqual([400, 'READ_THE_LIST']);
    expect(code(await go({ limitsRead: 2 }))).toEqual([400, 'READ_THE_LIST']);
    expect(code(await go({ message: 'Now with a message' }))).toEqual([409, 'CHANGED_SINCE']);
    expect((await k.A.c.put(`${k.A.base}/clients/${k.client}/contacts/${k.brian}`, { name: 'Brian Otieno', email: 'brian2@kilima.example' })).status).toBe(200);
    expect(code(await go({}))).toEqual([409, 'CHANGED_SINCE']);
    expect((await get(k.A.c, '/signing')).body.signings.filter((s: { fileId: string }) => s.fileId === file)).toEqual([]);
  });

  it('asks again when no advocate has read the contract', async () => {
    const t = (await k.post('/doc-templates', { kind: 'nda', name: 'Quiet', blocks: [{ type: 'paragraph', text: 'Say nothing, {{client.name}}.' }] })).id;
    const file = await k.doc(k.A.c, { templateId: t, clientId: k.client }, { type: 'client', id: k.client }, { unreviewedIsFine: true });
    expect(code(await k.send(k.A.c, k.ask(file)))).toEqual([400, 'CONFIRM_NEEDED']);
    const res = await k.send(k.A.c, k.ask(file), { unreviewedIsFine: true });
    expect([res.status, res.body.unreviewed]).toEqual([201, true]);
  });

  it('tells the owner at once when a sender gave the address, and not when the owner sends', async () => {
    const told = async (id: string) => (await k.kit.pg.query(`select 1 from notices where kind = 'signing_address' and subject_id = $1 and user_id = $2`, [id, k.A.userId])).rows.length;
    const fresh = await k.contact(k.client, 'Quick', 'quick@private.example', k.who.Editor!.c);
    const one = async (c: SigningKit['A']['c'], signer: object) => told((await k.sent(c, k.ask(await k.doc(k.A.c), { signers: [signer] }))).id);
    expect(await one(k.who.Editor!.c, { who: 'contact', contactId: fresh })).toBe(1);
    expect(await one(k.who.Clerk!.c, { who: 'other', name: 'T', forName: 'T Ltd', address: 't@typed.example' })).toBe(1);
    expect(await one(k.who.Clerk!.c, { who: 'contact', contactId: fresh })).toBe(0);
    expect(await one(k.A.c, { who: 'other', name: 'T', forName: 'T Ltd', address: 't@typed.example' })).toBe(0);
  });
});

describe('seeing what is out', () => {
  it('is for documents:view, among files one can see; a quote’s document stays with those who see quotes', async () => {
    const line = { description: 'Cabling', quantity: 1, rate: 10_000_00, vat: 'standard', account: '4010' };
    const today = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
    const quote = (await k.post('/quotes', { clientId: k.client, issueDate: today, lines: [line] })).id;
    const t = (await k.post('/doc-templates', { kind: 'proposal', name: 'Offer', blocks: [{ type: 'paragraph', text: 'For {{quote.total}}' }] })).id;
    const file = await k.doc(k.A.c, { templateId: t, quoteId: quote }, { type: 'library', id: null });
    const s = await k.sent(k.A.c, k.ask(file, { signers: [{ who: 'contact', contactId: k.amina }] }));
    // Someone with documents:view and create but no sight of quotes, and someone with both.
    for (const [name, sees] of [['Clerk', false], ['Editor', false], ['Billing', true], ['Viewer', true]] as const) {
      const c = k.who[name]!.c;
      expect((await get(c, `/signing/${s.id}`)).status, name).toBe(sees ? 200 : 404);
      expect((await get(c, '/signing')).body.signings.some((x: { id: string }) => x.id === s.id), name).toBe(sees);
    }
    expect(code(await k.plan(k.who.Clerk!.c, k.ask(file)))).toEqual([404, 'NOT_FOUND']);
    expect((await get(k.who.Nothing!.c, '/signing')).status).toBe(403);
    // documents:edit isn't enough for one they can't see.
    expect((await k.who.Editor!.c.post(`${k.A.base}/signing/${s.id}/call-off`, { reason: 'No reason' })).status).toBe(404);
    expect((await k.B.c.get(`${k.B.base}/signing/${s.id}`)).status).toBe(404);
    expect((await k.B.c.get(`${k.A.base}/signing/${s.id}`)).status).toBeGreaterThanOrEqual(403);
  });

  it('gives an address in full only to whoever may see clients, or sent it', async () => {
    const file = await k.doc(k.A.c, { templateId: (await k.post('/doc-templates', { kind: 'letter', name: 'Plain', blocks: [{ type: 'paragraph', text: 'Hello' }] })).id }, { type: 'library', id: null });
    const s = await k.sent(k.A.c, k.ask(file));
    const seen = async (name: string) => (await get(k.who[name]!.c, `/signing/${s.id}`)).body.signers[0].address;
    expect(await seen('Clerk')).toBe('amina@kilima.example');
    expect(await seen('No clients')).toBe('am…@kilima.example');
    expect(code(await get(k.A.c, '/signing?state=lost'))).toEqual([400, 'INVALID_STATE']);
  });

  it('reads as expired once its time is up, before the worker has come round', async () => {
    const s = await k.sent();
    await k.kit.pg.exec(`set session_replication_role = replica`);
    await k.kit.pg.query(`update sign_envelopes set expires_at = now() - interval '1 minute' where id = $1`, [s.id]);
    await k.kit.pg.exec(`set session_replication_role = origin`);
    // It can still be called off, which frees the file at once (review of c821b57, L1): until the worker ends it, once.
    expect((await get(k.A.c, `/signing/${s.id}`)).body).toMatchObject({ state: 'expired', canCallOff: true });
    expect((await get(k.A.c, '/signing?state=expired')).body.signings.map((x: { id: string }) => x.id)).toContain(s.id);
    expect((await k.A.c.post(`${k.A.base}/signing/${s.id}/call-off`, { reason: 'Too late' })).body).toMatchObject({ state: 'voided', canCallOff: false });
    expect(code(await k.A.c.post(`${k.A.base}/signing/${s.id}/call-off`, { reason: 'Too late' }))).toEqual([409, 'NOT_OUT']);
  });
});

describe('calling off', () => {
  const off = (c: SigningKit['A']['c'], id: string, reason: unknown = 'Wrong price') => c.post(`${k.A.base}/signing/${id}/call-off`, { reason });

  it('is for whoever sent it, or documents:edit, with a reason, once', async () => {
    const s = await k.sent(k.who.Clerk!.c, k.ask(await k.doc()));
    for (const name of ['Viewer', 'Signer', 'Nothing']) expect((await off(k.who[name]!.c, s.id)).status, name).toBe(403);
    expect((await off(k.who['No clients']!.c, s.id)).status).toBe(404); // The client's file isn't theirs to see.
    for (const reason of ['', '  ', 'no', 5]) expect(code(await off(k.who.Clerk!.c, s.id, reason)), String(reason)).toEqual([400, 'REASON_NEEDED']);
    const res = await off(k.who.Clerk!.c, s.id);
    expect(res.body).toMatchObject({ state: 'voided', canCallOff: false, ended: { by: 'clerk', reason: 'Wrong price' }, events: [{ kind: 'sent' }, { kind: 'voided', by: 'clerk' }] });
    expect(code(await off(k.A.c, s.id))).toEqual([409, 'NOT_OUT']);
    // Then the same document can go out again.
    const again = await k.sent(k.who.Clerk!.c, k.ask(s.fileId));
    expect((await off(k.who.Editor!.c, again.id)).status).toBe(200);
  });

  it('stays possible while signing is switched off', async () => {
    const s = await k.sent();
    const { buildApp } = await import('../src/app.js');
    const app = buildApp({ ...k.kit.deps, signing: false });
    try {
      const res = await app.inject({ method: 'POST', url: `${k.A.base}/signing/${s.id}/call-off`, payload: { reason: 'Switched off' }, headers: { cookie: `axyon_session=${k.A.c.cookie}` } });
      expect([res.statusCode, res.json().state]).toEqual([200, 'voided']);
    } finally { await app.close(); }
  });
});

describe('the file', () => {
  it('stays while it is out, whoever asks and however; then goes as any other', async () => {
    const s = await k.sent();
    const url = `${k.A.base}/attachments/${s.fileId}`;
    expect(code(await k.A.c.req('DELETE', url))).toEqual([409, 'OUT_FOR_SIGNATURE']);
    expect(code(await k.A.c.post(`${url}/take-back`))).toEqual([409, 'OUT_FOR_SIGNATURE']);
    expect(code(await k.A.c.post(`${url}/mistake`, { reason: 'Mistake', confirmed: true }))).toEqual([409, 'OUT_FOR_SIGNATURE']);
    expect((await k.A.c.get(`${url}/file`)).status).toBe(200);
    await k.A.c.post(`${k.A.base}/signing/${s.id}/call-off`, { reason: 'Wrong price' });
    expect((await k.A.c.post(`${url}/mistake`, { reason: 'Names a patient', confirmed: true })).status).toBe(200);
    // The names, addresses and words went with it. What is left says who cleared them, when and why.
    const left = (await get(k.A.c, `/signing/${s.id}`)).body;
    expect(left).toMatchObject({ state: 'voided', cleared: true, title: null, message: null, ended: { reason: null }, signers: [{ name: null, address: null, forName: null }, { name: null, address: null }] });
    expect(left.events.map((e: { kind: string }) => e.kind)).toEqual(['sent', 'voided', 'cleared']);
    const { rows: [e] } = await k.kit.pg.query<{ cleared_why: string; by: string }>(`select cleared_why, cleared_by as by from sign_envelopes where id = $1`, [s.id]);
    expect(e).toEqual({ cleared_why: 'The file was taken out: Names a patient', by: k.A.userId });
    expect(JSON.stringify((await k.kit.pg.query(`select to_jsonb(e) as e, (select jsonb_agg(s) from sign_signers s where s.envelope_id = e.id) as s from sign_envelopes e where e.id = $1`, [s.id])).rows)).not.toMatch(/amina|kilima|agreement/i);
  });

  it('counts as with a client once a link was made (part 2), and nobody can say so for it', async () => {
    const file = await k.doc();
    await k.asOwner((q) => q(`update attachments set link_made_at = now() where id = $1`, [file]));
    expect(code(await k.A.c.post(`${k.A.base}/attachments/${file}/take-back`))).toEqual([409, 'FILE_SENT']);
    expect((await k.sql(k.A.userId, `update attachments set link_made_at = null where id = $1`, [file]))?.code).toBe('42501');
  });
});
