-- Axyon: recovery codes for two-step sign-in, and a per-person audit log for sign-in security.
--
-- Recovery codes let someone who has lost their phone finish sign-in once per code. Only a keyed
-- fingerprint of each code is stored (HMAC-SHA256 under a key derived from AXYON_SECRET_KEY,
-- bound to the person), so a database dump alone can neither reveal nor test codes.
--
-- Both tables belong to a person, not a company, so they are secured like user_credentials and
-- sessions (0002): row-level security is forced and only axyon_auth has a policy and grants.
-- Tenant code (axyon_app), sign-up (axyon_provisioner) and client links (axyon_public) can't
-- read or write them.

begin;

-- ------------------------------------------------- second-step lockout

-- Wrong second-step codes (authenticator or recovery) are counted apart from wrong passwords.
-- Before, a correct password reset the one shared counter, so anyone who knew the password could
-- guess 4 codes, sign in again and guess 4 more, without ever being locked out.
alter table user_credentials add column second_step_failures int not null default 0;

-- ---------------------------------------------------------- recovery codes

create table recovery_codes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id),
  -- HMAC-SHA256 of '<user id>:<normalised code>'; the code itself is never stored.
  code_hash   bytea not null check (length(code_hash) = 32),
  created_at  timestamptz not null default now(),
  used_at     timestamptz                          -- set once, when the code is spent
);

-- Sign-in looks a code up by person and fingerprint; counting unused codes uses the same index.
create unique index recovery_codes_lookup on recovery_codes (user_id, code_hash);

alter table recovery_codes enable row level security;
alter table recovery_codes force row level security;
create policy auth_only on recovery_codes to axyon_auth using (true) with check (true);

-- A code can only be marked used; a new set replaces the old one (delete, then insert, in one
-- transaction).
grant select, insert, delete on recovery_codes to axyon_auth;
grant update (used_at) on recovery_codes to axyon_auth;

-- ------------------------------------------------------- personal audit log

-- Sign-in security events happen before any company is chosen and belong to the person, so they
-- can't go in the company audit_log. Never holds a code, a code's fingerprint, a password or a token.
create table user_audit_log (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references users(id),
  action      text not null,
  detail      jsonb not null default '{}'::jsonb,
  ip          text,
  user_agent  text,
  at          timestamptz not null default now()
);
create index user_audit_log_user on user_audit_log (user_id, at desc);

-- Append-only, like the company audit log.
create trigger user_audit_log_append_only before update or delete on user_audit_log
  for each row execute function forbid_change();

alter table user_audit_log enable row level security;
alter table user_audit_log force row level security;
create policy auth_only on user_audit_log to axyon_auth using (true) with check (true);

grant select, insert on user_audit_log to axyon_auth;

commit;
