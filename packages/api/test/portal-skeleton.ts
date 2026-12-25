/**
 * A skeleton of the client portal, for the proof of step 1 of PT-1 (Fable's must M5): the tables cut
 * down to what the policies ask, EVERY policy and column grant of the plan's 3.3 to 3.6, and functions
 * written rightly and wrongly on top of the roles of the migration portal_identity. It is made in a test database and
 * nowhere else. Step 2 writes the real tables into that migration, and step 7 the money side into the next, from here.
 *
 * It is made by the schema's owner, an ordinary role, in the one way the migration's header allows.
 */

/** Columns the reader may SELECT (the plan's 3.6), by table. */
export const READS: Record<string, string> = {
  portal_settings: 'company_id, is_on, money, projects, documents, help',
  portal_users: 'id, company_id, email, name, status',
  portal_access: 'id, company_id, portal_user_id, client_id, contact_id, sees_money, sees_projects, sees_documents, revoked_at, last_used_at',
  portal_sessions: 'id, company_id, portal_user_id, access_id, client_id, token_hash, proven_by, last_seen_at, expires_at, revoked_at',
  portal_sign_in_tokens: 'id, company_id, kind, token_hash, portal_user_id, browser_hash, code_mac, expires_at, used_at, called_off_at',
  portal_codes: 'id, company_id, session_id, purpose, expires_at, used_at',
  portal_asks: 'company_id, address_mac, network_mac, created_at',
  portal_browsers: 'id, company_id, portal_user_id, browser_hash, address_mac, last_used_at',
  companies: 'id, legal_name, trading_name, phone, email',
  company_branding: 'company_id, primary_color, secondary_color, ink_color, neutral_color, action_source, warmth, document_footer, logo, logo_type, logo_updated_at',
  clients: 'id, company_id, archived_at, name',
  client_contacts: 'id, company_id, client_id, email, archived_at',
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
  grant insert (id, company_id, token_hash, portal_user_id, access_id, client_id, proven_by, expires_at), update (last_seen_at, revoked_at) on portal_sessions to axyon_portal_reader;
  grant update (tries, used_at) on portal_sign_in_tokens to axyon_portal_reader;
  grant insert (company_id, address, address_mac, network_mac) on portal_asks to axyon_portal_reader;
  grant insert (company_id, session_id, purpose, code_mac), update (tries, used_at) on portal_codes to axyon_portal_reader;
  grant insert (company_id, portal_user_id, browser_hash, address_mac), update (last_used_at) on portal_browsers to axyon_portal_reader;
  grant update (last_sign_in_at, status) on portal_users to axyon_portal_reader;
  grant update (last_used_at) on portal_access to axyon_portal_reader;
  grant insert (company_id, article_id, day, opens), update (opens) on kb_article_reads to axyon_portal_reader;
  grant insert (company_id, attachment_id, portal_user_id), update (opens) on file_opens to axyon_portal_reader;`;

const TABLES = `
  create table portal_settings (company_id uuid primary key references companies(id), is_on boolean not null default false, money boolean not null default true,
    projects boolean not null default false, documents boolean not null default false, help boolean not null default false);
  create table portal_users (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), email text not null, name text not null,
    status text not null default 'invited' check (status in ('invited', 'active', 'disabled')), last_sign_in_at timestamptz, unique (id, company_id), unique (company_id, email));
  create table portal_access (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), portal_user_id uuid not null, client_id uuid not null, contact_id uuid not null,
    sees_money boolean not null default false, sees_projects boolean not null default false, sees_documents boolean not null default false,
    last_used_at timestamptz not null default now(), revoked_at timestamptz, unique (id, portal_user_id, client_id, company_id),
    foreign key (portal_user_id, company_id) references portal_users (id, company_id), foreign key (contact_id, client_id, company_id) references client_contacts (id, client_id, company_id));
  create table portal_sessions (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), token_hash bytea not null unique check (octet_length(token_hash) = 32),
    portal_user_id uuid not null, access_id uuid, client_id uuid, proven_by text not null, created_at timestamptz not null default now(), last_seen_at timestamptz not null default now(),
    expires_at timestamptz not null, revoked_at timestamptz, ip text, check ((access_id is null) = (client_id is null)),
    foreign key (portal_user_id, company_id) references portal_users (id, company_id),
    foreign key (access_id, portal_user_id, client_id, company_id) references portal_access (id, portal_user_id, client_id, company_id));
  create table portal_sign_in_tokens (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), kind text not null check (kind in ('sign_in', 'invite', 'copied')),
    token_hash bytea not null unique, portal_user_id uuid not null, browser_hash bytea, code_mac bytea, tries int not null default 0 check (tries between 0 and 5),
    created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz, called_off_at timestamptz, foreign key (portal_user_id, company_id) references portal_users (id, company_id));
  create table portal_codes (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), session_id uuid not null references portal_sessions(id), purpose text not null, code_mac bytea not null,
    tries int not null default 0, expires_at timestamptz not null default now() + interval '10 minutes', used_at timestamptz);
  create table portal_asks (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), address text, address_mac bytea not null, network_mac bytea, created_at timestamptz not null default now());
  create table portal_browsers (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), portal_user_id uuid not null, browser_hash bytea not null, address_mac bytea not null, last_used_at timestamptz not null default now());

  -- A wrong code adds one, whatever the statement says (M2).
  create function guard_portal_try() returns trigger language plpgsql set search_path = public, pg_temp as $$ begin new.tries := old.tries + 1; return new; end $$;
  create trigger portal_sign_in_tokens_tries before update of tries on portal_sign_in_tokens for each row execute function guard_portal_try();`;

// One place for each rule. `mark`: a setting as bytes. Nothing here is a secret by itself: what opens a
// row is the hash of a live 256-bit token, and the client's role can read no hash.
const mark = (name: string) => `decode(nullif(current_setting('app.portal_${name}', true), ''), 'hex')`;
const LIVE_SESSION = `revoked_at is null and expires_at > now() and last_seen_at > now() - interval '30 minutes'`;
const LIVE_LINK = `used_at is null and called_off_at is null and expires_at > now()`;
const BY_SECRET = `${LIVE_LINK} and (token_hash = ${mark('token')} or (kind = 'sign_in' and tries_left and browser_hash = ${mark('browser')} and code_mac = ${mark('code')}))`.replace('tries_left', 'tries < 5');
const BY_BROWSER = `${LIVE_LINK} and kind = 'sign_in' and tries < 5 and company_id = app_company_id() and browser_hash = ${mark('browser')}`;

const LOOKUPS = `
  /** The live session whose token's hash is in the setting. Never more than one row; never another's. */
  create function portal_session(out id uuid, out company_id uuid, out portal_user_id uuid, out access_id uuid, out client_id uuid) returns setof record
  language sql stable set search_path = public, pg_temp as $$
    select s.id, s.company_id, s.portal_user_id, s.access_id, s.client_id from portal_sessions s where s.token_hash = ${mark('session')} and s.revoked_at is null $$;
  /** Before there is a session: the live link, by its token, or by the browser's mark AND the code's mark. */
  create function portal_link(out company_id uuid, out portal_user_id uuid, out token_hash bytea) returns setof record
  language sql stable set search_path = public, pg_temp as $$
    select t.company_id, t.portal_user_id, t.token_hash from portal_sign_in_tokens t
     where t.token_hash = ${mark('token')} or (t.browser_hash = ${mark('browser')} and t.code_mac = ${mark('code')}) limit 1 $$;
  create function portal_person() returns uuid language sql stable set search_path = public, pg_temp as $$
    select coalesce((select s.portal_user_id from portal_session() s), (select l.portal_user_id from portal_link() l)) $$;
  /** The company whose front page is asked for, or whose session it is: only while its portal is on. */
  create function portal_site() returns uuid language sql stable set search_path = public, pg_temp as $$ select p.company_id from portal_settings p $$;
  /** The session, while everything behind it still holds. Asked again by every statement. */
  create function portal_now(out company_id uuid, out portal_user_id uuid, out client_id uuid, out money boolean, out projects boolean, out documents boolean, out help boolean) returns setof record
  language sql stable set search_path = public, pg_temp as $$
    select s.company_id, s.portal_user_id, s.client_id, p.money and coalesce(a.sees_money, false), p.projects and coalesce(a.sees_projects, false),
           p.documents and coalesce(a.sees_documents, false), p.help and s.client_id is not null
      from portal_session() s join portal_settings p on p.company_id = s.company_id and p.is_on
      join portal_users u on u.id = s.portal_user_id and u.status = 'active'
      left join portal_access a on a.id = s.access_id and a.client_id = s.client_id and a.revoked_at is null and a.last_used_at > now() - interval '180 days'
      left join client_contacts k on k.id = a.contact_id and k.archived_at is null and k.email = u.email
      left join clients c on c.id = a.client_id and c.archived_at is null
     where s.access_id is null or (a.id is not null and k.id is not null and c.id is not null) $$;
  create function portal_company() returns uuid language sql stable set search_path = public, pg_temp as $$ select n.company_id from portal_now() n $$;
  create function portal_client() returns uuid language sql stable set search_path = public, pg_temp as $$ select n.client_id from portal_now() n $$;
  create function portal_sees(p_section text) returns boolean language sql stable set search_path = public, pg_temp as $$
    select coalesce((select case p_section when 'money' then n.money when 'projects' then n.projects when 'documents' then n.documents when 'help' then n.help end from portal_now() n), false) $$;
  /** Every function for a signed-in client begins here. Nothing left in the transaction by anyone counts. */
  create function portal_enter(p_session bytea) returns void language plpgsql set search_path = public, pg_temp as $$
  declare c uuid;
  begin
    perform set_config('app.company_id', '', true), set_config('app.user_id', '', true), set_config('app.portal_token', '', true), set_config('app.portal_browser', '', true),
            set_config('app.portal_code', '', true), set_config('app.portal_session', encode(p_session, 'hex'), true);
    select s.company_id into c from portal_session() s;
    perform set_config('app.company_id', coalesce(c::text, ''), true);
    if c is null or not exists (select 1 from portal_now()) then
      raise exception 'This sign-in has ended' using errcode = 'PTL01';
    end if;
  end $$;`;
export const LOOKUP_NAMES = ['portal_session()', 'portal_link()', 'portal_person()', 'portal_site()', 'portal_now()', 'portal_company()', 'portal_client()', 'portal_sees(text)', 'portal_enter(bytea)'];

const own = `company_id = (select portal_company())`;
const money = `${own} and (select portal_sees('money'))`;
/** Who sees which rows: `using`, and `check` where it differs. */
const SCOPE: Record<string, { using: string; check?: string }> = {
  portal_sessions: { using: `token_hash = ${mark('session')} and ${LIVE_SESSION}`, check: `token_hash = ${mark('session')}` },
  portal_sign_in_tokens: { using: `(${BY_SECRET}) or (${BY_BROWSER})`, check: `token_hash = ${mark('token')} or browser_hash = ${mark('browser')}` },
  portal_settings: { using: `company_id = app_company_id() and is_on` },
  portal_users: { using: `id = (select portal_person())` },
  portal_access: { using: `portal_user_id = (select portal_person()) and revoked_at is null` },
  portal_codes: { using: `session_id = (select s.id from portal_session() s)` },
  portal_asks: { using: `company_id = (select portal_site())` },
  portal_browsers: { using: `portal_user_id = (select portal_person())` },
  companies: { using: `id = (select portal_site())` },
  company_branding: { using: `company_id = (select portal_site())` },
  // The clients this person may choose between, by name.
  clients: { using: `(select portal_person()) is not null and exists (select 1 from portal_access a where a.client_id = clients.id and a.company_id = clients.company_id)` },
  client_contacts: { using: `(select portal_person()) is not null and exists (select 1 from portal_access a where a.contact_id = client_contacts.id and a.company_id = client_contacts.company_id)` },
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
const PORTALS_OWN = Object.keys(READS).filter((t) => t.startsWith('portal_'));

const POLICIES = `
  do $$ declare p record; begin
    for p in select c.relname, y.polname from pg_policy y join pg_class c on c.oid = y.polrelid
              where c.relname in (${NARROWED.map((t) => `'${t}'`).join(', ')}) and y.polroles = '{0}' loop
      execute format('alter policy %I on %I to axyon_app, current_user', p.polname, p.relname);
    end loop;
  end $$;
  ${PORTALS_OWN.map((t) => `alter table ${t} enable row level security; alter table ${t} force row level security;`).join('\n  ')}
  ${Object.entries(SCOPE).map(([t, s]) => {
    const permissive = t === 'portal_sign_in_tokens' ? BY_SECRET : s.using;
    return `create policy portal_scope on ${t} as restrictive for all to axyon_portal_reader using (${s.using}) with check (${s.check ?? s.using});`
      + (PORTALS_OWN.includes(t) || NARROWED.includes(t) ? `\n  create policy portal_read on ${t} for all to axyon_portal_reader using (${permissive}) with check (${s.check ?? permissive});` : '');
  }).join('\n  ')}
  create policy portal_try on portal_sign_in_tokens for update to axyon_portal_reader using (${BY_BROWSER}) with check (browser_hash = ${mark('browser')});
  ${Object.entries(READS).map(([t, c]) => `grant select (${c}) on ${t} to axyon_portal_reader;`).join('\n  ')}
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
  // Signing in: the token (or the browser's mark and the code), spent once, for a new session.
  // The spending names no column to read. PostgreSQL holds the new row of an UPDATE that reads anything (a
  // WHERE, a RETURNING) to the policies for reading too, and a spent link is one nobody may read. So the
  // setting says which row, and the count of rows says whether it was still there: two at once, one wins.
  { sig: 'portal_open(p_company uuid, p_token bytea, p_browser bytea, p_code bytea, p_new bytea)', body: `returns text language plpgsql ${definer} as $$
    declare l record; spent int; begin
      perform set_config('app.company_id', p_company::text, true), set_config('app.portal_session', '', true), set_config('app.portal_token', coalesce(encode(p_token, 'hex'), ''), true),
              set_config('app.portal_browser', coalesce(encode(p_browser, 'hex'), ''), true), set_config('app.portal_code', coalesce(encode(p_code, 'hex'), ''), true);
      select * into l from portal_link();
      if l.token_hash is null or l.company_id <> p_company then
        if p_code is not null then update portal_sign_in_tokens set tries = 0; end if;
        return 'no';
      end if;
      perform set_config('app.portal_session', encode(p_new, 'hex'), true), set_config('app.portal_token', encode(l.token_hash, 'hex'), true), set_config('app.portal_browser', '', true), set_config('app.portal_code', '', true);
      update portal_sign_in_tokens set used_at = now();
      get diagnostics spent = row_count;
      if spent <> 1 then return 'no'; end if;
      insert into portal_sessions (company_id, token_hash, portal_user_id, proven_by, expires_at) values (l.company_id, p_new, l.portal_user_id, case when p_code is null then 'link' else 'code' end, now() + interval '8 hours');
      return 'ok'; end $$` },
  // Written wrongly: it takes a code as right without looking.
  { sig: 'portal_wrong_code(p_company uuid, p_browser bytea, p_code bytea)', body: `returns jsonb language plpgsql ${definer} as $$ begin
      perform set_config('app.company_id', p_company::text, true), set_config('app.portal_session', '', true), set_config('app.portal_token', '', true),
              set_config('app.portal_browser', encode(p_browser, 'hex'), true), set_config('app.portal_code', encode(p_code, 'hex'), true);
      return jsonb_build_object('links', (select count(id) from portal_sign_in_tokens), 'people', (select count(id) from portal_users), 'access', (select count(id) from portal_access),
                                'clients', (select count(id) from clients), 'contacts', (select count(id) from client_contacts)); end $$` },
  // Signing out, the same way.
  { sig: 'portal_leave(p_session bytea)', body: `returns int language plpgsql ${definer} as $$ declare n int; begin
      perform portal_enter(p_session); update portal_sessions set revoked_at = now(); get diagnostics n = row_count; return n; end $$` },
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
  ${TABLES}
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
export const LINK = { one: hash(0x71), late: hash(0x72), codeOne: hash(0x73) };
export const BROWSER = hash(0x81);
export const CODE = hash(0x91);

