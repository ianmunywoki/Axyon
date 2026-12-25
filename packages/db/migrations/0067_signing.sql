-- Documents, part 3 (DOC-3 of the waves 2 and 3 design, section 5), first of six parts: what is out
-- for signature, to whom, and everything the database refuses about it. The plan, with the security
-- review's thirteen musts folded in, is recorded in docs/DECISIONS.md ("DOC-3 part 1").
--
--   * sign_envelopes: one document out for signature. For now only a PDF that Axyon itself made from a
--     template, never one somebody uploaded (part 5). Its fingerprint is worked out here from the stored bytes.
--   * sign_signers: who signs it, in what order, at which address, and who gave that address.
--   * sign_events: what happened, for good.
--   * sign_texts: the words people agree to and the limits they are told of. All drafts: no advocate has read
--     them, and the API won't start with signing on in production until one has (signing.ts).
--   * No role of the API may change or remove a row in any of them. An envelope goes in as `new`, and a check
--     as the transaction ends moves it to `sent` or refuses the lot. Calling one off is a function.
--   * A document that is out can't be removed, taken back or taken out. Once it has ended and its file's
--     contents go (AP-026), the names, addresses and network addresses here go in the same step.
--   * client_contacts says who gave each address, and when.
--
-- No link is made, no email is sent and nobody can sign yet: part 2 does that. Every rule about signing is here
-- already, so that part 2 can only do what they allow.
--
-- Forward-safe: new tables, new columns that start empty, one function widened (attachment_sent, as 0050
-- asks). Rollback: revert the code. Leaving this applied is harmless; a document still out for signature
-- can't be removed until it is called off.

begin;

-- ------------------------------------------------------------------ the words

create table sign_texts (
  kind                     text not null check (kind in ('consent', 'limits', 'statement')),
  version                  int not null check (version >= 1),
  body                     text not null check (length(body) between 1 and 5000),
  -- The day a Kenyan advocate read this very version. Empty: nobody has, and it is a draft.
  checked_by_advocate_on   date,
  created_at               timestamptz not null default now(),
  primary key (kind, version)
);
insert into sign_texts (kind, version, body) values
  ('consent', 1,
   'I am <name>. I have opened this document and I agree to sign it electronically, for <who>. I am allowed to sign for them. '
   || 'Axyon records my name, my email address, my signature, the time, my network address and my browser as evidence. '
   || 'My name, email address and signature are shown to everyone who signs.'),
  ('limits', 1,
   'Don''t send these here: wills; cheques, promissory notes and other negotiable instruments; sales, leases and charges of land; '
   || 'deeds and powers of attorney; anything that must be registered, stamped, witnessed or sworn; company filings.'),
  ('statement', 1,
   '1. This doesn''t prove who was at the keyboard. It shows which mailbox was used.'
   || E'\n2. The link and the code went through <company>''s own mail server. Whoever runs it, or can read its sent mail, could have read both.'
   || E'\n3. Axyon didn''t check anyone''s identity document, or that the mailbox belongs to them. The address was given by <person> on <date>.'
   || E'\n4. This doesn''t prove that a person may sign for the organisation named. They said so.'
   || E'\n5. This doesn''t show that anyone read or understood the document. It shows that the document was sent to the browser that gave the code.'
   || E'\n6. Axyon didn''t check what the document says, or that every reader shows it alike.'
   || E'\n7. The times are this server''s clock, not a time stamp from a licensed authority.'
   || E'\n8. The seal shows that nothing changed after sealing. It is a check against tampering, not a signing certificate from a licensed provider.'
   || E'\n9. Axyon does not claim that this is an "advanced electronic signature". Whether this record is enough for your document is a question for an advocate.');

-- After the words are in: new ones, or the day an advocate read them, are added by a migration that lifts FORCE while it does.
alter table sign_texts enable row level security;
alter table sign_texts force row level security;
create policy anyone on sign_texts for select using (true);
grant select on sign_texts to axyon_app;

/** The version of a text in use now: the newest. */
create or replace function sign_text_version(p_kind text) returns int
language sql stable set search_path = public, pg_temp as $$ select max(t.version) from sign_texts t where t.kind = p_kind $$;

-- Words people agreed to never change: new wording is a new version. The one thing that may be added, once,
-- is the day an advocate read it.
create or replace function keep_sign_text() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and old.checked_by_advocate_on is null and new.checked_by_advocate_on is not null
     and (to_jsonb(new) - 'checked_by_advocate_on') = (to_jsonb(old) - 'checked_by_advocate_on') then
    return new;
  end if;
  raise exception 'The words people sign under never change: add a new version' using errcode = '42501';
end $$;
create trigger sign_texts_keep before update or delete on sign_texts for each row execute function keep_sign_text();
create trigger sign_texts_no_truncate before truncate on sign_texts for each statement execute function forbid_change();

-- -------------------------------------------------------------- who gave an address

alter table client_contacts
  -- Who gave the address this contact has now, and when. Empty for those already there: nobody kept it.
  add column email_set_by uuid references users(id),
  add column email_set_at timestamptz;

