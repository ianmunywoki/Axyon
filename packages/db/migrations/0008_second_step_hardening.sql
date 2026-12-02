-- Axyon: a harder second step of sign-in, after the security review of 2 Dec 2026 (Fable, v5).
--
-- Separate from 0007 so a development database that already has 0007 picks these up as well.

begin;

-- ------------------------------------------------------------- lockout

-- Wrong passwords no longer lock an account. Anyone who knew an email address could keep its owner
-- out (and, since 0007, out of their recovery codes too), and the locked answer showed which
-- addresses have accounts. Wrong passwords are now throttled in the API per network address and
-- per address and email. The account lock stays for wrong second-step codes only, where whoever is
-- guessing has already proved the password.
alter table user_credentials drop column failed_attempts;

-- Each lock in a row lasts twice as long as the one before (15 minutes, up to a day). Only a passed
-- second step starts the count again.
alter table user_credentials add column lock_count int not null default 0 check (lock_count >= 0);

-- ------------------------------------------------- moving to a new phone

-- The new authenticator seed waits here, sealed (AES-GCM, bound to 'totp-pending:<user id>'), until
-- a code from it is confirmed by the session that started the move. The live seed is untouched
-- until then, so an abandoned move changes nothing.
alter table user_credentials
  add column totp_pending_secret     text,
  add column totp_pending_expires_at timestamptz,
  add column totp_pending_session_id uuid,
  add column totp_pending_via        text check (totp_pending_via in ('totp', 'recovery_code', 'recent_recovery_sign_in')),
  add column totp_pending_attempts   int not null default 0 check (totp_pending_attempts >= 0),
  add constraint totp_pending_complete check (
    (totp_pending_secret is null) = (totp_pending_expires_at is null)
    and (totp_pending_secret is null) = (totp_pending_session_id is null)
    and (totp_pending_secret is null) = (totp_pending_via is null)
  );

-- ------------------------------------------------------------- sessions

-- How and when each session passed its second step: a sign-in by recovery code is shown as such,
-- and for 10 minutes it is enough (with the password) to start moving to a new phone.
alter table sessions
  add column second_step_method text check (second_step_method in ('totp', 'recovery_code')),
  add column mfa_passed_at      timestamptz,
  add constraint second_step_only_when_passed check (second_step_method is null or mfa_passed);

-- ------------------------------------------------------- recovery codes

-- A code can be spent once and never un-spent, and nothing else about it ever changes. A trigger,
-- so it holds for every role, the tables' owner included.
create or replace function recovery_code_spend_only() returns trigger
language plpgsql as $$
begin
  if old.used_at is not null or new.used_at is null
     or new.id <> old.id or new.user_id <> old.user_id or new.code_hash <> old.code_hash or new.created_at <> old.created_at then
    raise exception 'Axyon: a recovery code can only be marked used, once' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger recovery_codes_spend_only before update on recovery_codes
  for each row execute function recovery_code_spend_only();

-- ----------------------------------------------------------- audit logs

-- TRUNCATE skips row triggers, so the append-only logs refuse it separately. The company audit log
-- in 0001 had the same gap.
create trigger user_audit_log_no_truncate before truncate on user_audit_log
  for each statement execute function forbid_change();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function forbid_change();

commit;
