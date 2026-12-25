-- Three gaps in stock, vehicles and assets that wave 1 left under "Still to do". docs/DECISIONS.md,
-- "Goods, mileage and assets: three gaps closed" (25 Dec 2026).
--
-- 1. GOODS ON AN INVOICE LINE. A line now says where its goods leave from and which serial numbers
--    are sold; the company chooses which of the two are printed. The database holds the line and the
--    stock movements to each other, both ways; a credit note brings back only what that invoice took
--    out, from the place, batch and serial number it left with; and a serial number can't be sold
--    twice, by two people at the same moment either.
--
-- 2. MILEAGE ON AN INVOICE. invoice_trips says which trips a line charges for. A trip is on one live
--    invoice line at most (a unique index). A credit note that takes the line back in full frees them.
--
-- 3. AN ASSET WITHOUT A BILL. asset_additions: an asset the owners put into the company, or one paid
--    for straight from a money account. The company's owner records one alone; anybody else asks, and
--    someone else who may approve decides. New account 3050. journal_rule_asset (0029a) is re-created
--    whole, with one branch added for these and an opening asset's entry held on every side. No other
--    open part re-creates it.
--
-- After the review of pull request 86 (25 Dec 2026): a credit note's lines add up to what it credits
-- (H1); whoever may approve assets may also write the news of one, activity_event_allowed (0058)
-- re-created whole for it (M1); the register holds the asset that was approved, its name and details
-- included (M2); what is printed under a line of goods is the line's own serial numbers and place (M3).
--
-- New tables, columns, triggers and functions otherwise: 0028, 0029 and 0029a are not edited. No
-- temporary tables. Rollback: the code of before this migration can't sell stocked goods until the
-- trigger stock_movements_with_lines is dropped (docs/DECISIONS.md).

begin;

-- ============================================================================================
-- 1. Goods on an invoice line
-- ============================================================================================

-- What the client sees of a line's goods, set with the other stock settings (settings:edit, by the
-- row policy 0028 gave the table). It applies to documents issued from then on.
alter table stock_settings
  add column invoice_serials   boolean not null default true,
  add column invoice_location  boolean not null default false;
grant update (invoice_serials, invoice_location) on stock_settings to axyon_app;

-- A client's link shows a line's description, quantity, price, amount and VAT code and nothing else
-- (0005). One more: `detail`, the words printed under the description. The ids and the serial numbers
-- a company chose not to print stay behind.
create or replace function public_lines(p_lines jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'description', e->'description', 'detail', e->'detail', 'quantity', e->'quantity', 'rate', e->'rate', 'net', e->'net', 'vat', e->'vat'))), '[]'::jsonb)
    from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) e
$$;

/**
 * The words printed under a line of goods are made from the line's own serial numbers and place, in one
 * of the three ways a company can choose, or not at all (services/stock.ts, goodsDetail, makes them).
 * They are all the client sees, so they say nothing the line, and through it the stock, doesn't.
 */
create or replace function goods_detail_agrees(p_line jsonb, p_place text) returns boolean
language plpgsql immutable set search_path = public, pg_temp as $$
declare
  detail text := p_line->>'detail';
  numbers text;
  place text := 'From ' || p_place;
begin
  if not p_line ? 'detail' then
    return true;
  end if;
  if jsonb_typeof(p_line->'serials') = 'array' and jsonb_array_length(p_line->'serials') > 0 then
    numbers := 'Serial number' || case when jsonb_array_length(p_line->'serials') = 1 then '' else 's' end || ': '
      || (select string_agg(s.serial, ', ' order by s.n) from jsonb_array_elements_text(p_line->'serials') with ordinality s(serial, n));
  end if;
  return coalesce(detail = any (array[numbers, place, numbers || E'\n' || place]), false);
end $$;

/**
 * One movement of a serial number at a time. 0028 checks after each movement that a serial number is
 * in one place at most, but two sessions at the same moment each saw it still in stock, and both sold
 * it. Now the second waits here until the first is done, and 0028's check then reads what it did.
 * That reading needs a read committed transaction, as journal entries do (0029a).
 */
create or replace function guard_serial_movement() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' and not journal_writer_is_admin() then
    raise exception 'Axyon: serial numbers move in a read committed transaction' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('serial:' || new.company_id::text || ':' || new.item_id::text || ':' || new.serial, 0));
  return new;
