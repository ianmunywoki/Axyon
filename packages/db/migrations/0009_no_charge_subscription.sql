-- Axyon: a subscription that is never charged.
--
-- A private deployment runs one company for the organization that operates it (RADD's own company
-- on its own address). Its subscription carries no_charge: it has no trial, never falls due and
-- cannot be cancelled or lapse while the flag is set. The database refuses any other state, so no
-- later billing code can block that company by mistake.
--
-- Forward-safe: one new column with a default and one new constraint. Existing rows get
-- no_charge = false and are otherwise untouched. Code from before this migration keeps working,
-- because it never names the column.

begin;

alter table subscriptions
  add column no_charge boolean not null default false;

alter table subscriptions
  add constraint subscriptions_no_charge_stays_active
  check (not no_charge or (status = 'active' and trial_ends_at is null));

commit;
