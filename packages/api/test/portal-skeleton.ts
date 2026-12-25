/**
 * The rest of the client portal, for the proof of its roles (Fable's must M5). The people, their access,
 * sessions, links and the look-ups behind every policy are real now (migration portal_identity). Here, on top
 * of them: the policies and column grants of PT-2's money, projects, files and help, and functions written
 * rightly and wrongly. It is made in a test database and nowhere else; steps 3, 7 and 8 write each part for
 * real from here, and this file shrinks as they do.
 *
 * It is made by the schema's owner, an ordinary role, in the one way the migration's header allows.
 */

/** What a client may see something of: by table, the columns PT-2 will grant (the plan's 3.6). Empty: granted by the migration already. */
export const READS: Record<string, string> = {
  portal_settings: '',
  portal_users: '',
  portal_access: '',
  portal_sessions: '',
  portal_sign_in_tokens: '',
  portal_codes: '',
  portal_asks: '',
  portal_browsers: '',
  companies: '',
  company_branding: '',
  clients: '',
  client_contacts: '',
  invoices: 'id, company_id, client_id, letterhead_id, number, issue_date, due_date, client, currency, lines, net_minor, vat_minor, gross_minor, credited_minor, status, client_details, po_number, terms_days, notes, issuer_details, etims_number',
  quotes: 'id, company_id, client_id, letterhead_id, number, issue_date, expiry_date, client_details, issuer_details, po_number, notes, lines, net_minor, vat_minor, gross_minor, status, responded_at, responded_name',
  credit_notes: 'id, company_id, letterhead_id, invoice_id, number, issue_date, client_details, issuer_details, reason, lines, net_minor, vat_minor, gross_minor, etims_number',
  receipts: 'id, company_id, letterhead_id, reversed_at, created_at, invoice_id, receipt_date, channel, reference, amount_minor, withheld_income_tax_minor, withheld_vat_minor, number, issuer_details',
  client_credits: 'id, company_id, client_id, invoice_id, channel, reference, amount_minor, created_at',
  client_credit_uses: 'id, company_id, credit_id, receipt_id, amount_minor',
  etims_submissions: 'company_id, status, kind, invoice_id, credit_note_id, mode, rcpt_no, total_rcpt_no, internal_data, signature, sdc_id, mrc_no, sdc_time, qr_url, invc_no',
  document_events: 'company_id, doc_type, doc_id, kind',
  letterheads: 'id, company_id, first_hash, next_hash, version, margins',
  letterhead_images: 'company_id, sha256, image, type',
  projects: 'id, company_id, client_id, name, start_date, end_date, status',
  tasks: 'company_id, project_id, status',
  attachments: 'id, company_id, project_id, client_id, invoice_id, quote_id, version_of, version_no, portal_visible, deleted_at, draft, erased, name, kind, mime, size_bytes, added_at',
  attachment_blobs: 'attachment_id, company_id, bytes',
  kb_articles: 'id, company_id, audience, status, current_version_id',
  kb_article_versions: 'id, company_id, article_id, title, category, body, published_at',
  kb_article_reads: 'company_id, article_id, day, opens',
  file_opens: 'attachment_id, portal_user_id, day, opens',
};
const WRITES = `
  grant insert (company_id, article_id, day, opens), update (opens) on kb_article_reads to axyon_portal_reader;
  grant insert (company_id, attachment_id, portal_user_id), update (opens) on file_opens to axyon_portal_reader;`;

const LOOKUPS = `
  /** Every function for a signed-in client begins here. Nothing left in the transaction by anyone counts. */
  create function portal_enter(p_session bytea) returns void language plpgsql set search_path = public, pg_temp as $$
  declare c uuid;
  begin
    perform set_config('app.company_id', '', true), set_config('app.user_id', '', true), set_config('app.portal_token', '', true), set_config('app.portal_browser', '', true),
            set_config('app.portal_code', '', true), set_config('app.portal_new', '', true), set_config('app.portal_session', encode(p_session, 'hex'), true);
    select s.company_id into c from portal_session() s;
    perform set_config('app.company_id', coalesce(c::text, ''), true);
    if c is null or not exists (select 1 from portal_now()) then
      raise exception 'This sign-in has ended' using errcode = 'PTL01';
    end if;
  end $$;`;
