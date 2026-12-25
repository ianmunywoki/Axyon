import { asApp, makeKit, member, onboard, refusal, type Kit } from './gate2-kit.js';

/** What the signing tests share: a company with its email on, a client with people, and documents made from a template. */
export type Q = Parameters<Parameters<typeof asApp>[3]>[0];
type Mem = Awaited<ReturnType<typeof member>>;

export async function signingKit(opts: { ordinaryOwner?: boolean } = { ordinaryOwner: true }) {
  const kit: Kit = await makeKit(Date.now(), { signing: true }, opts);
  // These tests make many more documents than a company does in a minute, on a busy machine: the clocks run ahead.
  const clock = performance.now.bind(performance);
  let ahead = 0;
  performance.now = () => clock() + ahead;
  const tick = () => { kit.clock.ms += 15_000; ahead += 15_000; };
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
    `insert into mail_settings (company_id, mode, host, port, username, password_sealed, from_name, from_address) values ($1, $2, 'mail.example.co.ke', 465, 'x', 'v1.a.b.c', 'Duka', 'accounts@duka.co.ke')
     on conflict (company_id) do update set mode = excluded.mode`, [companyId, on ? 'smtp' : 'off']);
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
  return { kit, A, B, who, client, other, amina, brian, stranger, template, contact, doc, copy, ask, plan, send, sent, sql, asOwner, owns, mailOn, post };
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

/** One that is out: to Amina, then the owner for the company, in turn. */
export async function out(k: SigningKit, user = k.A.userId) {
  const file = await k.copy();
  const id = k.kit.deps.newId();
  const said = await rawSend(k, user, file, { id, envelope: { turns: 'in_turn' }, signers: [{ who: 'contact', contact_id: k.amina }, { who: 'member', user_id: k.A.userId }] });
  if (said) throw new Error(said.message);
  const { rows } = await k.kit.pg.query<{ id: string }>(`select id from sign_signers where envelope_id = $1 order by position`, [id]);
  return { id, fileId: file, signers: rows };
}
