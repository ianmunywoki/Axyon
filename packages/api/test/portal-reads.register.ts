/**
 * WHAT A CLIENT CAN READ: every table there is, and what the client portal's functions may do with it
 * (migration portal_identity; docs/DECISIONS.md, 25 Dec 2026, "The client portal"). The database is closed by default:
 * a table or column nobody granted can't be read. This file is the other half: somebody has decided, and
 * written down why. portal-reads-register.test.ts compares it with the catalogue, both ways.
 *
 * To add a table: decide whether a client may ever read it. Nearly always not: give it a line with the
 * reason that fits, or one of its own. If they may, say it column by column:
 *   sent    an answer to a client may hold it
 *   asked   read to decide something, never in an answer
 *   never   not granted
 * and give the policies that apply to the reader. That change needs an independent security review.
 */
export type Mark = 'sent' | 'asked' | 'never';
export interface Open {
  columns: Record<string, Mark>;
  /** Columns the portal's functions may write. */
  insert?: string[];
  update?: string[];
  /** Each policy that applies to the reader: `portal_scope restrictive ALL`. */
  policies: string[];
}
export type Line = string | Open;

const COST = 'What things cost the company, its margin and its stock.';
const BOOKS = 'The company’s books, its money, and how a payment was matched.';
const PEOPLE = 'The company’s own people, their pay and their time.';
const STAFF = 'Who works here, how they sign in, what they may do, and Axyon’s own running.';
const RECORD = 'Sales work, and the record of who did what. A client link’s token must never show.';
const DESK = 'The help desk, staff notes among it. PT-3 decides, table by table.';
const KEEPING = 'How files are kept and put away, and what was taken out.';
const ASSETS = 'What the company owns.';
const KRA = 'How the company is set up with KRA.';
const PT2 = 'Named columns of a client’s own rows in PT-2 (steps 7 and 8). Until then, nothing.';

/** An open table, its columns by mark. */
const open = (marks: Record<Mark, string>, policies: string[], writes: { insert?: string; update?: string } = {}): Open => ({
  columns: Object.fromEntries((Object.entries(marks) as [Mark, string][]).flatMap(([mark, names]) => names.split(' ').filter(Boolean).map((c) => [c, mark]))),
  policies, ...(writes.insert ? { insert: writes.insert.split(' ') } : {}), ...(writes.update ? { update: writes.update.split(' ') } : {}),
});
const PORTALS_OWN = ['portal_read permissive ALL', 'portal_scope restrictive ALL'];
const COMPANYS = ['company_isolation permissive ALL', 'portal_scope restrictive ALL'];