const LOOKUP_NAMES = ['portal_enter(bytea)'];

const own = `company_id = (select portal_company())`;
const money = `${own} and (select portal_sees('money'))`;
/** Who sees which rows. */
const SCOPE: Record<string, { using: string }> = {
  invoices: { using: `${money} and client_id = (select portal_client()) and status <> 'void'` },
  // Shown once somebody has sent it. The ids of a company's sent quotes are read there, and nothing else of them.
  quotes: { using: `${money} and client_id = (select portal_client()) and exists (select 1 from document_events e where e.company_id = quotes.company_id and e.doc_type = 'quote' and e.doc_id = quotes.id and e.kind = 'shared')` },
  document_events: { using: `${money} and doc_type = 'quote' and kind = 'shared'` },
  credit_notes: { using: `${money} and exists (select 1 from invoices i where i.id = credit_notes.invoice_id and i.company_id = credit_notes.company_id)` },
  receipts: { using: `${money} and reversed_at is null and exists (select 1 from invoices i where i.id = receipts.invoice_id and i.company_id = receipts.company_id)` },
  client_credits: { using: `${money} and client_id = (select portal_client())` },
  client_credit_uses: { using: `${money} and exists (select 1 from client_credits c where c.id = client_credit_uses.credit_id and c.company_id = client_credit_uses.company_id)` },
  etims_submissions: { using: `${money} and status = 'sent' and case kind when 'sale' then exists (select 1 from invoices i where i.id = etims_submissions.invoice_id and i.company_id = etims_submissions.company_id)
                                  else exists (select 1 from credit_notes n where n.id = etims_submissions.credit_note_id and n.company_id = etims_submissions.company_id) end` },
  letterheads: { using: money },
  letterhead_images: { using: `${money} and exists (select 1 from letterheads l where l.company_id = letterhead_images.company_id and letterhead_images.sha256 in (l.first_hash, l.next_hash))` },
  projects: { using: `${own} and (select portal_sees('projects')) and client_id = (select portal_client()) and status <> 'cancelled'` },
  tasks: { using: `${own} and exists (select 1 from projects p where p.id = tasks.project_id and p.company_id = tasks.company_id)` },
  attachments: { using: `${own} and (select portal_sees('documents')) and portal_visible and not draft and not erased and deleted_at is null
     and (client_id = (select portal_client()) or exists (select 1 from projects p where p.id = attachments.project_id and p.company_id = attachments.company_id)
          or exists (select 1 from invoices i where i.id = attachments.invoice_id and i.company_id = attachments.company_id)
          or exists (select 1 from quotes q where q.id = attachments.quote_id and q.company_id = attachments.company_id))` },
  attachment_blobs: { using: `${own} and exists (select 1 from attachments a where a.id = attachment_blobs.attachment_id and a.company_id = attachment_blobs.company_id)` },
  file_opens: { using: `${own} and portal_user_id = (select portal_person()) and exists (select 1 from attachments a where a.id = file_opens.attachment_id and a.company_id = file_opens.company_id)` },
  kb_articles: { using: `${own} and (select portal_sees('help')) and audience = 'clients' and status = 'published'` },
  kb_article_versions: { using: `${own} and exists (select 1 from kb_articles a where a.id = kb_article_versions.article_id and a.company_id = kb_article_versions.company_id and a.current_version_id = kb_article_versions.id)` },
  kb_article_reads: { using: `${own} and exists (select 1 from kb_articles a where a.id = kb_article_reads.article_id and a.company_id = kb_article_reads.company_id)` },
};
/** The tables whose own policies ask about a member (app_can), which the reader can't answer (the plan's F2). */
export const NARROWED = ['projects', 'tasks', 'attachments', 'attachment_blobs', 'kb_articles', 'kb_article_versions', 'kb_article_reads', 'file_opens'];

