-- Axyon: modules that know about each other, and grants that fail closed.
--
-- A project started from a won deal keeps the deal it came from. The link is on the project only,
-- so it reads both ways (the deal finds its project through the unique index) and can never point
-- two ways at once. One project per deal, as one quote per deal (0017).
--
-- The link is set when the project is made and never changes: axyon_app has no update right on the
-- column (its update grant on projects names columns, 0018). The composite foreign key keeps it in
-- the project's own company. Who may start a project from a deal (projects:create and crm:view) is
-- checked by the API, as every CRM permission is.

begin;

alter table projects add column deal_id uuid;
alter table projects add constraint projects_deal_fk foreign key (deal_id, company_id) references crm_deals (id, company_id);
create unique index projects_deal on projects (company_id, deal_id) where deal_id is not null;

-- A grant's scope ('own', 'team', 'division') is not enforced anywhere yet: until it is, such a grant
-- counts for nothing rather than for every record (fail closed). Every standard role's grants are
-- 'all' (the column's default), so no standard role changes. The API's loadActor() reads grants the
-- same way. Otherwise the same rule as 0018: the action or the module's admin, as an active member
-- of the current company.
create or replace function app_can(p_module text, p_action text) returns boolean
language sql stable as $$
  select exists (
    select 1
      from memberships m
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
     where m.company_id = app_company_id() and m.user_id = app_user_id() and m.status = 'active'
       and rp.module = p_module and rp.action in (p_action, 'admin') and rp.scope = 'all'
  )
$$;

commit;
