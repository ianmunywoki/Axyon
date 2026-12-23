-- 0025: payroll rules from official sources, and dots the owner can size and space
-- (Ian's direction of 17 Dec 2026, Approvals AP-015; research of 17 Dec 2026, gaps D1, D2, D5, D6, D10).
--
--   * employee_pay gains what the rule pack KE-PAYROLL-2026.03 needs to know about a person's tax:
--     whether they are resident (only residents get personal and insurance relief), whether this is
--     their main job or a second one, a disability exemption certificate (number and expiry), and
--     monthly post-retirement medical fund and mortgage interest amounts with a note on the
--     documents seen. Defaults are today's behaviour: resident, main job, nothing else.
--     A row that said "no personal relief here" (a second job) becomes a secondary employment.
--   * payroll_settings holds one company choice: NSSF Tier II contracted out to an approved pension
--     scheme. Everyone in the company can read it (a pay run needs it); only the company's owner
--     writes it, because it decides where statutory money is sent.
--   * payroll_payments may record paying that scheme ('pension_scheme'), and every company's chart
--     gets account 2127 for what is owed to it.
--   * A draft pay run may move to the rule pack it was last worked out with (pay_runs.rule_pack).
--   * company_branding gains the dots' size and spacing. Defaults are today's look. The existing
--     trigger still lets only the owner or the brand manager change the row.
--
-- Forward-safe: new columns with defaults, a wider check, a new table, one new account and two new
-- column grants. Code from before this migration keeps working: it never writes the new columns,
-- and reads none of them. Rollback: revert the code and leave this applied.

begin;

-- ------------------------------------------------------------ a person's tax

alter table employee_pay
  -- Resident in Kenya for tax. Only residents get personal relief and insurance relief.
  add column resident                       boolean not null default true,
  -- A second job is 'secondary': no personal relief, taxed as KRA's P10 return taxes it.
  add column employment_type                text not null default 'primary' check (employment_type in ('primary', 'secondary')),
  -- KRA's income tax exemption certificate for a person with a disability. Health data: read only
  -- with payroll:view or by the employee themself (this table's policies), never written to the audit log.
  add column disability_cert_number         text check (disability_cert_number is null or disability_cert_number ~ '^[A-Za-z0-9][A-Za-z0-9/ -]{2,39}$'),
  add column disability_cert_expires        date,
  -- What the employee pays each month, deducted before tax up to the rule pack's limits. Not taken from pay.
  add column post_retirement_medical_minor  bigint not null default 0 check (post_retirement_medical_minor between 0 and 1000000000000),
  add column mortgage_interest_minor        bigint not null default 0 check (mortgage_interest_minor between 0 and 1000000000000),
  -- Which documents were seen (the employer keeps them): a lender's statement, the fund's certificate.
  add column relief_note                    text check (relief_note is null or length(relief_note) <= 500),
  add constraint employee_pay_disability_cert check ((disability_cert_number is null) = (disability_cert_expires is null));

grant update (resident, employment_type, disability_cert_number, disability_cert_expires, post_retirement_medical_minor,
              mortgage_interest_minor, relief_note) on employee_pay to axyon_app;

-- "No personal relief here" meant a second job (0016). FORCE ROW LEVEL SECURITY holds the migration's
-- owner to the policies, under which it sees no row; as in 0012 and 0024 it is lifted from this one
-- table for this one statement and put back before the block ends. ALTER TABLE keeps the table locked
-- until the transaction ends, so no other session sees it without FORCE. The "nobody changes their own
-- pay" trigger looks the employee up in `employees`, which stays FORCEd (and so can't be read with row
-- security off): it is switched off for this statement, in which nobody is signed in, and back on after.
do $$
begin
  alter table employee_pay no force row level security;
  alter table employee_pay disable trigger employee_pay_not_own;
  -- With row security off, a role that still cannot read every row gets an error, not a short list.
  perform set_config('row_security', 'off', true);
  update employee_pay set employment_type = 'secondary' where not personal_relief and employment_type = 'primary';
  perform set_config('row_security', 'on', true);
  alter table employee_pay enable trigger employee_pay_not_own;
  alter table employee_pay force row level security;
end $$;

-- ---------------------------------------------------------- payroll settings

create table payroll_settings (
  company_id                 uuid primary key references companies(id),
  -- NSSF Act 2013, s.21: Tier II may go to a scheme the Retirement Benefits Authority approved. Tier I always goes to NSSF.
  nssf_tier2_contracted_out  boolean not null default false,
  pension_scheme_name        text check (pension_scheme_name is null or length(trim(pension_scheme_name)) between 2 and 120),
  updated_by                 uuid not null references users(id),
  updated_at                 timestamptz not null default now(),
  check (not nssf_tier2_contracted_out or pension_scheme_name is not null)
);
alter table payroll_settings enable row level security;
alter table payroll_settings force row level security;
-- Every member reads it (working out a pay run needs it); only the company's owner writes it, as themself.
create policy payroll_settings_read on payroll_settings for select using (company_id = app_company_id());
create policy payroll_settings_add on payroll_settings for insert
  with check (company_id = app_company_id() and app_is_company_owner() and updated_by = app_user_id());
create policy payroll_settings_change on payroll_settings for update
  using (company_id = app_company_id() and app_is_company_owner())
  with check (company_id = app_company_id() and app_is_company_owner() and updated_by = app_user_id());
-- No delete: the setting is switched off, not removed.
grant select, insert, update on payroll_settings to axyon_app;

-- Paying the approved scheme its contracted-out Tier II.
alter table payroll_payments drop constraint payroll_payments_kind_check;
alter table payroll_payments add constraint payroll_payments_kind_check
  check (kind in ('net_pay', 'paye', 'nssf', 'shif', 'housing_levy', 'nita', 'helb', 'pension_scheme'));

-- A draft run worked out again uses the rule pack of the day; the run says which. An approved run
-- never changes (pay_run_guard, 0016).
grant update (rule_pack) on pay_runs to axyon_app;

-- Every company's chart gets the account for what is owed to the scheme (new companies get it from
-- the chart in the code). FORCE is lifted from the two tables this reads and writes, as in 0012.
do $$
begin
  alter table companies no force row level security;
  alter table accounts no force row level security;
  perform set_config('row_security', 'off', true);
  insert into accounts (company_id, code, name, type, statement_line)
    select id, '2127', 'Pension scheme payable (NSSF Tier II contracted out)', 'liability', 'Other payables' from companies
    on conflict (company_id, code) do nothing;
  perform set_config('row_security', 'on', true);
  alter table companies force row level security;
  alter table accounts force row level security;
end $$;

-- --------------------------------------------------------- the dots, sized
--
-- Ian, 17 Dec 2026: the dots "should also be customizable". The owner (or the brand manager) picks
-- a size and a spacing; 'medium' and 'normal' are the look of 0024.
alter table company_branding
  add column pattern_dot_size text not null default 'medium' check (pattern_dot_size in ('small', 'medium', 'large')),
  add column pattern_spacing  text not null default 'normal' check (pattern_spacing in ('tight', 'normal', 'airy'));

commit;