export const READS: Record<string, Line> = {
  bill_payments: COST, bills: COST, capitalised_bill_lines: COST, catalogue_items: COST, goods_receipts: COST, purchase_orders: COST, stock_counts: COST,
  stock_locations: COST, stock_movements: COST, stock_settings: COST, stock_values: COST, suppliers: COST,
  account_reviews: BOOKS, accounts: BOOKS, approval_limit_changes: BOOKS, approval_limits: BOOKS, arrival_allocations: BOOKS, arrival_decisions: BOOKS,
  arrival_evidence: BOOKS, arrival_refs: BOOKS, arrivals: BOOKS, company_currencies: BOOKS, document_number_floors: BOOKS, expense_claim_counters: BOOKS,
  expense_claims: BOOKS, expense_receipts: BOOKS, fx_rates: BOOKS, import_batches: BOOKS, journal_entries: BOOKS, journal_lines: BOOKS, journal_requests: BOOKS,
  money_accounts: BOOKS, month_end_steps: BOOKS, payment_attempts: BOOKS, payment_disputes: BOOKS, payment_events: BOOKS, payment_settings: BOOKS,
  payout_decisions: BOOKS, paystack_figures: BOOKS, period_locks: BOOKS, petty_cash_boxes: BOOKS, petty_cash_counts: BOOKS, petty_cash_movements: BOOKS,
  petty_cash_policy: BOOKS, petty_cash_topups: BOOKS, petty_cash_vouchers: BOOKS, provider_settlements: BOOKS, recurring_invoice_drafts: BOOKS,
  recurring_invoices: BOOKS, settlement_charges: BOOKS, settlement_syncs: BOOKS, statement_import_rows: BOOKS, statement_imports: BOOKS, statement_line_seen: BOOKS,
  statement_lines: BOOKS, statement_profiles: BOOKS, time_bills: BOOKS, wht_certificates: BOOKS,
  custody_leaver_overrides: PEOPLE, employee_names: PEOPLE, employee_pay: PEOPLE, employees: PEOPLE, kenya_holidays: PEOPLE, leave_requests: PEOPLE,
  pay_run_items: PEOPLE, pay_run_lines: PEOPLE, pay_runs: PEOPLE, payroll_payments: PEOPLE, payroll_settings: PEOPLE, time_entries: PEOPLE,
  invitations: STAFF, masked_fields: STAFF, memberships: STAFF, notice_kinds: STAFF, notices: STAFF, private_deployment: STAFF, recovery_codes: STAFF,
  role_permissions: STAFF, roles: STAFF, sessions: STAFF, subscriptions: STAFF, user_audit_log: STAFF, user_credentials: STAFF, users: STAFF, worker_jobs: STAFF,
  worker_runs: STAFF, workspaces: STAFF,
  activity_events: RECORD, audit_log: RECORD, crm_activities: RECORD, crm_deals: RECORD, crm_leads: RECORD, crm_stages: RECORD, document_links: RECORD,
  mail_settings: RECORD, message_kinds: RECORD, outbound_messages: RECORD,
  canned_replies: DESK, desk_counters: DESK, desk_settings: DESK, desk_targets: DESK, service_reports: DESK, support_plans: DESK, task_comments: DESK,
  ticket_askers: DESK, ticket_events: DESK, ticket_messages: DESK, ticket_ratings: DESK, ticket_removed_words: DESK, tickets: DESK,
  file_erasures: KEEPING, file_folders: KEEPING, file_past_ends: KEEPING, file_space_policy: KEEPING, retention_rules: KEEPING,
  asset_categories: ASSETS, asset_custody: ASSETS, asset_depreciation: ASSETS, asset_disposals: ASSETS, depreciation_runs: ASSETS, equipment_items: ASSETS,
  fixed_assets: ASSETS, vehicle_fuel: ASSETS, vehicle_trips: ASSETS, vehicles: ASSETS,
  etims_code_fetches: KRA, etims_codes: KRA, etims_devices: KRA, etims_item_classes: KRA, etims_item_seq: KRA, etims_registered_items: KRA, etims_settings: KRA,
  asset_additions: ASSETS, invoice_trips: COST,

  // ---- The portal's own (PT-1). Rows: the person's, found by the hash of a live token.
  // Switches of a company whose portal is on: read for the front page, before anyone is known.
  portal_settings: open({ sent: '', asked: 'company_id is_on money projects documents help', never: 'links_need_sign_in updated_by updated_at' }, PORTALS_OWN),
  // One's own name and address. Never who let them in.
  portal_users: open({ sent: 'email name', asked: 'id company_id status', never: 'is_shared invited_by created_at last_sign_in_at disabled_by disabled_at' }, PORTALS_OWN, { update: 'last_sign_in_at status' }),
  // One's own access. That somebody else at the client has some is never read, nor who gave it.
  portal_access: open({
    sent: 'id sees_money sees_projects sees_documents', asked: 'company_id portal_user_id client_id contact_id granted_at first_used_at last_used_at revoked_at',
    never: 'sees_requests can_accept can_sign can_pay granted_by revoked_by revoked_why',
  }, PORTALS_OWN, { update: 'first_used_at last_used_at' }),
  // The session one is in. The network address is written and never read.
  portal_sessions: open({
    sent: 'id created_at last_seen_at user_agent proven_by', asked: 'company_id portal_user_id access_id client_id token_hash browser_id proved_at expires_at revoked_at', never: 'step_up_at revoked_why ip',
  }, ['portal_made restrictive INSERT', ...PORTALS_OWN], {
    insert: 'company_id token_hash portal_user_id access_id client_id browser_id proven_by proved_at expires_at ip user_agent', update: 'last_seen_at revoked_at revoked_why',
  }),
  // The link being opened, by its token, or by the browser's mark and the code's together.
  portal_sign_in_tokens: open({
    sent: '', asked: 'id company_id kind token_hash portal_user_id access_id browser_hash code_mac tries expires_at used_at called_off_at', never: 'made_by ask_id created_at',
  }, ['portal_read permissive ALL', 'portal_scope restrictive ALL', 'portal_try permissive UPDATE'], { update: 'tries used_at' }),
  portal_codes: open({ sent: '', asked: 'id company_id session_id purpose expires_at used_at', never: 'code_mac tries asked_at' }, PORTALS_OWN, { insert: 'company_id session_id purpose code_mac', update: 'tries used_at' }),
  // Counted by keyed marks. The address somebody typed is written and never read.
  portal_asks: open({ sent: '', asked: 'company_id address_mac network_mac known created_at', never: 'id address browser_hash claimed_until handled_at outcome' }, PORTALS_OWN,
    { insert: 'company_id address address_mac network_mac browser_hash known' }),
  portal_browsers: open({ sent: '', asked: 'id company_id portal_user_id browser_hash address_mac last_used_at', never: 'first_used_at' }, PORTALS_OWN,
    { insert: 'company_id portal_user_id browser_hash address_mac', update: 'last_used_at' }),

  // ---- The company's front, and the names of one's own clients (PT-1).
  companies: open({
    sent: 'legal_name trading_name phone email', asked: 'id',
    never: 'workspace_id subscription_id kra_pin base_currency reporting_framework tax_regime etims_enabled created_at vat_registered address website owner_user_id brand_manager_id payment_instructions',
  }, COMPANYS),
  company_branding: open({
    sent: 'primary_color secondary_color ink_color neutral_color action_source warmth document_footer logo logo_type logo_updated_at', asked: 'company_id',
    never: 'updated_at updated_by document_style pattern pattern_strength pattern_tone pattern_dot_size pattern_spacing background background_type background_updated_at',
  }, COMPANYS),
  clients: open({
    sent: 'name', asked: 'id company_id archived_at',
    never: 'code joined_year seq country kra_pin tax_id email phone address contact_name payment_terms_days default_division withholds_income_tax withholds_vat notes created_by created_at updated_at import_batch_id',
  }, COMPANYS),
  client_contacts: open({ sent: '', asked: 'id company_id client_id email archived_at', never: 'name phone job_title is_primary gets created_by created_at updated_at email_set_by email_set_at' }, COMPANYS),

  // ---- A client's own records (PT-2).
  attachment_blobs: PT2, attachments: PT2, client_credit_uses: PT2, client_credits: PT2, credit_notes: PT2, document_events: PT2, etims_submissions: PT2,
  file_opens: PT2, invoices: PT2, kb_article_reads: PT2, kb_article_versions: PT2, kb_articles: PT2, letterhead_images: PT2, letterheads: PT2, projects: PT2,
  quotes: PT2, receipts: PT2, tasks: PT2,
};

