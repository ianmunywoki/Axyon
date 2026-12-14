-- 0015: petty cash (boxes, vouchers, top-ups, cash counts) and staff expense claims.
--
-- Petty cash posts to the existing account 1030. Each box keeps its own running record in
-- petty_cash_movements (append-only); the sum over every box equals 1030 in the ledger.
-- Claims are private to the person who made them, unless the reader may see or approve claims:
-- row-level security enforces that here, as the API does.

begin;

-- ------------------------------------------------------------ who may do what

-- True when the person in this transaction holds the permission (or the module's admin) in the
-- current company. The same rule as the API's Actor.can().
create or replace function app_can(p_module text, p_action text) returns boolean
language sql stable as $$
  select exists (
    select 1
      from memberships m
      join role_permissions rp on rp.role_id = m.role_id and rp.company_id = m.company_id
     where m.company_id = app_company_id()
       and m.user_id = app_user_id()
       and m.status = 'active'
       and rp.module = p_module
       and rp.action in (p_action, 'admin')
  )
$$;

-- New ledger sources: petty cash vouchers and count differences, transfers between the company's
-- own cash accounts (top-ups), and staff expense claims.
alter table journal_entries drop constraint journal_entries_source_type_check;
alter table journal_entries add constraint journal_entries_source_type_check check (source_type in
  ('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening',
   'petty_cash', 'transfer', 'expense_claim'));

-- ------------------------------------------------------------------ settings

create table petty_cash_policy (
  company_id                uuid primary key references companies(id),
  -- Vouchers above this need someone else's approval. KES 5,000 unless the owner changes it.
  approval_threshold_minor  bigint not null default 500000 check (approval_threshold_minor between 0 and 1000000000000),
  updated_by                uuid references users(id),
  updated_at                timestamptz not null default now()
);

-- ------------------------------------------------------------------- boxes

create table petty_cash_boxes (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  name          text not null check (length(trim(name)) between 1 and 80),
  custodian_id  uuid not null,
  -- The amount the box is topped up to.
  float_minor   bigint not null check (float_minor > 0 and float_minor <= 1000000000000),
  account_code  text not null default '1030' check (account_code = '1030'),
  archived_at   timestamptz,
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (company_id, name),
  unique (id, company_id),
  foreign key (company_id, custodian_id) references memberships (company_id, user_id)
);

-- ---------------------------------------------------------------- receipts

-- Receipt photos for vouchers and claim lines. The browser re-draws each one as a JPEG first; the
-- API checks it is a JPEG of sane size before it is stored, and serves it only as image/jpeg.
create table expense_receipts (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  kind         text not null check (kind in ('voucher', 'claim')),
  image        bytea not null check (octet_length(image) between 100 and 2097152),
  width        int not null check (width between 100 and 4000),
  height       int not null check (height between 100 and 4000),
  attached     boolean not null default false,
  uploaded_by  uuid not null references users(id),
  created_at   timestamptz not null default now(),
  unique (id, company_id)
);

-- ---------------------------------------------------------------- vouchers

create table petty_cash_vouchers (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references companies(id),
  box_id                uuid not null,
  number                text not null check (number ~ '^PCV-[0-9]{4}-[0-9]{4,}$'),
  voucher_date          date not null,
  payee                 text not null check (length(trim(payee)) between 1 and 200),
  description           text not null check (length(trim(description)) between 1 and 300),
  expense_account       text not null check (expense_account ~ '^[0-9]{4}$'),
  -- Cash paid out, VAT included.
  amount_minor          bigint not null check (amount_minor > 0),
  vat_minor             bigint not null default 0 check (vat_minor >= 0 and vat_minor < amount_minor),
  etims_invoice_number  text check (etims_invoice_number is null or length(trim(etims_invoice_number)) between 4 and 80),
  supplier_pin          text check (supplier_pin is null or supplier_pin ~ '^[AP][0-9]{9}[A-Z]$'),
  receipt_id            uuid unique,
  status                text not null check (status in ('awaiting_approval', 'posted', 'rejected', 'void')),
  journal_entry_id      uuid,
  approved_by           uuid references users(id),
  approved_at           timestamptz,
  rejected_by           uuid references users(id),
  reject_reason         text check (reject_reason is null or length(trim(reject_reason)) between 3 and 300),
  voided_by             uuid references users(id),
  voided_at             timestamptz,
  void_reason           text check (void_reason is null or length(trim(void_reason)) between 3 and 300),
  void_entry_id         uuid,
  created_by            uuid not null references users(id),
  created_at            timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  -- VAT only with an eTIMS invoice number and the supplier's PIN, as for bills.
  check (vat_minor = 0 or (etims_invoice_number is not null and supplier_pin is not null)),
  check (status <> 'posted' or journal_entry_id is not null),
  check (status <> 'rejected' or reject_reason is not null),
  check (status <> 'void' or void_reason is not null),
  check (approved_by is null or approved_by <> created_by),
  foreign key (box_id, company_id) references petty_cash_boxes (id, company_id),
  foreign key (receipt_id, company_id) references expense_receipts (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id),
  foreign key (void_entry_id, company_id) references journal_entries (id, company_id)
);
create index petty_cash_vouchers_box on petty_cash_vouchers (company_id, box_id, voucher_date);

-- ------------------------------------------------------------------ top-ups

create table petty_cash_topups (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  box_id            uuid not null,
  topup_date        date not null,
  channel           text not null check (channel in ('bank', 'mpesa')),
  reference         text check (reference is null or length(trim(reference)) between 1 and 80),
  amount_minor      bigint not null check (amount_minor > 0),
  journal_entry_id  uuid not null,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  foreign key (box_id, company_id) references petty_cash_boxes (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);

-- -------------------------------------------------------------- cash counts

create table petty_cash_counts (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  box_id            uuid not null,
  count_date        date not null,
  counted_minor     bigint not null check (counted_minor >= 0),
  -- What the books said the box held on that date, when it was counted.
  book_minor        bigint not null,
  difference_minor  bigint not null,
  reason            text check (reason is null or length(trim(reason)) between 3 and 300),
  status            text not null check (status in ('balanced', 'awaiting_approval', 'booked', 'rejected')),
  approved_by       uuid references users(id),
  approved_at       timestamptz,
  journal_entry_id  uuid,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  check (difference_minor = counted_minor - book_minor),
  check (difference_minor = 0 or reason is not null),
  check ((status = 'balanced') = (difference_minor = 0)),
  check (status <> 'booked' or journal_entry_id is not null),
  foreign key (box_id, company_id) references petty_cash_boxes (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);

-- ------------------------------------------------- a box's running record

-- Every posted movement of cash in or out of a box: + in, - out. Append-only, like the ledger.
create table petty_cash_movements (
  id                bigint generated always as identity primary key,
  company_id        uuid not null references companies(id),
  box_id            uuid not null,
  movement_date     date not null,
  kind              text not null check (kind in ('topup', 'voucher', 'void', 'count', 'claim')),
  amount_minor      bigint not null check (amount_minor <> 0),
  source_id         uuid not null,
  journal_entry_id  uuid not null,
  memo              text not null check (length(memo) <= 300),
  created_at        timestamptz not null default now(),
  foreign key (box_id, company_id) references petty_cash_boxes (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create index petty_cash_movements_box on petty_cash_movements (company_id, box_id, movement_date);

create trigger petty_cash_movements_append_only before update or delete on petty_cash_movements
  for each row execute function forbid_change();
-- Vouchers are voided, never deleted, for every role.
create trigger petty_cash_vouchers_no_delete before delete on petty_cash_vouchers
  for each row execute function forbid_change();

-- ----------------------------------------------------------- expense claims

-- Claim numbers are counted here: a claimant can't see other people's claims to count them.
create table expense_claim_counters (
  company_id  uuid not null references companies(id),
  year        int not null check (year between 1990 and 2200),
  last        int not null check (last > 0),
  primary key (company_id, year)
);

create table expense_claims (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  number            text not null check (number ~ '^CLM-[0-9]{4}-[0-9]{4,}$'),
  claimant_id       uuid not null,
  title             text not null check (length(trim(title)) between 1 and 200),
  lines             jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 50),
  total_minor       bigint not null check (total_minor > 0),
  status            text not null default 'submitted' check (status in ('submitted', 'approved', 'rejected', 'paid')),
  decided_by        uuid references users(id),
  decided_at        timestamptz,
  reject_reason     text check (reject_reason is null or length(trim(reject_reason)) between 3 and 300),
  paid_by           uuid references users(id),
  paid_at           timestamptz,
  payment_date      date,
  channel           text check (channel is null or channel in ('bank', 'mpesa', 'petty_cash')),
  box_id            uuid,
  reference         text check (reference is null or length(trim(reference)) between 1 and 80),
  journal_entry_id  uuid,
  created_at        timestamptz not null default now(),
  unique (company_id, number),
  unique (id, company_id),
  check (status <> 'rejected' or reject_reason is not null),
  check (status <> 'paid' or (journal_entry_id is not null and channel is not null and payment_date is not null)),
  check (channel is distinct from 'petty_cash' or box_id is not null),
  foreign key (company_id, claimant_id) references memberships (company_id, user_id),
  foreign key (box_id, company_id) references petty_cash_boxes (id, company_id),
  foreign key (journal_entry_id, company_id) references journal_entries (id, company_id)
);
create index expense_claims_claimant on expense_claims (company_id, claimant_id);

-- ------------------------------------------------------------- isolation

do $$
declare
  t text;
begin
  foreach t in array array['petty_cash_policy', 'petty_cash_boxes', 'petty_cash_vouchers', 'petty_cash_topups',
                           'petty_cash_counts', 'petty_cash_movements', 'expense_claim_counters'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

-- Claims: your own, or all of them if you may see or approve claims. Only you can submit your own.
-- Only someone who may approve claims can decide or pay one.
alter table expense_claims enable row level security;
alter table expense_claims force row level security;
create policy claims_read on expense_claims for select using (
  company_id = app_company_id()
  and (claimant_id = app_user_id() or app_can('claims', 'view') or app_can('claims', 'approve'))
);
create policy claims_submit on expense_claims for insert with check (
  company_id = app_company_id() and claimant_id = app_user_id() and status = 'submitted'
);
create policy claims_decide on expense_claims for update
  using (company_id = app_company_id() and app_can('claims', 'approve'))
  with check (company_id = app_company_id() and app_can('claims', 'approve'));

-- Receipts: the uploader's own, plus voucher receipts for people who may see petty cash and claim
-- receipts for people who may see or approve claims. Only the uploader attaches one.
alter table expense_receipts enable row level security;
alter table expense_receipts force row level security;
create policy receipts_read on expense_receipts for select using (
  company_id = app_company_id()
  and (uploaded_by = app_user_id()
       or (kind = 'voucher' and app_can('pettycash', 'view'))
       or (kind = 'claim' and (app_can('claims', 'view') or app_can('claims', 'approve'))))
);
create policy receipts_upload on expense_receipts for insert with check (
  company_id = app_company_id() and uploaded_by = app_user_id()
);
create policy receipts_attach on expense_receipts for update
  using (company_id = app_company_id() and uploaded_by = app_user_id())
  with check (company_id = app_company_id() and uploaded_by = app_user_id());

grant select, insert on petty_cash_boxes, petty_cash_vouchers, petty_cash_topups, petty_cash_counts,
  petty_cash_movements, expense_receipts, expense_claims, petty_cash_policy, expense_claim_counters to axyon_app;
grant update (approval_threshold_minor, updated_by, updated_at) on petty_cash_policy to axyon_app;
grant update (name, custodian_id, float_minor, archived_at, updated_at) on petty_cash_boxes to axyon_app;
grant update (status, journal_entry_id, approved_by, approved_at, rejected_by, reject_reason, voided_by, voided_at,
              void_reason, void_entry_id) on petty_cash_vouchers to axyon_app;
grant update (status, approved_by, approved_at, journal_entry_id) on petty_cash_counts to axyon_app;
grant update (attached) on expense_receipts to axyon_app;
grant update (last) on expense_claim_counters to axyon_app;
grant update (status, decided_by, decided_at, reject_reason, paid_by, paid_at, payment_date, channel, box_id, reference,
              journal_entry_id) on expense_claims to axyon_app;

-- --------------------------------------------- existing companies catch up

-- New permissions for existing companies' standard roles, and the account for cash count
-- differences. New companies get both at sign-up. The migration runner's owner is an ordinary role,
-- held to the policies by FORCE (it would see no company), so, as in 0010, FORCE is lifted from these
-- tables for this block only and put back before it ends; the tables stay locked until the
-- transaction ends, and any failure rolls everything back, FORCE included.
do $$
begin
  alter table companies no force row level security;
  alter table roles no force row level security;
  alter table role_permissions no force row level security;
  alter table accounts no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, g.module, g.action
    from roles r
    join (values
      ('Owner', 'pettycash', 'view'), ('Owner', 'pettycash', 'create'), ('Owner', 'pettycash', 'edit'),
      ('Owner', 'pettycash', 'approve'), ('Owner', 'pettycash', 'export'), ('Owner', 'pettycash', 'delete'), ('Owner', 'pettycash', 'admin'),
      ('Owner', 'claims', 'view'), ('Owner', 'claims', 'create'), ('Owner', 'claims', 'edit'),
      ('Owner', 'claims', 'approve'), ('Owner', 'claims', 'export'), ('Owner', 'claims', 'delete'), ('Owner', 'claims', 'admin'),
      ('Accountant', 'pettycash', 'view'), ('Accountant', 'pettycash', 'create'), ('Accountant', 'pettycash', 'edit'), ('Accountant', 'pettycash', 'approve'),
      ('Accountant', 'claims', 'view'), ('Accountant', 'claims', 'create'), ('Accountant', 'claims', 'edit'), ('Accountant', 'claims', 'approve'),
      ('Viewer', 'pettycash', 'view'), ('Viewer', 'claims', 'view')
    ) as g(role_name, module, action) on g.role_name = r.name and r.is_system
   where not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = g.module and p.action = g.action);

  insert into accounts (company_id, code, name, type, statement_line, is_contra)
  select c.id, '6330', 'Cash over and short', 'expense', 'Administrative expenses', false
    from companies c
   where not exists (select 1 from accounts a where a.company_id = c.id and a.code = '6330');

  alter table companies force row level security;
  alter table roles force row level security;
  alter table role_permissions force row level security;
  alter table accounts force row level security;
end $$;

commit;
