-- Axyon: bringing a company's existing records in (Gate 1, A4).
--
-- Four things can be brought in from a file, each checked in a preview first and then written in
-- one transaction: clients (keeping their CL numbers), unpaid invoices, opening balances, and the
-- number the next invoice, quote or credit note takes. Every confirmed import is one row in
-- import_batches: what kind, the SHA-256 of the file, how many rows were added or already there,
-- who and when. The file itself is never stored.
--
-- How the figures reach the books (docs/DECISIONS.md, 10 Dec 2026):
--   an unpaid invoice  Dr 1100 Trade receivables (tagged with the client)  Cr 3400 Opening balance equity,
--                      dated on its issue date, source 'opening';
--   opening balances   one journal on the opening date, source 'opening'; the line for 1100 is
--                      replaced by the invoices behind it, so 3400 nets back to what the balances say.

begin;

-- ------------------------------------------------------------- source type

alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in
  ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening'));

-- ----------------------------------------------------------------- batches

create table import_batches (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  kind               text not null check (kind in ('clients', 'invoices', 'opening_balances', 'numbering')),
  -- SHA-256 of the file as sent (after a byte-order mark is dropped). Never the file itself.
  file_sha256        bytea not null check (octet_length(file_sha256) = 32),
  row_count          int not null check (row_count between 0 and 5000),
  added              int not null check (added >= 0),
  skipped            int not null check (skipped >= 0),
  -- Counts and totals only: never names, PINs or other personal data from the file.
  summary            jsonb not null default '{}'::jsonb,
  opening_date       date,
  journal_entry_id   uuid,
  reversed_at        timestamptz,
  reversed_by        uuid references users(id),
  reversal_entry_id  uuid,
  reversal_reason    text check (reversal_reason is null or length(trim(reversal_reason)) between 3 and 300),
  created_by         uuid not null references users(id),
  created_at         timestamptz not null default now(),
  unique (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (reversal_entry_id, company_id) references journal_entries (id, company_id),
  check ((kind = 'opening_balances') = (opening_date is not null)),
  check (kind <> 'opening_balances' or journal_entry_id is not null),
  check ((reversed_at is null) = (reversal_entry_id is null)),
  check ((reversed_at is null) = (reversed_by is null)),
  check (reversed_at is null or kind = 'opening_balances')
);

-- One set of opening balances at a time: another set needs the first one reversed.
create unique index import_batches_one_opening on import_batches (company_id)
  where kind = 'opening_balances' and reversed_at is null;
create index import_batches_kind on import_batches (company_id, kind, created_at);

-- A batch is a record of what happened. Only a reversal of opening balances is ever added to it,
-- once, and never taken back.
create or replace function guard_import_batch() returns trigger
language plpgsql as $$
begin
  if old.reversed_at is not null then
    raise exception 'Axyon: these opening balances were already reversed' using errcode = 'P0013';
  end if;
  if new.reversed_at is null
     or (new.id, new.company_id, new.kind, new.file_sha256, new.row_count, new.added, new.skipped, new.summary,
         new.opening_date, new.journal_entry_id, new.created_by, new.created_at)
        is distinct from
        (old.id, old.company_id, old.kind, old.file_sha256, old.row_count, old.added, old.skipped, old.summary,
         old.opening_date, old.journal_entry_id, old.created_by, old.created_at) then
    raise exception 'Axyon: an import is kept as it was; only reversing opening balances is allowed' using errcode = 'P0013';
  end if;
  return new;
end $$;

create trigger import_batches_guard before update on import_batches
  for each row execute function guard_import_batch();
create trigger import_batches_append_only before delete on import_batches
  for each row execute function forbid_change();

-- ------------------------------------------------- what came from an import

alter table clients add column import_batch_id uuid;
alter table clients add foreign key (import_batch_id, company_id) references import_batches (id, company_id);

alter table invoices add column import_batch_id uuid;
alter table invoices add foreign key (import_batch_id, company_id) references import_batches (id, company_id);
create index invoices_imported on invoices (company_id) where import_batch_id is not null;

-- ------------------------------------------------------- document numbers

-- The last number already used for a kind of document in a year, outside Axyon or set by hand:
-- the next document takes the higher of this and the highest number Axyon has issued, plus one.
create table document_number_floors (
  company_id  uuid not null references companies(id),
  doc_type    text not null check (doc_type in ('invoice', 'quote', 'credit_note')),
  year        int  not null check (year between 1990 and 2200),
  last_used   int  not null check (last_used between 0 and 999999),
  updated_by  uuid not null references users(id),
  updated_at  timestamptz not null default now(),
  primary key (company_id, doc_type, year)
);

-- Numbers only move forward: a number once counted as used is never handed out again.
create or replace function guard_number_floor() returns trigger
language plpgsql as $$
begin
  if new.last_used < old.last_used or new.doc_type <> old.doc_type or new.year <> old.year or new.company_id <> old.company_id then
    raise exception 'Axyon: document numbers only move forward' using errcode = 'P0013';
  end if;
  return new;
end $$;

create trigger document_number_floors_forward before update on document_number_floors
  for each row execute function guard_number_floor();
create trigger document_number_floors_kept before delete on document_number_floors
  for each row execute function forbid_change();

-- ---------------------------------------------------------- isolation

do $$
declare
  t text;
begin
  foreach t in array array['import_batches', 'document_number_floors'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert on import_batches, document_number_floors to axyon_app;
grant update (reversed_at, reversed_by, reversal_entry_id, reversal_reason) on import_batches to axyon_app;
grant update (last_used, updated_by, updated_at) on document_number_floors to axyon_app;

commit;