/**
 * Functions everybody may call, the client's role included, because PostgreSQL gives that right when a
 * function is made. Each runs with the CALLER'S rights, so it reads nothing for a role with no grant: the
 * test holds that none runs with its owner's. (Functions for a trigger are left out: nobody can call one.)
 * A new one is added here once somebody has read it. One that must be closed says `revoke … from public`.
 */
export const EVERYBODYS: readonly string[] = [
  'activity_event_allowed(text)', 'app_asset_threshold()', 'app_bank_charge_limit()', 'app_can(text, text)', 'app_company_id()', 'app_day_is_open(uuid, date)',
  'app_is_brand_keeper(uuid)', 'app_is_company_owner()', 'app_is_member()', 'app_is_own_employee(uuid)', 'app_journal_limit()', 'app_other_limit_cosigners()',
  'app_other_order_approvers()', 'app_other_payout_approvers()', 'app_petty_cash_limit()', 'app_role_within_reach(uuid)', 'app_stock_limit()', 'app_stock_on()',
  'app_user_can(text, text)', 'app_user_id()', 'approval_limit_reserved_keys()', 'approving_invoice_now(uuid, uuid)', 'approving_now(uuid, uuid)',
  'arrival_is_evidenced(uuid, uuid)', 'arrival_is_open_money(arrivals)', 'arrival_paid_out(uuid, uuid)', 'arrival_posting_rule_charge(journal_entries)',
  'arrival_posting_rule_client_credit(journal_entries)', 'arrival_posting_rule_other(journal_entries)', 'arrival_posting_rule_transfer(journal_entries)',
  'arrival_posting_rule_unidentified(journal_entries)', 'arrival_shares_ref(uuid, uuid, uuid)', 'arrive_held_payment(uuid, date)', 'ask_being_done(uuid, uuid)',
  'ask_needs_second(arrival_decisions)', 'assert_arrival_allocated(uuid)', 'assert_asked(journal_entries, arrival_allocations, text)',
  'assert_hand_payout(provider_settlements)', 'assert_statement_import(statement_imports)', 'assert_two_sided(journal_entries, arrival_allocations)',
  'attachment_kept(text, date, boolean)', 'attachment_parent_addable(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, boolean)',
  'attachment_parent_editable(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, boolean)',
  'attachment_parent_visible(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, boolean)', 'attachment_sent(attachments)', 'can_read_payouts()',
  'code_held_elsewhere(uuid, text, text, uuid)', 'contact_email(text)', 'contact_fallback_name(text)', 'contact_text(text)', 'credit_is_live(uuid)',
  'desk_due(tickets, timestamp with time zone, integer)', 'desk_hours(uuid)', 'desk_hours_ok(integer[], integer[])', 'desk_mail_for(text, text, uuid)',
  'desk_mail_line(text)', 'desk_paused_time(uuid, integer[], integer[])', 'desk_promise(uuid, uuid, text)', 'desk_seal(jsonb)',
  'desk_work_add(timestamp with time zone, integer, integer[], integer[])', 'desk_work_add(timestamp with time zone, interval, integer[], integer[])',
  'desk_work_between(timestamp with time zone, timestamp with time zone, integer[], integer[])',
  'desk_work_time(timestamp with time zone, timestamp with time zone, integer[], integer[])', 'folder_holds(attachments)', 'fx_beyond(numeric, numeric, integer)',
  'fx_may_correct_rate()', 'fx_other_journal_approvers(text, date, uuid)', 'fx_rate_compared(text, date)', 'fx_rate_for(text, date)', 'fx_rate_set_by(text, date, uuid)',
  'fx_to_kes(bigint, numeric)', 'goods_detail_agrees(jsonb, text)', 'has_hidden_characters(text)', 'held_payment_facts(payment_attempts)', 'held_without_arrival(payment_attempts)',
  'invoice_settled_minor(uuid)', 'is_schema_admin()', 'journal_control_accounts()', 'journal_entry_is_for(uuid, uuid, text, uuid)',
  'journal_fx_rule_journal(journal_entries)', 'journal_fx_rule_reversal(journal_entries)', 'journal_period_key(uuid)',
  'journal_reversal_rule_credit_applied(journal_entries, journal_entries)', 'journal_reversal_rule_depreciation(journal_entries, journal_entries)',
  'journal_reversal_rule_journal(journal_entries, journal_entries)', 'journal_reversal_rule_opening(journal_entries, journal_entries)',
  'journal_reversal_rule_other_receipt(journal_entries, journal_entries)', 'journal_reversal_rule_petty_cash(journal_entries, journal_entries)',
  'journal_reversal_rule_receipt(journal_entries, journal_entries)', 'journal_rule_asset(journal_entries)', 'journal_rule_bill(journal_entries)',
  'journal_rule_bill_payment(journal_entries)', 'journal_rule_credit_applied(journal_entries)', 'journal_rule_credit_note(journal_entries)',
  'journal_rule_depreciation(journal_entries)', 'journal_rule_expense_claim(journal_entries)', 'journal_rule_invoice(journal_entries)',
  'journal_rule_journal(journal_entries)', 'journal_rule_opening(journal_entries)', 'journal_rule_other_receipt(journal_entries)',
  'journal_rule_payroll(journal_entries)', 'journal_rule_petty_cash(journal_entries)', 'journal_rule_receipt(journal_entries)', 'journal_rule_reversal(journal_entries)',
  'journal_rule_settlement(journal_entries)', 'journal_rule_stock(journal_entries)', 'journal_rule_transfer(journal_entries)', 'journal_second_person_accounts()',
  'journal_second_person_touched(uuid, text[])', 'journal_side(uuid, text[])', 'journal_strays(uuid, text[])', 'journal_total(uuid)', 'journal_uuid(text)',
  'journal_writer_is_admin()', 'lock_company_files(uuid)', 'mail_address_ok(text)', 'mail_header_ok(text, integer)', 'mail_host_ok(text)', 'mail_person(text)',
  'member_can(uuid, uuid, text, text)', 'money_account_stays(uuid)', 'money_in_account(text, text)', 'notice_params_ok(jsonb)', 'open_ask(uuid, uuid)',
  'payouts_today()', 'paystack_told(uuid, uuid)', 'public_lines(jsonb)', 'retention_end(date, integer)', 'retention_years(uuid, text)',
  'settlement_entry_fits(provider_settlements, uuid)', 'standing_decision(arrivals)', 'statement_fingerprint(date, date, bigint, bigint, text, text, text)',
  'statement_import_held(uuid)', 'undoing_now(uuid, uuid)',
];