create or replace function note_contact_address() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.email is distinct from old.email then
    new.email_set_by := case when new.email is not null then app_user_id() end;
    new.email_set_at := case when new.email is not null then now() end;
  else
    new.email_set_by := old.email_set_by;
    new.email_set_at := old.email_set_at;
  end if;
  return new;
end $$;
create trigger client_contacts_2_address before insert or update on client_contacts for each row execute function note_contact_address();

-- ------------------------------------------------------------------ the tables

create table sign_envelopes (
  id                  uuid primary key,
  company_id          uuid not null references companies(id),
  title               text check (mail_header_ok(title, 150) and title = btrim(title) and not has_hidden_characters(title)),
  attachment_id       uuid not null,
  -- Given by the database: the stored bytes' own fingerprint and size, the document the file was made as, and whose it is.
  document_sha256     bytea not null check (octet_length(document_sha256) = 32),
  document_bytes      int not null check (document_bytes between 1 and 9437184),
  generated_id        uuid not null,
  client_id           uuid,
  turns               text not null check (turns in ('in_turn', 'any')),
  message             text check (length(btrim(message)) > 0 and length(message) <= 1000 and message !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(message)),
  -- The list of what not to sign here that the sender was shown and agreed to; and that they know no advocate read this contract.
  limits_version      int not null,
  unreviewed_said     boolean not null default false,
  expires_days        int not null check (expires_days between 1 and 90),
  expires_at          timestamptz not null,
  sent_by             uuid not null references users(id),
  sent_at             timestamptz not null default now(),
  status              text not null default 'new' check (status in ('new', 'sent', 'signed', 'completed', 'declined', 'voided', 'expired')),
  ended_at            timestamptz,
  ended_by            uuid references users(id),
  end_reason          text check (length(btrim(end_reason)) between 3 and 500 and end_reason !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(end_reason)),
  -- Written once, as the last person signs (part 2).
  certificate         text,
  evidence            text,
  certificate_sha256  bytea,
  evidence_sha256     bytea,
  -- The names and addresses went with the file's contents (AP-026): when, who did it, and why.
  cleared_at          timestamptz,
  cleared_by          uuid references users(id),
  cleared_why         text check (length(cleared_why) <= 600),
  unique (id, company_id),
  foreign key (attachment_id, company_id) references attachments (id, company_id),
  foreign key (generated_id, company_id) references generated_documents (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  constraint sign_envelopes_titled check (title is not null or cleared_at is not null),
  constraint sign_envelopes_frozen check ((status in ('signed', 'completed')) = (certificate_sha256 is not null) and (certificate_sha256 is null) = (evidence_sha256 is null)),
  constraint sign_envelopes_texts check (case when certificate_sha256 is null then certificate is null and evidence is null
                                              when cleared_at is null then coalesce(certificate_sha256 = sha256(convert_to(certificate, 'UTF8')) and evidence_sha256 = sha256(convert_to(evidence, 'UTF8')), false)
                                              else certificate is null and evidence is null end),
  constraint sign_envelopes_ended check ((status in ('declined', 'voided', 'expired')) = (ended_at is not null)),
  constraint sign_envelopes_called_off check (case when status = 'voided' then ended_by is not null and (end_reason is not null or cleared_at is not null) else ended_by is null and end_reason is null end),
  constraint sign_envelopes_cleared check ((cleared_at is null) = (cleared_why is null) and (cleared_at is null or (title is null and message is null and end_reason is null and certificate is null and evidence is null)))
);
-- One signing at a time for a file.
create unique index sign_envelopes_one_open on sign_envelopes (attachment_id) where status in ('new', 'sent', 'signed');
create index sign_envelopes_file on sign_envelopes (company_id, attachment_id);
create index sign_envelopes_newest on sign_envelopes (company_id, sent_at desc);
create index sign_envelopes_waiting on sign_envelopes (expires_at) where status = 'sent';

/** A drawn signature: up to 200 strokes of whole-numbered points in a box of 1000 by 300, 2,000 points in all, and more than a dot. Never a picture. */
create or replace function sign_strokes_ok(p jsonb) returns boolean
language plpgsql immutable set search_path = public, pg_temp as $$
declare
  stroke jsonb;
  pt jsonb;
  n int := 0;
  x numeric; y numeric;
  x0 numeric := 1000; x1 numeric := 0; y0 numeric := 300; y1 numeric := 0;
begin
  if p is null or jsonb_typeof(p) <> 'array' or octet_length(p::text) > 40000 or jsonb_array_length(p) not between 1 and 200 then
    return false;
  end if;
  for stroke in select e from jsonb_array_elements(p) e loop
    if jsonb_typeof(stroke) <> 'array' or jsonb_array_length(stroke) < 1 then return false; end if;
    for pt in select e from jsonb_array_elements(stroke) e loop
      n := n + 1;
      if n > 2000 or jsonb_typeof(pt) <> 'array' or jsonb_array_length(pt) <> 2 or jsonb_typeof(pt -> 0) <> 'number' or jsonb_typeof(pt -> 1) <> 'number' then return false; end if;
      x := (pt ->> 0)::numeric; y := (pt ->> 1)::numeric;
      if x <> trunc(x) or y <> trunc(y) or x not between 0 and 1000 or y not between 0 and 300 then return false; end if;
      x0 := least(x0, x); x1 := greatest(x1, x); y0 := least(y0, y); y1 := greatest(y1, y);
    end loop;
  end loop;
  return n >= 2 and (x1 - x0 >= 40 or y1 - y0 >= 20);
end $$;

create table sign_signers (
  id                 uuid primary key,
  company_id         uuid not null references companies(id),
  envelope_id        uuid not null,
  position           int not null check (position between 1 and 10),
  -- A client's contact, somebody else by an address typed in, or a member signing for the company.
  who                text not null check (who in ('contact', 'other', 'member')),
  contact_id         uuid,
  user_id            uuid references users(id),
  name               text check (mail_header_ok(name, 120) and name = btrim(name) and not has_hidden_characters(name)),
  -- Whom they sign for.
  for_name           text check (mail_header_ok(for_name, 200) and for_name = btrim(for_name) and not has_hidden_characters(for_name)),
  address            text check (mail_address_ok(address)),
  -- Who gave that address, and when. Empty where nobody kept it, and for a member's own.
  address_set_by     uuid references users(id),
  address_set_at     timestamptz,
  status             text not null default 'waiting' check (status in ('waiting', 'signed', 'declined')),
  -- Why their links are off, if they are.
  stopped            text check (stopped in ('address_changed', 'archived', 'too_many_codes', 'by_sender', 'mail_changed')),
  -- The decision: written together, once.
  decided_at         timestamptz,
  signature_kind     text check (signature_kind in ('typed', 'drawn')),
  signature_text     text check (mail_header_ok(signature_text, 120) and length(btrim(signature_text)) > 0 and not has_hidden_characters(signature_text)),
  signature_strokes  jsonb check (signature_strokes is null or sign_strokes_ok(signature_strokes)),
  authorised         boolean,
  consent_version    int,
  seen_sha256        bytea check (octet_length(seen_sha256) = 32),
  decline_reason     text check (length(btrim(decline_reason)) between 3 and 500 and decline_reason !~ '[\u0001-\u0008\u000B-\u001F\u007F-\u009F]' and not has_hidden_characters(decline_reason)),
  ip                 inet,
  user_agent         text check (length(user_agent) <= 300 and user_agent ~ '^[ -~]*$'),
  cleared            boolean not null default false,
  unique (id, company_id),
  unique (envelope_id, position),
  foreign key (envelope_id, company_id) references sign_envelopes (id, company_id),
  foreign key (contact_id, company_id) references client_contacts (id, company_id),
  constraint sign_signers_named check ((who = 'contact') = (contact_id is not null) and (who = 'member') = (user_id is not null)),
  constraint sign_signers_known check (num_nonnulls(name, for_name, address) = case when cleared then 0 else 3 end),
  constraint sign_signers_undecided check (status <> 'waiting' or num_nonnulls(decided_at, signature_kind, signature_text, signature_strokes, authorised, consent_version, seen_sha256, decline_reason, ip, user_agent) = 0),
  constraint sign_signers_signed check (status <> 'signed' or (num_nonnulls(decided_at, signature_kind, authorised, consent_version, seen_sha256) = 5 and authorised and decline_reason is null
    and (cleared or (signature_kind = 'typed') = (signature_text is not null)) and (cleared or (signature_kind = 'drawn') = (signature_strokes is not null)))),
  constraint sign_signers_declined check (status <> 'declined' or (decided_at is not null and (cleared or decline_reason is not null)
    and num_nonnulls(signature_kind, signature_text, signature_strokes, authorised, consent_version) = 0)),
  constraint sign_signers_cleared check (not cleared or num_nonnulls(signature_text, signature_strokes, decline_reason, ip, user_agent) = 0)
);
-- Nobody is on one document twice, however their address is written.
create unique index sign_signers_one_mailbox on sign_signers (envelope_id, mail_person(address));
create unique index sign_signers_one_member on sign_signers (envelope_id, user_id) where user_id is not null;
create index sign_signers_contact on sign_signers (company_id, contact_id) where contact_id is not null and status = 'waiting';

create table sign_events (
  seq          bigint generated always as identity primary key,
  company_id   uuid not null references companies(id),
  envelope_id  uuid not null,
  signer_id    uuid,
  kind         text not null check (kind in (
                 'sent', 'link_made', 'link_sent', 'link_failed', 'reminded', 'sent_again', 'link_stopped', 'code_asked', 'code_right', 'code_wrong', 'document_sent',
                 'signed', 'declined', 'voided', 'expired', 'all_signed', 'sealed', 'copy_downloaded', 'evidence_read', 'cleared')),
  at           timestamptz not null default clock_timestamp(),
  -- The member who did it. Empty: a signer from outside, or Axyon itself.
  user_id      uuid references users(id),
  ip           inet,
  user_agent   text check (length(user_agent) <= 300 and user_agent ~ '^[ -~]*$'),
  detail       text check (length(detail) between 1 and 200 and detail !~ '[[:cntrl:]]'),
  foreign key (envelope_id, company_id) references sign_envelopes (id, company_id),
  foreign key (signer_id, company_id) references sign_signers (id, company_id)
);
create index sign_events_envelope on sign_events (company_id, envelope_id, seq);

-- ------------------------------------------------------------ who sees them

alter table sign_envelopes enable row level security;
alter table sign_envelopes force row level security;
alter table sign_signers enable row level security;
alter table sign_signers force row level security;
alter table sign_events enable row level security;
alter table sign_events force row level security;

-- With documents:view, whoever can see the file. That inner read is the reader's own, so the record's rule and
-- "drawn from" (0062) both hold.
create policy sign_envelope_read on sign_envelopes for select to axyon_app using (
  company_id = app_company_id() and app_can('documents', 'view') and exists (select 1 from attachments a where a.id = sign_envelopes.attachment_id));
create policy sign_envelope_add on sign_envelopes for insert to axyon_app with check (
  company_id = app_company_id() and sent_by = app_user_id() and app_can('documents', 'create'));
create policy sign_signer_read on sign_signers for select to axyon_app using (
  company_id = app_company_id() and exists (select 1 from sign_envelopes e where e.id = sign_signers.envelope_id));
create policy sign_signer_add on sign_signers for insert to axyon_app with check (
  company_id = app_company_id() and app_can('documents', 'create'));
create policy sign_event_read on sign_events for select to axyon_app using (
  company_id = app_company_id() and exists (select 1 from sign_envelopes e where e.id = sign_events.envelope_id));
-- The functions below, for the role that owns them alone, open only while one of them runs (the pattern of 0031 and 0061).
create policy signing on sign_envelopes for all to current_user using (current_setting('app.signing', true) = 'on') with check (current_setting('app.signing', true) = 'on');
create policy signing on sign_signers for all to current_user using (current_setting('app.signing', true) = 'on') with check (current_setting('app.signing', true) = 'on');
create policy signing on sign_events for all to current_user using (current_setting('app.signing', true) = 'on') with check (current_setting('app.signing', true) = 'on');

-- No update and no delete, for anyone. Not the evidence, the certificate, a network address or a drawing: those are read through functions.
grant select (id, company_id, title, attachment_id, document_sha256, document_bytes, generated_id, client_id, turns, message, limits_version, unreviewed_said, expires_days, expires_at,
              sent_by, sent_at, status, ended_at, ended_by, end_reason, certificate_sha256, evidence_sha256, cleared_at, cleared_by, cleared_why) on sign_envelopes to axyon_app;
grant insert (id, company_id, title, attachment_id, turns, message, limits_version, unreviewed_said, expires_days) on sign_envelopes to axyon_app;
grant select (id, company_id, envelope_id, position, who, contact_id, user_id, name, for_name, address, address_set_by, address_set_at, status, stopped, decided_at,
              signature_kind, consent_version, decline_reason, cleared) on sign_signers to axyon_app;
grant insert (id, company_id, envelope_id, position, who, contact_id, user_id, name, for_name, address) on sign_signers to axyon_app;
grant select (seq, company_id, envelope_id, signer_id, kind, at, user_id, detail) on sign_events to axyon_app;

create trigger sign_envelopes_no_delete before delete on sign_envelopes for each row execute function forbid_change();
create trigger sign_envelopes_no_truncate before truncate on sign_envelopes for each statement execute function forbid_change();
create trigger sign_signers_no_delete before delete on sign_signers for each row execute function forbid_change();
create trigger sign_signers_no_truncate before truncate on sign_signers for each statement execute function forbid_change();
create trigger sign_events_no_delete before delete on sign_events for each row execute function forbid_change();
create trigger sign_events_no_truncate before truncate on sign_events for each statement execute function forbid_change();

/** Write down what happened. For the functions here alone: no role may call it. */
create or replace function sign_event(p_envelope uuid, p_signer uuid, p_kind text, p_user uuid, p_ip inet, p_agent text, p_detail text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
begin
  perform set_config('app.signing', 'on', true);
  insert into sign_events (company_id, envelope_id, signer_id, kind, user_id, ip, user_agent, detail)
    select e.company_id, e.id, p_signer, p_kind, p_user, p_ip, p_agent, p_detail from sign_envelopes e where e.id = p_envelope and e.company_id = app_company_id();
  if not found then
    raise exception 'There is no such document out for signature' using errcode = '42501';
  end if;
  perform set_config('app.signing', kept, true);
end $$;
revoke all on function sign_event(uuid, uuid, text, uuid, inet, text, text) from public;

-- ------------------------------------------------------------------ sending

-- What the sender says is the title, the message, the order and how long. All else is worked out here, for every
-- writer. It runs as the writer, so the file is one they can see.
create or replace function guard_sign_envelope() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  a attachments%rowtype;
  g generated_documents%rowtype;
  stored bytea;
begin
  if me is null or app_can('documents', 'create') is not true or not exists (select 1 from users u where u.id = me and not u.is_agent) then
    raise exception 'Your role can''t send documents for signature' using errcode = '42501';
  end if;
  if new.company_id is distinct from app_company_id() then
    raise exception 'A document is sent by the company it belongs to' using errcode = '42501';
  end if;
  new.sent_by := me;
  new.sent_at := now();
  new.status := 'new';
  new.expires_at := now() + make_interval(days => new.expires_days);
  if num_nonnulls(new.ended_at, new.ended_by, new.end_reason, new.certificate, new.evidence, new.certificate_sha256, new.evidence_sha256, new.cleared_at, new.cleared_by, new.cleared_why) > 0 then
    raise exception 'A document just sent has no end yet' using errcode = '42501';
  end if;

  -- The file, held still: nobody removes it or takes it out meanwhile.
  perform lock_company_files(new.company_id);
  select * into a from attachments x where x.id = new.attachment_id and x.company_id = new.company_id and x.deleted_at is null and not x.draft;
  if not found or exists (select 1 from unnest(a.drawn_from) area where app_can(area, 'view') is not true) then
    raise exception 'There is no such file to send' using errcode = '42501';
  end if;
  if a.kind <> 'pdf' or a.size_bytes > 9437184 then
    raise exception 'A PDF of up to 9 MB can be sent for signature' using errcode = '23514';
  end if;
  -- Only what Axyon made itself, in its first version. An uploaded PDF can show one thing here and another elsewhere (part 5).
  select * into g from generated_documents x where x.attachment_id = a.id and x.company_id = a.company_id and x.resolved is not null;
  if not found or a.version_no <> 1 then
    raise exception 'For now, only a document made from a template in Axyon can be sent for signature' using errcode = '23514';
  end if;
  if g.unreviewed and new.unreviewed_said is not true then
    raise exception 'No advocate has read the template this was made from: say that you know' using errcode = '23514';
  end if;
  if new.limits_version is distinct from sign_text_version('limits') then
    raise exception 'Read the list of what not to sign here first' using errcode = '23514';
  end if;
  -- The fingerprint of the bytes themselves. What the file's row says of it was written by whoever added it.
  select b.bytes into stored from attachment_blobs b where b.attachment_id = a.id and b.company_id = a.company_id;
  if stored is null or sha256(stored) is distinct from a.sha256 or octet_length(stored) <> a.size_bytes then
    raise exception 'This file isn''t what it was when it was added' using errcode = '23514';
  end if;
  new.document_sha256 := sha256(stored);
  new.document_bytes := octet_length(stored);
  new.generated_id := g.id;
  new.client_id := coalesce(g.client_id, a.client_id,
    (select q.client_id from quotes q where q.id = g.quote_id and q.company_id = g.company_id),
    (select d.client_id from crm_deals d where d.id = g.deal_id and d.company_id = g.company_id),
    (select p.client_id from projects p where p.id = g.project_id and p.company_id = g.company_id));
  return new;
end $$;
create trigger sign_envelopes_guard before insert on sign_envelopes for each row execute function guard_sign_envelope();

-- Who signs. Names and addresses are copied from the contact or the member, never taken from the writer; only
-- somebody who is neither is typed in. It looks past the policies, to compare with the members' own mailboxes.
create or replace function guard_sign_signer() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  me uuid := app_user_id();
  e sign_envelopes%rowtype;
  k client_contacts%rowtype;
begin
  if me is null or app_can('documents', 'create') is not true then
    raise exception 'Your role can''t send documents for signature' using errcode = '42501';
  end if;
  perform set_config('app.signing', 'on', true);
  -- `new` is never committed (below), so this is one being sent in this very step.
  select * into e from sign_envelopes x where x.id = new.envelope_id and x.company_id = app_company_id() and x.status = 'new' and x.sent_by = me;
  perform set_config('app.signing', kept, true);
  if e.id is null or new.company_id is distinct from e.company_id then
    raise exception 'Signers are named as a document is sent, by whoever sends it' using errcode = '42501';
  end if;
  new.status := 'waiting';
  new.stopped := null;
  new.cleared := false;

  if new.who = 'contact' then
    select * into k from client_contacts x where x.id = new.contact_id and x.company_id = e.company_id and x.archived_at is null;
    if k.id is null or app_can('clients', 'view') is not true then
      raise exception 'There is no such contact to ask' using errcode = '42501';
    end if;
    if e.client_id is not null and k.client_id <> e.client_id then
      raise exception 'This document is for another client than that contact''s' using errcode = '23514';
    end if;
    if mail_address_ok(k.email) is not true then
      raise exception 'That contact has no email address to write to' using errcode = '23514';
    end if;
    new.name := left(contact_text(k.name), 120);
    new.address := lower(k.email);
    new.for_name := (select left(coalesce(contact_text(c.name), new.name), 200) from clients c where c.id = k.client_id and c.company_id = k.company_id);
    new.address_set_by := k.email_set_by;
    new.address_set_at := k.email_set_at;
  elsif new.who = 'member' then
    if member_can(e.company_id, new.user_id, 'documents', 'approve') is not true then
      raise exception 'Only someone who may sign for the company is named for it' using errcode = '23514';
    end if;
    select left(contact_text(u.display_name), 120), lower(u.email) into new.name, new.address from users u where u.id = new.user_id;
    new.for_name := (select left(contact_text(c.legal_name), 200) from companies c where c.id = e.company_id);
    new.address_set_by := null;
    new.address_set_at := null;
  else
    new.address := lower(new.address);
    new.address_set_by := me;
    new.address_set_at := now();
  end if;
  -- Nobody in the company signs as somebody outside it.
  if new.who <> 'member' and exists (select 1 from memberships m join users u on u.id = m.user_id
                                      where m.company_id = e.company_id and m.status = 'active' and mail_person(u.email) = mail_person(new.address)) then
    raise exception 'That address belongs to someone in your company' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function guard_sign_signer() from public;
create trigger sign_signers_guard before insert on sign_signers for each row execute function guard_sign_signer();

-- As the transaction ends: whole, and then it is out. Or none of it happened.
create or replace function sign_envelope_whole() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  mail text := coalesce(current_setting('app.mail', true), '');
  e sign_envelopes%rowtype;
  people int;
  last_one int;
  outside int;
  owner_id uuid;
begin
  -- One at a time in a company, so that two at once are both counted.
  perform pg_advisory_xact_lock(hashtext('signing:' || new.company_id::text));
  perform set_config('app.signing', 'on', true);
  perform set_config('app.mail', 'on', true);
  select * into e from sign_envelopes x where x.id = new.id for update;
  if e.id is null or e.status <> 'new' then
    raise exception 'A document goes out whole, in one step' using errcode = '42501';
  end if;
  select count(*), max(s.position), count(*) filter (where s.who <> 'member') into people, last_one, outside from sign_signers s where s.envelope_id = e.id;
  if people not between 1 and 10 or last_one is distinct from people or outside < 1 then
    raise exception 'Name one to ten people, in order, at least one of them from outside the company' using errcode = '23514';
  end if;
  if not exists (select 1 from mail_settings m where m.company_id = e.company_id and m.mode = 'smtp') then
    raise exception 'Turn on email first: signing links only go by email' using errcode = '23514';
  end if;
  if (select count(*) from sign_envelopes x where x.company_id = e.company_id and x.sent_at > now() - interval '24 hours') > 100
     or (select count(*) from sign_envelopes x where x.company_id = e.company_id and x.sent_by = e.sent_by and x.sent_at > now() - interval '24 hours') > 50 then
    raise exception 'That is as many documents as can go out for signature in a day' using errcode = '23514';
  end if;
  update sign_envelopes set status = 'sent' where id = e.id;
  perform sign_event(e.id, null, 'sent', e.sent_by, null, null, null);
  -- The owner is told when a document goes to an address that its own sender gave lately, or typed in.
  select c.owner_user_id into owner_id from companies c join memberships m on m.company_id = c.id and m.user_id = c.owner_user_id where c.id = e.company_id;
  if owner_id is not null and owner_id <> e.sent_by and exists (
       select 1 from sign_signers s where s.envelope_id = e.id and s.who <> 'member' and s.address_set_by = e.sent_by and s.address_set_at > now() - interval '7 days') then
    insert into notices (company_id, user_id, kind, subject_type, subject_id) values (e.company_id, owner_id, 'signing_address', 'sign_envelope', e.id);
  end if;
  perform set_config('app.signing', kept, true);
  perform set_config('app.mail', mail, true);
  return null;
end $$;
revoke all on function sign_envelope_whole() from public;
create constraint trigger sign_envelopes_whole after insert on sign_envelopes deferrable initially deferred for each row execute function sign_envelope_whole();
alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values ('signing_address', false);
alter table notice_kinds force row level security;

/** Whether this company can send documents for signature: its email is on. A yes or no, for someone who may send them. */
create or replace function sign_mail_is_on() returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  mail text := coalesce(current_setting('app.mail', true), '');
  answer boolean;
begin
  if app_can('documents', 'create') is not true then
    raise exception 'Your role can''t send documents for signature' using errcode = '42501';
  end if;
  perform set_config('app.mail', 'on', true);
  answer := exists (select 1 from mail_settings m where m.company_id = app_company_id() and m.mode = 'smtp');
  perform set_config('app.mail', mail, true);
  return answer;
end $$;
revoke all on function sign_mail_is_on() from public;
grant execute on function sign_mail_is_on() to axyon_app;

-- --------------------------------------------------- what may change after that
--
-- For every writer, the role that owns the tables included: the functions here and the signing pages (part 2)
-- run as that role, so a rule that let it through would hold for nobody.

create or replace function keep_sign_envelope() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  may text[];
  f attachments%rowtype;
  kept text := coalesce(current_setting('app.attachment_usage', true), '');
begin
  -- The names go with the file's contents, once, after the end. Judged by what is found: the contents are gone.
  if old.cleared_at is null and new.cleared_at is not null then
    may := array['cleared_at', 'cleared_by', 'cleared_why', 'title', 'message', 'end_reason'];
    perform set_config('app.attachment_usage', 'on', true);
    select * into f from attachments a where a.id = old.attachment_id and a.company_id = old.company_id;
    perform set_config('app.attachment_usage', kept, true);
    if old.status not in ('declined', 'voided', 'expired') or f.id is null or f.space_freed_at is null or f.legal_hold
       or (to_jsonb(new) - may) is distinct from (to_jsonb(old) - may) then
      raise exception 'What is on record about a signing goes only with its file''s contents, after it has ended' using errcode = '42501';
    end if;
    new.cleared_at := now();
    return new;
  end if;

  may := case when old.status = 'new' and new.status = 'sent' then array['status']
              when old.status = 'sent' and new.status = 'signed' then array['status', 'certificate', 'evidence', 'certificate_sha256', 'evidence_sha256']
              when old.status = 'sent' and new.status = 'voided' then array['status', 'ended_at', 'ended_by', 'end_reason']
              when old.status = 'sent' and new.status in ('declined', 'expired') then array['status', 'ended_at'] end;
  -- (signed to completed comes with the seal, part 4.)
  if may is null or (to_jsonb(new) - may) is distinct from (to_jsonb(old) - may) then
    raise exception 'A document out for signature never changes, and an end is an end' using errcode = '42501';
  end if;
  if new.status = 'signed' and (old.expires_at <= clock_timestamp()
       or not exists (select 1 from sign_signers s where s.envelope_id = old.id) or exists (select 1 from sign_signers s where s.envelope_id = old.id and s.status <> 'signed')) then
    raise exception 'It is signed once everyone has signed, in time' using errcode = '42501';
  end if;
  if new.status = 'declined' and not exists (select 1 from sign_signers s where s.envelope_id = old.id and s.status = 'declined') then
    raise exception 'It is declined by someone asked to sign it' using errcode = '42501';
  end if;
  if new.status = 'expired' and old.expires_at > clock_timestamp() then
    raise exception 'Its time isn''t up yet' using errcode = '42501';
  end if;
  if new.status in ('declined', 'voided', 'expired') then
    -- The moment itself, under the envelope's lock, and not when a transaction that had to wait began: what is on
    -- record is then in the order it happened. The same for a decision, below.
    new.ended_at := clock_timestamp();
  end if;
  return new;
end $$;
create trigger sign_envelopes_keep before update on sign_envelopes for each row execute function keep_sign_envelope();

create or replace function keep_sign_signer() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  e sign_envelopes%rowtype;
  may text[] := array['status', 'decided_at', 'signature_kind', 'signature_text', 'signature_strokes', 'authorised', 'consent_version', 'seen_sha256', 'decline_reason', 'ip', 'user_agent'];
begin
  -- The envelope is held while anyone on it decides, so turns and ends are read as they are.
  select * into e from sign_envelopes x where x.id = old.envelope_id and x.company_id = old.company_id for update;
  if e.id is null then
    raise exception 'There is no such document out for signature' using errcode = '42501';
  end if;

  if new.cleared and not old.cleared then
    may := array['cleared', 'name', 'for_name', 'address', 'signature_text', 'signature_strokes', 'decline_reason', 'ip', 'user_agent'];
    if e.cleared_at is distinct from now() or (to_jsonb(new) - may) is distinct from (to_jsonb(old) - may) then
      raise exception 'What is on record about a signer goes only with the file''s contents' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status <> 'waiting' then
    raise exception 'A decision is made once, and stays' using errcode = '42501';
  end if;
  if e.status <> 'sent' or e.expires_at <= clock_timestamp() then
    raise exception 'This document is no longer out for signature' using errcode = '42501';
  end if;

  -- Their links are switched off, with a reason.
  if new.status = 'waiting' then
    if old.stopped is not null or new.stopped is null or (to_jsonb(new) - 'stopped') is distinct from (to_jsonb(old) - 'stopped') then
      raise exception 'A signer stays as they were named' using errcode = '42501';
    end if;
    return new;
  end if;

  if (to_jsonb(new) - may) is distinct from (to_jsonb(old) - may) then
    raise exception 'A signer stays as they were named' using errcode = '42501';
  end if;
  if old.stopped is not null then
    raise exception 'This signer''s links are off' using errcode = '42501';
  end if;
  if e.turns = 'in_turn' and exists (select 1 from sign_signers s where s.envelope_id = e.id and s.position < old.position and s.status <> 'signed') then
    raise exception 'It isn''t this signer''s turn yet' using errcode = '42501';
  end if;
  if new.status = 'signed' then
    if new.seen_sha256 is distinct from e.document_sha256 then
      raise exception 'That isn''t the document that was sent' using errcode = '42501';
    end if;
    if new.consent_version is distinct from sign_text_version('consent') or new.authorised is not true then
      raise exception 'Agree to the words shown first' using errcode = '42501';
    end if;
  end if;
  new.decided_at := clock_timestamp();
  return new;
end $$;
create trigger sign_signers_keep before update on sign_signers for each row execute function keep_sign_signer();

-- What happened stays. The one change there is: a network address, a browser and a detail are emptied, in the
-- same step as the envelope they belong to.
create or replace function keep_sign_event() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if num_nonnulls(old.ip, old.user_agent, old.detail) > 0 and num_nonnulls(new.ip, new.user_agent, new.detail) = 0
     and (to_jsonb(new) - array['ip', 'user_agent', 'detail']) = (to_jsonb(old) - array['ip', 'user_agent', 'detail'])
     and exists (select 1 from sign_envelopes e where e.id = old.envelope_id and e.company_id = old.company_id and e.cleared_at = now()) then
    return new;
  end if;
  raise exception 'What happened to a document out for signature never changes' using errcode = '42501';
end $$;
create trigger sign_events_keep before update on sign_events for each row execute function keep_sign_event();

-- ------------------------------------------------------------------ calling off

/** Call off a document that is out for signature, with a reason: whoever sent it, while they may send documents, or documents:edit. */
create or replace function sign_void(p_envelope uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  e sign_envelopes%rowtype;
  a attachments%rowtype;
begin
  if p_reason is null or length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'Say why it is called off' using errcode = '23514';
  end if;
  perform set_config('app.signing', 'on', true);
  -- Whatever the caller switched on before asking: the file is one they can see, by its record's own rule.
  perform set_config('app.attachment_usage', '', true);
  select * into e from sign_envelopes x where x.id = p_envelope and x.company_id = app_company_id() for update;
  select * into a from attachments x where x.id = e.attachment_id and x.company_id = app_company_id();
  -- One answer for "no such thing" and "not yours".
  if e.id is null or a.id is null or me is null or exists (select 1 from users u where u.id = me and u.is_agent)
     or app_can('documents', 'view') is not true
     or (app_can('documents', 'edit') is not true and (e.sent_by <> me or app_can('documents', 'create') is not true))
     or exists (select 1 from unnest(a.drawn_from) area where app_can(area, 'view') is not true) then
    raise exception 'There is no such document for you to call off' using errcode = '42501';
  end if;
  if e.status <> 'sent' then
    raise exception 'This document is no longer out for signature' using errcode = 'P0001';
  end if;
  update sign_envelopes set status = 'voided', ended_by = me, end_reason = btrim(p_reason), ended_at = now() where id = e.id;
  perform sign_event(e.id, null, 'voided', me, null, null, null);
  perform set_config('app.signing', '', true);
end $$;
revoke all on function sign_void(uuid, text) from public;
grant execute on function sign_void(uuid, text) to axyon_app;

-- --------------------------------------------------------------------- the file

alter table attachments
  -- When the first signing link to this file was made (part 2). From then on a client may have it.
  add column link_made_at timestamptz;

create or replace function no_link_yet() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.link_made_at := null;
  return new;
end $$;
create trigger attachments_no_link_yet before insert on attachments for each row execute function no_link_yet();

/**
 * Whether a client has the file, or may: shown in their portal, on a reply to them at the help desk, or behind a
 * link to sign it. A mark on the file itself, so that the answer is the same whoever asks. PT-2 widens this next.
 */
create or replace function attachment_sent(a attachments) returns boolean
language sql stable as $$
  -- On a message, sent unless it is plainly a staff note.
  select a.portal_visible or a.link_made_at is not null
      or (a.ticket_message_id is not null and not exists (select 1 from ticket_messages m where m.id = a.ticket_message_id and m.kind = 'note'))
$$;

-- For every writer, the functions of 0050 that take files out included: what people are signing stays.
create or replace function keep_file_being_signed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  out_now boolean;
begin
  perform set_config('app.signing', 'on', true);
  out_now := exists (select 1 from sign_envelopes e where e.attachment_id = old.id and e.company_id = old.company_id and e.status in ('new', 'sent', 'signed'));
  perform set_config('app.signing', kept, true);
  if out_now then
    raise exception 'This file is out for signature. Call that off first.' using errcode = 'PSIGN';
  end if;
  return new;
end $$;
revoke all on function keep_file_being_signed() from public;
create trigger attachments_out_for_signing before update of deleted_at, erased, space_freed_at on attachments for each row
  when ((old.deleted_at is null and new.deleted_at is not null) or (new.erased and not old.erased) or (old.space_freed_at is null and new.space_freed_at is not null))
  execute function keep_file_being_signed();

-- Taken back, taken out as a mistake, or removed and its space freed: the contents are deleted, and so, in the
-- same step, are the names, addresses and network addresses of whoever was asked to sign it. What is left says
-- that a document was out, when, how it ended, and who cleared the rest, when and why.
create or replace function clear_signings_of_file() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.signing', true), '');
  why text;
  e uuid;
begin
  perform set_config('app.signing', 'on', true);
  select 'The file was taken out: ' || coalesce(x.reason, 'taken back within a day') into why from file_erasures x where x.attachment_id = new.id and x.company_id = new.company_id;
  for e in select x.id from sign_envelopes x where x.attachment_id = new.id and x.company_id = new.company_id and x.status in ('declined', 'voided', 'expired') and x.cleared_at is null order by x.id for update loop
    update sign_envelopes set cleared_at = now(), cleared_by = app_user_id(), cleared_why = coalesce(why, 'The file was removed and its space freed'), title = null, message = null, end_reason = null where id = e;
    update sign_signers set cleared = true, name = null, for_name = null, address = null, signature_text = null, signature_strokes = null, decline_reason = null, ip = null, user_agent = null where envelope_id = e;
    update sign_events set ip = null, user_agent = null, detail = null where envelope_id = e and num_nonnulls(ip, user_agent, detail) > 0;
    perform sign_event(e, null, 'cleared', app_user_id(), null, null, null);
  end loop;
  perform set_config('app.signing', kept, true);
  return null;
end $$;
revoke all on function clear_signings_of_file() from public;
create trigger attachments_clear_signings after update of space_freed_at on attachments for each row
  when (old.space_freed_at is null and new.space_freed_at is not null) execute function clear_signings_of_file();

commit;