end $$;

create trigger stock_movements_serial_alone before insert on stock_movements
  for each row when (new.serial is not null) execute function guard_serial_movement();

/**
 * At commit: what an invoice's lines say left stock is what left it. For each item, from each place,
 * the quantities agree; and the serial numbers on the lines are the serial numbers that moved. Asked
 * from both sides, so an invoice can't name a serial number it did not take out of stock, and nothing
 * leaves stock on an invoice that doesn't say so. (How many of each item: 0029a.)
 */
create or replace function check_invoice_goods() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  inv_id uuid;
  the_item uuid;
  wrong boolean;
begin
  if tg_table_name = 'invoices' then
    inv_id := new.id;
  else
    inv_id := new.source_id;
    the_item := new.item_id;
  end if;
  with line as (
    select journal_uuid(l->>'itemId') as item, l->>'locationId' as place, (l->>'quantity')::numeric as quantity,
           case when jsonb_typeof(l->'serials') = 'array' then l->'serials' end as serials
      from invoices i, jsonb_array_elements(i.lines) l
     where i.id = inv_id and i.company_id = new.company_id and (l ? 'locationId' or l ? 'serials' or l ? 'itemId')
       and (the_item is null or journal_uuid(l->>'itemId') = the_item)
  ), moved as (
    select m.item_id as item, m.location_id::text as place, m.quantity, m.serial
      from stock_movements m
     where m.company_id = new.company_id and m.source_type = 'invoice' and m.source_id = inv_id and (the_item is null or m.item_id = the_item)
  )
  select exists (select 1 from (select item, place, quantity from line where place is not null union all select item, place, quantity from moved) x
                  group by item, place having sum(quantity) <> 0)
      or exists (select 1 from (select item, s.serial, 1 as n from line, jsonb_array_elements_text(line.serials) s(serial)
                                union all select item, serial, -1 from moved where serial is not null) x
                  group by item, serial having sum(n) <> 0)
      or exists (select 1 from line where serials is not null and jsonb_array_length(serials) <> quantity)
      -- Review of pull request 86, M3: the place by its own name, and the printed words from the line's own goods.
      or exists (select 1 from invoices i cross join lateral jsonb_array_elements(i.lines) l
                   left join stock_locations p on p.id = journal_uuid(l->>'locationId') and p.company_id = i.company_id
                  where i.id = inv_id and i.company_id = new.company_id
                    and (l->>'location' is distinct from p.name or not goods_detail_agrees(l, p.name)))
    into wrong;
  if wrong then
    raise exception 'An invoice''s goods leave from the place, and with the serial numbers, its lines say' using errcode = '23514';
  end if;
  return null;
end $$;

-- Named to fire after 0028's and 0029a's checks, which answer first in their own words. Who is exempt
-- is settled as the row is written (0029a): the schema's owner, for a backfill or a restore.
create constraint trigger stock_movements_with_lines after insert on stock_movements
  deferrable initially deferred for each row
  when (new.source_type = 'invoice' and not journal_writer_is_admin())
  execute function check_invoice_goods();
create constraint trigger invoices_with_goods after insert on invoices
  deferrable initially deferred for each row
  when (not journal_writer_is_admin() and jsonb_path_exists(new.lines, '$[*] ? (exists (@.locationId) || exists (@.serials) || exists (@.location) || exists (@.detail))'))
  execute function check_invoice_goods();

/**
 * At commit: goods come back on a credit note as they left on its invoice. 0029a holds how many of an
 * item come back; this holds which: for each place, batch and serial number, the invoice's credit
 * notes bring back no more than the invoice took out.
 */
create or replace function check_goods_back() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if (select coalesce(sum(m.quantity), 0) from stock_movements m
       where m.company_id = new.company_id and m.item_id = new.item_id and m.location_id = new.location_id
         and m.batch is not distinct from new.batch and m.serial is not distinct from new.serial
         and ((m.source_type = 'invoice' and m.source_id = (select c.invoice_id from credit_notes c where c.id = new.source_id and c.company_id = new.company_id))
           or (m.source_type = 'credit_note' and m.source_id in (
                 select o.id from credit_notes c join credit_notes o on o.invoice_id = c.invoice_id and o.company_id = c.company_id
                  where c.id = new.source_id and c.company_id = new.company_id)))) > 0 then
    raise exception 'A credit note brings back what its invoice sold: the same serial numbers and batches, to the place they left' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger stock_movements_with_return after insert on stock_movements
  deferrable initially deferred for each row
  when (new.source_type = 'credit_note' and not journal_writer_is_admin())
  execute function check_goods_back();

