-- 0066: Rules, first part (part AU-1; docs/DECISIONS.md, 25 Dec 2026, "AU-1"; waves 2 and 3 design,
-- section 7). "When this happens, if this is true, tell these colleagues." Telling is the only step.
--
--   * A rule acts as its author, in the database role axyon_rules (0065). Whatever its author may do,
--     that role can add one thing: a notice to a colleague, while its run is under way. That it ran is
--     written in the audit log by the database, which counts for itself. The role holds no
--     right on anything that posts, approves, pays, sends outside the company or changes who may do what.
--   * What happened is written by the database, by a trigger on each of five tables, and by nobody else.
--     Only while a rule in that company waits for it. Such a trigger can never stop the change it notes.
--   * automation_triggers: the closed list of what a rule can wait for. automation_rules and their
--     versions: written by people, held by guards. automation_events and automation_runs: written by the
--     functions here alone. automation_settings: "Pause every rule".
--   * The functions for the worker's role look, queue, take and end runs. The three for the rules role
--     work on the one run it is on, and once: `rules_begin` asks everything again under the rules' own
--     lock, marks the run with this transaction, and only then does app_rules_live() say yes.
--
-- The rules' lock: hashtextextended('rules:' || company, 0). Never the company's own lock, which money
-- work waits for.
--
-- Forward-safe: new tables, functions, triggers and grants of a new area. Nothing that exists is changed.
-- AXYON_RULES is off unless the server says "on", and then nothing here runs but the event triggers, which
-- write nothing while no rule is on.
-- Rollback: pause everyone, as the schema's owner with row security off for it (docs/DEPLOY.md has the
-- statement), then revert the code. Hard stop:
--   revoke insert on notices from axyon_rules;
--   revoke execute on function rules_begin(uuid, uuid), rules_finish(uuid, uuid), rule_notices_lately(uuid) from axyon_rules;
-- The event triggers can be dropped by themselves: invoices_rule_event, quotes_rule_event, bills_rule_event,
-- crm_deals_rule_event, tickets_rule_event.

begin;

-- ------------------------------------------------------------------ what a rule can wait for

alter table notice_kinds no force row level security;
insert into notice_kinds (kind, from_people) values
  ('rule_invoice_issued', true), ('rule_invoice_paid', true), ('rule_invoice_overdue', true), ('rule_quote_accepted', true), ('rule_quote_declined', true),
  ('rule_bill_recorded', true), ('rule_bill_due', true), ('rule_deal_moved', true), ('rule_request_opened', true), ('rule_request_late', true),
  -- About rules themselves, raised by the functions here: one stopped, one waits at its limit, and "that is fifty from rules today".
  ('rule_stopped', false), ('rule_held', false), ('rules_full', false);
alter table notice_kinds force row level security;

/** The kinds a run raises: one for each trigger. */
create or replace function is_run_notice(p_kind text) returns boolean
language sql immutable as $$
  select p_kind like 'rule\_%' and p_kind not in ('rule_stopped', 'rule_held')
$$;

create table automation_triggers (
  type         text primary key check (type ~ '^[a-z]+\.[a-z]+$'),
  -- Whoever may open the record: the `view` its own page asks for.
  module       text not null,
  subject_type text not null,
  notice_kind  text not null unique references notice_kinds(kind),
  -- For a daily look: how many days the rule may name.
  days_min     int,
  days_max     int,
  -- Set off by someone outside the company: a client, or whoever writes to the help desk.
  outsider     boolean not null,
  -- What a condition may look at: {"amount": {"type": "amount"}, "priority": {"type": "code", "values": [...]}}.
  fields       jsonb not null,
  check ((days_min is null) = (days_max is null))
);
insert into automation_triggers (type, module, subject_type, notice_kind, days_min, days_max, outsider, fields) values
  ('invoice.issued', 'invoices', 'invoice', 'rule_invoice_issued', null, null, false, '{"amount": {"type": "amount"}, "client": {"type": "id"}, "due": {"type": "date"}}'),
  ('invoice.paid', 'invoices', 'invoice', 'rule_invoice_paid', null, null, true, '{"amount": {"type": "amount"}, "client": {"type": "id"}}'),
  ('invoice.overdue', 'invoices', 'invoice', 'rule_invoice_overdue', 1, 180, false, '{"amount": {"type": "amount"}, "client": {"type": "id"}}'),
  ('quote.accepted', 'invoices', 'quote', 'rule_quote_accepted', null, null, true, '{"amount": {"type": "amount"}, "client": {"type": "id"}}'),
  ('quote.declined', 'invoices', 'quote', 'rule_quote_declined', null, null, true, '{"amount": {"type": "amount"}, "client": {"type": "id"}}'),
  ('bill.recorded', 'bills', 'bill', 'rule_bill_recorded', null, null, false, '{"amount": {"type": "amount"}, "supplier": {"type": "id"}, "due": {"type": "date"}}'),
  ('bill.due', 'bills', 'bill', 'rule_bill_due', 0, 60, false, '{"amount": {"type": "amount"}, "supplier": {"type": "id"}}'),
  ('deal.moved', 'crm', 'deal', 'rule_deal_moved', null, null, false, '{"value": {"type": "amount"}, "stage": {"type": "id"}, "outcome": {"type": "code", "values": ["open", "won", "lost"]}}'),
  ('request.opened', 'desk', 'ticket', 'rule_request_opened', null, null, true, '{"priority": {"type": "code", "values": ["low", "normal", "high", "urgent"]}, "client": {"type": "id"}}'),
  ('request.late', 'desk', 'ticket', 'rule_request_late', null, null, false, '{"priority": {"type": "code", "values": ["low", "normal", "high", "urgent"]}, "client": {"type": "id"}}');

/** How much one company's rules may do. */
create or replace function rule_limit(p_what text) returns int
language sql immutable as $$
  select case p_what
    when 'on' then 25          -- rules switched on in a company
    when 'hour' then 60        -- runs that act, of one rule, in an hour
    when 'day' then 500        -- runs that act, in the company, in a day
    when 'person' then 50      -- notices from rules to one person in 24 hours
    when 'people' then 20      -- people one run may tell
    when 'windows' then 3      -- hours, or days, in a row at a limit, before a rule is stopped
    when 'waiting' then 1000   -- events of one kind not dealt with, after which no more of that kind are written
    when 'tries' then 3        -- tries of one run
    when 'failures' then 5     -- failed runs in a row, before a rule is stopped
  end
$$;

/** The rules' own lock, one for each company. */
create or replace function rules_lock(p_company uuid) returns void
language sql volatile as $$
  select pg_advisory_xact_lock(hashtextextended('rules:' || p_company::text, 0))
$$;

