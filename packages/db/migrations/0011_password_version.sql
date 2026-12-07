-- Axyon: a session belongs to the password it was signed in with (Fable security review v6, M1).
--
-- A sign-in whose password check finished just before a password change, but whose session was
-- written just after it, used to survive the change: a half-signed-in session that could still
-- enter wrong codes and pause the account. Now every password change raises password_version, every
-- session records the version it was signed in with, and a session from an older version is refused
-- everywhere: when it is looked up, and again on the locked credentials row at the second step and
-- at every step-up.
--
-- Same tables, same grants: axyon_auth already reads and writes both (0002), and the provisioner's
-- insert at sign-up takes the default.

begin;

alter table user_credentials
  add column password_version int not null default 1 check (password_version >= 1);

-- Sessions open today were signed in with version 1. The default stays: the code always says which
-- version a new session belongs to, and an older build still running beside this schema (during a
-- deploy, or after its code is rolled back) can keep signing people in as version 1, which is what
-- every password has until it is first changed.
alter table sessions add column password_version int not null default 1;

commit;