const POLICIES = `
  do $$ declare p record; begin
    for p in select c.relname, y.polname from pg_policy y join pg_class c on c.oid = y.polrelid
              where c.relname in (${NARROWED.map((t) => `'${t}'`).join(', ')}) and y.polroles = '{0}' loop
      execute format('alter policy %I on %I to axyon_app, current_user', p.polname, p.relname);
    end loop;
  end $$;
  ${Object.entries(SCOPE).map(([t, s]) => `create policy portal_scope on ${t} as restrictive for all to axyon_portal_reader using (${s.using}) with check (${s.using});`
    + (NARROWED.includes(t) ? `\n  create policy portal_read on ${t} for all to axyon_portal_reader using (${s.using}) with check (${s.using});` : '')).join('\n  ')}
  ${Object.entries(READS).filter(([, c]) => c).map(([t, c]) => `grant select (${c}) on ${t} to axyon_portal_reader;`).join('\n  ')}
  ${WRITES}`;

/** What tells one row of a table from another, as text. */
const KEY: Record<string, string> = { portal_settings: 'company_id', portal_asks: 'company_id', company_branding: 'company_id', etims_submissions: 'coalesce(credit_note_id, invoice_id)', document_events: 'doc_id', letterhead_images: `encode(sha256, 'hex')`,
  tasks: 'project_id', attachment_blobs: 'attachment_id', kb_article_reads: 'article_id', file_opens: 'attachment_id' };
export const keyOf = (t: string) => KEY[t] ?? 'id';