/**
 * What a credit note's lines say is what it credits (review of pull request 86, H1). Each line names a
 * line of the invoice and credits something on it; together they are the note's own amount before VAT,
 * which its entry and its totals are held to (0005, 0029a). By SQL a note for one shilling said it
 * credited a whole line, and freed the trips on it. Whatever reads `sourceLine` later leans on this.
 * A note with no lines at all credits no line, and frees nothing.
 */
create or replace function guard_credit_note_lines() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if jsonb_typeof(new.lines) <> 'array' then
    raise exception 'A credit note''s lines are a list' using errcode = '23514';
  end if;
  if jsonb_array_length(new.lines) = 0 then
    return new;
  end if;
  -- Whole amounts above zero, on lines the invoice has. Checked before anything is added up.
  if exists (select 1 from jsonb_array_elements(new.lines) l
              where coalesce(l->>'net', '') !~ '^[1-9][0-9]{0,14}$' or coalesce(l->>'sourceLine', '') !~ '^(0|[1-9][0-9]{0,3})$') then
    raise exception 'Each line of a credit note credits an amount on a line of its invoice' using errcode = '23514';
  end if;
  if (select sum((l->>'net')::bigint) from jsonb_array_elements(new.lines) l) <> new.net_minor then
    raise exception 'A credit note''s lines add up to what it credits' using errcode = '23514';
  end if;
  -- On one line, this note and the ones before it: no more than the line was for.
  if exists (
       select 1
         from (select (l->>'sourceLine')::int as line, sum((l->>'net')::bigint) as net from jsonb_array_elements(new.lines) l group by 1) n
         join invoices i on i.id = new.invoice_id and i.company_id = new.company_id
        where n.net + (select coalesce(sum((x->>'net')::bigint), 0) from credit_notes c, jsonb_array_elements(c.lines) x
                        where c.company_id = new.company_id and c.invoice_id = new.invoice_id and x->>'sourceLine' = n.line::text)
              > coalesce((i.lines->n.line->>'net')::bigint, 0)) then
    raise exception 'A credit note credits no more on a line than the invoice charged for it' using errcode = '23514';
  end if;
  return new;
end $$;

-- Named to fire after 0058's credit_notes_guard, which answers first.
create trigger credit_notes_lines_add_up before insert on credit_notes
  for each row execute function guard_credit_note_lines();

/**
 * At commit: the serial numbers a credit note names came back with it, on goods the invoice line sold,
 * and the words it prints are those numbers (M3, the other document). A number that comes back on a
 * line this note doesn't credit is in the movements and not on the note, so this asks one way only.
 */
create or replace function check_credit_note_goods() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if exists (select 1 from jsonb_array_elements(new.lines) l where not goods_detail_agrees(l, null))
     or exists (
       select 1 from invoices i, jsonb_array_elements(new.lines) l,
              jsonb_array_elements_text(case when jsonb_typeof(l->'serials') = 'array' then l->'serials' else '[]'::jsonb end) s(serial)
        where i.id = new.invoice_id and i.company_id = new.company_id
          and not exists (select 1 from stock_movements m
                           where m.company_id = new.company_id and m.source_type = 'credit_note' and m.source_id = new.id and m.serial = s.serial
                             and m.item_id = journal_uuid(i.lines->(l->>'sourceLine')::int->>'itemId'))) then
    raise exception 'A credit note names the serial numbers that came back with it' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger credit_notes_with_goods after insert on credit_notes
  deferrable initially deferred for each row
  when (not journal_writer_is_admin() and jsonb_path_exists(new.lines, '$[*] ? (exists (@.serials) || exists (@.detail))'))
  execute function check_credit_note_goods();

-- ============================================================================================
-- 2. Mileage on an invoice
-- ============================================================================================

create unique index if not exists vehicle_trips_id_company on vehicle_trips (id, company_id);

