-- Axyon: recurring invoices and the month-end close.
--
-- Recurring invoices. A schedule repeats an invoice for a client: monthly, quarterly or yearly, on a
-- day of the month or its last day, from a start date until an end date, a number of times, or until
-- it is ended. On each date Axyon makes a draft (recurring_invoice_drafts), never an invoice: issuing
-- stays a person's action, because an issued invoice carries VAT and goes to eTIMS. Nothing here
-- touches the books until that person issues the draft as an ordinary invoice.
--
-- Idempotent by the database, not by memory: one draft per schedule and date (the unique key below),
-- so a job that runs twice, or on two API instances at once, can never make two.
--
-- The month-end close. A checklist per company and month (month_end_steps): each tick or skip records
-- who and when, a skip records why. Closing the month uses the existing period lock (period_locks);
-- there is no second lock here.

begin;

-- ------------------------------------------------------------- recurring

create table recurring_invoices (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies(id),
  client_id          uuid not null,
  -- The invoice lines as the editor sends them (validated by the API against the chart of accounts).
  lines              jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 100),
  terms_days         int not null check (terms_days between 0 and 365),
  po_number          text check (length(po_number) <= 60),
  notes              text check (length(notes) <= 1000),
  frequency          text not null check (frequency in ('monthly', 'quarterly', 'yearly')),
  -- A day of the month (in a shorter month, its last day), or the last day of every month.
  day_of_month       smallint check (day_of_month between 1 and 31),
  last_day           boolean not null default false,
  start_date         date not null,
  end_date           date,
  max_count          int check (max_count between 1 and 1000),
  -- The date of the next draft; null once the schedule has finished.
  next_date          date,
  made_count         int not null default 0 check (made_count >= 0),
  status             text not null default 'active' check (status in ('active', 'paused', 'ended')),
  -- The invoice it was made from, if any (for the history only).
  source_invoice_id  uuid,
  created_by         uuid not null references users(id),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  ended_by           uuid references users(id),
  ended_at           timestamptz,
  unique (id, company_id),
  check ((day_of_month is null) = last_day),
  check (end_date is null or max_count is null),
  check (end_date is null or end_date >= start_date),
  check (status <> 'active' or next_date is not null),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (source_invoice_id, company_id) references invoices (id, company_id)
);
create index recurring_invoices_due on recurring_invoices (company_id, next_date) where status = 'active';

create table recurring_invoice_drafts (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  schedule_id   uuid not null,
  -- The scheduled date. It is the draft's issue date unless the person changes it when issuing.
  run_date      date not null,
  client_id     uuid not null,
  lines         jsonb not null,
  terms_days    int not null check (terms_days between 0 and 365),
  po_number     text,
  notes         text,
  status        text not null default 'ready' check (status in ('ready', 'issued', 'skipped')),
  invoice_id    uuid,
  made_at       timestamptz not null default now(),
  decided_by    uuid references users(id),
  decided_at    timestamptz,
  -- The idempotency key: one draft per schedule and date, whoever runs the job and however often.
  unique (company_id, schedule_id, run_date),
  check ((status = 'issued') = (invoice_id is not null)),
  foreign key (schedule_id, company_id) references recurring_invoices (id, company_id),
  foreign key (client_id, company_id) references clients (id, company_id),
  foreign key (invoice_id, company_id) references invoices (id, company_id)
);
create unique index recurring_drafts_one_invoice on recurring_invoice_drafts (company_id, invoice_id) where invoice_id is not null;
create index recurring_drafts_ready on recurring_invoice_drafts (company_id, run_date) where status = 'ready';

-- ------------------------------------------------------------- month end

create table month_end_steps (
  company_id  uuid not null references companies(id),
  -- The first day of the month being closed.
  month       date not null check (extract(day from month) = 1),
  step        text not null check (step in ('unpaid_invoices', 'bills_entered', 'bank_mpesa', 'petty_cash', 'payroll', 'journals', 'vat', 'withholding')),
  state       text not null check (state in ('done', 'skipped')),
  -- Bank and M-Pesa: the balances typed in from the statements, in cents ({"bank": 0, "mpesa": 0}).
  figures     jsonb,
  -- Why a step was skipped (required), or a note on a tick.
  note        text check (length(note) <= 300),
  done_by     uuid not null references users(id),
  done_at     timestamptz not null default now(),
  primary key (company_id, month, step),
  check (state <> 'skipped' or length(trim(coalesce(note, ''))) > 0)
);

do $$
declare
  t text;
begin
  foreach t in array array['recurring_invoices', 'recurring_invoice_drafts', 'month_end_steps'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy company_isolation on %I using (company_id = app_company_id()) with check (company_id = app_company_id())',
      t
    );
  end loop;
end $$;

grant select, insert on recurring_invoices, recurring_invoice_drafts, month_end_steps to axyon_app;
grant update (next_date, made_count, status, updated_at, ended_by, ended_at) on recurring_invoices to axyon_app;
grant update (status, invoice_id, decided_by, decided_at) on recurring_invoice_drafts to axyon_app;
-- A tick can be changed or taken back while the month is open (the API refuses once it is closed).
grant update (state, figures, note, done_by, done_at), delete on month_end_steps to axyon_app;

-- ---------------------------------------------------- the scheduler's scan

-- The scheduler wakes with no company set, so row-level security shows it nothing. This function
-- answers one question across companies: which have a schedule due by this date. Only company ids
-- come back, never a schedule. Each company's drafts are then made inside that company's own
-- context, as the app role.
create policy recurring_scan on recurring_invoices for select to current_user
  using (current_setting('app.recurring_scan', true) = 'on');

create or replace function recurring_due_companies(p_today date) returns table (company_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.recurring_scan', 'on', true);
  return query select distinct r.company_id from recurring_invoices r where r.status = 'active' and r.next_date <= p_today;
  perform set_config('app.recurring_scan', '', true);
end $$;

revoke all on function recurring_due_companies(date) from public;
grant execute on function recurring_due_companies(date) to axyon_app;

commit;