const K = { client: 2, contact: 3, person: 4, access: 5, invoice: 10, quote: 11, note: 12, receipt: 13, credit: 14, use: 15, letterhead: 16, project: 17, file: 18, article: 19, version: 20 };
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
      put('portal_users', { id: s(id(K.person, w)), ...co, email: s(`p${w}@c.example`), name: s('P'), status: s('active') });
      put('portal_access', { id: s(id(K.access, w)), ...co, portal_user_id: s(id(K.person, w)), client_id: s(client), contact_id: s(id(K.contact, w)), sees_money: 'true', sees_projects: 'true', sees_documents: 'true' });
      put('portal_sessions', { ...co, token_hash: x(SESSION[who as keyof typeof WHOSE]), portal_user_id: s(id(K.person, w)), access_id: s(id(K.access, w)), client_id: s(client), proven_by: s('link'), expires_at: `now() + interval '1 hour'` });
      put('portal_browsers', { ...co, portal_user_id: s(id(K.person, w)), browser_hash: x(hash(n)), address_mac: x('01') });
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
  for (const [which, more] of [['unchosen', {}], ['ended', { revoked_at: 'now()' }], ['idle', { last_seen_at: `now() - interval '31 minutes'` }], ['late', { expires_at: `now() - interval '1 second'` }]] as [keyof typeof SESSION, Record<string, string>][]) {
    put('portal_sessions', { company_id: s(A), token_hash: x(SESSION[which]), portal_user_id: s(id(K.person, '1')), proven_by: s('link'), expires_at: `now() + interval '1 hour'`,
      ...(which === 'unchosen' ? {} : { access_id: s(id(K.access, '1')), client_id: s(id(K.client, '1')) }), ...more });
  }
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('invite'), token_hash: x(LINK.one), portal_user_id: s(id(K.person, '1')), expires_at: `now() + interval '1 hour'` });
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('invite'), token_hash: x(LINK.late), portal_user_id: s(id(K.person, '1')), expires_at: `now() - interval '1 second'` });
  put('portal_sign_in_tokens', { company_id: s(A), kind: s('sign_in'), token_hash: x(LINK.codeOne), portal_user_id: s(id(K.person, '1')), browser_hash: x(BROWSER), code_mac: x(CODE), expires_at: `now() + interval '15 minutes'` });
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