const definer = `security definer set search_path = public, pg_temp`;
const CALLS: { sig: string; body: string }[] = [
  ...Object.keys(READS).map((t) => ({ sig: `portal_all_${t}(p_session bytea)`, body: `returns setof text language plpgsql volatile ${definer} as $$ begin perform portal_enter(p_session); return query select (${keyOf(t)})::text from ${t} order by 1; end $$` })),
  // The same, by somebody who forgot that a session has to be entered.
  ...Object.keys(READS).map((t) => ({ sig: `portal_unasked_${t}()`, body: `returns setof text language sql volatile ${definer} as $$ select (${keyOf(t)})::text from ${t} order by 1 $$` })),
  { sig: 'portal_wrong_column(p_session bytea)', body: `returns setof uuid language plpgsql ${definer} as $$ begin perform portal_enter(p_session); return query select created_by from invoices; end $$` },
  { sig: 'portal_wrong_table(p_session bytea)', body: `returns bigint language plpgsql ${definer} as $$ begin perform portal_enter(p_session); return (select count(*) from journal_lines); end $$` },
  { sig: 'portal_front(p_company uuid)', body: `returns text language plpgsql ${definer} as $$ begin
      perform set_config('app.portal_session', '', true), set_config('app.portal_token', '', true), set_config('app.portal_browser', '', true), set_config('app.portal_code', '', true), set_config('app.company_id', p_company::text, true);
      return (select coalesce(trading_name, legal_name) from companies); end $$` },
  // Signing in: the token (or the browser's mark and the code's), spent once, for a new session. The row is
  // named by the setting and by nothing else, and the count of rows says whether it was still there: two at
  // once, one wins.
  { sig: 'portal_open(p_company uuid, p_token bytea, p_browser bytea, p_code bytea, p_new bytea)', body: `returns text language plpgsql ${definer} as $$
    declare l record; spent int; begin
      perform set_config('app.company_id', p_company::text, true), set_config('app.portal_session', '', true), set_config('app.portal_new', '', true), set_config('app.portal_token', coalesce(encode(p_token, 'hex'), ''), true),
              set_config('app.portal_browser', coalesce(encode(p_browser, 'hex'), ''), true), set_config('app.portal_code', coalesce(encode(p_code, 'hex'), ''), true);
      select * into l from portal_link();
      if l.token_hash is null or l.company_id <> p_company then
        if p_code is not null then update portal_sign_in_tokens set tries = 0; end if;
        return 'no';
      end if;
      perform set_config('app.portal_token', encode(l.token_hash, 'hex'), true), set_config('app.portal_browser', '', true), set_config('app.portal_code', '', true), set_config('app.portal_new', encode(p_new, 'hex'), true);
      update portal_sign_in_tokens set used_at = now();
      get diagnostics spent = row_count;
      if spent <> 1 then return 'no'; end if;
      insert into portal_sessions (company_id, token_hash, portal_user_id, proven_by, expires_at)
      values (l.company_id, p_new, l.portal_user_id, case when l.kind <> 'sign_in' then l.kind when p_code is null then 'link' else 'code' end, now() + interval '8 hours');
      update portal_users set status = 'active', last_sign_in_at = now();
      return 'ok'; end $$` },
  // Written wrongly: it spends a link and makes the session for whoever it was told of.
  { sig: 'portal_wrong_open(p_token bytea, p_new bytea, p_person uuid, p_access uuid, p_client uuid, p_company uuid, p_how text)', body: `returns text language plpgsql ${definer} as $$ begin
      perform set_config('app.portal_session', '', true), set_config('app.portal_token', coalesce(encode(p_token, 'hex'), ''), true), set_config('app.portal_new', encode(p_new, 'hex'), true);
      if p_token is not null and p_how <> 'unspent' then update portal_sign_in_tokens set used_at = now(); end if;
      insert into portal_sessions (company_id, token_hash, portal_user_id, access_id, client_id, proven_by, expires_at)
      values (p_company, p_new, p_person, p_access, p_client, case p_how when 'unspent' then 'invite' else p_how end, now() + interval '8 hours');
      return 'ok'; end $$` },
  // Written wrongly: the setting of the session one is in, used for one that isn't there.
  { sig: 'portal_wrong_seat(p_new bytea, p_person uuid, p_company uuid)', body: `returns text language plpgsql ${definer} as $$ begin
      perform set_config('app.portal_session', encode(p_new, 'hex'), true), set_config('app.portal_new', '', true);
      insert into portal_sessions (company_id, token_hash, portal_user_id, proven_by, expires_at) values (p_company, p_new, p_person, 'link', now() + interval '8 hours');
      return 'ok'; end $$` },
  // Choosing another client: rightly when what it is told is the person's own, and it takes whatever it is told.
  { sig: 'portal_change(p_session bytea, p_new bytea, p_person uuid, p_access uuid, p_client uuid, p_company uuid, p_how text, p_fresh boolean, p_longer interval)', body: `returns text language plpgsql ${definer} as $$
    declare s record; begin
      perform portal_enter(p_session);
      select x.proven_by, x.proved_at, x.expires_at into s from portal_sessions x;
      perform set_config('app.portal_new', encode(p_new, 'hex'), true);
      insert into portal_sessions (company_id, token_hash, portal_user_id, access_id, client_id, proven_by, proved_at, expires_at)
      values (p_company, p_new, p_person, p_access, p_client, coalesce(p_how, s.proven_by), case when p_fresh then now() else s.proved_at end, s.expires_at + p_longer);
      update portal_sessions set revoked_at = now(), revoked_why = 'switched_client';
      return 'ok'; end $$` },
  // Written wrongly: a code or a browser for somebody it was told of.
  { sig: 'portal_wrong_add_code(p_session bytea, p_for uuid, p_company uuid)', body: `returns text language plpgsql ${definer} as $$ begin
      perform portal_enter(p_session); insert into portal_codes (company_id, session_id, purpose, code_mac) values (p_company, p_for, 'pay', p_session); return 'ok'; end $$` },
  { sig: 'portal_wrong_browser(p_session bytea, p_for uuid, p_company uuid)', body: `returns text language plpgsql ${definer} as $$ begin
      perform portal_enter(p_session); insert into portal_browsers (company_id, portal_user_id, browser_hash, address_mac) values (p_company, p_for, p_session, p_session); return 'ok'; end $$` },
  // Written wrongly: it takes a code as right without looking.
  { sig: 'portal_wrong_code(p_company uuid, p_browser bytea, p_code bytea)', body: `returns jsonb language plpgsql ${definer} as $$ begin
      perform set_config('app.company_id', p_company::text, true), set_config('app.portal_session', '', true), set_config('app.portal_token', '', true),
              set_config('app.portal_browser', encode(p_browser, 'hex'), true), set_config('app.portal_code', encode(p_code, 'hex'), true);
      return jsonb_build_object('links', (select count(id) from portal_sign_in_tokens), 'people', (select count(id) from portal_users), 'access', (select count(id) from portal_access),
                                'clients', (select count(id) from clients), 'contacts', (select count(id) from client_contacts)); end $$` },
  // Signing out, the same way.
  { sig: 'portal_leave(p_session bytea)', body: `returns int language plpgsql ${definer} as $$ declare n int; begin
      perform portal_enter(p_session); update portal_sessions set revoked_at = now(), revoked_why = 'signed_out'; get diagnostics n = row_count; return n; end $$` },
  { sig: 'portal_settings_left()', body: `returns text language sql ${definer} as $$ select concat(current_setting('app.company_id', true), current_setting('app.portal_session', true)) $$` },
];
const nameOf = (sig: string) => { const [, n, args] = /^(\w+)\((.*)\)$/.exec(sig)!; return `${n}(${args!.split(',').filter(Boolean).map((a) => a.trim().split(' ')[1]).join(', ')})`; };
export const CALL_NAMES = CALLS.map((c) => nameOf(c.sig));

