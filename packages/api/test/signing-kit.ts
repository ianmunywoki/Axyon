import { randomBytes } from 'node:crypto';
import type { Deps } from '../src/deps.js';
import type { MailMessage, MailServer } from '../src/mail/sender.js';
import { sendMailQueue } from '../src/services/messages.js';
import { runSigning } from '../src/services/signing-job.js';
import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/** What the signing tests share: a company with its email on, a client with people, and documents made from a template. */
export type Q = Parameters<Parameters<typeof asApp>[3]>[0];
type Mem = Awaited<ReturnType<typeof member>>;

/** The company's own mail server, and the platform's, which codes go from. */
const COMPANY_MAIL = 'mail.example.co.ke';
const PLATFORM_MAIL = 'mail.platform.example';

export async function signingKit(opts: { ordinaryOwner?: boolean } = { ordinaryOwner: true }) {
  /** Every email that went, by the server it was handed to; and what a server does with one: takes it, or throws. */
  const letters = { gone: [] as { server: MailServer; message: MailMessage }[], answer: (() => undefined) as (server: MailServer) => void };
  const own: Partial<Deps> = {
    signing: true, resolveHost: async () => ['8.8.8.8'], codeMail: { server: { host: PLATFORM_MAIL, port: 465, username: 'codes', password: 'x' }, from: 'codes@platform.example' },
    mail: { send: async (server, message) => { letters.answer(server); letters.gone.push({ server, message }); } },
  };
  const kit: Kit = await makeKit(Date.now(), own, opts);
  // These tests make many more documents than a company does in a minute, on a busy machine: the clocks run ahead.
  const clock = performance.now.bind(performance);
  let ahead = 0;
  performance.now = () => clock() + ahead;
  const tick = () => { kit.clock.ms += 30_000; ahead += 30_000; };
  const A = await onboard(kit, 'ian@duka.example', 'Duka Works Limited');
  const B = await onboard(kit, 'boss@other.example', 'Other Ltd');
  const who: Record<string, Mem> = {};
  const roles: Record<string, string[]> = {
    Clerk: ['documents:view', 'documents:create', 'clients:view'], 'No clients': ['documents:view', 'documents:create'],
    Editor: ['documents:view', 'documents:create', 'documents:edit', 'clients:view', 'clients:create', 'clients:edit'], Signer: ['documents:view', 'documents:approve'], Nothing: [],
  };
  for (const [name, grants] of Object.entries(roles)) {
    const { rows } = await kit.pg.query<{ id: string }>(`insert into roles (company_id, name, is_system) values ($1, $2, false) returning id`, [A.companyId, name]);
    for (const g of grants) await kit.pg.query(`insert into role_permissions (company_id, role_id, module, action) values ($1, $2, split_part($3, ':', 1), split_part($3, ':', 2))`, [A.companyId, rows[0]!.id, g]);
  }
  for (const role of [...Object.keys(roles), 'Viewer', 'Billing']) who[role] = await member(kit, A.companyId, `${role.toLowerCase().replace(' ', '.')}@duka.example`, role);
  const post = async (url: string, body: object, c = A.c, base = A.base) => {
    const res = await c.post(`${base}${url}`, body);
    if (res.status !== 201) throw new Error(`${url}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const mailOn = (companyId: string, on = true) => kit.pg.query(
    `insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ($1, $2, '${COMPANY_MAIL}', 465, 'x', $3, 'Duka', 'accounts@duka.co.ke')
     on conflict (company_id) do update set mode = excluded.mode`, [companyId, on ? 'smtp' : 'off', kit.deps.box.seal('made-up', `mail:${companyId}:password`)]);
  await mailOn(A.companyId);
  const client = (await post('/clients', { name: 'Kilima Ltd', kraPin: 'P051000001A' })).id as string;
  const other = (await post('/clients', { name: 'Other Client Ltd', kraPin: 'P051000002B' })).id as string;
  const contact = async (clientId: string, name: string, email: string | null, c = A.c) => (await post(`/clients/${clientId}/contacts`, { name, ...(email ? { email } : {}) }, c)).contact.id as string;
  const amina = await contact(client, 'Amina Wanjirũ', 'amina@kilima.example');
  const brian = await contact(client, 'Brian Otieno', 'brian@kilima.example');
  const stranger = await contact(other, 'Zed', 'zed@elsewhere.example');
  // As though they had been there a good while.
  await kit.pg.query(`alter table client_contacts disable trigger client_contacts_2_address`);
  await kit.pg.query(`update client_contacts set email_set_at = now() - interval '60 days'`);
  await kit.pg.query(`alter table client_contacts enable trigger client_contacts_2_address`);
  const template = (await post('/doc-templates', { kind: 'letter', name: 'Agreement', blocks: [{ type: 'paragraph', text: 'Between us and {{client.name}}.' }, { type: 'signature', party: 'client' }] })).id as string;
  let n = 0;
  /** A document made from a template, on the client. */
  const doc = async (c = A.c, input: object = { templateId: template, clientId: client }, on: object = { type: 'client', id: client }, more: object = {}) => {
    tick();
    const title = `Agreement ${++n}`;
    const look = await c.post(`${A.base}/made-documents/preview`, { ...input, title });
    if (look.status !== 200) throw new Error(JSON.stringify(look.body));
    return (await post('/made-documents', { ...input, title, on, fingerprint: look.body.fingerprint, ...more }, c)).file.id as string;
  };
  const ask = (file: string, more: object = {}) => ({ attachmentId: file, turns: 'in_turn', signers: [{ who: 'contact', contactId: amina }, { who: 'member', userId: A.userId }], ...more });
  const plan = (c: Mem['c'], body: object) => { tick(); return c.post(`${A.base}/signing/plan`, body); };
  const send = async (c: Mem['c'], body: object, more: object = {}) => {
    const p = await plan(c, body);
    if (p.status !== 200) return p;
    tick();
    return c.post(`${A.base}/signing`, { ...body, stamp: p.body.stamp, limitsRead: p.body.limits.version, ...more });
  };
  const sent = async (c = A.c, body?: object) => {
    const res = await send(c, body ?? ask(await doc(c)));
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    return res.body as { id: string; fileId: string; signers: { id: string }[] };
  };
  let first: string | null = null;
  /** The same document over again, copied in the database, so that nothing is drawn. */
  const copy = async () => {
    first ??= await doc();
    const id = kit.deps.newId();
    await kit.pg.transaction(async (tx) => {
      await tx.exec('set local session_replication_role = replica');
      const clone = (table: string, where: string, change: string) => tx.query(`insert into ${table} select (jsonb_populate_record(t, to_jsonb(t) || ${change})).* from ${table} t where ${where} = $1`, [first]);
      await clone('attachments', 'id', `jsonb_build_object('id', '${id}', 'version_of', '${id}', 'added_at', now())`);
      await tx.query(`insert into attachment_blobs (attachment_id, company_id, bytes) select $2, company_id, bytes from attachment_blobs where attachment_id = $1`, [first, id]);
      await clone('generated_documents', 'attachment_id', `jsonb_build_object('id', gen_random_uuid(), 'attachment_id', '${id}')`);
    });
    return id;
  };
  const sql = (user: string | null, text: string, params: unknown[] = [], companyId = A.companyId) => refusal(() => asApp(kit, companyId, user, (q) => q(text, params)));
  /** The same, as the role that owns the tables, with everything it can switch on switched on. */
  const asOwner = <T>(fn: (q: Q) => Promise<T>, companyId = A.companyId) => kit.pg.transaction(async (tx) => {
    if (opts.ordinaryOwner) await tx.query('set local role axyon_owner');
    await tx.query(`select set_config('app.company_id', $1, true), set_config('app.user_id', '', true), set_config('app.signing', 'on', true), set_config('app.attachment_usage', 'on', true), set_config('app.attachment_space', 'on', true)`, [companyId]);
    return fn((text, params) => tx.query(text, params) as never);
  });
  const owns = (text: string, params: unknown[] = []) => refusal(() => asOwner((q) => q(text, params)));
  /** What system work does by itself, then the emails it queued. */
  const work = async (companyId = A.companyId) => { const r = await runSigning(kit.deps, companyId); await sendMailQueue(kit.deps, companyId); return r; };
  /** The links that went to an address, oldest first: the emails are the only place a token is. */
  const links = (address: string) => letters.gone.filter((m) => m.message.to.address === address && m.server.host === COMPANY_MAIL).flatMap((m) => /\/sign\/([A-Za-z0-9_-]+)/.exec(m.message.text)?.[1] ?? []);
  const codes = (address: string) => letters.gone.filter((m) => m.message.to.address === address && m.server.host === PLATFORM_MAIL).map((m) => /\b(\d{6})\b/.exec(m.message.text)![1]!);
  /** A signer's browser at one link. It keeps the cookies it is given. */
  const browser = (token: string, more: { cookie?: string; ip?: string } = {}) => {
    const jar = new Map<string, string>();
    const ip = more.ip ?? `41.90.${1 + Math.floor(n / 250) % 250}.${1 + (n++ % 250)}`;
    const req = async (method: 'GET' | 'POST', path: string, payload?: object) => {
      const cookie = [...(more.cookie ? [more.cookie] : []), ...[...jar].map(([a, b]) => `${a}=${b}`)].join('; ');
      const res = await kit.app.inject({ method, url: `/v1/public/signing/${token}${path}`, remoteAddress: ip, headers: { 'user-agent': 'Firefox on a phone', ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}) });
      for (const c of res.cookies) if (c.value) jar.set(c.name, c.value); else jar.delete(c.name);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.statusCode, headers: res.headers, raw: res.rawPayload, cookies: res.cookies, body: (String(res.headers['content-type']).includes('json') ? res.json() : undefined) as any };
    };
    return { jar, ip, open: () => req('GET', ''), ask: (again = false) => req('POST', '/code', { again }), check: (code: string) => req('POST', '/code/check', { code }), page: () => req('GET', '/document'), file: () => req('GET', '/file'),
      sign: (body: object) => req('POST', '/sign', body), decline: (reason: string) => req('POST', '/decline', { reason }) };
  };
  /** The same browser once its code was right and the document was sent to it. */
  const inside = async (address: string, token = links(address).at(-1)!) => {
    const b = browser(token);
    const asked = await b.ask();
    if (asked.status !== 200) throw new Error(JSON.stringify(asked.body));
    await kit.flush();
    const right = await b.check(codes(address).at(-1)!);
    if (right.status !== 200) throw new Error(JSON.stringify(right.body));
    const page = (await b.page()).body;
    const { createHash } = await import('node:crypto');
    const sha256 = createHash('sha256').update((await b.file()).raw).digest('hex');
    return { ...b, token, view: page, typed: (more: object = {}) => ({ kind: 'typed', text: page.name, authorised: true, consentVersion: page.consent.version, sha256, ...more }) };
  };
  /** By SQL: a live link, a right code and a pass that was sent the document, for one signer. A decision rests on these. */
  const ready = (signer: string) => kit.pg.query(`
    with s as (select * from sign_signers where id = $1),
         l as (insert into sign_links (company_id, envelope_id, signer_id, kind, token_hash, mail_version, mail_host, mail_from, mail_set_at) select company_id, envelope_id, id, 'request', $2, 1, 'm.example', 'a@b.example', now() from s returning *),
         c as (insert into sign_codes (company_id, signer_id, link_id, code_mac, used_at) select company_id, signer_id, id, $3, now() from l returning *)
    select 1 from l, c`, [signer, randomBytes(32), randomBytes(32)]).then(() => kit.pg.query(`
    insert into sign_passes (pass_hash, company_id, link_id, signer_id, code_id, shown_at) select $2, company_id, link_id, signer_id, id, now() from sign_codes where signer_id = $1 order by asked_at desc limit 1`, [signer, randomBytes(32)]));
  /** A signer's row changed by the role that owns the tables, with a pass spent on it as the signing page does. */
  const decides = async (signer: string, set: string) => {
    await ready(signer);
    return refusal(() => asOwner(async (q) => { await q(`update sign_passes set spent_at = now() where signer_id = $1 and spent_at is null`, [signer]); return q(`update sign_signers set ${set} where id = $1`, [signer]); }));
  };
  return { work, links, codes, browser, inside, ready, decides, mail: letters, kit, A, B, who, client, other, amina, brian, stranger, template, contact, doc, copy, ask, plan, send, sent, sql, asOwner, owns, mailOn, post };
}
export type SigningKit = Awaited<ReturnType<typeof signingKit>>;

/** An envelope and its signers by SQL, as a person, in one step. */
export function rawSend(k: SigningKit, user: string, file: string, change: { envelope?: Record<string, unknown>; signers?: Record<string, unknown>[]; companyId?: string; id?: string } = {}) {
  const companyId = change.companyId ?? k.A.companyId;
  const id = change.id ?? k.kit.deps.newId();
  const put = (q: Q, table: string, row: Record<string, unknown>) => q(`insert into ${table} (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  return refusal(() => asApp(k.kit, companyId, user, async (q) => {
    await put(q, 'sign_envelopes', { id, company_id: companyId, title: 'By hand', attachment_id: file, turns: 'any', limits_version: 1, expires_days: 30, ...change.envelope });
    for (const [n, s] of (change.signers ?? [{ who: 'contact', contact_id: k.amina }]).entries()) await put(q, 'sign_signers', { id: k.kit.deps.newId(), company_id: companyId, envelope_id: id, position: n + 1, ...s });
    // As at the end of the transaction.
    await q(`set constraints all immediate`);
    return { rows: [] };
  }));
}

/** One that is out: to Amina, then Brian, in turn. */
export async function out(k: SigningKit, user = k.A.userId) {
  const file = await k.copy();
  const id = k.kit.deps.newId();
  const said = await rawSend(k, user, file, { id, envelope: { turns: 'in_turn' }, signers: [{ who: 'contact', contact_id: k.amina }, { who: 'contact', contact_id: k.brian }] });
  if (said) throw new Error(said.message);
  const { rows } = await k.kit.pg.query<{ id: string }>(`select id from sign_signers where envelope_id = $1 order by position`, [id]);
  return { id, fileId: file, signers: rows };
}
