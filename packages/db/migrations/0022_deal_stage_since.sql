-- 0022: when each deal reached the stage it is in (crm_deals.stage_since), so the pipeline can say
-- how long a deal has sat still ("41 days in Proposal sent") and which deals have gone cold.
--
-- Forward-safe: one new column with a default, so code from before this migration (which never names
-- it) keeps working. Existing deals are backfilled from the audit trail: the last time each was moved,
-- won or lost, or when it was made if it never moved.

begin;

alter table crm_deals add column stage_since timestamptz;

-- The backfill. The migration runner's owner is an ordinary role, and FORCE ROW LEVEL SECURITY holds
-- it to the policies, under which it sees no company: run plainly, this update would change nothing
-- and still succeed. So FORCE is lifted from crm_deals alone, the one table written here, and put back
-- before the block ends. ALTER TABLE keeps crm_deals locked until the transaction ends, so no other
-- session ever sees it without FORCE, and any failure rolls everything back, FORCE included.
-- The audit trail is read company by company under its own policy (app.company_id), never with FORCE
-- lifted. If a deal were still missed, `set not null` below would stop the migration.
do $$
declare
  c uuid;
  ids uuid[];
begin
  alter table crm_deals no force row level security;
  -- With row security off, a read still held to a policy fails loudly instead of returning nothing.
  perform set_config('row_security', 'off', true);
  select coalesce(array_agg(distinct company_id), '{}') into ids from crm_deals;
  perform set_config('row_security', 'on', true);

  foreach c in array ids loop
    perform set_config('app.company_id', c::text, true);
    update crm_deals d
       set stage_since = coalesce(
             (select max(a.at) from audit_log a
               where a.company_id = c and a.target_type = 'crm_deal' and a.target_id = d.id::text
                 and a.action in ('crm.deal_moved', 'crm.deal_won', 'crm.deal_lost')),
             d.created_at)
     where d.company_id = c;
  end loop;
  perform set_config('app.company_id', '', true);

  alter table crm_deals force row level security;
end $$;

alter table crm_deals alter column stage_since set default now();
alter table crm_deals alter column stage_since set not null;

-- The app sets it when a deal changes stage (and never otherwise).
grant update (stage_since) on crm_deals to axyon_app;

commit;