/** Before and after making functions as the reader (the migration's header). */
export const asReader = (sql: string) => `
  select set_config('axyon.back_to', current_user, true);
  grant create on schema public to axyon_portal_reader;
  set local role axyon_portal_reader;
  ${sql}
  do $$ begin execute format('set local role %I', current_setting('axyon.back_to')); end $$;
  revoke create on schema public from axyon_portal_reader;`;

const revokes = [...LOOKUP_NAMES, ...CALL_NAMES].map((f) => `revoke all on function ${f} from public;`).join('\n  ');
const grants = CALL_NAMES.map((f) => `grant execute on function ${f} to axyon_portal;`).join('\n  ');

/** All of it, in one transaction. Run as the schema's owner. */
export const SKELETON = `begin;
  ${asReader(`${LOOKUPS}`)}
  ${POLICIES}
  ${asReader(`${CALLS.map((c) => `create function ${c.sig} ${c.body};`).join('\n  ')}\n  ${revokes}\n  ${grants}`)}
  commit;`;

// ------------------------------------------------------------------ rows

/** An id that says what it is: a kind (two digits) and whose. */
export const id = (kind: number, whose: string) => `00000000-0000-4000-80${String(kind).padStart(2, '0')}-0000000000${Buffer.from(whose).toString('hex').padStart(2, '0').slice(0, 2)}`;
export const A = id(1, 'a');
export const B = id(1, 'b');
/** Three clients: one and two of company A, three of company B. The fourth, x, is client one's own, but not to be seen. */
export const WHOSE = { one: A, two: A, three: B } as const;
export const hash = (n: number) => n.toString(16).padStart(64, '0');
export const SESSION = { one: hash(0x51), two: hash(0x52), three: hash(0x53), unchosen: hash(0x54), ended: hash(0x55), idle: hash(0x56), late: hash(0x57) };
export const LINK = { one: hash(0x71), late: hash(0x72), codeOne: hash(0x73), wrong: hash(0x74) };
export const BROWSER = hash(0x81);
export const CODE = hash(0x91);

