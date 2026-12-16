-- 0024: roles set to common practice, edited by the company's owner alone; each person's daily share
-- of space for files set by the owner (Ian's direction of 17 Dec 2026, Approvals AP-013).
--
--   * Every company gets three more standard roles (Billing, Purchases, Project manager), and each
--     standard role other than Owner is set to exactly the grants a company made today gets
--     (services/permissions.ts, SYSTEM_ROLES; checked by test/upgrade-backfill.test.ts). A company's
--     own role with the same name is left as it is, and no standard role of that name is made.
--   * The app may now remove a role and a role's grants, so the owner can edit roles. The database
--     lets nobody but the company's owner add, change or remove a role or a grant through the app,
--     and nobody at all change the Owner role, whatever the app does.
--   * file_space_policy holds the owner's daily share per person (10 MB to 2 GB; 250 MB when unset).
--   * Axyon's dots in Axyon's blue are the background until a company picks its own.
--   * Approval limits (the journal limit first) change only when a second person co-signs.
--
-- Forward-safe: new rows, a new table, triggers that the app's own code already satisfies (only
-- services/roles.ts writes roles, and it refuses anyone but the owner), and one new grant (delete).
-- Code from before this migration never deletes roles or grants, so it keeps working.

begin;

-- ------------------------------------------------------------------ guard

create or replace function assert_roles_owner() returns trigger
language plpgsql as $$
declare
  rid uuid;
  owner_role boolean;
begin
  -- Migrations, and the provisioner writing a new company's roles as it creates the company: only
  -- while the company has nobody in it yet (review of PR 38, L6).
  if is_schema_admin() then
    return coalesce(new, old);
  end if;
  if current_user = 'axyon_provisioner' and tg_op = 'INSERT'
     and not exists (select 1 from memberships m where m.company_id = new.company_id) then
    return new;
  end if;
  if not app_is_company_owner() then
    raise exception 'Only the company owner can change what roles can do' using errcode = '42501';
  end if;
  if tg_table_name = 'roles' then
    if tg_op in ('UPDATE', 'DELETE') and old.is_system and old.name = 'Owner' then
      raise exception 'The Owner role can always do everything. It can''t be changed.' using errcode = '42501';
    end if;
    if tg_op in ('INSERT', 'UPDATE') and lower(btrim(new.name)) = 'owner' then
      raise exception 'There is only one Owner role' using errcode = '42501';
    end if;
    -- Standard roles stay standard, keep their names, and stay; the owner's own never become standard.
    if tg_op = 'INSERT' and new.is_system then
      raise exception 'Only Axyon adds standard roles' using errcode = '42501';
    end if;
    if tg_op = 'UPDATE' and (new.is_system is distinct from old.is_system or (old.is_system and new.name is distinct from old.name)) then
      raise exception 'The standard roles keep their names' using errcode = '42501';
    end if;
    if tg_op = 'DELETE' and old.is_system then
      raise exception 'The standard roles stay' using errcode = '42501';
    end if;
    return coalesce(new, old);
  end if;
  -- role_permissions: never the Owner role's grants.
  rid := coalesce(new.role_id, old.role_id);
  select r.is_system and r.name = 'Owner' into owner_role from roles r where r.id = rid;
  if coalesce(owner_role, false) or (tg_op = 'UPDATE' and old.role_id is distinct from new.role_id) then
    raise exception 'The Owner role can always do everything. It can''t be changed.' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;

-- One role per name, whatever the case or the spaces around it (review of PR 38, L2).
create unique index roles_name_folded on roles (company_id, lower(btrim(name)));

create trigger roles_owner_only before insert or update or delete on roles
  for each row execute function assert_roles_owner();
create trigger role_permissions_owner_only before insert or update or delete on role_permissions
  for each row execute function assert_roles_owner();

grant delete on roles, role_permissions to axyon_app;

