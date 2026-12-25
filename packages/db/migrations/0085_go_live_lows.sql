-- 0085 · Three small holes the reviews left for before going live
--
-- Each is by direct SQL only: the API never does any of them. Nobody can do more or less in the app.
--
--   1. News that an asset was added (review of pull request 86, N1). 0063 lets whoever approves assets
--      write it, because approving one adds it. Without assets:create it is now about an asset they are
--      approving at that moment, and no other asset or bill.
--   2. A money account posts to an account that holds money (reviews of pull requests 75 and 79). 0052 and
--      0059 hold its number, 0058 what may be added to the chart. Neither looked at what kind of account
--      the number already is, in a chart from before them.
--   3. A session that has ended stays ended (review of pull request 81). The role that signs people in
--      could clear the end of one, which its owner had signed out or a new password had closed.
--
-- New triggers beside the guards that are there: none of those is re-created, so a part that does so
-- keeps its own text. No data is changed.

begin;

-- ------------------------------------------------------------------ 1. news of an asset

create or replace function guard_asset_news() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() or app_can('assets', 'create') then
    return new;
  end if;
  -- asset_additions_guard (0063) stamps decided_at with the transaction's own time.
  if new.subject_type is distinct from 'asset' or not exists (
       select 1 from asset_additions a
        where a.company_id = new.company_id and a.asset_id = journal_uuid(new.subject_id)
          and a.status = 'approved' and a.decided_by = app_user_id() and a.decided_at = now()) then
    raise exception 'News of an asset is written by who adds assets, or by who approves that one, as they do' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger activity_events_asset_news before insert on activity_events
  for each row when (new.type = 'asset.added') execute function guard_asset_news();

-- ------------------------------------------------------------------ 2. where a money account posts

create or replace function guard_money_account_holds_money() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  -- As 0027 and 0059 have it: migrations, and the standard accounts of a company being created.
  if is_schema_admin() or (tg_op = 'INSERT' and current_user = 'axyon_provisioner') then
    return new;
  end if;
  if not exists (
       select 1 from accounts a
        where a.company_id = new.company_id and a.code = new.ledger_account
          and a.type = 'asset' and a.statement_line = 'Cash and cash equivalents' and not a.is_contra and a.is_active) then
    raise exception 'Axyon: a money account posts to an account that holds money' using errcode = 'P0052';
  end if;
  return new;
end $$;

-- Named to come after money_accounts_rules (0052, 0059), whose answer about the number is the more exact one.
-- As one is added, or brought back into use. One there already keeps working and can be archived.
create trigger money_accounts_to_money before insert on money_accounts
  for each row execute function guard_money_account_holds_money();
create trigger money_accounts_to_money_again before update on money_accounts
  for each row when (old.archived_at is not null and new.archived_at is null or new.ledger_account is distinct from old.ledger_account)
  execute function guard_money_account_holds_money();

-- ------------------------------------------------------------------ 3. a session's end

create or replace function guard_session_end() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if is_schema_admin() then
    return new;
  end if;
  if new.revoked_at is null then
    raise exception 'Axyon: a session that has ended is not brought back' using errcode = '42501';
  end if;
  -- The first end stands. Not refused: two of a person's own requests may end one session at the same moment.
  new.revoked_at := old.revoked_at;
  return new;
end $$;

create trigger sessions_stay_ended before update on sessions
  for each row when (old.revoked_at is not null) execute function guard_session_end();

commit;