-- Which trips an invoice line charges for. A row is never removed: freeing a trip stamps it with the
-- credit note that took the line back, and the trip can go on another invoice.
create table invoice_trips (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  invoice_id      uuid not null,
  -- The invoice's line, counted from 1.
  line_no         integer not null check (line_no between 1 and 200),
  trip_id         uuid not null,
  km              integer not null check (km > 0),
  amount_minor    bigint not null check (amount_minor > 0),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  released_at     timestamptz,
  released_by     uuid references users(id),
  credit_note_id  uuid,
  check ((released_at is null) = (released_by is null) and (released_at is null) = (credit_note_id is null)),
  foreign key (invoice_id, company_id) references invoices (id, company_id),
  foreign key (trip_id, company_id) references vehicle_trips (id, company_id),
  foreign key (credit_note_id, company_id) references credit_notes (id, company_id)
);
-- Billed once: one live row for a trip, whatever the app does and whoever is quicker.
create unique index invoice_trips_once on invoice_trips (company_id, trip_id) where released_at is null;
create index invoice_trips_invoice on invoice_trips (company_id, invoice_id);

/**
 * Written with the invoice, by the person issuing it, for a billable trip on a project of the
 * invoice's client, at the trip's own distance and amount. (Reading the trip needs assets:view: the
 * rights of the person writing.) Freed once, by the person issuing the credit note that brings the
 * line's credit to its full amount.
 */
create or replace function guard_invoice_trip() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or new.created_by is distinct from me or not app_can('invoices', 'create') then
      raise exception 'Mileage goes on an invoice in the name of the person issuing it' using errcode = '42501';
    end if;
    if new.released_at is not null or new.created_at is distinct from now()
       or not exists (
         select 1 from invoices i
           join vehicle_trips t on t.id = new.trip_id and t.company_id = i.company_id
           join projects p on p.id = t.project_id and p.company_id = i.company_id
          where i.id = new.invoice_id and i.company_id = new.company_id and i.created_by = me and i.created_at = now()
            and t.billable and t.amount_minor = new.amount_minor and t.end_km - t.start_km = new.km and p.client_id = i.client_id) then
      raise exception 'Mileage on an invoice is a billable trip on a project of its client, at the trip''s own amount' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.invoice_id, new.line_no, new.trip_id, new.km, new.amount_minor, new.created_by, new.created_at)
     is distinct from (old.id, old.company_id, old.invoice_id, old.line_no, old.trip_id, old.km, old.amount_minor, old.created_by, old.created_at)
     or old.released_at is not null or new.released_at is distinct from now() then
    raise exception 'A billed trip is freed once, and never rewritten' using errcode = '42501';
  end if;
  if me is null or new.released_by is distinct from me or not app_can('invoices', 'edit') then
    raise exception 'A trip is freed by the person crediting its invoice' using errcode = '42501';
  end if;
  if not exists (select 1 from credit_notes c where c.id = new.credit_note_id and c.company_id = new.company_id and c.invoice_id = new.invoice_id
                    and c.created_by = me and c.created_at = now())
     or (select coalesce(sum((l->>'net')::bigint), 0) from credit_notes c, jsonb_array_elements(c.lines) l
          where c.company_id = new.company_id and c.invoice_id = new.invoice_id and l->>'sourceLine' = (new.line_no - 1)::text)
        < (select (i.lines->(new.line_no - 1)->>'net')::bigint from invoices i where i.id = new.invoice_id and i.company_id = new.company_id) then
    raise exception 'A trip is freed once its invoice line has been credited in full' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger invoice_trips_guard before insert or update on invoice_trips
  for each row execute function guard_invoice_trip();

/** At commit: a mileage line charges for its trips and nothing else: their distance, and their amount. */
create or replace function check_invoice_trip_line() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (
       select 1 from invoices i, (select sum(t.km) as km, sum(t.amount_minor) as amount from invoice_trips t
                                   where t.company_id = new.company_id and t.invoice_id = new.invoice_id and t.line_no = new.line_no) x
        where i.id = new.invoice_id and i.company_id = new.company_id
          and (i.lines->(new.line_no - 1)->>'net')::bigint = x.amount and (i.lines->(new.line_no - 1)->>'quantity')::numeric = x.km) then
    raise exception 'A mileage line is its trips'' distance at their rate' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger invoice_trips_line after insert on invoice_trips
  deferrable initially deferred for each row
  when (not journal_writer_is_admin())
  execute function check_invoice_trip_line();