-- Who holds which role is guarded like the roles themselves (review of PR 38, M1). The app never adds
-- a membership (joining by invitation runs as the provisioner), so it loses insert. Through the app,
-- an update changes only a role or a removal, never the owner's membership or one's own, needs
-- users:edit or users:delete, and stays within the reach of the person making it (the role given and
-- the role taken away hold nothing they don't); the Owner role is given or taken by the company's
-- owner alone.
revoke insert on memberships from axyon_app;

create or replace function guard_membership() returns trigger
language plpgsql as $$
declare
  owner_id uuid;
  beyond boolean;
begin
  if is_schema_admin() or current_user = 'axyon_provisioner' then
    return coalesce(new, old);
  end if;
  if tg_op <> 'UPDATE' or (new.company_id, new.user_id) is distinct from (old.company_id, old.user_id) then
    raise exception 'Only joining by invitation adds someone to a company' using errcode = '42501';
  end if;
  select c.owner_user_id into owner_id from companies c where c.id = old.company_id;
  if old.user_id = owner_id or old.user_id = app_user_id() then
    raise exception 'Nobody changes the owner''s membership, or their own' using errcode = '42501';
  end if;
  if new.role_id is not distinct from old.role_id and new.status is not distinct from old.status then
    return new;
  end if;
  if new.role_id is distinct from old.role_id and not app_can('users', 'edit') then
    raise exception 'Your role does not allow changing roles' using errcode = '42501';
  end if;
  if new.status is distinct from old.status and (new.status <> 'removed' or not app_can('users', 'delete')) then
    raise exception 'Only an invitation brings someone back; removing needs users:delete' using errcode = '42501';
  end if;
  if not app_is_company_owner() then
    select exists (
      select 1 from roles r
       where r.id in (old.role_id, new.role_id) and r.is_system and r.name = 'Owner'
    ) or exists (
      select 1 from role_permissions rp
       where rp.role_id in (old.role_id, new.role_id) and not app_can(rp.module, rp.action)
    ) into beyond;
    if beyond then
      raise exception 'That role can do things your role cannot. Ask the owner.' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create trigger memberships_guard before insert or update or delete on memberships
  for each row execute function guard_membership();

-- Whoever recorded a bill doesn't record paying it, the owner excepted; a payment is recorded as
-- the person recording it (review of PR 38, L5; services/bills.ts payBill says the same).
create or replace function guard_bill_payment() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if new.created_by is distinct from app_user_id() then
    raise exception 'A payment is recorded as the person recording it' using errcode = '42501';
  end if;
  if not app_is_company_owner() and exists (select 1 from bills b where b.id = new.bill_id and b.created_by = new.created_by) then
    raise exception 'Whoever recorded a bill doesn''t record paying it' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger bill_payments_duties before insert on bill_payments
  for each row execute function guard_bill_payment();

-- ------------------------------------------------------- daily share of space

create table file_space_policy (
  company_id          uuid primary key references companies(id),
  person_daily_bytes  bigint not null check (person_daily_bytes between 10485760 and 2147483648),
  updated_by          uuid not null references users(id),
  updated_at          timestamptz not null default now()
);
alter table file_space_policy enable row level security;
alter table file_space_policy force row level security;
-- Every member reads it (each upload checks it); only the owner writes it.
create policy company_isolation on file_space_policy
  using (company_id = app_company_id())
  with check (company_id = app_company_id() and app_is_company_owner() and updated_by = app_user_id());
grant select, insert, update on file_space_policy to axyon_app;

-- ------------------------------------------------------ Axyon's dots by default
--
-- A company that hasn't chosen a background gets Axyon's dots, in Axyon's blue (#2D4BD8, the logo's
-- colour); a company can switch the dots to its own primary colour. Companies with a saved look keep
-- their background; their dots, if they have them, turn Axyon blue until they choose their colour.
alter table company_branding add column pattern_tone text not null default 'axyon' check (pattern_tone in ('axyon', 'brand'));
alter table company_branding alter column pattern set default 'dots';

-- ------------------------------------------------------- approval limits
--
-- The amount above which a manual journal needs a second person (KES 250,000 unless a company changes
-- it; control accounts always need one). A change is proposed by someone with controls:edit and takes
-- effect only when someone else with controls:approve co-signs it. The company's owner may change it
-- alone only when nobody else can co-sign, and that change is marked as made by one person. The
-- database refuses a limit no co-signed change stands behind, a change decided by its proposer, and
-- any rewriting of a change once made.

