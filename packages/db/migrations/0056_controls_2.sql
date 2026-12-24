-- Two of Ian's decisions of 24 Dec 2026 (approval AP-025, items 3 and 6). docs/DECISIONS.md,
-- "Petty cash without 'Everything', and more accounts a journal can't touch alone".
--
-- 1. MORE ACCOUNTS A MANUAL JOURNAL CAN'T TOUCH ALONE (item 6; closes L4 of the review of pull
--    request 59). A journal against what payroll owes (PAYE, NSSF, the pension scheme, SHIF, the
--    housing levy, NITA, HELB, net pay: 2120 to 2150), stock (1200) or goods received not invoiced
--    (2005) now always needs a second person, whatever its size, like a journal against the bank.
--    The company's owner still posts alone. These are not added to journal_control_accounts():
--    that list also keeps every other kind of entry away from control accounts (journal_strays),
--    and stock and payroll post to these accounts every day. They are a list of their own, read
--    only by the manual journal's rule.
--    journal_rule_journal is re-created here, whole, with that one condition added. 0029a asks
--    later migrations not to re-create a rule; this is the part that owns the rule changing it.
--
-- 2. "EVERYTHING IN PETTY CASH" IS GONE (item 3). `pettycash:admin` did one thing, setting the
--    voucher limit alone, and since 0029a the limit is co-signed. It also stood for every other
--    petty cash action, so a role that holds it gets those four as plain grants (insert only) and
--    then loses `admin`: nobody can do less or more than before. The standard Owner role is left
--    as it is: it holds every action of every area, and "holds everything" is read from that.
--    Nobody else can be given it again.
--
-- No temporary tables.

begin;

-- ------------------------------------------------------------------ 1. the journal rule

create or replace function journal_second_person_accounts() returns text[]
language sql immutable as $$
  select array['1200', '2005', '2120', '2125', '2127', '2130', '2135', '2140', '2145', '2150']
$$;

create or replace function journal_rule_journal(e journal_entries) returns void
language plpgsql stable set search_path = public, pg_temp as $$
declare
  cert wht_certificates;
  req journal_requests;
  me uuid := app_user_id();
begin
  if me is null then
    raise exception 'A journal is posted by a person' using errcode = '42501';
  end if;
  select * into cert from wht_certificates where company_id = e.company_id and journal_entry_id = e.id;
  if cert.receipt_id is not null then
    if not app_can('payments', 'create') then
      raise exception 'Your role does not allow recording withholding certificates' using errcode = '42501';
    end if;
    if cert.recorded_by is distinct from me or e.prepared_by is distinct from me or e.approved_by is not null
       or journal_total(e.id) <> cert.amount_minor
       or journal_side(e.id, array['1140']) <> cert.amount_minor or journal_side(e.id, array['1145']) <> -cert.amount_minor
       or not exists (select 1 from receipts r where r.id = cert.receipt_id and r.company_id = e.company_id
                         and r.reversed_at is null and r.withheld_income_tax_minor = cert.amount_minor) then
      raise exception 'Axyon: a certificate entry records the certificate, by the person recording it, for its amount' using errcode = '23514';
    end if;
    return;
  end if;
  select * into req from journal_requests where company_id = e.company_id and entry_id = e.id;
  if req.id is not null then
    if not app_can('journals', 'approve') then
      raise exception 'Your role does not allow approving journals' using errcode = '42501';
    end if;
    if req.status <> 'approved' or req.decided_by is distinct from me or req.decided_at is distinct from now() or req.prepared_by = me
       or e.prepared_by is distinct from req.prepared_by or e.approved_by is distinct from me
       or e.entry_date <> req.entry_date or journal_total(e.id) <> req.total_minor
       or (select count(*) from journal_lines l where l.entry_id = e.id) <> jsonb_array_length(req.lines)
       or exists (
            (select l.account_code, l.debit_minor, l.credit_minor, count(*) from journal_lines l where l.entry_id = e.id group by 1, 2, 3)
            except
            (select x->>'account', coalesce((x->>'debit')::bigint, 0), coalesce((x->>'credit')::bigint, 0), count(*)
               from jsonb_array_elements(req.lines) x group by 1, 2, 3)) then
      raise exception 'Axyon: an approved journal is posted as it was asked for, by a second person' using errcode = '23514';
    end if;
    return;
  end if;
  if not app_can('journals', 'create') then
    raise exception 'Your role does not allow posting journals' using errcode = '42501';
  end if;
  if e.prepared_by is distinct from me or e.approved_by is not null then
    raise exception 'Axyon: a journal posted straight away is in the name of the person posting it' using errcode = '23514';
  end if;
  if not app_is_company_owner() and (
       journal_total(e.id) >= app_journal_limit()
       -- A control account: the standard ones, and any bank or mobile money account the company added
       -- later (Ian, 17 Dec 2026, AP-014: the limit is fine "if it doesn't touch bank").
       or journal_strays(e.id, array[]::text[])
       -- Payroll liabilities, stock and goods received not invoiced (Ian, 24 Dec 2026, AP-025 item 6).
       or exists (select 1 from journal_lines l where l.entry_id = e.id and l.account_code = any (journal_second_person_accounts()))) then
    raise exception 'A journal at or above the limit, or touching a control account, waits for a second person' using errcode = '42501';
  end if;
end $$;


-- ------------------------------------------------------------------ 2. petty cash's `admin`

do $$
begin
  alter table roles no force row level security;
  alter table role_permissions no force row level security;

  insert into role_permissions (company_id, role_id, module, action)
  select p.company_id, p.role_id, 'pettycash', a.action
    from role_permissions p
    join roles r on r.id = p.role_id and r.company_id = p.company_id
   cross join (values ('view'), ('create'), ('edit'), ('approve')) a(action)
   where p.module = 'pettycash' and p.action = 'admin' and p.scope = 'all' and not (r.is_system and r.name = 'Owner')
     and not exists (select 1 from role_permissions x where x.role_id = p.role_id and x.module = 'pettycash' and x.action = a.action and x.scope = 'all');

  delete from role_permissions p
   using roles r
   where r.id = p.role_id and r.company_id = p.company_id and p.module = 'pettycash' and p.action = 'admin'
     and not (r.is_system and r.name = 'Owner');

  alter table roles force row level security;
  alter table role_permissions force row level security;
end $$;

create or replace function guard_petty_cash_admin_grant() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.module = 'pettycash' and new.action = 'admin'
     and not exists (select 1 from roles r where r.id = new.role_id and r.company_id = new.company_id and r.is_system and r.name = 'Owner') then
    raise exception '"Everything in petty cash" is no longer a grant: give the petty cash actions themselves' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger role_permissions_no_petty_cash_admin before insert or update on role_permissions
  for each row execute function guard_petty_cash_admin_grant();

commit;