/** Is this what a version of a rule may be? Conditions are data, and the steps are the ones there are. */
create or replace function rule_shape_ok(p_trigger text, p_days int, p_conditions jsonb, p_steps jsonb) returns boolean
language plpgsql stable set search_path = public, pg_temp as $$
declare
  t automation_triggers%rowtype;
  c jsonb;
  f jsonb;
  v jsonb;
  kind text;
  op text;
  uuid_like constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  select * into t from automation_triggers where type = p_trigger;
  if not found or (t.days_min is null) <> (p_days is null) or (p_days is not null and p_days not between t.days_min and t.days_max) then
    return false;
  end if;
  if jsonb_typeof(p_conditions) <> 'array' or jsonb_typeof(p_steps) <> 'array' or length(p_conditions::text) > 8000 or length(p_steps::text) > 2000 then
    return false;
  end if;
  if jsonb_array_length(p_conditions) > 10 or jsonb_array_length(p_steps) <> 1 then
    return false;
  end if;
  for c in select * from jsonb_array_elements(p_conditions) loop
    if jsonb_typeof(c) <> 'object' or (select array_agg(k order by k) from jsonb_object_keys(c) k) is distinct from array['field', 'op', 'value'] then
      return false;
    end if;
    f := t.fields -> (c->>'field');
    if f is null then
      return false;
    end if;
    kind := f->>'type';
    op := c->>'op';
    if not coalesce(op = any (case kind when 'amount' then array['is', 'more_than', 'less_than'] when 'date' then array['is', 'more_than', 'less_than']
                                        when 'code' then array['is', 'is_not', 'one_of'] else array['is', 'is_not', 'one_of', 'is_empty'] end), false) then
      return false;
    end if;
    if op = 'is_empty' then
      if c->'value' <> 'null'::jsonb then return false; end if;
      continue;
    end if;
    if op = 'one_of' then
      if jsonb_typeof(c->'value') <> 'array' then return false; end if;
      if jsonb_array_length(c->'value') not between 1 and 50 then return false; end if;
    end if;
    for v in select x from jsonb_array_elements(case when op = 'one_of' then c->'value' else jsonb_build_array(c->'value') end) x loop
      if not coalesce(case kind
           when 'amount' then jsonb_typeof(v) = 'number' and (v #>> '{}') ~ '^[0-9]{1,15}$'
           when 'date' then jsonb_typeof(v) = 'string' and (v #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           when 'code' then jsonb_typeof(v) = 'string' and f->'values' ? (v #>> '{}')
           else jsonb_typeof(v) = 'string' and (v #>> '{}') ~ uuid_like end, false) then
        return false;
      end if;
    end loop;
  end loop;
  c := p_steps->0;
  if jsonb_typeof(c) <> 'object' or (select array_agg(k order by k) from jsonb_object_keys(c) k) is distinct from array['kind', 'members', 'roles'] or c->>'kind' <> 'tell'
     or jsonb_typeof(c->'members') <> 'array' or jsonb_typeof(c->'roles') <> 'array' then
    return false;
  end if;
  return jsonb_array_length(c->'members') + jsonb_array_length(c->'roles') between 1 and rule_limit('people')
     and not exists (select 1 from jsonb_array_elements((c->'members') || (c->'roles')) x where jsonb_typeof(x) <> 'string' or (x #>> '{}') !~ uuid_like);
end $$;

/** What an event says: ids, codes, document numbers, whole amounts and dates. No names, no words anybody wrote. */
create or replace function rule_payload_ok(p jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(p) = 'object' and length(p::text) <= 1000
     and not exists (
       select 1 from jsonb_each(case when jsonb_typeof(p) = 'object' then p else '{}'::jsonb end) e
        where e.key !~ '^[a-z]{1,20}$'
           or not ((jsonb_typeof(e.value) = 'number' and (e.value #>> '{}') ~ '^[0-9]{1,18}$')
                   or (jsonb_typeof(e.value) = 'string' and (e.value #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$')))
$$;

-- ------------------------------------------------------------------ the tables

create table automation_rules (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references companies(id),
  -- Whom it acts as: whoever wrote the version it is at.
  author_id       uuid not null,
  version         int not null default 1 check (version > 0),
  status          text not null default 'off' check (status in ('off', 'on', 'stopped')),
  -- Copied from the version as it is switched on, for the event triggers to find.
  trigger_type    text references automation_triggers(type),
  trigger_days    int,
  switched_on_at  timestamptz,
  stopped_reason  text check (stopped_reason in ('AUTHOR_LEFT', 'NOT_ALLOWED', 'HOUR_LIMIT', 'DAY_LIMIT', 'KEEPS_FAILING', 'BROKEN_RULE', 'TOO_MANY')),
  stopped_at      timestamptz,
  -- The last hour, and the last day, it was held back at a limit, and how many in a row that made.
  hour_full_at    timestamptz,
  hour_full       int not null default 0,
  day_full_at     timestamptz,
  day_full        int not null default 0,
  held_told_at    timestamptz,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (id, company_id),
  foreign key (company_id, author_id) references memberships (company_id, user_id),
  check ((status = 'on') = (switched_on_at is not null) and (status = 'on') = (trigger_type is not null)),
  check ((status = 'stopped') = (stopped_reason is not null) and (status = 'stopped') = (stopped_at is not null))
);
create index automation_rules_listening on automation_rules (company_id, trigger_type) where status = 'on';
create index automation_rules_author on automation_rules (company_id, author_id);

create table automation_rule_versions (
  rule_id       uuid not null,
  version       int not null check (version > 0),
  company_id    uuid not null references companies(id),
  name          text not null check (length(btrim(name)) > 0 and length(name) <= 120 and name !~ '[[:cntrl:]]' and not has_hidden_characters(name)),
  trigger_type  text not null references automation_triggers(type),
  trigger_days  int,
  match         text not null default 'all' check (match in ('all', 'any')),
  conditions    jsonb not null default '[]',
  steps         jsonb not null,
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  primary key (rule_id, version),
  unique (rule_id, version, company_id),
  foreign key (rule_id, company_id) references automation_rules (id, company_id)
);
-- A rule is at a version that is there. At commit: the first version is written after its rule.
alter table automation_rules add constraint automation_rules_at_version
  foreign key (id, version, company_id) references automation_rule_versions (rule_id, version, company_id) deferrable initially deferred;

create table automation_events (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references companies(id),
  type           text not null references automation_triggers(type),
  subject_type   text not null,
  subject_id     uuid not null,
  payload        jsonb not null check (rule_payload_ok(payload)),
  happened_at    timestamptz not null default now(),
  -- A daily look: for how many days, and the day the record came to fit. Each only once.
  days           int,
  fits_on        date,
  once_key       text,
  -- What led here: the run, and the rules on the way.
  caused_by_run  uuid,
  path           uuid[] not null default '{}' check (cardinality(path) <= 4),
  dealt_with_at  timestamptz,
  outcome        text check (outcome in ('sent', 'nobody', 'too_late', 'too_deep')),
  unique (id, company_id),
  unique (company_id, once_key),
  check ((dealt_with_at is null) = (outcome is null)),
  check ((days is null) = (fits_on is null) and (days is null) = (once_key is null))
);
create index automation_events_waiting on automation_events (company_id, happened_at) where dealt_with_at is null;
create index automation_events_waiting_kind on automation_events (company_id, type) where dealt_with_at is null;

create table automation_runs (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references companies(id),
  rule_id      uuid not null,
  version      int not null,
  event_id     uuid not null,
  author_id    uuid not null references users(id),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'skipped', 'failed')),
  code         text check (code in ('CONDITION', 'LATELY', 'RULE_OFF', 'PAUSED', 'NOBODY_TO_TELL', 'HOUR_LIMIT', 'DAY_LIMIT',
                                    'AUTHOR_LEFT', 'NOT_ALLOWED', 'KEEPS_FAILING', 'BROKEN_RULE', 'TOO_MANY', 'ERROR', 'LOST')),
  tries        int not null default 0 check (tries between 0 and 3),
  next_at      timestamptz not null default now(),
  lease_until  timestamptz,
  token        uuid,
  -- The transaction that acts for it: app_rules_live() asks whether that is this one.
  begun_in     xid8,
  told         int not null default 0,
  queued_at    timestamptz not null default now(),
  finished_at  timestamptz,
  unique (id, company_id),
  -- One event runs a rule once.
  unique (rule_id, event_id),
  foreign key (rule_id, version, company_id) references automation_rule_versions (rule_id, version, company_id),
  foreign key (event_id, company_id) references automation_events (id, company_id),
  check ((status = 'running') = (token is not null) and (status = 'running') = (lease_until is not null)),
  check ((status in ('done', 'skipped', 'failed')) = (finished_at is not null)),
  check ((status in ('skipped', 'failed')) = (code is not null))
);
create index automation_runs_waiting on automation_runs (company_id, next_at) where status in ('queued', 'running');
create index automation_runs_done on automation_runs (company_id, finished_at) where status = 'done';
create index automation_runs_rule on automation_runs (rule_id, queued_at desc, id);
create index automation_runs_event on automation_runs (event_id);

create table automation_settings (
  company_id  uuid primary key references companies(id),
  all_paused  boolean not null default false,
  changed_by  uuid references users(id),
  changed_at  timestamptz,
  -- When the worker last turned to this company: whoever waited longest goes first.
  served_at   timestamptz
);

create unique index notices_rule_once on notices ((params->>'run'), user_id) where is_run_notice(kind);

-- ------------------------------------------------------------------ who sees and writes

do $$
declare
  t text;
begin
  foreach t in array array['automation_triggers', 'automation_rules', 'automation_rule_versions', 'automation_events', 'automation_runs', 'automation_settings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create trigger %I before truncate on %I for each statement execute function forbid_change()', t || '_kept_whole', t);
  end loop;
  -- The functions here see what they need through a policy for the role that owns them, open only while one
  -- of them runs (the pattern of 0006, 0027 and 0031).
  foreach t in array array['automation_rules', 'automation_rule_versions', 'automation_events', 'automation_runs', 'automation_settings', 'notices'] loop
    execute format('create policy rules_functions on %I for all to current_user using (current_setting(''app.rules'', true) = ''on'') with check (current_setting(''app.rules'', true) = ''on'')', t);
  end loop;
end $$;
create trigger automation_rules_kept before delete on automation_rules for each row execute function forbid_change();
create trigger automation_rule_versions_kept before update or delete on automation_rule_versions for each row execute function forbid_change();

create policy anyone on automation_triggers for select using (true);
-- One's own, or all of them for whoever may see, change or stop everyone's.
create policy rules_seen on automation_rules for select to axyon_app using (company_id = app_company_id()
  and (author_id = app_user_id() or (select app_can('automation', 'view') or app_can('automation', 'edit') or app_can('automation', 'admin'))));
create policy rules_written on automation_rules for insert to axyon_app with check (company_id = app_company_id());
create policy rules_changed on automation_rules for update to axyon_app using (company_id = app_company_id()
  and (author_id = app_user_id() or (select app_can('automation', 'view') or app_can('automation', 'edit') or app_can('automation', 'admin'))))
  with check (company_id = app_company_id());
create policy versions_seen on automation_rule_versions for select to axyon_app
  using (company_id = app_company_id() and exists (select 1 from automation_rules r where r.id = automation_rule_versions.rule_id));
create policy versions_written on automation_rule_versions for insert to axyon_app with check (company_id = app_company_id());
create policy runs_seen on automation_runs for select to axyon_app
  using (company_id = app_company_id() and exists (select 1 from automation_rules r where r.id = automation_runs.rule_id));
-- What happened, only to someone who may open the record it happened to.
create policy events_seen on automation_events for select to axyon_app
  using (company_id = app_company_id() and type = any (array(select t.type from automation_triggers t where app_can(t.module, 'view'))));
create policy company_isolation on automation_settings to axyon_app using (company_id = app_company_id()) with check (company_id = app_company_id());

-- The rules role sees the run it is on, its event and its rule's version, and nothing of any other.
create policy own_run on automation_runs for select to axyon_rules using (id = app_run_id() and company_id = app_company_id() and author_id = app_user_id());
create policy own_event on automation_events for select to axyon_rules
  using (company_id = app_company_id() and exists (select 1 from automation_runs r where r.event_id = automation_events.id));
create policy own_version on automation_rule_versions for select to axyon_rules
  using (company_id = app_company_id() and exists (select 1 from automation_runs r where r.rule_id = automation_rule_versions.rule_id and r.version = automation_rule_versions.version));

grant select on automation_triggers, automation_rules, automation_rule_versions to axyon_app;
grant select (company_id, all_paused, changed_by, changed_at) on automation_settings to axyon_app;
grant select (id, company_id, type, subject_type, subject_id, happened_at, days, caused_by_run, path, dealt_with_at, outcome) on automation_events to axyon_app;
grant select (id, company_id, rule_id, version, event_id, author_id, status, code, tries, told, queued_at, finished_at) on automation_runs to axyon_app;
grant insert (id, company_id, author_id, created_by), update (author_id, version, status) on automation_rules to axyon_app;
grant insert (rule_id, version, company_id, name, trigger_type, trigger_days, match, conditions, steps, created_by) on automation_rule_versions to axyon_app;
grant insert (company_id, all_paused), update (all_paused) on automation_settings to axyon_app;

-- All the rules role holds. A step that comes later adds to this list, and to rules-never.test.ts.
grant select on memberships, role_permissions, notice_kinds, automation_triggers to axyon_rules;
grant select (rule_id, version, company_id, trigger_type, trigger_days, steps) on automation_rule_versions to axyon_rules;
grant select (id, company_id, rule_id, version, event_id, author_id, status, tries) on automation_runs to axyon_rules;
grant select (id, company_id, type, subject_type, subject_id, payload, path) on automation_events to axyon_rules;
grant insert (id, company_id, user_id, kind, subject_type, subject_id, params) on notices to axyon_rules;

-- ------------------------------------------------------------------ people's hands on a rule

/** Whoever writes a rule, or changes who is here, waits for a run under way. Once for the statement, before any row is held. */
create or replace function rules_wait() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_company_id() is not null then
    perform rules_lock(app_company_id());
  end if;
  return null;
end $$;
create trigger automation_rules_lock before insert or update on automation_rules for each statement execute function rules_wait();
create trigger automation_settings_lock before insert or update on automation_settings for each statement execute function rules_wait();
create trigger memberships_rules_lock before update or delete on memberships for each statement execute function rules_wait();

/**
 * A rule is one person's. They write it and switch it on; whoever else may change it becomes its author,
 * and it goes off. It is switched off by its author, or by whoever looks after everyone's. "Stopped" is
 * written by the functions below, never by a person.
 */
create or replace function guard_automation_rule() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  v automation_rule_versions%rowtype;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  -- How many are on is counted under the lock, and must be what others have just done (as in rules_begin).
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: rules are changed in read committed transactions only' using errcode = '0A000';
  end if;
  if tg_op = 'INSERT' then
    if me is null or not app_can('automation', 'create') or new.author_id is distinct from me or new.created_by is distinct from me then
      raise exception 'A rule is written by the person signed in, allowed to make rules, as themselves' using errcode = '42501';
    end if;
    new.version := 1;
    new.status := 'off';
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;
  if me is null then
    raise exception 'A rule is changed by a person' using errcode = '42501';
  end if;
  new.updated_at := now();
  if new.version <> old.version then
    if not ((old.author_id = me and app_can('automation', 'create')) or app_can('automation', 'edit')) then
      raise exception 'Your role does not allow changing this rule' using errcode = '42501';
    end if;
    if new.version <> old.version + 1 or new.author_id is distinct from me
       or not exists (select 1 from automation_rule_versions x where x.rule_id = old.id and x.company_id = old.company_id and x.version = new.version and x.created_by = me and x.created_at = now()) then
      raise exception 'A rule moves to the version just written, and becomes its writer''s' using errcode = '42501';
    end if;
    new.status := 'off';
  elsif new.author_id is distinct from old.author_id then
    raise exception 'A rule changes hands only when it is changed' using errcode = '42501';
  elsif new.status = 'on' and old.status <> 'on' then
    if old.author_id <> me or not app_can('automation', 'create') then
      raise exception 'A rule is switched on by its author, allowed to make rules' using errcode = '42501';
    end if;
    select * into v from automation_rule_versions x where x.rule_id = old.id and x.company_id = old.company_id and x.version = old.version;
    if v.rule_id is null or not app_can((select t.module from automation_triggers t where t.type = v.trigger_type), 'view') then
      raise exception 'A rule waits only for what its author may see' using errcode = '42501';
    end if;
    if exists (select 1 from automation_settings s where s.company_id = old.company_id and s.all_paused) then
      raise exception 'Every rule is paused' using errcode = 'P0066', detail = 'PAUSED';
    end if;
    new.trigger_type := v.trigger_type;
    new.trigger_days := v.trigger_days;
    new.switched_on_at := now();
    new.stopped_reason := null;
    new.stopped_at := null;
    new.hour_full := 0;
    new.day_full := 0;
    return new;
  elsif new.status = 'off' and old.status <> 'off' then
    if old.author_id <> me and not app_can('automation', 'edit') and not app_can('automation', 'admin') then
      raise exception 'Your role does not allow switching off this rule' using errcode = '42501';
    end if;
  else
    raise exception 'A rule is changed, switched on or switched off' using errcode = '42501';
  end if;
  -- Off, by hand or because it was changed.
  new.trigger_type := null;
  new.trigger_days := null;
  new.switched_on_at := null;
  new.stopped_reason := null;
  new.stopped_at := null;
  return new;
end $$;
create trigger automation_rules_guard before insert or update on automation_rules for each row execute function guard_automation_rule();

/** No more than 25 on. Counted with the owner's rights, because the person may not see everyone's. */
create or replace function guard_rules_on() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  n int;
begin
  perform set_config('app.rules', 'on', true);
  select count(*) into n from automation_rules r where r.company_id = new.company_id and r.status = 'on';
  perform set_config('app.rules', kept, true);
  if n > rule_limit('on') then
    raise exception 'A company has % rules on at most', rule_limit('on') using errcode = 'P0066', detail = 'TOO_MANY_ON';
  end if;
  return null;
end $$;
revoke all on function guard_rules_on() from public;
create trigger automation_rules_count after update on automation_rules for each row
  when (new.status = 'on' and old.status <> 'on') execute function guard_rules_on();

/** A version: written with its rule, or as the next one, by whoever may change it, about something they may see. Never changed. */
create or replace function guard_rule_version() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  me uuid := app_user_id();
  r automation_rules%rowtype;
  step jsonb;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if me is null or new.created_by is distinct from me or not (app_can('automation', 'create') or app_can('automation', 'edit')) then
    raise exception 'A rule is written by the person signed in, allowed to make or change rules' using errcode = '42501';
  end if;
  select * into r from automation_rules x where x.id = new.rule_id and x.company_id = new.company_id;
  if r.id is null or not ((r.author_id = me and app_can('automation', 'create')) or app_can('automation', 'edit'))
     or new.version <> (case when r.created_at = now() and r.created_by = me and r.version = 1
                              and not exists (select 1 from automation_rule_versions v where v.rule_id = r.id) then 1 else r.version + 1 end) then
    raise exception 'Your role does not allow changing this rule' using errcode = '42501';
  end if;
  if not app_can((select t.module from automation_triggers t where t.type = new.trigger_type), 'view') then
    raise exception 'A rule waits only for what its author may see' using errcode = '42501';
  end if;
  if not rule_shape_ok(new.trigger_type, new.trigger_days, new.conditions, new.steps) then
    raise exception 'That is not something a rule can do' using errcode = '23514';
  end if;
  step := new.steps->0;
  if exists (select 1 from jsonb_array_elements_text(step->'members') x
              where not exists (select 1 from memberships m where m.company_id = new.company_id and m.user_id = x::uuid and m.status = 'active' and not m.is_agent
                                   and (m.expires_at is null or m.expires_at > now())))
     or exists (select 1 from jsonb_array_elements_text(step->'roles') x where not exists (select 1 from roles g where g.id = x::uuid and g.company_id = new.company_id)) then
    raise exception 'A rule tells people and roles of this company' using errcode = '23514';
  end if;
  new.created_at := now();
  return new;
end $$;
create trigger automation_versions_guard before insert on automation_rule_versions for each row execute function guard_rule_version();

/** A version belongs to a rule that has moved to it, by the end of the transaction. One left hanging would hold its number for ever, and nobody could change the rule again. */
create or replace function rule_version_used() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  used boolean;
begin
  perform set_config('app.rules', 'on', true);
  used := exists (select 1 from automation_rules r where r.id = new.rule_id and r.company_id = new.company_id and r.version >= new.version);
  perform set_config('app.rules', kept, true);
  if not used then
    raise exception 'A version is written with the change that moves its rule to it' using errcode = '23514';
  end if;
  return null;
end $$;
revoke all on function rule_version_used() from public;
create constraint trigger automation_versions_used after insert on automation_rule_versions deferrable initially deferred for each row execute function rule_version_used();

/** "Pause every rule": whoever looks after everyone's. */
create or replace function guard_automation_settings() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if app_user_id() is null or not app_can('automation', 'admin') then
    raise exception 'Your role does not allow pausing every rule' using errcode = '42501';
  end if;
  new.changed_by := app_user_id();
  new.changed_at := now();
  return new;
end $$;
create trigger automation_settings_guard before insert or update on automation_settings for each row execute function guard_automation_settings();

-- ------------------------------------------------------------------ what happens when one stops
--
-- Each function that needs to see past the policies opens them for itself, and puts back what it found.

/** A rule that is no longer on, or has moved on, runs nothing it had waiting. */
create or replace function rules_end_waiting() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
begin
  perform set_config('app.rules', 'on', true);
  if tg_table_name = 'automation_settings' then
    -- Paused: what waited is let go, so nothing comes in a rush afterwards.
    update automation_runs set status = 'skipped', code = 'PAUSED', finished_at = now() where company_id = new.company_id and status = 'queued';
    update automation_events set dealt_with_at = now(), outcome = 'nobody' where company_id = new.company_id and dealt_with_at is null;
  else
    update automation_runs set status = 'skipped', code = 'RULE_OFF', finished_at = now() where rule_id = new.id and status = 'queued';
  end if;
  perform set_config('app.rules', kept, true);
  return null;
end $$;
revoke all on function rules_end_waiting() from public;
create trigger automation_rules_ended after update on automation_rules for each row
  when (old.status = 'on' and new.status <> 'on') execute function rules_end_waiting();
create trigger automation_settings_paused after insert or update on automation_settings for each row
  when (new.all_paused) execute function rules_end_waiting();

/**
 * Tell a rule's author and the company's owner something about it. Only who is here now, once each, and
 * whatever goes wrong here changes nothing else: a stop is a stop. For the functions here alone.
 */
create or replace function rules_tell(p_company uuid, p_rule uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into notices (company_id, user_id, kind, subject_type, subject_id)
  select p_company, m.user_id, p_kind, 'automation_rule', p_rule
    from memberships m
   where m.company_id = p_company and m.status = 'active' and not m.is_agent and (m.expires_at is null or m.expires_at > now())
     and m.user_id in ((select r.author_id from automation_rules r where r.id = p_rule), (select c.owner_user_id from companies c where c.id = p_company))
     and not exists (select 1 from notices n where n.company_id = p_company and n.user_id = m.user_id and n.kind = p_kind and n.subject_id = p_rule and n.read_at is null);
exception when others then
  raise warning 'Axyon: nobody was told about a rule (%)', sqlstate;
end $$;
revoke all on function rules_tell(uuid, uuid, text) from public;

/** Stop a rule for good, until its author switches it on again. For the functions here alone, which have opened the policies. */
create or replace function rules_stop(p_company uuid, p_rule uuid, p_reason text, p_run uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_run is not null then
    update automation_runs set status = 'failed', code = p_reason, finished_at = now(), token = null, lease_until = null where id = p_run and company_id = p_company;
  end if;
  update automation_rules set status = 'stopped', stopped_reason = p_reason, stopped_at = now(), trigger_type = null, trigger_days = null, switched_on_at = null, updated_at = now()
   where id = p_rule and company_id = p_company and status = 'on';
  if found then
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
    values (p_company, null, 'rule.stopped', 'automation_rule', p_rule, jsonb_strip_nulls(jsonb_build_object('reason', p_reason, 'run', p_run)));
    perform rules_tell(p_company, p_rule, 'rule_stopped');
  end if;
end $$;
revoke all on function rules_stop(uuid, uuid, text, uuid) from public;

/** Someone who is no longer here has no rules running: stopped in the transaction that takes them out, whoever does it and however. */
create or replace function stop_rules_of_leaver() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  was text := coalesce(current_setting('app.company_id', true), '');
  r uuid;
begin
  perform set_config('app.rules', 'on', true);
  -- A migration, or a job that looks after many companies, may have none set: the audit line needs its own.
  perform set_config('app.company_id', old.company_id::text, true);
  for r in select x.id from automation_rules x where x.company_id = old.company_id and x.author_id = old.user_id and x.status = 'on' order by x.id loop
    perform rules_stop(old.company_id, r, 'AUTHOR_LEFT', null);
  end loop;
  perform set_config('app.company_id', was, true);
  perform set_config('app.rules', kept, true);
  return null;
end $$;
revoke all on function stop_rules_of_leaver() from public;
create trigger memberships_stop_rules after update on memberships for each row
  when ((old.status = 'active' and new.status <> 'active') or (new.expires_at is distinct from old.expires_at and new.expires_at <= now()))
  execute function stop_rules_of_leaver();
-- (A membership that is deleted: refused while the person has a rule, by the rule's own key. No role holds DELETE.)

-- ------------------------------------------------------------------ what happened
--
-- Written by the database alone: rule_event() is for the triggers here and the daily look.

/**
 * Note that something happened, if a rule in the company is waiting for it. Each kind has its own room for
 * what waits: anybody can write to the help desk, and must not crowd out "an invoice is paid".
 */
create or replace function rule_event(p_company uuid, p_type text, p_subject_type text, p_subject uuid, p_payload jsonb, p_days int, p_fits_on date) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  way uuid[] := '{}';
  led uuid;
begin
  perform set_config('app.rules', 'on', true);
  if exists (select 1 from automation_rules r where r.company_id = p_company and r.trigger_type = p_type and r.status = 'on' and r.trigger_days is not distinct from p_days)
     and not exists (select 1 from automation_settings s where s.company_id = p_company and s.all_paused)
     and (select count(*) from (select 1 from automation_events e where e.company_id = p_company and e.type = p_type and e.dealt_with_at is null limit rule_limit('waiting')) x) < rule_limit('waiting') then
    -- Done by a rule: the rules on the way here, that one last.
    if app_in_rules_role() then
      select r.id, e.path || r.rule_id into led, way from automation_runs r join automation_events e on e.id = r.event_id where r.id = app_run_id() and r.company_id = p_company;
    end if;
    insert into automation_events (company_id, type, subject_type, subject_id, payload, days, fits_on, once_key, caused_by_run, path, dealt_with_at, outcome)
    values (p_company, p_type, p_subject_type, p_subject, jsonb_strip_nulls(p_payload), p_days, p_fits_on,
            case when p_days is not null then p_type || ':' || p_days || ':' || p_subject || ':' || p_fits_on end, led, way,
            case when cardinality(way) > 3 then now() end, case when cardinality(way) > 3 then 'too_deep' end)
    on conflict (company_id, once_key) do nothing;
  end if;
  perform set_config('app.rules', kept, true);
end $$;
revoke all on function rule_event(uuid, text, text, uuid, jsonb, int, date) from public;

/** A document's number, where it can be said: one that was brought in may hold anything. */
create or replace function rule_number(p text) returns text
language sql immutable as $$
  select case when p ~ '^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$' and p ~ '[0-9]' then p end
$$;

-- Five tables. Whatever goes wrong while noting something, the invoice is still issued: the error is
-- caught, nothing is noted, and the server's log says which kind and which code.
create or replace function note_invoice_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform rule_event(new.company_id, case tg_op when 'INSERT' then 'invoice.issued' else 'invoice.paid' end, 'invoice', new.id,
    jsonb_build_object('number', rule_number(new.number), 'amount', case when new.currency = 'KES' then new.gross_minor end, 'currency', btrim(new.currency), 'client', new.client_id, 'due', new.due_date), null, null);
  return null;
exception when others then
  raise warning 'Axyon: an event for rules was not noted (invoice, %)', sqlstate;
  return null;
end $$;
revoke all on function note_invoice_event() from public;
create trigger invoices_rule_event after insert on invoices for each row when (new.import_batch_id is null) execute function note_invoice_event();
create trigger invoices_rule_event_paid after update of status on invoices for each row when (new.status = 'paid' and old.status <> 'paid') execute function note_invoice_event();

create or replace function note_quote_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform rule_event(new.company_id, 'quote.' || new.status, 'quote', new.id, jsonb_build_object('number', rule_number(new.number), 'amount', new.gross_minor, 'client', new.client_id), null, null);
  return null;
exception when others then
  raise warning 'Axyon: an event for rules was not noted (quote, %)', sqlstate;
  return null;
end $$;
revoke all on function note_quote_event() from public;
create trigger quotes_rule_event after update of status on quotes for each row
  when (old.status = 'open' and new.status in ('accepted', 'declined')) execute function note_quote_event();

create or replace function note_bill_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform rule_event(new.company_id, 'bill.recorded', 'bill', new.id, jsonb_build_object('number', rule_number(new.number), 'amount', new.gross_minor, 'supplier', new.supplier_id, 'due', new.due_date), null, null);
  return null;
exception when others then
  raise warning 'Axyon: an event for rules was not noted (bill, %)', sqlstate;
  return null;
end $$;
revoke all on function note_bill_event() from public;
create trigger bills_rule_event after insert on bills for each row execute function note_bill_event();

create or replace function note_deal_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform rule_event(new.company_id, 'deal.moved', 'deal', new.id,
    jsonb_build_object('value', new.value_minor, 'stage', new.stage_id, 'outcome', (select s.outcome from crm_stages s where s.id = new.stage_id and s.company_id = new.company_id)), null, null);
  return null;
exception when others then
  raise warning 'Axyon: an event for rules was not noted (deal, %)', sqlstate;
  return null;
end $$;
revoke all on function note_deal_event() from public;
create trigger crm_deals_rule_event after update of stage_id on crm_deals for each row when (old.stage_id is distinct from new.stage_id) execute function note_deal_event();

create or replace function note_ticket_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform rule_event(new.company_id, case tg_op when 'INSERT' then 'request.opened' else 'request.late' end, 'ticket', new.id,
    jsonb_build_object('number', rule_number(new.number), 'priority', new.priority, 'client', new.client_id), null, null);
  return null;
exception when others then
  raise warning 'Axyon: an event for rules was not noted (request, %)', sqlstate;
  return null;
end $$;
revoke all on function note_ticket_event() from public;
create trigger tickets_rule_event after insert on tickets for each row execute function note_ticket_event();
create trigger tickets_rule_event_late after update on tickets for each row when (new.breached_resolution and not old.breached_resolution) execute function note_ticket_event();

-- ------------------------------------------------------------------ for the worker's role

/** Companies with a daily look to make: ids only. */
create or replace function rules_scan_companies() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.rules', 'on', true);
  return query select distinct r.company_id from automation_rules r left join automation_settings s on s.company_id = r.company_id
                where r.status = 'on' and r.trigger_days is not null and not coalesce(s.all_paused, false);
  perform set_config('app.rules', '', true);
end $$;
revoke all on function rules_scan_companies() from public;

/**
 * The daily look for the current company: invoices so many days late, bills due in so many days. Each once,
 * at most a week after the day it came to fit, and never for a day before its rule was switched on.
 */
create or replace function rules_scan(p_today date) returns int
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  c uuid := app_company_id();
  x record;
  n int := 0;
begin
  if c is null or p_today is null then
    raise exception 'Axyon: no company or day is set' using errcode = '42501';
  end if;
  perform rules_lock(c);
  perform set_config('app.rules', 'on', true);
  for x in
    with waits as (
      select r.trigger_type as type, r.trigger_days as days, min((r.switched_on_at at time zone 'Africa/Nairobi')::date) as since
        from automation_rules r where r.company_id = c and r.status = 'on' and r.trigger_days is not null group by 1, 2)
    select w.type, w.days, 'invoice' as subject_type, i.id, i.due_date + w.days as fits_on,
           jsonb_build_object('number', rule_number(i.number), 'amount', case when i.currency = 'KES' then i.gross_minor end, 'currency', btrim(i.currency), 'client', i.client_id, 'days', w.days) as payload
      from waits w join invoices i on i.company_id = c and i.status in ('issued', 'part_paid')
     where w.type = 'invoice.overdue' and i.due_date + w.days between greatest(w.since, p_today - 7) and p_today
    union all
    select w.type, w.days, 'bill', b.id, b.due_date - w.days,
           jsonb_build_object('number', rule_number(b.number), 'amount', b.gross_minor, 'supplier', b.supplier_id, 'days', w.days)
      from waits w join bills b on b.company_id = c and b.status = 'unpaid'
     where w.type = 'bill.due' and b.due_date - w.days between greatest(w.since, p_today - 7) and p_today
     order by 5, 4
     limit 2000
  loop
    perform rule_event(c, x.type, x.subject_type, x.id, x.payload, x.days, x.fits_on);
    n := n + 1;
  end loop;
  perform set_config('app.rules', '', true);
  return n;
end $$;
revoke all on function rules_scan(date) from public;

/** Companies with something for the worker, whoever waited longest first: ids only. */
create or replace function rules_companies_due() returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform set_config('app.rules', 'on', true);
  return query
    select d.company_id
      from (select e.company_id from automation_events e where e.dealt_with_at is null
            union
            select r.company_id from automation_runs r where (r.status = 'queued' and r.next_at <= now()) or (r.status = 'running' and r.lease_until <= now())) d
      left join automation_settings s on s.company_id = d.company_id
     order by s.served_at nulls first, d.company_id;
  perform set_config('app.rules', '', true);
end $$;
revoke all on function rules_companies_due() from public;

/** Give each event waiting in the current company to the rules that wait for it. Answers how many events were dealt with. */
create or replace function rules_dispatch(p_max int) returns int
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  c uuid := app_company_id();
  e automation_events%rowtype;
  n int := 0;
  made int;
begin
  if c is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform set_config('app.rules', 'on', true);
  insert into automation_settings (company_id, served_at) values (c, clock_timestamp()) on conflict (company_id) do update set served_at = excluded.served_at;
  for e in select * from automation_events x where x.company_id = c and x.dealt_with_at is null order by x.happened_at, x.id limit least(greatest(p_max, 1), 500) for update skip locked loop
    n := n + 1;
    if e.happened_at < now() - interval '24 hours' then
      update automation_events set dealt_with_at = now(), outcome = 'too_late' where id = e.id;
      continue;
    end if;
    insert into automation_runs (company_id, rule_id, version, event_id, author_id)
    select c, r.id, r.version, e.id, r.author_id from automation_rules r
     where r.company_id = c and r.status = 'on' and r.trigger_type = e.type and r.trigger_days is not distinct from e.days
       and r.switched_on_at <= e.happened_at and (e.fits_on is null or e.fits_on >= (r.switched_on_at at time zone 'Africa/Nairobi')::date)
       -- Never a rule that is itself on the way here.
       and not r.id = any (e.path)
    on conflict (rule_id, event_id) do nothing;
    get diagnostics made = row_count;
    update automation_events set dealt_with_at = now(), outcome = case when made > 0 then 'sent' else 'nobody' end where id = e.id;
  end loop;
  perform set_config('app.rules', '', true);
  return n;
end $$;
revoke all on function rules_dispatch(int) from public;

/** Has this rule failed so often in a row that it should stop? */
create or replace function rules_keeps_failing(p_rule uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select count(*) = rule_limit('failures') and bool_and(x.status = 'failed')
    from (select r.status from automation_runs r where r.rule_id = p_rule and r.status in ('done', 'failed')
           order by r.finished_at desc, r.queued_at desc limit rule_limit('failures')) x
$$;

/**
 * Take one run that waits in the current company, for two minutes. What it answers is for the worker's own
 * use: the author's rights are asked by rules_begin(), before anything is done with it.
 */
create or replace function rules_claim() returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  c uuid := app_company_id();
  r automation_runs%rowtype;
  answer jsonb;
begin
  if c is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform rules_lock(c);
  perform set_config('app.rules', 'on', true);
  loop
    select * into r from automation_runs x where x.company_id = c and ((x.status = 'queued' and x.next_at <= now()) or (x.status = 'running' and x.lease_until <= now()))
     order by x.next_at, x.queued_at, x.id limit 1 for update skip locked;
    exit when r.id is null;
    if r.tries >= rule_limit('tries') then
      update automation_runs set status = 'failed', code = 'LOST', token = null, lease_until = null, finished_at = now() where id = r.id;
      if rules_keeps_failing(r.rule_id) then
        perform rules_stop(c, r.rule_id, 'KEEPS_FAILING', null);
      end if;
      continue;
    end if;
    update automation_runs set status = 'running', tries = tries + 1, token = gen_random_uuid(), lease_until = clock_timestamp() + interval '2 minutes', begun_in = null where id = r.id returning * into r;
    select jsonb_build_object('run', r.id, 'token', r.token, 'rule', r.rule_id, 'author', r.author_id, 'event', e.id, 'type', e.type, 'payload', e.payload,
                              'match', v.match, 'conditions', v.conditions, 'fields', t.fields, 'module', t.module, 'step', v.steps->0)
      into answer
      from automation_events e, automation_rule_versions v, automation_triggers t
     where e.id = r.event_id and v.rule_id = r.rule_id and v.version = r.version and t.type = e.type;
    exit;
  end loop;
  perform set_config('app.rules', '', true);
  return answer;
end $$;
revoke all on function rules_claim() from public;

/** The conditions were not met. Answers whether the run was still the caller's. */
create or replace function rules_skip(p_run uuid, p_token uuid) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  ok boolean;
begin
  perform set_config('app.rules', 'on', true);
  update automation_runs set status = 'skipped', code = 'CONDITION', token = null, lease_until = null, finished_at = now()
   where id = p_run and company_id = app_company_id() and status = 'running' and token = p_token;
  ok := found;
  perform set_config('app.rules', '', true);
  return ok;
end $$;
revoke all on function rules_skip(uuid, uuid) from public;

/** A run that could not be done, and was undone. Some reasons stop the rule at once; the rest are tried again after 1 and 5 minutes. */
create or replace function rules_failed(p_run uuid, p_token uuid, p_code text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  r automation_runs%rowtype;
  answer text := 'lost';
begin
  if app_company_id() is null or p_code is null or p_code not in ('NOT_ALLOWED', 'BROKEN_RULE', 'TOO_MANY', 'ERROR') then
    raise exception 'Axyon: not a way a run fails' using errcode = '22023';
  end if;
  perform rules_lock(app_company_id());
  perform set_config('app.rules', 'on', true);
  select * into r from automation_runs x where x.id = p_run and x.company_id = app_company_id() and x.status = 'running' and x.token = p_token for update;
  if r.id is not null then
    if p_code <> 'ERROR' then
      perform rules_stop(r.company_id, r.rule_id, p_code, r.id);
      answer := 'stopped';
    elsif r.tries < rule_limit('tries') then
      update automation_runs set status = 'queued', token = null, lease_until = null, begun_in = null, next_at = now() + case r.tries when 1 then interval '1 minute' else interval '5 minutes' end where id = r.id;
      answer := 'again';
    else
      update automation_runs set status = 'failed', code = 'ERROR', token = null, lease_until = null, finished_at = now() where id = r.id;
      answer := 'failed';
      if rules_keeps_failing(r.rule_id) then
        perform rules_stop(r.company_id, r.rule_id, 'KEEPS_FAILING', null);
        answer := 'stopped';
      end if;
    end if;
  end if;
  perform set_config('app.rules', '', true);
  return answer;
end $$;
revoke all on function rules_failed(uuid, uuid, text) from public;

grant execute on function rules_scan_companies(), rules_scan(date), rules_companies_due(), rules_dispatch(int), rules_claim(), rules_skip(uuid, uuid), rules_failed(uuid, uuid, text) to axyon_worker;

-- ------------------------------------------------------------------ for the rules role

/**
 * Is a rule's run under way in this very transaction, for this company and author? Only after rules_begin()
 * said "go" in it. Knowing a run's id, or even its token, opens nothing anywhere else.
 */
create or replace function app_rules_live() returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  yes boolean;
begin
  if not app_in_rules_role() then
    return false;
  end if;
  perform set_config('app.rules', 'on', true);
  yes := exists (select 1 from automation_runs r where r.id = app_run_id() and r.company_id = app_company_id() and r.author_id = app_user_id()
                    and r.status = 'running' and r.begun_in = pg_current_xact_id_if_assigned());
  perform set_config('app.rules', kept, true);
  return yes;
end $$;
revoke all on function app_rules_live() from public;

/** The run the caller is on, or a refusal: only its own, for its company and its author. For the functions here alone. */
create or replace function rules_own_run(p_run uuid) returns automation_runs
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  r automation_runs%rowtype;
begin
  if app_in_rules_role() and p_run = app_run_id() then
    select * into r from automation_runs x where x.id = p_run and x.company_id = app_company_id() and x.author_id = app_user_id() for update;
  end if;
  if r.id is null then
    raise exception 'Axyon: not a run of yours' using errcode = 'P0066', detail = 'LOST';
  end if;
  return r;
end $$;
revoke all on function rules_own_run(uuid) from public;

/**
 * Begin a run: everything is asked again here, holding the rules' lock, so nobody switches the rule off,
 * pauses, or takes its author out between this and the end. Answers "go", or that the run is over ("skip",
 * "stop"). On "go" the run is marked with this transaction, which may then last a few seconds and no more:
 * a caller that stops answering loses it.
 */
create or replace function rules_begin(p_run uuid, p_token uuid) returns text
language plpgsql volatile security definer set search_path = public, pg_temp set lock_timeout = '2s' as $$
declare
  c uuid := app_company_id();
  r automation_runs%rowtype;
  rule automation_rules%rowtype;
  t automation_triggers%rowtype;
  step jsonb;
  subject uuid;
  this_hour timestamptz := date_trunc('hour', now());
  this_day timestamptz := date_trunc('day', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi';
  why text;
  stops boolean := false;
begin
  -- What is asked under the lock must be what others have just done. A transaction with one old picture of the data would miss it.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Axyon: rules run in read committed transactions only' using errcode = '0A000';
  end if;
  if c is null then
    raise exception 'Axyon: no company is set' using errcode = '42501';
  end if;
  perform set_config('statement_timeout', '5s', true);
  perform set_config('idle_in_transaction_session_timeout', '5s', true);
  perform rules_lock(c);
  perform set_config('app.rules', 'on', true);
  r := rules_own_run(p_run);
  if r.status <> 'running' or r.token is distinct from p_token or r.lease_until <= clock_timestamp() or r.begun_in is not null then
    raise exception 'Axyon: this run is not yours to begin' using errcode = 'P0066', detail = 'LOST';
  end if;
  select * into rule from automation_rules x where x.id = r.rule_id;
  select v.steps->0, e.subject_id into step, subject from automation_rule_versions v, automation_events e where v.rule_id = r.rule_id and v.version = r.version and e.id = r.event_id;

  if exists (select 1 from automation_settings s where s.company_id = c and s.all_paused) then
    why := 'PAUSED';
  elsif rule.status <> 'on' or rule.version <> r.version or rule.author_id <> r.author_id then
    why := 'RULE_OFF';
  elsif not exists (select 1 from memberships m where m.company_id = c and m.user_id = r.author_id and m.status = 'active' and (m.expires_at is null or m.expires_at > now())) then
    why := 'AUTHOR_LEFT';
    stops := true;
  else
    select * into t from automation_triggers x where x.type = rule.trigger_type;
    if not member_can(c, r.author_id, 'automation', 'create') or not member_can(c, r.author_id, t.module, 'view') then
      why := 'NOT_ALLOWED';
      stops := true;
    elsif (select count(*) from memberships m where m.company_id = c and m.status = 'active' and (step->'members' ? m.user_id::text or step->'roles' ? m.role_id::text)) > rule_limit('people') then
      why := 'TOO_MANY';
      stops := true;
    elsif exists (select 1 from automation_runs x join automation_events e on e.id = x.event_id
                   where x.rule_id = r.rule_id and x.status = 'done' and x.finished_at > now() - interval '1 hour' and e.subject_id = subject) then
      why := 'LATELY';
    -- At a limit a rule is held until the hour, or the day, is over. Anyone can write to the help desk, so a
    -- busy hour must not end somebody's rule; three in a row does.
    elsif (select count(*) from automation_runs x where x.rule_id = r.rule_id and x.status = 'done' and x.finished_at >= this_hour) >= rule_limit('hour') then
      why := 'HOUR_LIMIT';
      if rule.hour_full_at is distinct from this_hour then
        update automation_rules set hour_full = case when rule.hour_full_at = this_hour - interval '1 hour' then rule.hour_full + 1 else 1 end, hour_full_at = this_hour where id = rule.id returning * into rule;
        stops := rule.hour_full >= rule_limit('windows');
      end if;
    elsif (select count(*) from automation_runs x where x.company_id = c and x.status = 'done' and x.finished_at >= this_day) >= rule_limit('day') then
      why := 'DAY_LIMIT';
      if rule.day_full_at is distinct from this_day then
        update automation_rules set day_full = case when rule.day_full_at = this_day - interval '1 day' then rule.day_full + 1 else 1 end, day_full_at = this_day where id = rule.id returning * into rule;
        stops := rule.day_full >= rule_limit('windows');
      end if;
    end if;
  end if;

  if why is null then
    update automation_runs set begun_in = pg_current_xact_id() where id = r.id;
    perform set_config('app.rules', '', true);
    return 'go';
  end if;
  if stops then
    perform rules_stop(c, r.rule_id, why, r.id);
  else
    update automation_runs set status = 'skipped', code = why, token = null, lease_until = null, finished_at = now() where id = r.id;
    if why in ('HOUR_LIMIT', 'DAY_LIMIT') and (rule.held_told_at is null or rule.held_told_at < now() - interval '24 hours') then
      update automation_rules set held_told_at = now() where id = rule.id;
      perform rules_tell(c, rule.id, 'rule_held');
    end if;
  end if;
  perform set_config('app.rules', '', true);
  return case when stops then 'stop' else 'skip' end;
end $$;
revoke all on function rules_begin(uuid, uuid) from public;

/** Is this person named in the step of the run under way, themselves or by their role? */
create or replace function rule_names(p_user uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (select 1 from automation_runs r join automation_rule_versions v on v.rule_id = r.rule_id and v.version = r.version
                   join memberships m on m.company_id = r.company_id and m.user_id = p_user and m.status = 'active'
                  where r.id = app_run_id() and r.company_id = app_company_id() and (v.steps->0->'members' ? p_user::text or v.steps->0->'roles' ? m.role_id::text))
$$;

/** How many notices from rules one person had in 24 hours. Asked during a run, about someone its step names. */
create or replace function rule_notices_lately(p_user uuid) returns int
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  kept text := coalesce(current_setting('app.rules', true), '');
  n int;
begin
  if not app_rules_live() then
    raise exception 'Axyon: no rule is running' using errcode = 'P0066', detail = 'LOST';
  end if;
  perform set_config('app.rules', 'on', true);
  if not rule_names(p_user) then
    raise exception 'Axyon: this rule is not about them' using errcode = 'P0066', detail = 'NOT_NAMED';
  end if;
  select count(*) into n from notices x where x.company_id = app_company_id() and x.user_id = p_user and is_run_notice(x.kind) and x.created_at > now() - interval '24 hours';
  perform set_config('app.rules', kept, true);
  return n;
end $$;
revoke all on function rule_notices_lately(uuid) from public;

/** End the run that is under way. It counts for itself who was told, and writes that down: one line, in the author's name. */
create or replace function rules_finish(p_run uuid, p_token uuid) returns int
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  r automation_runs%rowtype;
  n int;
begin
  if not app_rules_live() then
    raise exception 'Axyon: no rule is running' using errcode = 'P0066', detail = 'LOST';
  end if;
  perform set_config('app.rules', 'on', true);
  r := rules_own_run(p_run);
  if r.token is distinct from p_token then
    raise exception 'Axyon: this run is not yours to end' using errcode = 'P0066', detail = 'LOST';
  end if;
  select count(*) into n from notices x where x.company_id = r.company_id and is_run_notice(x.kind) and x.params->>'run' = r.id::text;
  update automation_runs set status = case when n > 0 then 'done' else 'skipped' end, code = case when n = 0 then 'NOBODY_TO_TELL' end, told = n, token = null, lease_until = null, finished_at = now() where id = r.id;
  if n > 0 then
    insert into audit_log (company_id, actor_id, action, target_type, target_id, detail)
    values (r.company_id, r.author_id, 'rule.ran', 'automation_rule', r.rule_id, jsonb_build_object('run', r.id, 'event', r.event_id, 'told', n));
  end if;
  -- Someone who has had the last one they get today is told so, once: silence would read as "nothing happened".
  insert into notices (company_id, user_id, kind)
  select r.company_id, x.user_id, 'rules_full' from notices x
   where x.company_id = r.company_id and is_run_notice(x.kind) and x.params->>'run' = r.id::text
     and (select count(*) from notices y where y.company_id = r.company_id and y.user_id = x.user_id and is_run_notice(y.kind) and y.created_at > now() - interval '24 hours') >= rule_limit('person')
     and not exists (select 1 from notices z where z.company_id = r.company_id and z.user_id = x.user_id and z.kind = 'rules_full' and z.created_at > now() - interval '24 hours');
  perform set_config('app.rules', '', true);
  return n;
end $$;
revoke all on function rules_finish(uuid, uuid) from public;

grant execute on function app_rules_live(), rules_begin(uuid, uuid), rules_finish(uuid, uuid), rule_notices_lately(uuid) to axyon_rules;

/**
 * A notice from a rule: of the run under way, about what it is about, in its trigger's own words, to someone
 * its step names who could open the record themselves. The runner leaves people out before it writes;
 * this is behind it, with a code of its own, so that a slip here never reads as "its author lost a right".
 */
create or replace function guard_rule_notice() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  t automation_triggers%rowtype;
  e record;
begin
  if journal_writer_is_admin() then
    return new;
  end if;
  if not app_in_rules_role() then
    raise exception 'Only a rule raises this notice (%)', app_user_id() using errcode = '42501';
  end if;
  if not app_rules_live() then
    raise exception 'Axyon: no rule is running' using errcode = 'P0066', detail = 'LOST';
  end if;
  select x.type, x.subject_type, x.subject_id, x.payload into e from automation_runs r join automation_events x on x.id = r.event_id where r.id = app_run_id();
  select * into t from automation_triggers x where x.type = e.type;
  if new.kind <> t.notice_kind or new.subject_type is distinct from e.subject_type or new.subject_id is distinct from e.subject_id
     or new.params is distinct from jsonb_strip_nulls(jsonb_build_object('run', app_run_id(), 'by', app_user_id(), 'number', e.payload->'number', 'days', e.payload->'days')) then
    raise exception 'Axyon: a rule tells what happened, and nothing else' using errcode = 'P0066', detail = 'NOT_ITS_OWN';
  end if;
  if not rule_names(new.user_id) then
    raise exception 'Axyon: this rule is not about them' using errcode = 'P0066', detail = 'NOT_NAMED';
  end if;
  if not member_can(new.company_id, new.user_id, t.module, 'view') then
    raise exception 'Axyon: they could not open the record' using errcode = 'P0066', detail = 'MAY_NOT_SEE';
  end if;
  if rule_notices_lately(new.user_id) >= rule_limit('person') then
    raise exception 'Axyon: they have had enough from rules today' using errcode = 'P0066', detail = 'PERSON_LIMIT';
  end if;
  return new;
end $$;
create trigger notices_rule before insert on notices for each row when (is_run_notice(new.kind)) execute function guard_rule_notice();

/**
 * And no other notice, whether or not anyone is set and whether or not a run is under way: 0031's guard lets
 * the system's own kinds through when no person is set. (The functions here, which tell an author that a rule
 * stopped, write as the schema's owner.)
 */
create or replace function guard_rules_role_notice() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if app_in_rules_role() and not journal_writer_is_admin() then
    raise exception 'Axyon: a rule tells what happened, and nothing else' using errcode = 'P0066', detail = 'NOT_ITS_OWN';
  end if;
  return new;
end $$;
create trigger notices_rules_role before insert on notices for each row when (not is_run_notice(new.kind)) execute function guard_rules_role_notice();

/**
 * What acted in the person's name (0065, re-created whole). New: in the rules role two lines are written, both
 * by the functions above as a run ends, about its own rule: that it ran, and that it stopped its rule. The
 * role itself holds no right to write one; were it given that, this refuses it still.
 */
create or replace function stamp_audit_via() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.via_kind := null;
  new.via_id := null;
  if app_in_rules_role() then
    if not journal_writer_is_admin() or new.action not in ('rule.ran', 'rule.stopped') or new.target_type <> 'automation_rule'
       or new.detail->>'run' is distinct from app_run_id()::text
       or not exists (select 1 from automation_runs r where r.id = app_run_id() and r.rule_id::text = new.target_id) then
      raise exception 'Axyon: a rule writes nothing in the log itself' using errcode = '42501';
    end if;
    new.via_kind := 'automation';
    new.via_id := app_run_id();
  elsif exists (select 1 from users u where u.id = app_user_id() and u.is_agent) then
    new.via_kind := 'agent';
    new.via_id := app_user_id();
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ who may make rules
--
-- Exactly the new grants SYSTEM_ROLES gives each standard role (services/permissions.ts;
-- test/upgrade-backfill.test.ts checks it), as 0050 does. Only inserts.
do $$
declare
  grants text[] := array[
    'Accountant:automation:view', 'Accountant:automation:create', 'Project manager:automation:view', 'Project manager:automation:create',
    'Owner:automation:view', 'Owner:automation:create', 'Owner:automation:edit', 'Owner:automation:approve', 'Owner:automation:export', 'Owner:automation:delete', 'Owner:automation:admin'
  ];
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select r.company_id, r.id, split_part(g.x, ':', 2), split_part(g.x, ':', 3)
    from roles r join unnest(grants) as g(x) on split_part(g.x, ':', 1) = r.name
   where r.is_system
     and not exists (select 1 from role_permissions p where p.role_id = r.id and p.module = split_part(g.x, ':', 2) and p.action = split_part(g.x, ':', 3));

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

commit;