create table approval_limits (
  company_id    uuid not null references companies(id),
  key           text not null check (key in ('journal')),
  amount_minor  bigint not null check (amount_minor between 0 and 10000000000),
  updated_at    timestamptz not null default now(),
  primary key (company_id, key)
);

create table approval_limit_changes (
  id             uuid primary key,
  company_id     uuid not null references companies(id),
  key            text not null check (key in ('journal')),
  from_minor     bigint not null check (from_minor >= 0),
  to_minor       bigint not null check (to_minor between 0 and 10000000000),
  reason         text not null check (length(reason) between 3 and 300),
  proposed_by    uuid not null references users(id),
  proposed_at    timestamptz not null default now(),
  status         text not null default 'pending' check (status in ('pending', 'applied', 'declined', 'withdrawn')),
  sole_signer    boolean not null default false,
  decided_by     uuid references users(id),
  decided_at     timestamptz,
  decision_note  text check (decision_note is null or length(decision_note) <= 300),
  check ((status = 'pending') = (decided_by is null) and (decided_by is null) = (decided_at is null)),
  check (not sole_signer or (status = 'applied' and decided_by = proposed_by)),
  check (sole_signer or status = 'withdrawn' or decided_by is null or decided_by <> proposed_by)
);
create unique index approval_limit_changes_one_pending on approval_limit_changes (company_id, key) where status = 'pending';

do $$
declare
  t text;
begin
  foreach t in array array['approval_limits', 'approval_limit_changes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())', t);
  end loop;
end $$;
grant select, insert, update on approval_limits, approval_limit_changes to axyon_app;

/** Anyone else, active in this company and not an AI agent, who may co-sign. */
create or replace function app_other_limit_cosigners() returns integer
language sql stable as $$
  select count(distinct m.user_id)::int
    from memberships m join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id and rp.scope = 'all'
    join users u on u.id = m.user_id
   where m.company_id = app_company_id() and m.status = 'active' and m.user_id <> app_user_id() and not u.is_agent
     and rp.module = 'controls' and rp.action in ('approve', 'admin')
$$;

create or replace function guard_limit_change() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if tg_op = 'INSERT' then
    if new.proposed_by is distinct from app_user_id() or not app_can('controls', 'edit') then
      raise exception 'Only someone allowed to propose limit changes can propose one, as themselves' using errcode = '42501';
    end if;
    if new.status = 'applied' and not (new.sole_signer and app_is_company_owner() and app_can('controls', 'approve')
        and app_other_limit_cosigners() = 0 and new.decided_at = now()) then
      raise exception 'A limit change takes effect only once a second person co-signs it' using errcode = '42501';
    end if;
    if new.status not in ('pending', 'applied') then
      raise exception 'A new limit change is pending' using errcode = '42501';
    end if;
    return new;
  end if;
  -- UPDATE: only the decision, once, on a pending change; nothing else about it ever changes.
  if (new.id, new.company_id, new.key, new.from_minor, new.to_minor, new.reason, new.proposed_by, new.proposed_at, new.sole_signer)
     is distinct from (old.id, old.company_id, old.key, old.from_minor, old.to_minor, old.reason, old.proposed_by, old.proposed_at, old.sole_signer)
     or old.status <> 'pending' then
    raise exception 'A limit change can''t be rewritten' using errcode = '42501';
  end if;
  if new.decided_by is distinct from app_user_id() or new.decided_at is distinct from now() then
    raise exception 'A limit change is decided by the person deciding, now' using errcode = '42501';
  end if;
  if new.status = 'withdrawn' and new.decided_by <> old.proposed_by then
    raise exception 'Only the person who proposed a change can withdraw it' using errcode = '42501';
  end if;
  if new.status in ('applied', 'declined') and (new.decided_by = old.proposed_by or not app_can('controls', 'approve')) then
    raise exception 'Someone else, allowed to co-sign, decides a limit change' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger approval_limit_changes_guard before insert or update on approval_limit_changes
  for each row execute function guard_limit_change();