create trigger invoice_trips_no_truncate before truncate on invoice_trips for each statement execute function forbid_change();

alter table invoice_trips enable row level security;
alter table invoice_trips force row level security;
create policy invoice_trips_read on invoice_trips for select using (
  company_id = app_company_id() and ((select app_can('invoices', 'view')) or (select app_can('assets', 'view'))));
create policy invoice_trips_add on invoice_trips for insert with check (
  company_id = app_company_id() and (select app_can('invoices', 'create')) and created_by = app_user_id());
create policy invoice_trips_free on invoice_trips for update
  using (company_id = app_company_id() and (select app_can('invoices', 'edit')))
  with check (company_id = app_company_id() and (select app_can('invoices', 'edit')));
grant select, insert on invoice_trips to axyon_app;
grant update (released_at, released_by, credit_note_id) on invoice_trips to axyon_app;

-- ============================================================================================
-- 3. An asset without a bill
-- ============================================================================================

-- What the owners put into the company other than for shares: an equity account of its own, so it is
-- not mistaken for share capital (which needs an allotment). FORCE is lifted only inside this
-- transaction, as 0029 does.
do $$
begin
  alter table roles no force row level security;
  alter table accounts no force row level security;
  insert into accounts (company_id, code, name, type, statement_line, is_contra)
  select c.company_id, '3050', 'Capital introduced by the owners', 'equity', 'Capital introduced', false
    from (select distinct company_id from roles) c
   where not exists (select 1 from accounts x where x.company_id = c.company_id and x.code = '3050');
  alter table roles force row level security;
  alter table accounts force row level security;
end $$;

alter table fixed_assets drop constraint fixed_assets_origin_check;
alter table fixed_assets add constraint fixed_assets_origin_check check (origin in ('bill', 'opening', 'owner', 'paid'));