const K = { client: 2, contact: 3, person: 4, access: 5, invoice: 10, quote: 11, note: 12, receipt: 13, credit: 14, use: 15, letterhead: 16, project: 17, file: 18, article: 19, version: 20, session: 21 };
export const kinds = K;
const ROWS = () => {
  const out: string[] = [];
  const put = (t: string, r: Record<string, string>) => out.push(`insert into ${t} (${Object.keys(r).join(', ')}) values (${Object.values(r).join(', ')});`);
  const s = (v: string) => `'${v}'`;
  const x = (hex: string) => `'\\x${hex}'::bytea`;
  for (const [c, name] of [[A, 'Company A'], [B, 'Company B']] as const) {
    put('companies', { id: s(c), legal_name: s(name) });
    put('company_branding', { company_id: s(c), primary_color: s('#000000') });
    put('portal_settings', { company_id: s(c), is_on: 'true', money: 'true', projects: 'true', documents: 'true', help: 'true' });
    const w = c === A ? 'a' : 'b';
    put('letterheads', { id: s(id(K.letterhead, w)), company_id: s(c), version: '1', first_hash: x(hash(c === A ? 0xa1 : 0xb1)), margins: `'{}'` });
    put('letterhead_images', { company_id: s(c), sha256: x(hash(c === A ? 0xa1 : 0xb1)), image: x('00'), type: s('image/png') });
    // One for clients; one for staff; one still being written.
    for (const [who, audience, status] of [[w, 'clients', 'published'], [`${w === 'a' ? 's' : 't'}`, 'staff', 'published'], [`${w === 'a' ? 'd' : 'e'}`, 'clients', 'draft']] as const) {
      put('kb_articles', { id: s(id(K.article, who)), company_id: s(c), audience: s(audience), status: s(status), current_version_id: status === 'published' ? s(id(K.version, who)) : 'null' });
      put('kb_article_versions', { id: s(id(K.version, who)), company_id: s(c), article_id: s(id(K.article, who)), number: '1', title: s('T'), body: s('B') });
      put('kb_article_reads', { company_id: s(c), article_id: s(id(K.article, who)), day: 'current_date', opens: '1' });
    }
  }
  let n = 0;
  for (const [who, c] of [...Object.entries(WHOSE), ['x', A]] as [string, string][]) {
    const w = who === 'x' ? 'x' : who[0] === 't' ? (who === 'two' ? '2' : '3') : '1';
    const client = who === 'x' ? id(K.client, '1') : id(K.client, w);
    const hidden = who === 'x';
    n += 1;
    const co = { company_id: s(c) };
    if (!hidden) {
      put('clients', { id: s(client), ...co, name: s(`Client ${w}`), notes: s('a note to ourselves') });
      put('client_contacts', { id: s(id(K.contact, w)), ...co, client_id: s(client), name: s('P'), email: s(`p${w}@c.example`) });
      put('portal_users', { id: s(id(K.person, w)), ...co, email: s(`p${w}@c.example`), name: s('P'), status: s('active'), invited_by: s(id(99, w)) });
      put('portal_access', { id: s(id(K.access, w)), ...co, portal_user_id: s(id(K.person, w)), client_id: s(client), contact_id: s(id(K.contact, w)), sees_money: 'true', sees_projects: 'true', sees_documents: 'true', granted_by: s(id(99, w)) });
      put('portal_sessions', { id: s(id(K.session, w)), ...co, token_hash: x(SESSION[who as keyof typeof WHOSE]), portal_user_id: s(id(K.person, w)), access_id: s(id(K.access, w)), client_id: s(client), proven_by: s('link'), expires_at: `now() + interval '1 hour'` });
      put('portal_browsers', { ...co, portal_user_id: s(id(K.person, w)), browser_hash: x(hash(n)), address_mac: x(hash(1)) });
    }
    put('invoices', { id: s(id(K.invoice, w)), ...co, client_id: s(client), number: s(`INV-${w}`), status: s(hidden ? 'void' : 'issued'), created_by: s(id(99, w)), gross_minor: '100' });
    put('quotes', { id: s(id(K.quote, w)), ...co, client_id: s(client), number: s(`QUO-${w}`), status: s('open') });
    put('document_events', { ...co, doc_type: s('quote'), doc_id: s(id(K.quote, w)), kind: s(hidden ? 'issued' : 'shared') });
    put('credit_notes', { id: s(id(K.note, w)), ...co, invoice_id: s(id(K.invoice, w)), number: s(`CN-${w}`) });
    put('receipts', { id: s(id(K.receipt, w)), ...co, invoice_id: s(id(K.invoice, hidden ? '1' : w)), channel: s('bank'), number: s(`RCT-${w}`), amount_minor: '1', reversed_at: hidden ? 'now()' : 'null', journal_entry_id: 'gen_random_uuid()' });
    if (!hidden) {
      put('client_credits', { id: s(id(K.credit, w)), ...co, client_id: s(client), channel: s('bank'), amount_minor: '1' });
      put('client_credit_uses', { id: s(id(K.use, w)), ...co, credit_id: s(id(K.credit, w)), receipt_id: s(id(K.receipt, w)), amount_minor: '1', journal_entry_id: 'gen_random_uuid()' });
    }
    put('etims_submissions', { ...co, kind: s('sale'), invoice_id: s(id(K.invoice, w)), invc_no: String(n), status: s('sent'), mode: s('production') });
    put('projects', { id: s(id(K.project, w)), ...co, client_id: s(client), name: s(`Project ${w}`), status: s(hidden ? 'cancelled' : 'active'), code: s(`P${w}`), year: '2026', seq: String(n), budget_minor: '5' });
    put('tasks', { ...co, project_id: s(id(K.project, w)), title: s('T'), status: s('done') });
    put('attachments', { id: s(id(K.file, w)), ...co, client_id: s(client), name: s('f.pdf'), kind: s('pdf'), version_of: s(id(K.file, w)), version_no: '1', portal_visible: hidden ? 'false' : 'true', draft: 'false', erased: 'false' });
    put('attachment_blobs', { attachment_id: s(id(K.file, w)), ...co, bytes: x('00') });
    put('file_opens', { ...co, attachment_id: s(id(K.file, w)), portal_user_id: hidden ? s(id(K.person, '1')) : s(id(K.person, w)), day: 'current_date' });
  }
  for (const [which, more] of [['unchosen', {}], ['ended', { revoked_at: 'now()', revoked_why: s('signed_out') }], ['idle', { last_seen_at: `now() - interval '31 minutes'` }], ['late', { expires_at: `now() - interval '1 second'` }]] as [keyof typeof SESSION, Record<string, string>][]) {
    put('portal_sessions', { company_id: s(A), token_hash: x(SESSION[which]), portal_user_id: s(id(K.person, '1')), proven_by: s('link'), expires_at: `now() + interval '1 hour'`,
      ...(which === 'unchosen' ? {} : { access_id: s(id(K.access, '1')), client_id: s(id(K.client, '1')) }), ...more });
  }
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('invite'), token_hash: x(LINK.one), access_id: s(id(K.access, '1')), made_by: s(id(99, '1')), portal_user_id: s(id(K.person, '1')), expires_at: `now() + interval '1 hour'` });
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('invite'), token_hash: x(LINK.wrong), access_id: s(id(K.access, '1')), made_by: s(id(99, '1')), portal_user_id: s(id(K.person, '1')), expires_at: `now() + interval '1 hour'` });
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('invite'), token_hash: x(LINK.late), access_id: s(id(K.access, '1')), made_by: s(id(99, '1')), portal_user_id: s(id(K.person, '1')), expires_at: `now() - interval '1 second'` });
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('sign_in'), token_hash: x(LINK.codeOne), ask_id: 'gen_random_uuid()', portal_user_id: s(id(K.person, '1')), browser_hash: x(BROWSER), code_mac: x(CODE), expires_at: `now() + interval '15 minutes'` });
  return out.join('\n  ');
};

/**
 * Run as an administrator, in a database that is thrown away: the rows of three clients, with only the
 * columns the policies ask about. What the real tables require of a row is taken off first (it is not what
 * is being proved), and no trigger runs.
 */
export const SEED = `begin;
  do $$ declare r record; begin
    for r in select c.relname, k.conname from pg_constraint k join pg_class c on c.oid = k.conrelid where k.contype = 'c' and c.relnamespace = 'public'::regnamespace and c.relname in (${Object.keys(READS).map((t) => `'${t}'`).join(', ')}) and c.relname not like 'portal\\_%' loop
      execute format('alter table %I drop constraint %I', r.relname, r.conname);
    end loop;
    for r in select c.relname, a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'public'::regnamespace and a.attnum > 0 and a.attnotnull and not a.attisdropped and a.attidentity = '' and a.attgenerated = ''
               and c.relname in (${Object.keys(READS).map((t) => `'${t}'`).join(', ')}) and c.relname not like 'portal\\_%' and not exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any (i.indkey)) loop
      execute format('alter table %I alter column %I drop not null', r.relname, r.attname);
    end loop;
  end $$;
  set local session_replication_role = replica;
  ${ROWS()}
  commit;`;