create or replace function guard_approval_limit() returns trigger
language plpgsql as $$
begin
  if is_schema_admin() then return new; end if;
  if not exists (
    select 1 from approval_limit_changes c
     where c.company_id = new.company_id and c.key = new.key and c.status = 'applied'
       and c.to_minor = new.amount_minor and c.decided_by = app_user_id() and c.decided_at = now()
  ) then
    raise exception 'A limit changes only through a co-signed change' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger approval_limits_guard before insert or update on approval_limits
  for each row execute function guard_approval_limit();

-- ------------------------------------------------------ standard roles today
--
-- FORCE is lifted only inside this transaction: ALTER TABLE keeps the tables locked until it ends, so
-- no other session ever sees them without it, and any failure rolls everything back, FORCE included.
do $$
declare
  -- 'Role:module:action', the grants every standard role but Owner gets (SYSTEM_ROLES).
  standard text[];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  -- Every company has its Owner role; companies itself stays forced, so it is found through roles.
  insert into roles (company_id, name, is_system)
  select c.company_id, n.name, true
    from (select distinct company_id from roles) c
   cross join (values ('Billing'), ('Purchases'), ('Project manager')) as n(name)
   where not exists (select 1 from roles r where r.company_id = c.company_id and r.name = n.name);

  -- No temporary table: production gives the migration owner no TEMP right (review of PR 38, H1).
  standard := array[
    'Accountant:invoices:view', 'Accountant:invoices:create', 'Accountant:invoices:edit', 'Accountant:invoices:export',
    'Accountant:clients:view', 'Accountant:clients:create', 'Accountant:clients:edit', 'Accountant:payments:view',
    'Accountant:payments:create', 'Accountant:bills:view', 'Accountant:bills:create', 'Accountant:bills:edit',
    'Accountant:bills:export', 'Accountant:pettycash:view', 'Accountant:pettycash:create', 'Accountant:pettycash:edit',
    'Accountant:pettycash:approve', 'Accountant:claims:view', 'Accountant:claims:create', 'Accountant:claims:edit',
    'Accountant:claims:approve', 'Accountant:journals:view', 'Accountant:journals:create', 'Accountant:reports:view',
    'Accountant:reports:edit', 'Accountant:reports:export', 'Accountant:projects:view', 'Accountant:controls:edit',
    'Billing:invoices:view', 'Billing:invoices:create', 'Billing:clients:view', 'Billing:clients:create',
    'Billing:payments:view', 'Billing:projects:view', 'Purchases:bills:view', 'Purchases:bills:create',
    'HR:hr:view', 'HR:hr:create', 'HR:hr:edit', 'HR:hr:approve',
    'HR:payroll:view', 'HR:payroll:create', 'Project manager:projects:view', 'Project manager:projects:create',
    'Project manager:projects:edit', 'Project manager:clients:view', 'Project manager:crm:view', 'Sales:crm:view',
    'Sales:crm:create', 'Sales:crm:edit', 'Sales:clients:view', 'Sales:clients:create',
    'Viewer:invoices:view', 'Viewer:clients:view', 'Viewer:payments:view', 'Viewer:bills:view',
    'Viewer:pettycash:view', 'Viewer:claims:view', 'Viewer:journals:view', 'Viewer:reports:view'
  ];
  -- Employee holds nothing; Owner holds everything and is not touched.

  delete from role_permissions p
   using roles r
   where p.role_id = r.id and r.is_system and r.name <> 'Owner'
     and not exists (select 1 from unnest(standard) as g(x) where split_part(g.x, ':', 1) = r.name and split_part(g.x, ':', 2) = p.module and split_part(g.x, ':', 3) = p.action);

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(standard) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));

  -- The Owner role holds every action of the new area, as of every other.
  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, 'controls', a.action
    from roles r cross join (values ('view'), ('create'), ('edit'), ('approve'), ('export'), ('delete'), ('admin')) as a(action)
   where r.is_system and r.name = 'Owner'
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = 'controls' and p.action = a.action);

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