-- An asset with no bill behind it, asked for and decided. Nothing in it changes once asked for:
-- a mistake is withdrawn and asked for again, so what was approved is what was read.
create table asset_additions (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  -- 'owner': the owners put it into the company. 'paid': paid for from a money account, with no bill.
  kind              text not null check (kind in ('owner', 'paid')),
  name              text not null check (length(btrim(name)) between 1 and 120),
  category_id       uuid not null,
  -- For 'owner', what it was worth the day it came in.
  cost_minor        bigint not null check (cost_minor between 1 and 1000000000000),
  residual_minor    bigint not null default 0 check (residual_minor >= 0),
  acquired_on       date not null check (acquired_on between '1950-01-01' and '2199-12-31'),
  -- The day it goes into the books: the day it was acquired, or later where that month is closed.
  entry_date        date not null,
  money_account_id  uuid,
  reference         text check (reference is null or length(reference) between 1 and 100),
  reason            text not null check (length(btrim(reason)) between 3 and 300),
  -- What the register keeps besides: { tag, serialNumber, location, condition, warrantyEnd, insuranceEnd, notes }.
  details           jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  status            text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'withdrawn')),
  requested_by      uuid not null references users(id),
  requested_at      timestamptz not null default now(),
  decided_by        uuid references users(id),
  decided_at        timestamptz,
  decision_note     text check (decision_note is null or length(decision_note) <= 300),
  asset_id          uuid,
  journal_entry_id  uuid,
  unique (id, company_id),
  check (residual_minor < cost_minor),
  check (entry_date >= acquired_on),
  check ((kind = 'paid') = (money_account_id is not null)),
  check ((status = 'pending') = (decided_by is null) and (decided_by is null) = (decided_at is null)),
  check ((status = 'approved') = (journal_entry_id is not null) and (status = 'approved') = (asset_id is not null)),
  foreign key (category_id, company_id) references asset_categories (id, company_id),
  foreign key (money_account_id, company_id) references money_accounts (id, company_id),
  foreign key (asset_id, company_id) references fixed_assets (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create unique index asset_additions_asset on asset_additions (company_id, asset_id) where asset_id is not null;
create index asset_additions_waiting on asset_additions (company_id) where status = 'pending';

/** Asked for by one person, decided once by another (the company's owner decides their own), never rewritten. */
create or replace function guard_asset_addition() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if me is null or new.requested_by is distinct from me or not app_can('assets', 'create') then
      raise exception 'An asset is asked for by someone allowed to add assets, as themselves' using errcode = '42501';
    end if;
    if new.status <> 'pending' or new.requested_at is distinct from now() then
      raise exception 'An asset with no bill starts as waiting' using errcode = '42501';
    end if;
    -- Today in Kenya, as the API has it. The day it was acquired is never after this one (the table's check).
    if new.entry_date > ((now() at time zone 'UTC') + interval '3 hours')::date then
      raise exception 'An asset goes into the books on a day that has come' using errcode = '23514';
    end if;
    if new.cost_minor <= app_asset_threshold() then
      raise exception 'That costs no more than the small-items limit, so it is a small item, not an asset' using errcode = '23514';
    end if;
    if new.money_account_id is not null and not exists (
         select 1 from money_accounts m where m.id = new.money_account_id and m.company_id = new.company_id
            and m.archived_at is null and m.kind in ('bank', 'mpesa', 'wise') and m.currency = 'KES') then
      raise exception 'It is paid from a bank, M-Pesa or Wise account in use, in Kenya shillings' using errcode = '23514';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - array['status', 'decided_by', 'decided_at', 'decision_note', 'asset_id', 'journal_entry_id'])
     is distinct from (to_jsonb(old) - array['status', 'decided_by', 'decided_at', 'decision_note', 'asset_id', 'journal_entry_id'])
     or old.status <> 'pending' or new.status = 'pending' then
    raise exception 'What was asked for is decided once, and never rewritten' using errcode = '42501';
  end if;
  if me is null or new.decided_by is distinct from me or new.decided_at is distinct from now() then
    raise exception 'It is decided by the person deciding, now' using errcode = '42501';
  end if;
  if new.status = 'withdrawn' then
    if old.requested_by <> me then
      raise exception 'Only the person who asked can withdraw it' using errcode = '42501';
    end if;
    return new;
  end if;
  if not app_can('assets', 'approve') or (old.requested_by = me and not app_is_company_owner()) then
    raise exception 'Someone else, allowed to approve assets, decides it' using errcode = '42501';
  end if;
  if new.status = 'declined' and length(btrim(coalesce(new.decision_note, ''))) < 3 then
    raise exception 'Whoever turns it down says why' using errcode = '23514';
  end if;
  -- The limit may have been raised since it was asked for.
  if new.status = 'approved' and old.cost_minor <= app_asset_threshold() then
    raise exception 'That costs no more than the small-items limit, so it is a small item, not an asset' using errcode = '23514';
  end if;
  if new.status = 'approved' and not journal_entry_is_for(new.journal_entry_id, new.company_id, 'asset', new.id) then
    raise exception 'An asset is approved with the journal entry that records it, written now' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger asset_additions_guard before insert or update on asset_additions
  for each row execute function guard_asset_addition();
create trigger asset_additions_no_truncate before truncate on asset_additions for each statement execute function forbid_change();

alter table asset_additions enable row level security;
alter table asset_additions force row level security;
create policy asset_additions_read on asset_additions for select using (
  company_id = app_company_id() and (select app_can('assets', 'view')));
create policy asset_additions_add on asset_additions for insert with check (
  company_id = app_company_id() and (select app_can('assets', 'create')) and requested_by = app_user_id());
create policy asset_additions_decide on asset_additions for update
  using (company_id = app_company_id() and ((select app_can('assets', 'approve')) or requested_by = app_user_id()))
  with check (company_id = app_company_id() and ((select app_can('assets', 'approve')) or requested_by = app_user_id()));
grant select, insert on asset_additions to axyon_app;
grant update (status, decided_by, decided_at, decision_note, asset_id, journal_entry_id) on asset_additions to axyon_app;

-- The approver writes the register's row (guard_fixed_asset, 0029, wants it in their own name), and
-- may hold assets:approve without assets:create. Only for these two origins, and the check below.
create policy fixed_assets_add_approved on fixed_assets for insert with check (
  company_id = app_company_id() and origin in ('owner', 'paid') and (select app_can('assets', 'approve')));

/** At commit: an asset with no bill has its approval, given now, for exactly this asset. Depreciation starts from nothing. */
create or replace function check_asset_addition() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.accumulated_minor <> 0 or new.opening_accumulated_minor <> 0 or new.depreciated_through is not null or new.opening_through is not null
     or new.supplier_id is not null
     or not exists (
       select 1 from asset_additions a
        where a.company_id = new.company_id and a.asset_id = new.id and a.kind = new.origin and a.status = 'approved'
          and a.decided_by = new.created_by and a.decided_at = now() and a.journal_entry_id = new.journal_entry_id
          and (a.cost_minor, a.residual_minor, a.acquired_on, a.category_id) = (new.cost_minor, new.residual_minor, new.acquired_on, new.category_id)
          -- What was read is what is registered (review of pull request 86, M2). A tag only where one was asked for.
          and a.name = new.name and coalesce(a.details->>'tag', new.tag) = new.tag
          and coalesce(a.details->>'condition', 'good') = new.condition
          and (a.details->>'serialNumber', a.details->>'location', a.details->>'warrantyEnd', a.details->>'insuranceEnd', a.details->>'notes')
              is not distinct from (new.serial_number, new.location, new.warranty_end::text, new.insurance_end::text, new.notes)) then
    raise exception 'An asset with no bill goes into the register with its approval, as it was asked for' using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger fixed_assets_with_addition after insert on fixed_assets
  deferrable initially deferred for each row
  when (new.origin in ('owner', 'paid') and not journal_writer_is_admin())
  execute function check_asset_addition();

/**
 * News on Home, by who may write each kind: 0058's list, whole, with one change. An asset is added by
 * whoever may add one, or by whoever approves one that came with no bill, who may not hold both
 * (review of pull request 86, M1).
 */
create or replace function activity_event_allowed(p_type text) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
begin
  return case p_type
    when 'invoice.issued' then app_can('invoices', 'create')
    when 'payment.received' then app_can('payments', 'create')
    when 'payment.reversed' then app_can('payments', 'edit')
    when 'asset.added' then app_can('assets', 'create') or app_can('assets', 'approve')
    when 'asset.depreciated' then app_can('assets', 'edit')
    when 'asset.disposed' then app_can('assets', 'approve')
    else false end;
end $$;

/**
 * `asset`: four things in the asset register (0029, 0063). As 0029a has it, whole, with:
 *   - an asset with no bill, approved now by this person (assets:approve; their own request only for
 *     the company's owner): its cost on the category's account, and off the money account it was paid
 *     from or on to capital introduced by the owners (3050). Every side is held;
 *   - an asset brought in from earlier records held on every side too: cost, the depreciation it came
 *     with, and the rest on opening balance equity.
 */
create or replace function journal_rule_asset(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  disposal asset_disposals;
  asset fixed_assets;
  category asset_categories;
  bill_line capitalised_bill_lines;
  addition asset_additions;
  money text;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'The asset register is kept by a person' using errcode = '42501';
  end if;
  select * into disposal from asset_disposals where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if disposal.id is not null then
    if not app_can('assets', 'approve') then
      raise exception 'Your role does not allow approving disposals' using errcode = '42501';
    end if;
    if disposal.journal_entry_id is distinct from e.id or disposal.status <> 'approved' or disposal.decided_by is distinct from me
       or disposal.decided_at is distinct from now() or e.prepared_by is distinct from disposal.requested_by
       or e.approved_by is distinct from (case when disposal.requested_by = me then null else me end)
       or e.entry_date <> disposal.disposal_date then
      raise exception 'Axyon: an asset entry records a disposal approved now, by the person approving it, for the asset''s cost' using errcode = '23514';
    end if;
    -- What the disposal records, side by side: the cost off the asset's account, the money in on
    -- its channel, output VAT, and a total that leaves room for the gain it states and no more.
    -- Every other line is on the category's two depreciation accounts or on gain and loss on disposal.
    select f.* into asset from fixed_assets f where f.id = disposal.asset_id and f.company_id = e.company_id;
    select c.* into category from asset_categories c where c.id = asset.category_id and c.company_id = e.company_id;
    money := case disposal.channel when 'bank' then '1010' when 'mpesa' then '1020' end;
    if category.id is null
       or journal_side(e.id, array[category.asset_account]) <> -asset.cost_minor
       or journal_total(e.id) <> asset.cost_minor + coalesce(disposal.vat_minor, 0) + greatest(coalesce(disposal.gain_minor, 0), 0)
       or journal_side(e.id, array['2100']) <> -coalesce(disposal.vat_minor, 0)
       or (money is not null and journal_side(e.id, array[money]) <> disposal.proceeds_minor + coalesce(disposal.vat_minor, 0))
       or exists (select 1 from journal_lines l where l.entry_id = e.id
                     and l.account_code <> all (array[category.asset_account, category.accum_account, category.expense_account, '2100', '4520', '7020', coalesce(money, '2100')])) then
      raise exception 'Axyon: an asset entry records a disposal approved now, by the person approving it, for the asset''s cost' using errcode = '23514';
    end if;
    return;
  end if;
  select * into addition from asset_additions where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if addition.id is not null then
    if not app_can('assets', 'approve') or (addition.requested_by = me and not app_is_company_owner()) then
      raise exception 'Someone else, allowed to approve assets, decides an asset with no bill' using errcode = '42501';
    end if;
    select c.* into category from asset_categories c where c.id = addition.category_id and c.company_id = e.company_id;
    select m.ledger_account into money from money_accounts m where m.id = addition.money_account_id and m.company_id = e.company_id and m.archived_at is null;
    if addition.kind = 'owner' then
      money := '3050';
    end if;
    if addition.journal_entry_id is distinct from e.id or addition.status <> 'approved' or addition.decided_by is distinct from me
       or addition.decided_at is distinct from now() or e.prepared_by is distinct from addition.requested_by
       or e.approved_by is distinct from (case when addition.requested_by = me then null else me end)
       or e.entry_date <> addition.entry_date or category.id is null or money is null
       or journal_total(e.id) <> addition.cost_minor
       or journal_side(e.id, array[category.asset_account]) <> addition.cost_minor or journal_side(e.id, array[money]) <> -addition.cost_minor
       or not exists (select 1 from accounts a where a.company_id = e.company_id and a.code = category.asset_account
                         and a.type = 'asset' and a.code ~ '^1[56]' and not a.is_contra)
       or not exists (select 1 from fixed_assets f where f.id = addition.asset_id and f.company_id = e.company_id and f.journal_entry_id = e.id
                         and f.origin = addition.kind and f.cost_minor = addition.cost_minor and f.category_id = addition.category_id) then
      raise exception 'Axyon: an asset entry records an asset with no bill, approved now, for its cost, against what paid for it' using errcode = '23514';
    end if;
    return;
  end if;
  if not app_can('assets', 'create') then
    raise exception 'Your role does not allow adding assets' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null then
    raise exception 'Axyon: an asset entry is in the name of the person adding the asset' using errcode = '23514';
  end if;
  select * into asset from fixed_assets where id = journal_uuid(e.source_id) and company_id = e.company_id;
  if asset.id is not null then
    if not app_is_company_owner() then
      raise exception 'Only the company owner brings in assets from earlier records' using errcode = '42501';
    end if;
    select c.* into category from asset_categories c where c.id = asset.category_id and c.company_id = e.company_id;
    if asset.journal_entry_id is distinct from e.id or asset.origin <> 'opening' or asset.created_by is distinct from me
       or journal_total(e.id) <> asset.cost_minor or category.id is null
       or journal_side(e.id, array[category.asset_account]) <> asset.cost_minor
       or journal_side(e.id, array[category.accum_account]) <> -asset.opening_accumulated_minor
       or journal_side(e.id, array['3400']) <> asset.opening_accumulated_minor - asset.cost_minor then
      raise exception 'Axyon: an asset entry records an asset brought in now, for its cost' using errcode = '23514';
    end if;
    return;
  end if;
  select * into bill_line from capitalised_bill_lines where company_id = e.company_id and journal_entry_id = e.id;
  if bill_line.bill_id is null or bill_line.created_by is distinct from me or e.document_id is distinct from bill_line.bill_id::text
     or journal_total(e.id) <> bill_line.cost_minor
     -- The cost moves from where a bill may put it (a cost account, or equipment) to an equipment account.
     or exists (select 1 from journal_lines l join accounts a on a.company_id = l.company_id and a.code = l.account_code
                 where l.entry_id = e.id and not (a.type = 'asset' and a.code ~ '^1[56]' and not a.is_contra)
                   and not (l.credit_minor > 0 and a.type = 'expense' and not a.is_contra)) then
    raise exception 'Axyon: an asset entry records a disposal, an asset brought in, or a bill line registered now, for its cost' using errcode = '23514';
  end if;
end $$;

commit;
