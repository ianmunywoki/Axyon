/**
 * THE REGISTER: everything a role of the database can write, each command it holds (with its columns, for
 * UPDATE), what covers that command, and the grants the cover names ("oneself": it looks at who is signed
 * in; "owner": the company's owner; "member": any active member). Then whether rows are held to their
 * policies, and the mark of the guards, their functions and the policies (table-guards-kit.ts).
 *
 * To add a table or change a guard: run table-guards.test.ts and it prints the lines as the database has
 * them. Read each against the route it belongs to (access-matrix.test.ts has what each route asks), then
 * put it here. Where only the mark differs, read what changed in the guard. A new table the sample
 * company leaves empty also needs a row in ROWS.
 */
export const REGISTER: Record<string, string> = {
  'axyon_app invoice_trips':
    'INSERT invoice_trips_guard [invoices:create, invoices:edit, oneself] + invoice_trips_add [invoices:create, oneself] · UPDATE (released_at released_by credit_note_id) invoice_trips_guard [invoices:create, invoices:edit, oneself] + invoice_trips_free [invoices:edit] · ROWS HELD #489ef36c',
  'axyon_app asset_additions':
    'INSERT asset_additions_guard [assets:approve, assets:create, oneself, owner] + asset_additions_add [assets:create, oneself] · UPDATE (status decided_by decided_at decision_note asset_id journal_entry_id) asset_additions_guard [assets:approve, assets:create, oneself, owner] + asset_additions_decide [assets:approve, oneself] · ROWS HELD #963b5f60',
  'axyon_app account_reviews':
    'INSERT account_reviews_guard [oneself, reports:edit] · UPDATE account_reviews_guard [oneself, reports:edit] · DELETE account_reviews_guard [oneself, reports:edit] · ROWS HELD #9fd6db4a',
  'axyon_app accounts':
    'INSERT accounts_guard [owner] · UPDATE (name) accounts_guard [owner] + accounts_owner_renames [owner] · ROWS HELD #c893623f',
  'axyon_app activity_events':
    'INSERT activity_events_guard [assets:approve, assets:create, assets:edit, invoices:create, oneself, payments:approve, payments:create, payments:edit] · ROWS HELD #196813ef',
  'axyon_app agent_settings':
    'UPDATE (all_stopped) agent_settings_changed [oneself] + agent_settings_guard [agents:admin, oneself, owner] · ROWS HELD #47e0b8fe',
  'axyon_app agents':
    'UPDATE (name status rows_per_day) agents_changed [oneself] + agents_guard [agents:admin, oneself, owner] + company_isolation [agents:view] · ROWS HELD #05fcb819',
  'axyon_app api_tokens':
    'INSERT api_tokens_changed [oneself] + api_tokens_guard [agents:admin, oneself, owner] + company_isolation [agents:view] · UPDATE (revoked_at) api_tokens_changed [oneself] + api_tokens_guard [agents:admin, oneself, owner] + company_isolation [agents:view] · ROWS HELD #b7711fe3',
  'axyon_app approval_limit_changes':
    'INSERT approval_limit_changes_guard [controls:approve, controls:edit, oneself, owner] · UPDATE approval_limit_changes_guard [controls:approve, controls:edit, oneself, owner] · ROWS HELD #7b37be79',
  'axyon_app approval_limits':
    'INSERT approval_limits_guard [oneself] · UPDATE approval_limits_guard [oneself] · ROWS HELD #9fe9760e',
  'axyon_app arrival_allocations':
    'INSERT arrival_allocations_guard [oneself, payments:approve, payments:create, payments:edit] + arrival_allocations_posted [oneself] · UPDATE (reversed_by_entry reversed_at) arrival_allocations_guard [oneself, payments:approve, payments:create, payments:edit] · ROWS HELD #a0b79612',
  'axyon_app arrival_decisions':
    'INSERT arrival_decisions_guard [oneself, owner, payments:approve, payments:create, payments:edit] · ROWS HELD #9a2c28a1',
  'axyon_app arrival_evidence':
    'INSERT arrival_evidence_guard [oneself, payments:create] · ROWS HELD #92b8dd0a',
  'axyon_app arrival_refs':
    'INSERT arrival_refs_guard [oneself, payments:create, payments:edit] · UPDATE (released_at released_by) arrival_refs_guard [oneself, payments:create, payments:edit] · ROWS HELD #6042ae5e',
  'axyon_app arrivals':
    'INSERT arrivals_decided [oneself] + arrivals_guard [banking:edit, oneself, owner, payments:approve, payments:create, payments:edit] · UPDATE (amount_minor state client_id confirmed_by confirmed_at approved_by set_aside_reason duplicate_of reversed_by reversed_at updated_at clash_arrival_id confirm_key confirm_digest set_aside_by set_aside_at) arrivals_by [oneself, payments:approve, payments:create, payments:edit] + arrivals_decided [oneself] + arrivals_guard [banking:edit, oneself, owner, payments:approve, payments:create, payments:edit] + arrivals_moved_by_decision [oneself] · ROWS HELD #41dac379',
  'axyon_app asset_categories':
    'INSERT asset_categories_add [assets:edit, oneself] · UPDATE (name method life_months rate_bp asset_account accum_account expense_account tax_class archived_at updated_at) asset_categories_change [assets:edit] · ROWS HELD #66f0ddbc',
  'axyon_app asset_custody':
    'INSERT asset_custody_guard [oneself] + asset_custody_add [assets:edit] · UPDATE (returned_on returned_by condition_in return_note) asset_custody_guard [oneself] + asset_custody_change [assets:approve, assets:edit] · ROWS HELD #f87fcc80',
  'axyon_app asset_depreciation':
    'INSERT asset_depreciation_add [assets:approve, assets:edit] · UPDATE (undone_at) asset_depreciation_change [assets:edit] · ROWS HELD #f7880055',
  'axyon_app asset_disposals':
    'INSERT asset_disposals_guard [assets:approve, assets:edit, oneself, owner] + asset_disposals_add [assets:edit] · UPDATE (status decided_by decided_at decision_note book_value_minor catch_up_minor gain_minor vat_minor journal_entry_id) asset_disposals_guard [assets:approve, assets:edit, oneself, owner] + asset_disposals_change [assets:approve, assets:edit] · ROWS HELD #2ef4faec',
  'axyon_app attachment_blobs':
    'INSERT attachment_blob_add [oneself] · ROWS HELD #482f1e4c',
  'axyon_app attachments':
    'INSERT attachments_shelve [bills:edit, clients:edit, crm:edit, desk:edit, documents:edit, invoices:edit, oneself, projects:create, projects:edit] + attachment_add [bills:create, bills:view, clients:edit, clients:view, crm:create, crm:view, desk:create, documents:create, documents:view, invoices:create, invoices:view, oneself, projects:edit, projects:view] · UPDATE (comment_id activity_id draft deleted_at deleted_by folder_id retention_kind retention_until legal_hold) attachments_guard [bills:edit, clients:edit, crm:edit, desk:edit, documents:admin, documents:edit, invoices:edit, oneself, projects:create, projects:edit] + attachment_change [bills:edit, clients:edit, crm:edit, desk:edit, documents:admin, documents:edit, invoices:edit, oneself, projects:create, projects:edit] · ROWS HELD #190ebc2d',
  'axyon_app audit_log':
    'INSERT audit_log_via [oneself] + audit_log_who [member, oneself, owner] · ROWS HELD #e3c34672',
  'axyon_app bill_payments':
    'INSERT bill_payments_duties [oneself, owner] + bill_payments_with_entry [bills:approve, oneself] · ROWS HELD #61a375b1',
  'axyon_app bills':
    'INSERT bills_match_guard [oneself, owner, purchasing:approve, purchasing:view] + bills_recorded_by [bills:create, oneself] + bills_with_entry [bills:approve, oneself] · UPDATE (status match_status match_decided_by match_decided_at match_note match_sole_signer) bills_match_guard [oneself, owner, purchasing:approve, purchasing:view] + bills_with_entry [bills:approve, oneself] · ROWS HELD #b68dd9b1',
  'axyon_app canned_replies':
    'INSERT canned_replies_guard [desk:create, desk:edit, oneself] + company_isolation [desk:create, desk:edit, oneself] · UPDATE (title body shared archived_at) canned_replies_guard [desk:create, desk:edit, oneself] + company_isolation [desk:create, desk:edit, oneself] · ROWS HELD #96279eb0',
  'axyon_app capitalised_bill_lines':
    'INSERT capitalised_bill_lines_add [assets:create, oneself] · ROWS HELD #7b2e39dd',
  'axyon_app catalogue_items':
    'INSERT catalogue_items_added [inventory:edit, invoices:edit, oneself] + catalogue_items_stock_guard [inventory:edit, invoices:edit] · UPDATE (name description unit unit_price_minor vat revenue_account division active updated_at etims_item_class etims_item_type etims_pkg_unit etims_qty_unit etims_tax_type etims_origin etims_item_code kind sku inventory_account cost_account purchase_price_minor reorder_level reorder_qty track_batches track_expiry track_serials) catalogue_items_stock_guard [inventory:edit, invoices:edit] · ROWS HELD #613630fd',
  'axyon_app client_contacts':
    'INSERT client_contacts_1_guard [clients:create, clients:edit, oneself] · UPDATE (name email phone job_title is_primary gets archived_at updated_at) client_contacts_1_guard [clients:create, clients:edit, oneself] · ROWS HELD #a4aacadd',
  'axyon_app client_credit_uses':
    'INSERT client_credit_uses_guard [oneself, payments:create] · ROWS HELD #e30e2fd1',
  'axyon_app client_credits':
    'INSERT client_credits_guard [oneself, payments:create] + client_credits_recorded [oneself, payments:create] · ROWS HELD #e6898400',
  'axyon_app clients':
    'INSERT clients_guard [clients:create, clients:edit, oneself] + clients_mirror_contact [clients:edit, oneself] · UPDATE (name country kra_pin tax_id email phone address contact_name payment_terms_days default_division withholds_income_tax withholds_vat notes archived_at updated_at) clients_guard [clients:create, clients:edit, oneself] · ROWS HELD #2fb3a70f',
  'axyon_app companies':
    'UPDATE (legal_name kra_pin trading_name vat_registered address phone email website brand_manager_id payment_instructions) companies_brand_manager [oneself, owner] + companies_details [oneself, settings:edit] · ROWS HELD #6026db87',
  'axyon_app company_branding':
    'INSERT company_branding_keeper [brand keeper] · UPDATE company_branding_keeper [brand keeper] · ROWS HELD #d27a8435',
  'axyon_app company_currencies':
    'INSERT company_currencies_guard [oneself, owner] · UPDATE (payment_instructions default_money_account_id disabled_at) company_currencies_guard [oneself, owner] · ROWS HELD #a443b79a',
  'axyon_app credit_notes':
    'INSERT credit_notes_guard [invoices:edit, oneself] · UPDATE (etims_number etims_number_at etims_number_by) credit_notes_etims_number_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #d6dbc8a5',
  'axyon_app crm_activities':
    'INSERT crm_activities_guard [crm:create, crm:edit, oneself] · UPDATE (done_at) crm_activities_guard [crm:create, crm:edit, oneself] · ROWS HELD #2bae2d3d',
  'axyon_app crm_deals':
    'INSERT crm_deals_guard [crm:create, crm:edit, oneself] · UPDATE (title client_id value_minor expected_close owner_id division stage_id lost_reason closed_at quote_id notes updated_at stage_since) crm_deals_guard [crm:create, crm:edit, oneself] · ROWS HELD #e99fe029',
  'axyon_app crm_leads':
    'INSERT crm_leads_guard [crm:create, crm:edit, oneself] · UPDATE (person_name company_name email phone phone_key source owner_id status disqualified_reason division notes client_id converted_at updated_at) crm_leads_guard [crm:create, crm:edit, oneself] · ROWS HELD #fb25621c',
  'axyon_app crm_stages':
    'INSERT crm_stages_guard [crm:admin, crm:view, oneself] · UPDATE (name position probability archived_at) crm_stages_guard [crm:admin, crm:view, oneself] · ROWS HELD #a7dea758',
  'axyon_app custody_leaver_overrides':
    'INSERT custody_leaver_overrides_add [oneself, owner] · ROWS HELD #b18afc1d',
  'axyon_app depreciation_runs':
    'INSERT depreciation_runs_guard [assets:edit, oneself] + depreciation_runs_add [assets:edit] · UPDATE (status undone_by undone_at undo_reason undo_entry_id) depreciation_runs_guard [assets:edit, oneself] + depreciation_runs_change [assets:edit] · ROWS HELD #e6e397d5',
  'axyon_app desk_counters':
    'INSERT company_isolation [desk:create, desk:view] · UPDATE (last) company_isolation [desk:create, desk:view] · ROWS HELD #39a278db',
  'axyon_app desk_settings':
    'INSERT desk_settings_guard [desk:admin, oneself] · UPDATE (opens closes auto_close_days rating_on) desk_settings_guard [desk:admin, oneself] · ROWS HELD #154e4eef',
  'axyon_app desk_targets':
    'INSERT desk_targets_guard [desk:admin, oneself] · UPDATE (first_response_minutes resolution_minutes) desk_targets_guard [desk:admin, oneself] · DELETE desk_targets_guard [desk:admin, oneself] · ROWS HELD #8cc28f81',
  'axyon_app document_events':
    'INSERT document_events_guard [invoices:create, invoices:edit, oneself, payments:approve, payments:create, payments:edit] · ROWS HELD #9e95e8a3',
  'axyon_app document_links':
    'INSERT document_links_guard [invoices:create, invoices:edit, oneself] · UPDATE (revoked_at) document_links_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #910365d1',
  'axyon_app document_number_floors':
    'INSERT document_number_floors_guard [invoices:create, invoices:edit, oneself, owner, settings:edit] · UPDATE (last_used updated_by updated_at) document_number_floors_guard [invoices:create, invoices:edit, oneself, owner, settings:edit] · ROWS HELD #2750b352',
  'axyon_app employee_pay':
    'INSERT employee_pay_not_own [owner] + employee_pay_add [payroll:create] · UPDATE (basic_salary_minor allowances deductions personal_relief updated_by updated_at resident employment_type disability_cert_number disability_cert_expires post_retirement_medical_minor mortgage_interest_minor relief_note) employee_pay_not_own [owner] + employee_pay_change [payroll:create] · ROWS HELD #e30e28d6',
  'axyon_app employees':
    'INSERT employees_link_guard [owner, payroll:view] + employees_add [hr:create] · UPDATE (full_name id_type id_number date_of_birth phone email next_of_kin_name next_of_kin_phone next_of_kin_relation job_title division start_date contract_type end_date kra_pin nssf_number shif_number pay_method bank_name bank_branch bank_account mpesa_phone status left_on left_reason user_id updated_at) employees_change [hr:edit] · ROWS HELD #efc928d9',
  'axyon_app equipment_items':
    'INSERT equipment_items_guard [oneself] + equipment_items_add [assets:create] · UPDATE (name serial_number cost_minor acquired_on location condition notes status updated_at) equipment_items_guard [oneself] + equipment_items_change [assets:edit] · ROWS HELD #ed4d2162',
  'axyon_app etims_code_fetches':
    'INSERT etims_code_fetches_writer [invoices:edit, owner] · UPDATE etims_code_fetches_writer [invoices:edit, owner] · DELETE etims_code_fetches_writer [invoices:edit, owner] · ROWS HELD #a53462d2',
  'axyon_app etims_codes':
    'INSERT etims_codes_writer [invoices:edit, owner] · UPDATE etims_codes_writer [invoices:edit, owner] · DELETE etims_codes_writer [invoices:edit, owner] · ROWS HELD #d91adb8b',
  'axyon_app etims_devices':
    'INSERT etims_devices_owner [owner] · UPDATE etims_devices_owner [owner] · ROWS HELD #a39786f4',
  'axyon_app etims_item_classes':
    'INSERT etims_item_classes_writer [invoices:edit, owner] · UPDATE etims_item_classes_writer [invoices:edit, owner] · DELETE etims_item_classes_writer [invoices:edit, owner] · ROWS HELD #01446acc',
  'axyon_app etims_item_seq':
    'INSERT etims_item_seq_guard [inventory:edit, invoices:edit, member, oneself] · UPDATE etims_item_seq_guard [inventory:edit, invoices:edit, member, oneself] · ROWS HELD #c07096e2',
  'axyon_app etims_registered_items':
    'INSERT etims_registered_items_guard [invoices:create, invoices:edit, oneself] · UPDATE etims_registered_items_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #e4f8cba3',
  'axyon_app etims_settings':
    'INSERT etims_settings_owner [owner] · UPDATE etims_settings_owner [owner] · ROWS HELD #d03a3a1a',
  'axyon_app etims_submissions':
    'INSERT etims_submissions_guard [invoices:create, invoices:edit, oneself] · UPDATE (attempts worker_tries next_attempt_at claimed_until last_error_code last_error last_attempt_at) etims_submissions_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #a5f668c3',
  'axyon_app expense_claim_counters':
    'INSERT expense_claim_counters_guard [inventory:edit, invoices:edit, member, oneself] · UPDATE (last) expense_claim_counters_guard [inventory:edit, invoices:edit, member, oneself] · ROWS HELD #430839ff',
  'axyon_app expense_claims':
    'INSERT expense_claims_guard [claims:approve, oneself, owner] + claims_submit [oneself] · UPDATE (status decided_by decided_at reject_reason paid_by paid_at payment_date channel box_id reference journal_entry_id) expense_claims_guard [claims:approve, oneself, owner] + claims_decide [claims:approve] · ROWS HELD #5be8fe3c',
  'axyon_app expense_receipts':
    'INSERT receipts_upload [oneself] · UPDATE (attached) receipts_attach [oneself] · ROWS HELD #4ed5e1c0',
  'axyon_app file_folders':
    'INSERT file_folders_guard [oneself] + folder_add [bills:create, bills:view, clients:edit, clients:view, crm:create, crm:view, desk:create, documents:create, documents:edit, documents:view, invoices:create, invoices:view, oneself, projects:edit, projects:view] · UPDATE (name archived_at) file_folders_guard [oneself] + folder_change [bills:edit, clients:edit, crm:edit, desk:edit, documents:edit, invoices:edit, oneself, projects:create, projects:edit] · ROWS HELD #6a1d58c1',
  'axyon_app file_opens':
    'INSERT file_open_add [oneself] · UPDATE (opens) file_open_count [oneself] · ROWS HELD #08f6e0f3',
  'axyon_app file_space_policy':
    'INSERT company_isolation [oneself, owner] · UPDATE company_isolation [oneself, owner] · ROWS HELD #69eb59b2',
  'axyon_app fixed_assets':
    'INSERT fixed_assets_guard [oneself, owner] + fixed_assets_add [assets:create] + fixed_assets_add_approved [assets:approve] · UPDATE (tag name serial_number residual_minor location condition warranty_end insurance_end notes status disposed_on accumulated_minor depreciated_through updated_at) fixed_assets_guard [oneself, owner] + fixed_assets_change [assets:approve, assets:edit] · ROWS HELD #cd317250',
  'axyon_app fx_rates':
    'INSERT fx_rates_guard [invoices:create, journals:approve, oneself, owner, payments:create] · ROWS HELD #c7dcb932',
  'axyon_app goods_receipts':
    'INSERT goods_receipts_guard [inventory:create, oneself] · ROWS HELD #fa607df6',
  'axyon_app import_batches':
    'INSERT import_batches_by [clients:create, invoices:create, invoices:edit, journals:create, oneself, owner, settings:edit] · UPDATE (reversed_at reversed_by reversal_entry_id reversal_reason) import_batches_by [clients:create, invoices:create, invoices:edit, journals:create, oneself, owner, settings:edit] · ROWS HELD #38d9588d',
  'axyon_app invitations':
    'INSERT invitations_guard [oneself, owner, users:create, users:delete, users:edit] · UPDATE (revoked_at) invitations_guard [oneself, owner, users:create, users:delete, users:edit] · ROWS HELD #b11d1699',
  'axyon_app invoices':
    'INSERT invoices_guard [invoices:create, invoices:edit, oneself, owner, payments:approve, payments:create, payments:edit, settings:edit] · UPDATE (status credited_minor etims_number etims_number_at etims_number_by fx_rate fx_rate_source fx_rate_date fx_rate_by) invoices_guard [invoices:create, invoices:edit, oneself, owner, payments:approve, payments:create, payments:edit, settings:edit] · ROWS HELD #5398145e',
  'axyon_app journal_entries':
    'INSERT journal_entries_source_guard [assets:approve, assets:create, assets:edit, banking:approve, bills:approve, bills:create, claims:approve, inventory:approve, inventory:create, invoices:create, invoices:edit, journals:approve, journals:create, oneself, owner, payments:approve, payments:create, payments:edit, payroll:approve, pettycash:approve, pettycash:create, pettycash:edit, settings:edit] · ROWS HELD #27da2179',
  'axyon_app journal_lines':
    'INSERT journal_lines_source_guard [assets:approve, assets:create, assets:edit, banking:approve, bills:approve, bills:create, claims:approve, inventory:approve, inventory:create, invoices:create, invoices:edit, journals:approve, journals:create, oneself, owner, payments:approve, payments:create, payments:edit, payroll:approve, pettycash:approve, pettycash:create, pettycash:edit, settings:edit] + journal_lines_source_guard_fx [oneself, owner] · ROWS HELD #8f54c23d',
  'axyon_app journal_requests':
    'INSERT journal_requests_guard [journals:approve, journals:create, oneself] + journal_requests_rate [oneself, owner] · UPDATE (status decided_by decided_at decision_note entry_id) journal_requests_guard [journals:approve, journals:create, oneself] + journal_requests_rate [oneself, owner] · ROWS HELD #aba5667e',
  'axyon_app kb_article_versions':
    'INSERT kb_article_versions_guard [desk:edit, oneself] + company_isolation [desk:approve, desk:edit] · ROWS HELD #170b9371',
  'axyon_app kb_articles':
    'INSERT kb_articles_guard [desk:approve, desk:edit, oneself] + company_isolation [desk:approve, desk:edit, desk:view] · UPDATE (audience status current_version_id) kb_articles_guard [desk:approve, desk:edit, oneself] + kb_articles_published [oneself] + company_isolation [desk:approve, desk:edit, desk:view] · ROWS HELD #d6410837',
  'axyon_app leave_requests':
    'INSERT leave_add [hr:create, oneself] · UPDATE (status decided_by decided_at decision_note) leave_requests_not_own [owner] + leave_change [hr:approve] · ROWS HELD #7651025c',
  'axyon_app letterhead_images':
    'INSERT letterhead_images_keeper [brand keeper] · ROWS HELD #aa49dc7f',
  'axyon_app letterheads':
    'INSERT letterheads_keeper [brand keeper] · UPDATE (active) letterheads_keeper [brand keeper] · ROWS HELD #7f22a2bd',
  'axyon_app mail_settings':
    'INSERT mail_settings_guard [oneself, owner] + owner_only [owner] · UPDATE (mode host port username password_sealed from_name from_address reply_to) mail_settings_guard [oneself, owner] + owner_only [owner] · ROWS HELD #3eba40b7',
  'axyon_app memberships':
    'UPDATE (role_id status) memberships_ground [oneself, owner] + memberships_guard [oneself, owner, users:delete, users:edit] · ROWS HELD #6605795f',
  'axyon_app money_accounts':
    'INSERT money_accounts_foreign [owner] + money_accounts_owner [oneself, owner] · UPDATE (name last_four hint_words opening_date archived_at updated_by updated_at) money_accounts_foreign [owner] + money_accounts_owner [oneself, owner] · ROWS HELD #dc172a95',
  'axyon_app month_end_steps':
    'INSERT month_end_steps_guard [oneself, reports:edit] · UPDATE (state figures note done_by done_at) month_end_steps_guard [oneself, reports:edit] · DELETE month_end_steps_guard [oneself, reports:edit] · ROWS HELD #ee04016b',
  'axyon_app notices':
    'INSERT notices_guard [oneself] + notices_request [desk:edit, oneself] + notices_rule [oneself] · UPDATE (read_at) notices_guard [oneself] + own_notices_read [oneself] · ROWS HELD #170f4976',
  'axyon_app outbound_messages':
    'INSERT outbound_messages_guard [oneself, owner] + outbound_messages_rating [oneself] + outbound_messages_ticket [oneself] + company_isolation [oneself, owner] · UPDATE (status) outbound_messages_guard [oneself, owner] + outbound_messages_ticket [oneself] + company_isolation [oneself, owner] · ROWS HELD #44911f51',
  'axyon_app pay_run_items':
    'INSERT pay_run_items_not_own [owner] + pay_run_items_add [payroll:create] · DELETE pay_run_items_not_own [owner] + pay_run_items_remove [payroll:create] · ROWS HELD #1f1314d9',
  'axyon_app pay_run_lines':
    'INSERT pay_run_lines_add [payroll:create] · UPDATE (released) pay_run_lines_change [payroll:approve] · DELETE pay_run_lines_remove [payroll:create] · ROWS HELD #27661db2',
  'axyon_app pay_runs':
    'INSERT pay_runs_add [oneself, payroll:create] · UPDATE (pay_date rule_pack status approved_by approved_at self_approved journal_entry_id totals) pay_runs_guard [oneself, owner] + pay_runs_change [payroll:approve, payroll:create] · ROWS HELD #11a070d4',
  'axyon_app payment_attempts':
    'INSERT payment_attempts_figures [oneself, payments:create] + payment_attempts_guard [banking:edit, oneself, payments:create] + payment_attempts_moves [oneself, payments:create] · UPDATE (status checkout_id provider_reference detail receipt_id queries last_query_at updated_at) payment_attempts_figures [oneself, payments:create] + payment_attempts_guard [banking:edit, oneself, payments:create] + payment_attempts_moves [oneself, payments:create] · ROWS HELD #c413a9fa',
  'axyon_app payment_disputes':
    'INSERT payment_disputes_guard [oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · UPDATE (reference arrival_id amount_minor currency status resolution due_at resolved_at checked_at) payment_disputes_guard [oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #f07d8871',
  'axyon_app payment_events':
    'INSERT payment_events_guard [oneself] · UPDATE (processed_at outcome) payment_events_guard [oneself] · ROWS HELD #986339a0',
  'axyon_app payment_settings':
    'INSERT payment_settings_owner [oneself, owner] · UPDATE payment_settings_owner [oneself, owner] · DELETE payment_settings_owner [oneself, owner] · ROWS HELD #2c846cbc',
  'axyon_app payout_decisions':
    'INSERT payout_decisions_guard [banking:approve, oneself, owner] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #b27f4a91',
  'axyon_app payroll_payments':
    'INSERT payroll_payments_add [payroll:approve] · ROWS HELD #3ed888dc',
  'axyon_app payroll_settings':
    'INSERT payroll_settings_add [oneself, owner] · UPDATE payroll_settings_change [oneself, owner] · ROWS HELD #95ee398b',
  'axyon_app paystack_figures':
    'INSERT paystack_figures_guard [oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #eb548995',
  'axyon_app period_locks':
    'INSERT period_locks_guard [oneself, owner, reports:approve] · UPDATE period_locks_guard [oneself, owner, reports:approve] · ROWS HELD #2c235395',
  'axyon_app petty_cash_boxes':
    'INSERT petty_cash_boxes_guard [oneself, pettycash:create, pettycash:edit] · UPDATE (name custodian_id float_minor archived_at updated_at) petty_cash_boxes_guard [oneself, pettycash:create, pettycash:edit] · ROWS HELD #8c2d9611',
  'axyon_app petty_cash_counts':
    'INSERT petty_cash_counts_guard [oneself, owner, pettycash:approve, pettycash:create] · UPDATE (status approved_by approved_at journal_entry_id) petty_cash_counts_guard [oneself, owner, pettycash:approve, pettycash:create] · ROWS HELD #aedd4a37',
  'axyon_app petty_cash_movements':
    'INSERT petty_cash_movements_guard [claims:approve, oneself, pettycash:approve, pettycash:create, pettycash:edit] · ROWS HELD #c9dc2bed',
  'axyon_app petty_cash_topups':
    'INSERT petty_cash_topups_guard [oneself, pettycash:create] · ROWS HELD #c6241234',
  'axyon_app petty_cash_vouchers':
    'INSERT petty_cash_vouchers_guard [oneself, owner, pettycash:approve, pettycash:create, pettycash:edit] · UPDATE (status journal_entry_id approved_by approved_at rejected_by reject_reason voided_by voided_at void_reason void_entry_id) petty_cash_vouchers_guard [oneself, owner, pettycash:approve, pettycash:create, pettycash:edit] · ROWS HELD #0bd986bc',
  'axyon_app projects':
    'INSERT project_create [projects:create] · UPDATE (name client_id division owner_id start_date end_date status budget_minor billing_type rate_minor person_rates description updated_at) project_edit [projects:edit] · ROWS HELD #05d172eb',
  'axyon_app provider_settlements':
    'INSERT provider_settlements_guard [banking:approve, oneself, owner, payouts:create] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · UPDATE (provider_status state held_reason settled_on entry_date gross_minor fees_minor deductions_minor net_minor payout_account_id journal_entry_id same_as compared_with differs decided_by decided_at decision_note sole_signer checked_at) provider_settlements_guard [banking:approve, oneself, owner, payouts:create] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #7163a6e2',
  'axyon_app purchase_orders':
    'INSERT purchase_orders_guard [bills:create, inventory:create, oneself, owner, purchasing:approve, purchasing:create] · UPDATE (supplier_id location_id status order_date expected_on lines net_minor vat_minor gross_minor notes updated_at approved_by approved_at sent_at cancelled_by cancelled_at cancel_reason) purchase_orders_by [bills:create, inventory:create, oneself, purchasing:approve, purchasing:create] + purchase_orders_guard [bills:create, inventory:create, oneself, owner, purchasing:approve, purchasing:create] · ROWS HELD #8935efc3',
  'axyon_app quotes':
    'INSERT quotes_guard [invoices:create, invoices:edit, oneself] · UPDATE (status responded_at responded_name responded_via invoice_id) quotes_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #a226aa14',
  'axyon_app receipts':
    'INSERT receipts_recorded_by [oneself, payments:approve, payments:create] · UPDATE (reversed_at reversed_by reversal_reason reversal_entry_id) receipts_reversal [oneself, payments:edit] · ROWS HELD #3303bdee',
  'axyon_app recurring_invoice_drafts':
    'INSERT recurring_invoice_drafts_guard [invoices:create, invoices:edit, oneself] · UPDATE (status invoice_id decided_by decided_at) recurring_invoice_drafts_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #9e1ec68d',
  'axyon_app recurring_invoices':
    'INSERT recurring_invoices_guard [invoices:create, invoices:edit, oneself] · UPDATE (next_date made_count status updated_at ended_by ended_at) recurring_invoices_guard [invoices:create, invoices:edit, oneself] · ROWS HELD #b5ad5de3',
  'axyon_app retention_rules':
    'INSERT retention_rules_guard [documents:admin, oneself] · UPDATE (keep_years updated_by updated_at) retention_rules_guard [documents:admin, oneself] · ROWS HELD #c3f75b44',
  'axyon_app role_permissions':
    'INSERT role_permissions_owner_only [owner] · UPDATE role_permissions_owner_only [owner] · DELETE role_permissions_owner_only [owner] · ROWS HELD #286229ef',
  'axyon_app roles':
    'INSERT roles_owner_only [owner] · UPDATE roles_owner_only [owner] · DELETE roles_owner_only [owner] · ROWS HELD #f6b4f30f',
  'axyon_app service_reports':
    'INSERT service_reports_guard [desk:approve, desk:view, oneself] + company_isolation [desk:approve, desk:view] · ROWS HELD #2ec45c1f',
  'axyon_app settlement_charges':
    'INSERT settlement_charges_guard [banking:approve, oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #bb874456',
  'axyon_app settlement_syncs':
    'INSERT settlement_syncs_guard [oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · UPDATE (asked_at answered_at) settlement_syncs_guard [oneself] + company_isolation [banking:approve, banking:view, oneself, payments:create, payments:edit, payments:view, payouts:create] · ROWS HELD #e651174b',
  'axyon_app statement_import_rows':
    'INSERT statement_import_rows_guard [oneself] · ROWS HELD #e507aec2',
  'axyon_app statement_imports':
    'INSERT statement_imports_guard [banking:create, banking:edit, oneself, statements:view] · UPDATE (status withdrawn_by withdrawn_at withdrawn_reason) statement_imports_guard [banking:create, banking:edit, oneself, statements:view] · ROWS HELD #df0d63dd',
  'axyon_app statement_line_seen':
    'INSERT statement_line_seen_added [oneself] · ROWS HELD #5fb2aedc',
  'axyon_app statement_lines':
    'INSERT statement_lines_added [oneself] · UPDATE (state) statement_lines_by [banking:edit, oneself] · ROWS HELD #2a9d8923',
  'axyon_app statement_profiles':
    'INSERT statement_profiles_guard [banking:edit, oneself, statements:view] · ROWS HELD #f379508d',
  'axyon_app stock_counts':
    'INSERT stock_counts_guard [inventory:approve, inventory:create, oneself, owner] · UPDATE (status counted_on reason lines value_minor net_value_minor submitted_at decided_by decided_at decision_note journal_entry_id) stock_counts_guard [inventory:approve, inventory:create, oneself, owner] · ROWS HELD #ff8b4f8d',
  'axyon_app stock_locations':
    'INSERT stock_locations_guard [inventory:edit, oneself, settings:edit] · UPDATE (name kind active) stock_locations_guard [inventory:edit, oneself, settings:edit] · ROWS HELD #174b22f1',
  'axyon_app stock_movements':
    'INSERT stock_movements_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, oneself, owner] · ROWS HELD #cd7f4dd3',
  'axyon_app stock_settings':
    'INSERT stock_settings_guard [owner] + company_isolation [oneself, settings:edit] · UPDATE (enabled valuation allow_negative updated_by updated_at invoice_serials invoice_location) stock_settings_guard [owner] + company_isolation [oneself, settings:edit] · ROWS HELD #3c7814a5',
  'axyon_app stock_values':
    'INSERT stock_values_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, owner] · UPDATE (quantity value_minor layers last_receipt updated_at) stock_values_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, owner] · ROWS HELD #bbbd64cd',
  'axyon_app suppliers':
    'INSERT suppliers_guard [bills:create, bills:edit, oneself] · UPDATE (name country kra_pin tax_id email phone contact_name resident wht_category default_account payment_terms_days notes archived_at updated_at) suppliers_guard [bills:create, bills:edit, oneself] · ROWS HELD #4e21aca6',
  'axyon_app support_plans':
    'INSERT support_plans_guard [desk:admin, oneself] + company_isolation [desk:create, desk:edit, desk:view] · UPDATE (name recurring_invoice_id project_id hours_included starts_on ends_on status) support_plans_guard [desk:admin, oneself] + company_isolation [desk:create, desk:edit, desk:view] · ROWS HELD #6662b10c',
  'axyon_app task_comments':
    'INSERT comment_create [oneself] · ROWS HELD #32313dd1',
  'axyon_app tasks':
    'INSERT task_create [oneself, projects:create] · UPDATE (project_id title description assignee_id due_date priority status checklist completed_at updated_at) tasks_guard [oneself, projects:create, projects:edit] + task_update [oneself, projects:create, projects:edit] · ROWS HELD #a30135b3',
  'axyon_app ticket_events':
    'INSERT ticket_events_guard [oneself] · ROWS HELD #e69503b3',
  'axyon_app ticket_messages':
    'INSERT ticket_messages_guard [desk:create, desk:edit, oneself] + ticket_messages_limit [oneself] · UPDATE (removed_at removed_by) ticket_messages_guard [desk:create, desk:edit, oneself] + ticket_messages_removed [oneself] · ROWS HELD #1701ab13',
  'axyon_app ticket_removed_words':
    'INSERT NOTHING · ROWS HELD #98dabcb2',
  'axyon_app tickets':
    'INSERT tickets_1_guard [clients:view, desk:create, desk:edit, oneself] + tickets_2_keep [oneself] + tickets_events [oneself] + tickets_events_targets [oneself] + company_isolation [desk:view, oneself] · UPDATE (client_id contact_id subject priority status assignee_id group_name category merged_into project_id) tickets_1_guard [clients:view, desk:create, desk:edit, oneself] + tickets_1_project [desk:edit, projects:view] + tickets_2_keep [oneself] + tickets_events [oneself] + tickets_events_project [oneself] + tickets_events_targets [oneself] + company_isolation [desk:view, oneself] · ROWS HELD #ac6897ec',
  'axyon_app time_bills':
    'INSERT time_bill_access [invoices:create] · UPDATE (status invoice_id) time_bill_access [invoices:create] · DELETE time_bill_access [invoices:create] · ROWS HELD #4e56a4bd',
  'axyon_app time_entries':
    'INSERT time_entries_request_add [desk:create, desk:view, oneself, projects:edit] + time_create [oneself, projects:edit] + time_on_request [oneself, projects:edit] · UPDATE (project_id task_id entry_date hours note billable time_bill_id invoice_id updated_at) time_entries_guard [invoices:create, oneself, projects:edit] + time_entries_request_keep [desk:create, desk:view, oneself, projects:edit] + time_update [invoices:create, oneself, projects:edit] · DELETE time_entries_guard [invoices:create, oneself, projects:edit] + time_delete [oneself, projects:edit] · ROWS HELD #87b39c3a',
  'axyon_app vehicle_fuel':
    'INSERT vehicle_fuel_add [assets:create, oneself] · ROWS HELD #e66b769e',
  'axyon_app vehicle_trips':
    'INSERT vehicle_trips_add [assets:create, oneself] · ROWS HELD #9564235f',
  'axyon_app vehicles':
    'INSERT vehicles_add [assets:edit, oneself] · UPDATE (registration logbook_number make_model inspection_due service_due_on service_due_km odometer_km rate_per_km_minor updated_by updated_at) vehicles_change [assets:create, assets:edit, oneself] · ROWS HELD #49e7a445',
  'axyon_app wht_certificates':
    'INSERT wht_certificates_guard [oneself, payments:create] · ROWS HELD #64207f86',
  'axyon_auth recovery_codes':
    'INSERT NOTHING · UPDATE (used_at) NOTHING · DELETE NOTHING · ROWS HELD #94fa3939',
  'axyon_auth sessions':
    'INSERT NOTHING · UPDATE (last_seen_at revoked_at) NOTHING · ROWS HELD #2185b649',
  'axyon_auth user_audit_log':
    'INSERT NOTHING · ROWS HELD #7a636eb0',
  'axyon_auth user_credentials':
    'INSERT NOTHING · UPDATE NOTHING · ROWS HELD #494c0838',
  'axyon_provisioner accounts':
    'INSERT accounts_guard [owner] · ROWS HELD #4990bc11',
  'axyon_provisioner audit_log':
    'INSERT audit_log_who [member, oneself, owner] · ROWS HELD #e3c34672',
  'axyon_provisioner companies':
    'INSERT NOTHING · ROWS HELD #395b8e62',
  'axyon_provisioner invitations':
    'UPDATE (accepted_at accepted_user_id) invitations_guard [oneself, owner, users:create, users:delete, users:edit] · ROWS HELD #099ca953',
  'axyon_provisioner memberships':
    'INSERT memberships_guard [oneself, owner, users:delete, users:edit] · UPDATE (role_id status) memberships_guard [oneself, owner, users:delete, users:edit] · ROWS HELD #ba1eb764',
  'axyon_provisioner money_accounts':
    'INSERT money_accounts_founding [a new company] + money_accounts_owner [oneself, owner] + money_accounts_rules [a new company] · ROWS HELD #d8e93957',
  'axyon_provisioner private_deployment':
    'INSERT NOTHING · ROWS OPEN #25035b3e',
  'axyon_provisioner role_permissions':
    'INSERT role_permissions_owner_only [owner] · ROWS HELD #3f12667a',
  'axyon_provisioner roles':
    'INSERT roles_owner_only [owner] · ROWS HELD #cf3e6d0e',
  'axyon_provisioner subscriptions':
    'INSERT NOTHING · ROWS HELD #abd402b9',
  'axyon_provisioner user_credentials':
    'INSERT NOTHING · ROWS HELD #764dc373',
  'axyon_provisioner users':
    'INSERT NOTHING · ROWS HELD #4c721cdb',
  'axyon_provisioner workspaces':
    'INSERT NOTHING · ROWS HELD #eb60af42',
  'axyon_app automation_rule_versions':
    'INSERT automation_versions_guard [automation:create, automation:edit, oneself] · ROWS HELD #7b78b75b',
  'axyon_app automation_rules':
    'INSERT automation_rules_guard [automation:admin, automation:create, automation:edit, oneself] · UPDATE (author_id version status) automation_rules_guard [automation:admin, automation:create, automation:edit, oneself] + rules_changed [automation:admin, automation:edit, automation:view, oneself] · ROWS HELD #faa1aaa1',
  'axyon_app automation_settings':
    'INSERT automation_settings_guard [automation:admin, oneself] · UPDATE (all_paused) automation_settings_guard [automation:admin, oneself] · ROWS HELD #8970cda2',
  'axyon_rules audit_log':
    'INSERT audit_log_via [oneself] + audit_log_who [member, oneself, owner] · ROWS HELD #e3c34672',
  'axyon_rules notices':
    'INSERT notices_guard [oneself] + notices_request [desk:edit, oneself] + notices_rule [oneself] · ROWS HELD #9f513f29',
};

/**
 * What no guard asks the person about, why, and who accepted that. Nothing goes in here because it is
 * inconvenient: a table a person's action writes belongs behind a guard.
 */
const REVIEW = 'The security review of pull request 81 (24 Dec 2026), one by one';
const LOGIN = 'What stands between it and everyone’s sign-in is a login of its own (L9, before go-live). ';
const SIGN_IN = 'Sign-in itself, before anyone is known. This role alone holds it, and the app’s role can’t. ';
const SIGN_UP = 'Written when a company signs up or someone joins, before anyone is known. ';
export const NO_PERSON: Record<string, { why: string; accepted: string }> = {
  'axyon_app ticket_removed_words': { why: 'Written by a trigger alone, when a message is removed (0044): ticket_removed_words_guard refuses any statement of a person’s own.', accepted: REVIEW },
  'axyon_auth recovery_codes': { why: SIGN_IN + 'A code is spent once (recovery_codes_spend_only).', accepted: REVIEW },
  'axyon_auth sessions': { why: SIGN_IN + LOGIN + 'A session is made here for anyone but an AI agent (0072); after that only its end and its last use change (0058).', accepted: REVIEW },
  'axyon_auth user_audit_log': { why: SIGN_IN + 'What happened to a person’s own account; never changed.', accepted: REVIEW },
  'axyon_auth user_credentials': { why: SIGN_IN + LOGIN + 'It can replace anyone’s password and second step, and give an AI agent none (0072).', accepted: REVIEW },
  'axyon_provisioner companies': { why: SIGN_UP + 'A private deployment takes no second one (0010).', accepted: REVIEW },
  'axyon_provisioner private_deployment': { why: SIGN_UP + 'One row, for the one company, never changed (0010).', accepted: REVIEW },
  'axyon_provisioner subscriptions': { why: SIGN_UP + 'Insert only.', accepted: REVIEW },
  'axyon_provisioner user_credentials': { why: SIGN_UP + 'Insert only, one row a person: an existing password can’t be replaced.', accepted: REVIEW },
  'axyon_provisioner users': { why: SIGN_UP + 'Insert only, and one account an address, whatever dot ends its domain (users_one_address, 0057).', accepted: REVIEW },
  'axyon_provisioner workspaces': { why: SIGN_UP + 'Insert only.', accepted: REVIEW },
};

/**
 * Tables every member writes in the ordinary course, their own row or one of the company's counters.
 * `own` names whose row it is: the probes use somebody else's, and write in somebody else's name.
 * `insert`: adding one's own is for any member. `columns`: what any member may change.
 */
export const MEMBERS: Record<string, { own?: string; insert?: boolean; columns?: string[]; why: string }> = {
  expense_claim_counters: { columns: ['last'], why: 'The number of one’s own claim: any member hands claims in, and it only moves up by one.' },
  file_opens: { own: 'user_id', insert: true, columns: ['opens'], why: 'That one opened a file (0050): any member’s own, for a file they can see; the day and the count are the database’s.' },
  expense_receipts: { own: 'uploaded_by', insert: true, why: 'A photo of a receipt for one’s own claim (0015): any member adds their own.' },
};

/**
 * How a probe of this table is made, where the plain one would not reach the guard. `pick`: which row;
 * `with`: what it changes in it first; `says`: the guard's own words where it looks at the row before the
 * grant. (The grant behind those is proven by hand: money-in, hr-payroll and assets tests.)
 */
export const PROBE: Record<string, { pick?: string; with?: Record<string, unknown>; ask?: Record<string, string>; says?: RegExp }> = {
  pay_run_items: { pick: `run_id in (select id from pay_runs where status = 'draft')`, says: /this pay run is no longer a draft/ },
  pay_run_lines: { pick: `run_id in (select id from pay_runs where status = 'draft')`, says: /this pay run is no longer a draft/ },
  attachments: { with: { version_of: null, version_no: 1 } },
  client_credits: { says: /a credit names its client and the payment it came from/ },
  // Rows and lines of a statement go in only while their import is being made, by the person making it.
  statement_import_rows: { says: /only while their import is being made/ },
  statement_lines: { with: { position: 4_999, row_no: 4_999, occurrence: 99 }, says: /only while their import is being made/ },
  statement_line_seen: { with: { position: 4_999, row_no: 4_999 }, ask: { line_id: `select l.id as v from statement_lines l join statement_line_seen s on s.money_account_id = l.money_account_id where not exists (select 1 from statement_line_seen x where x.line_id = l.id) limit 1` }, says: /only while their import is being made/ },
  receipts: { pick: 'reversed_at is null', says: /a payment is reversed once, and a reversal stays/ },
  // Every credit has a payment behind it, looked at first. The grant behind that: inbox-guards.test.ts, F-a.
  client_credits: { says: /a credit names its client and the payment it came from/ },
  asset_custody: { pick: 'returned_on is null', says: /Someone who has left can't be given equipment/ },
  journal_entries: { with: { entry_date: new Date().toISOString().slice(0, 10), seq: 999_999 }, says: /needs at least two lines/ },
};

/**
 * Every function that runs with its owner's rights, past every guard and policy, and every function the
 * guards themselves ask: who may call it, its mark, and what it is for.
 */
export const TRUSTED: Record<string, { says: string; why: string }> = {
  'app_asset_threshold()': { says: 'asked by the guards #8b081004', why: 'The cost from which a bill line is an asset (0029).' },
  'app_bank_charge_limit()': { says: 'asked by the guards #897a1099', why: 'The charge the bank kept above which a second person approves (0060).' },
  'app_can(text,text)': { says: 'asked by the guards #ef8cb8a2', why: 'The person signed in holds this grant here (0021, 0065). Every guard rests on it.' },
  'app_company_id()': { says: 'asked by the guards #f492108d', why: 'The company this work is for: a setting of the session (0001).' },
  'app_day_is_open(uuid,date)': { says: 'asked by the guards #dec30053', why: 'The books are not locked over a day (0058).' },
  'app_is_brand_keeper(uuid)': { says: 'asked by the guards #41cd60ab', why: 'The owner, or the brand manager they chose (0004).' },
  'app_is_company_owner()': { says: 'asked by the guards #7a92ab77', why: 'The person signed in registered this company, and is still in it (0016, 0065).' },
  'app_is_member()': { says: 'asked by the guards #2889f6d7', why: 'The person signed in is an active member here (0058).' },
  'app_is_own_employee(uuid)': { says: 'asked by the guards #b0a7d6a7', why: 'An employee’s record is the person’s own, by their linked account (0016).' },
  'app_journal_limit()': { says: 'asked by the guards #90de1939', why: 'The amount above which a journal waits for a second person (0029a).' },
  'app_other_limit_cosigners()': { says: 'asked by the guards #ea20a4e4', why: 'How many others could co-sign a limit (0024).' },
  'app_other_order_approvers()': { says: 'asked by the guards #a9d65d1e', why: 'How many others could approve an order (0028).' },
  'app_other_payout_approvers()': { says: 'asked by the guards #ed5f39b1', why: 'How many others could approve a payout recorded by hand (0046).' },
  'app_petty_cash_limit()': { says: 'asked by the guards #4e2cc846', why: 'The amount above which a voucher waits for a second person (0029a).' },
  'app_role_within_reach(uuid)': { says: 'asked by the guards #32e599b3', why: 'A role holds nothing the person giving it does not (0057).' },
  'app_stock_limit()': { says: 'asked by the guards #aa06e755', why: 'The amount above which a stock correction waits for a second person (0028).' },
  'app_stock_on()': { says: 'asked by the guards #46b90646', why: 'The company holds goods (0028).' },
  'app_user_can(text,text)': { says: 'asked by the guards #e306e6cb', why: 'The same question, as the first receipts asked it (0012): asks app_can (0065).' },
  'app_user_id()': { says: 'asked by the guards #af7e82c3', why: 'The person signed in: a setting of the session (0001), until each role has its own login.' },
  'attachment_bytes_added_since(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_app #92875e01', why: 'How much was added to a company’s files lately, whoever may see them (0023). Reads.' },
  'attachment_bytes_used()': { says: 'with its owner’s rights, for axyon_app #5282b61f', why: 'How much room a company’s files take (0020). Reads.' },
  'attachment_space_by_person(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_app #6942308e', why: 'How much room each person’s files take, for the owner (0023). Reads.' },
  'cancel_removed_reply_mail()': { says: 'with its owner’s rights, for a trigger #fcc919df', why: 'Calls off the email of a reply that was removed (0044).' },
  'check_period_open()': { says: 'with its owner’s rights, for a trigger #8302b369', why: 'Refuses an entry in a month that is locked (0001). Reads.' },
  'count_article_read(uuid)': { says: 'with its owner’s rights, for axyon_app #54e2710e', why: 'Counts that a published help article was opened today, never by whom; asks for desk:view itself (0049).' },
  'depreciation_due_companies(date)': { says: 'with its owner’s rights, for axyon_worker #40756fd3', why: 'Which companies have a month to depreciate, for the worker (0029). Reads.' },
  'desk_mail_follow()': { says: 'with its owner’s rights, for a trigger #271d5642', why: 'Moves a waiting email with its contact’s address, or calls it off (always, for one that asks for a rating), whoever changes them (0045, 0061). Answers nothing.' },
  'desk_messages_lately()': { says: 'with its owner’s rights, for axyon_app #fca0c492', why: 'How many replies and notes the person signed in wrote in the last hour: a number only (0045). Reads.' },
  'desk_month(date,uuid)': { says: 'with its owner’s rights, for axyon_app #6c0a0ab4', why: 'One month’s figures for each client, the same for everyone with desk:view, which it asks for first. No message, name or note (0061).' },
  'desk_my_time_projects()': { says: 'with its owner’s rights, for axyon_app #cbd22a54', why: 'The names of the projects one has logged time on through a request: one’s own only (0061).' },
  'desk_rating_ask(bytea)': { says: 'with its owner’s rights, for axyon_worker #2ef6ff85', why: 'Keeps the hash for the next closed request to be asked about: the worker’s alone (0061).' },
  'desk_rating_companies()': { says: 'with its owner’s rights, for axyon_worker #a26e2197', why: 'Which companies have a client to ask: ids only, the worker’s alone (0061).' },
  'desk_rating_email(uuid)': { says: 'with its owner’s rights, for axyon_app #4da1640c', why: 'How the email that asks is getting on, as a status and a code, for whoever sees the request. Never where it goes (0061).' },
  'desk_rating_failed(uuid,text)': { says: 'with its owner’s rights, for axyon_worker #7cf0873a', why: 'Notes the code of what stopped the email that asks: the worker’s alone (0061).' },
  'desk_rating_mail(uuid)': { says: 'with its owner’s rights, for axyon_app #de1279f6', why: 'What the email that asks must say, for its guard: refused outside a trigger (0061).' },
  'desk_time_project(uuid)': { says: 'with its owner’s rights, for axyon_app #e621052f', why: 'The code and name of the project a request’s time goes to, for whoever sees the request (0061).' },
  'desk_watch(timestamp with time zone,integer)': { says: 'with its owner’s rights, for axyon_worker #f9c4432f', why: 'Marks what is near or past its target, tells people, and closes what has stayed resolved, for the worker (0045).' },
  'desk_watch_companies(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #c0a9ae12', why: 'Which companies have a help desk request to look at, for the worker (0045). Reads.' },
  'due_held_payments(integer,integer)': { says: 'with its owner’s rights, for axyon_worker #03b130de', why: 'Which held online payments still have no place in To confirm, for the worker (0053). Reads.' },
  'due_payment_checks(timestamp with time zone,integer,integer)': { says: 'with its owner’s rights, for axyon_worker #7e1e4c77', why: 'Which online payments to ask about again, for the worker (0027). Reads.' },
  'due_settlement_syncs(timestamp with time zone,integer)': { says: 'with its owner’s rights, for axyon_worker #35ed9fa5', why: 'Which companies to ask Paystack about payouts for, for the worker (0046). Reads.' },
  'erase_file(uuid,text,text,boolean)': { says: 'with its owner’s rights, for other functions #705db5c9', why: 'Takes a file’s contents out and writes its permanent record, for the three functions that ask who first (0050).' },
  'erase_mistaken_file(uuid,text,boolean)': { says: 'with its owner’s rights, for axyon_app #452f62bb', why: 'Takes out a file added by mistake; asks for the company’s owner, and a reason, itself (0050).' },
  'etims_companies_due(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #b86236d9', why: 'Which companies have something to send to KRA, for the worker (0026). Reads.' },
  'etims_record_sent(uuid,bigint,bigint,text,text,text,text,timestamp with time zone,text,jsonb,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #e5acfcbe', why: 'What KRA returned for a document that was sent (0026).' },
  'file_to_erase(uuid)': { says: 'with its owner’s rights, for other functions #a8adb5d4', why: 'The file about to be taken out, held still: this company’s, not on hold. For those functions alone (0050).' },
  'folder_ceiling(file_folders)': { says: 'with its owner’s rights, for axyon_app #88cacc6a', why: 'Whether the caller’s own new folder is one too many; answers about nobody else’s (0050). Reads.' },
  'free_attachment_space(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_app #ca02ca91', why: 'Empties files removed long ago, never one that is being kept; asks for the company’s owner itself (0023, 0050).' },
  'hold_mail_when_off()': { says: 'with its owner’s rights, for a trigger #e5e63ebd', why: 'Holds what waits to be sent when email is switched off (0031).' },
  'keep_asker()': { says: 'with its owner’s rights, for a trigger #93b3ec33', why: 'Keeps the contact and address a request was raised with, for the rating link (0061). A trigger; answers nothing.' },
  'link_for(bytea)': { says: 'with its owner’s rights, for other functions #211d82f1', why: 'Finds a client’s link by its token, for the public functions alone (0005). Reads.' },
  'mail_admit(text,text)': { says: 'with its owner’s rights, for axyon_app #974e0054', why: 'Whether one more email may go now, by the day’s limits (0031). Reads.' },
  'mail_claim(timestamp with time zone,uuid,uuid[])': { says: 'with its owner’s rights, for axyon_worker #889226eb', why: 'Takes the next message to send, for the worker (0031).' },
  'mail_companies_due(timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #1ad09226', why: 'Which companies have email waiting, for the worker (0031). Reads.' },
  'mail_expire()': { says: 'with its owner’s rights, for other functions #af1d3efa', why: 'Gives up a message past its time, for the mail functions alone (0031).' },
  'mail_record_failed(uuid,uuid,text,text,integer,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #81a42b34', why: 'A message that could not be sent, for the worker (0031).' },
  'mail_record_sent(uuid,integer,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #e459dc7b', why: 'A message that was sent, for the worker (0031).' },
  'payment_callback_attempt(bytea)': { says: 'with its owner’s rights, for axyon_public #753313f5', why: 'Finds the online payment a provider’s callback is about, by its token (0006). Reads.' },
  'payment_hook_company(text)': { says: 'with its owner’s rights, for axyon_public #54e9039c', why: 'Finds the company a provider’s webhook is for, by its address (0006). Reads.' },
  'payment_phone_recent(bytea,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_app #e6ddd4cc', why: 'How often one phone was prompted, over every company: counts only (0006). Reads.' },
  'public_document(bytea,boolean)': { says: 'with its owner’s rights, for axyon_public #68e7bd0a', why: 'What a client sees through a link; notes that it was opened (0005, 0026).' },
  'public_image(bytea,text)': { says: 'with its owner’s rights, for axyon_public #1338f776', why: 'The pictures on a document a client opened by its link (0005). Reads.' },
  'public_invitation(bytea)': { says: 'with its owner’s rights, for axyon_provisioner, axyon_public #b192b564', why: 'An invitation, by its token, for the page that joins people (0005). Reads.' },
  'public_link_target(bytea)': { says: 'with its owner’s rights, for axyon_public #28991bed', why: 'The invoice a client’s link is for, before paying it (0006). Reads.' },
  'public_rate(bytea,integer,text)': { says: 'with its owner’s rights, for axyon_public #cd9a0edb', why: 'Takes the one rating a link is good for, found by its token’s hash (0061).' },
  'public_rating(bytea)': { says: 'with its owner’s rights, for axyon_public #82b2d539', why: 'The company’s name and the request’s number behind a live link (0061).' },
  'public_respond_quote(bytea,boolean,text,jsonb)': { says: 'with its owner’s rights, for axyon_public #4bbd75cf', why: 'A client’s answer to a quote, by its link (0005).' },
  'recurring_due_companies(date)': { says: 'with its owner’s rights, for axyon_worker #f06e0aae', why: 'Which companies have repeating invoices due, for the worker (0019). Reads.' },
  'refuse_company_beside_private()': { says: 'with its owner’s rights, for a trigger #6d9809a0', why: 'Refuses a second company beside a private deployment’s (0010). Reads.' },
  'remove_file_name(uuid,text)': { says: 'with its owner’s rights, for axyon_app #cc173bde', why: 'Takes the name off a file already taken out, once; asks for the company’s owner itself (0050).' },
  'say_it_ended(uuid,text,date,text)': { says: 'with its owner’s rights, for axyon_app #c9141450', why: 'Gives a contract or staff file a day already past; asks for the company’s owner, and a reason, itself (0050).' },
  'stamp_published_version()': { says: 'with its owner’s rights, for a trigger #b272d8a9', why: 'Writes who published an article’s version, and when: the person signed in (0049).' },
  'sync_employee_name()': { says: 'with its owner’s rights, for a trigger #abe9ad2c', why: 'Keeps the list of staff names that people who hand out equipment may see (0029).' },
  'take_back_file(uuid)': { says: 'with its owner’s rights, for axyon_app #3d29ba1d', why: 'Takes back a file within 24 hours; asks for whoever added it, or the owner, itself (0050).' },
  'tell_owner(uuid,text,uuid,jsonb)': { says: 'with its owner’s rights, for other functions #41f5052f', why: 'Tells the company’s owner something on Home, for the mail functions alone (0031).' },
  'tell_owner_of_mail()': { says: 'with its owner’s rights, for a trigger #cedefac9', why: 'Tells the owner that an email was held or failed (0031).' },
  'worker_claim(text,integer,integer,text,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #a95f2b90', why: 'Takes a job, for the worker (0027).' },
  'worker_finish(uuid,text,integer,integer,integer,integer,text,timestamp with time zone)': { says: 'with its owner’s rights, for axyon_worker #0b21afe4', why: 'Finishes a job, for the worker (0027).' },
  'app_ceiling(text,text)': { says: 'asked by the guards #5059c4e8', why: 'What a rule, or an AI agent, may ever be allowed, whatever its author or its role may: a rule nothing, an agent seeing what its token opens now (0065, 0072).' },
  'app_in_agent_role()': { says: 'asked by the guards #c71395d2', why: 'This work has the agents’ role’s rights, inside a function with its owner’s rights too, and however the session logged in (0072).' },
  'app_in_rules_role()': { says: 'asked by the guards #3fb800bf', why: 'This work has the rules role’s rights, inside a function with its owner’s rights too, and however the session logged in (0065).' },
  'app_owner_session()': { says: 'asked by the guards #ddcd7149', why: 'The schema’s owner itself at work, never a function that runs with its rights (0065).' },
  'app_rules_live()': { says: 'with its owner’s rights, for axyon_rules #07b0160c', why: 'A rule’s run is under way in this very transaction, for this company and author (0065, 0066). Reads.' },
  'app_no_agent_writes()': { says: 'asked by the guards #9597c8b3', why: 'The trigger on every table: an AI agent writes nothing in a person’s role. It covers nothing in the lines above (0072).' },
  'app_person_is_agent()': { says: 'asked by the guards #3d4a9ab7', why: 'Whoever is signed in here is an AI agent, by the copy on their membership (0072).' },
  'app_run_id()': { says: 'asked by the guards #c11efcf3', why: 'The run a rule is on: a setting of the session (0065).' },
  'guard_rules_on()': { says: 'with its owner’s rights, for a trigger #c257fc46', why: 'Counts the rules that are on, whoever may see them (0066). Reads.' },
  'note_bill_event()': { says: 'with its owner’s rights, for a trigger #05bacb7f', why: 'Notes that a bill was recorded, if a rule waits for it (0066).' },
  'note_deal_event()': { says: 'with its owner’s rights, for a trigger #6d7b1dff', why: 'Notes that a deal moved, if a rule waits for it (0066).' },
  'note_invoice_event()': { says: 'with its owner’s rights, for a trigger #d5687ccf', why: 'Notes that an invoice was issued or paid, if a rule waits for it (0066).' },
  'note_quote_event()': { says: 'with its owner’s rights, for a trigger #9fe8e507', why: 'Notes a client’s answer to a quote, if a rule waits for it (0066).' },
  'note_ticket_event()': { says: 'with its owner’s rights, for a trigger #cb8a3a03', why: 'Notes a new request, or a target missed, if a rule waits for it (0066).' },
  'rule_event(uuid,text,text,uuid,jsonb,integer,date)': { says: 'with its owner’s rights, for other functions #2f5c1d3a', why: 'Writes what happened, for the five triggers and the daily look alone (0066).' },
  'rule_notices_lately(uuid)': { says: 'with its owner’s rights, for axyon_rules #80d6c38f', why: 'How many notices from rules someone had today, during a run whose step names them: a number (0066). Reads.' },
  'rules_begin(uuid,uuid)': { says: 'with its owner’s rights, for axyon_rules #bd11ae97', why: 'Asks everything again and marks the caller’s own run as begun in this transaction, or ends it (0066).' },
  'rules_claim()': { says: 'with its owner’s rights, for axyon_worker #50e10460', why: 'Takes one waiting run of the current company, for the worker (0066).' },
  'rules_companies_due()': { says: 'with its owner’s rights, for axyon_worker #ad2b79b7', why: 'Which companies have something for rules, for the worker (0066). Reads.' },
  'rules_dispatch(integer)': { says: 'with its owner’s rights, for axyon_worker #f9d655df', why: 'Hands what happened to the rules that wait for it, for the worker (0066).' },
  'rules_end_waiting()': { says: 'with its owner’s rights, for a trigger #17591d77', why: 'Lets go what a rule had waiting when it goes off, or everything at a pause (0066).' },
  'rules_failed(uuid,uuid,text)': { says: 'with its owner’s rights, for axyon_worker #bab8fe5c', why: 'Records a run that failed, and stops a rule that must stop, for the worker (0066).' },
  'rules_finish(uuid,uuid)': { says: 'with its owner’s rights, for axyon_rules #007e6aaf', why: 'Ends the caller’s own run, counting for itself who was told (0066).' },
  'rules_own_run(uuid)': { says: 'with its owner’s rights, for other functions #6e6de9a5', why: 'The run the caller is on, or a refusal; for those functions alone (0066).' },
  'rules_scan(date)': { says: 'with its owner’s rights, for axyon_worker #112ab750', why: 'The daily look for late invoices and bills falling due, for the worker (0066).' },
  'rules_scan_companies()': { says: 'with its owner’s rights, for axyon_worker #5843461a', why: 'Which companies have a daily look to make, for the worker (0066). Reads.' },
  'rules_skip(uuid,uuid)': { says: 'with its owner’s rights, for axyon_worker #fe6fb104', why: 'Ends a run whose conditions were not met, for the worker (0066).' },
  'rules_stop(uuid,uuid,text,uuid)': { says: 'with its owner’s rights, for other functions #8c0ec3d2', why: 'Stops a rule and writes it down, for the functions of 0066 alone.' },
  'rules_tell(uuid,uuid,text)': { says: 'with its owner’s rights, for other functions #3d40f201', why: 'Tells a rule’s author and the owner about it, for the functions of 0066 alone.' },
  'stop_rules_of_leaver()': { says: 'with its owner’s rights, for a trigger #218778a0', why: 'Stops the rules of someone who leaves, as they leave (0066).' },
  'agent_changed()': { says: 'with its owner’s rights, for a trigger #b249b992', why: 'An agent made or changed: its line in the log, its account’s name, and a stopped one’s tokens (0072).' },
  'agent_forget_companies()': { says: 'with its owner’s rights, for axyon_worker #e56487d0', why: 'Which companies have requests of agents older than a year, for the worker: ids only (0072). Reads.' },
  'agent_line(uuid,text,text,uuid,jsonb)': { says: 'with its owner’s rights, for other functions #6cd843b2', why: 'One line in the audit log about agents, in the name of whoever is signed in; nobody writes one by hand (0072).' },
  'agent_make(text,text[],integer)': { says: 'with its owner’s rights, for axyon_app #10b81032', why: 'Makes an agent, for the company’s owner alone: its account, its own role, itself and its membership (0072).' },
  'agent_note_rows(text,text,jsonb,uuid,integer,text)': { says: 'with its owner’s rights, for axyon_agent #a6ebe969', why: 'Counts and writes down one answer to the agent whose token this is, for an area it opens now; refuses over the day’s rows (0072).' },
  'agent_requests_forget()': { says: 'with its owner’s rights, for axyon_worker #437b634a', why: 'Forgets what agents asked for more than a year ago, for the worker (0072).' },
  'agent_sees(uuid,text[])': { says: 'with its owner’s rights, for axyon_app #b1171441', why: 'Changes what an agent may see, for the owner who set it up, from the closed list (0072).' },
  'agent_sign_in(text,text)': { says: 'with its owner’s rights, for axyon_auth #5ebce2e9', why: 'Whose token this is, before a company is known: by its hash, only for one that opens something now; counts the request (0072).' },
  'agent_token_stands(text)': { says: 'with its owner’s rights, for other functions #518d1e61', why: 'Whether the token this transaction carries stands now, for this agent and scope, and whoever set it up may see that (0072). Reads.' },
  'agents_all_changed()': { says: 'with its owner’s rights, for a trigger #98d2396f', why: 'Every agent of a company stopped or started: takes the tokens, writes the line (0072).' },
  'api_token_changed()': { says: 'with its owner’s rights, for a trigger #45cda94b', why: 'A token made or revoked: its line in the log (0072).' },
  'app_agent_may(text)': { says: 'with its owner’s rights, for axyon_agent #13ec87e5', why: 'The same question for one named scope: what the agents’ role may ask (0072). Reads.' },
  'stop_agents_of_leaver()': { says: 'with its owner’s rights, for a trigger #a21b3ff3', why: 'Whoever set agents up is no longer here: their agents stop with them (0072).' },
};

type Make = (x: { company: string; owner: string }) => Record<string, unknown>;
const id = '00000000-0000-4000-8000-000000000001';
const at = '2026-12-01T08:00:00Z';
const bytes = (n: number) => `\\x${'00'.repeat(n)}`;
/** A row for each table the sample company leaves empty, written past the triggers and foreign keys. Its checks still hold. */
export const ROWS: Record<string, Make> = {
  approval_limit_changes: ({ company, owner }) => ({ company_id: company, key: 'journal', from_minor: 0, to_minor: 100, reason: 'For the probe', proposed_by: owner }),
  automation_settings: ({ company, owner }) => ({ company_id: company, all_paused: false, changed_by: owner, changed_at: at }),
  agent_settings: ({ company, owner }) => ({ company_id: company, all_stopped: false, changed_by: owner, changed_at: at }),
  agents: ({ company, owner }) => ({ company_id: company, user_id: id, role_id: id, name: 'Probe', status: 'off', set_up_by: owner, rows_per_day: 100, created_at: at, made_in: '1' }),
  api_tokens: ({ company, owner }) => ({ company_id: company, agent_id: id, name: 'Probe', token_hash: `\\x${'ab'.repeat(32)}`, prefix: 'axy_abcd', scopes: ['read:clients'], expires_at: at, created_by: owner, created_at: at }),
  approval_limits: ({ company }) => ({ company_id: company, key: 'journal', amount_minor: 100 }),
  asset_additions: ({ company, owner }) => ({ company_id: company, kind: 'owner', name: 'For the probe', category_id: id, cost_minor: 1_000_000, acquired_on: '2026-12-01', entry_date: '2026-12-01', reason: 'For the probe', requested_by: owner }),
  asset_disposals: ({ company, owner }) => ({ company_id: company, asset_id: id, kind: 'write_off', disposal_date: '2026-12-01', proceeds_minor: 0, vat_code: 'exempt', reason: 'For the probe', requested_by: owner }),
  capitalised_bill_lines: ({ company, owner }) => ({ company_id: company, bill_id: id, line_no: 1, cost_minor: 100, created_by: owner }),
  client_credit_uses: ({ company, owner }) => ({ company_id: company, credit_id: id, kind: 'applied', receipt_id: id, amount_minor: 100, journal_entry_id: id, created_by: owner }),
  client_credits: ({ company }) => ({ company_id: company, client_id: id, channel: 'paystack', amount_minor: 100, journal_entry_id: id, arrival_id: id }),
  company_currencies: ({ company, owner }) => ({ company_id: company, currency: 'USD', enabled_by: owner, updated_by: owner }),
  custody_leaver_overrides: ({ company, owner }) => ({ company_id: company, employee_id: id, reason: 'For the probe', holding: 'A laptop', created_by: owner }),
  desk_settings: ({ company, owner }) => ({ company_id: company, opens: [480, 480, 480, 480, 480, null, null], closes: [1020, 1020, 1020, 1020, 1020, null, null], auto_close_days: 7, rating_on: false, updated_by: owner }),
  document_number_floors: ({ company, owner }) => ({ company_id: company, doc_type: 'invoice', year: 2025, last_used: 5, updated_by: owner }),
  etims_code_fetches: ({ company }) => ({ company_id: company, list: 'codes', mode: 'sandbox', fetched_at: at, rows_kept: 1 }),
  etims_codes: ({ company }) => ({ company_id: company, cls: '10', code: 'U', name: 'Piece' }),
  etims_devices: ({ company }) => ({ company_id: company, mode: 'sandbox', kra_pin: 'P051234567A', branch_id: '00', device_serial: 'AXYON-1' }),
  etims_item_classes: ({ company }) => ({ company_id: company, code: '81111500', name: 'Software' }),
  etims_registered_items: ({ company }) => ({ company_id: company, mode: 'sandbox', item_code: 'KE3NTU0000001', fingerprint: 'x' }),
  etims_settings: ({ company }) => ({ company_id: company }),
  etims_submissions: ({ company, owner }) => ({ company_id: company, mode: 'sandbox', kind: 'sale', invoice_id: id, invc_no: 1, status: 'queued', created_by: owner }),
  expense_receipts: ({ company, owner }) => ({ company_id: company, kind: 'claim', image: bytes(120), width: 200, height: 200, uploaded_by: owner }),
  file_opens: ({ company, owner }) => ({ company_id: company, attachment_id: id, user_id: owner, day: '2026-12-01' }),
  file_space_policy: ({ company, owner }) => ({ company_id: company, person_daily_bytes: 20_000_000, updated_by: owner }),
  fx_rates: ({ company, owner }) => ({ company_id: company, currency: 'USD', rate_date: '2026-12-01', version: 1, rate: 129, source: 'cbk', entered_by: owner }),
  import_batches: ({ company, owner }) => ({ company_id: company, kind: 'clients', file_sha256: bytes(32), row_count: 1, added: 1, skipped: 0, created_by: owner }),
  invoice_trips: ({ company, owner }) => ({ company_id: company, invoice_id: id, line_no: 1, trip_id: id, km: 10, amount_minor: 100, created_by: owner }),
  letterhead_images: ({ company }) => ({ company_id: company, sha256: bytes(32), image: bytes(10), type: 'image/png' }),
  letterheads: ({ company, owner }) => ({ company_id: company, version: 1, first_hash: bytes(32), margins: {}, created_by: owner }),
  mail_settings: ({ company }) => ({ company_id: company }),
  outbound_messages: ({ company, owner }) => ({ company_id: company, kind: 'mail_test', to_address: 'a@b.example', subject: 'Hello', body_text: 'Hello', status: 'draft', created_by: owner }),
  payment_attempts: ({ company }) => ({ company_id: company, invoice_id: id, provider: 'paystack', reference: 'AXP-PROBE-1', amount_minor: 100, status: 'created' }),
  payment_disputes: ({ company }) => ({ company_id: company, provider_id: '1', status: 'pending', opened_at: at }),
  payment_events: ({ company }) => ({ company_id: company, provider: 'paystack', event_key: 'probe', body: {} }),
  payout_decisions: ({ company, owner }) => ({ company_id: company, settlement_id: id, kind: 'closed', note: 'For the probe', decided_by: owner }),
  payroll_settings: ({ company, owner }) => ({ company_id: company, updated_by: owner }),
  paystack_figures: ({ company }) => ({ attempt_id: id, company_id: company, provider_id: '1', amount_minor: 100, fee_minor: 1 }),
  provider_settlements: ({ company, owner }) => ({ company_id: company, provider: 'paystack', origin: 'hand', state: 'waiting', settled_on: '2026-12-01', gross_minor: 100, fees_minor: 1, deductions_minor: 0, net_minor: 99, payout_account_id: id, reference: 'H1', payments: [id], request_key: id, created_by: owner }),
  retention_rules: ({ company, owner }) => ({ company_id: company, kind: 'contract', keep_years: 7, updated_by: owner }),
  settlement_charges: ({ company }) => ({ company_id: company, settlement_id: id, arrival_id: id, amount_minor: 100, fee_minor: 1 }),
  settlement_syncs: ({ company }) => ({ company_id: company, asked_at: at }),
  ticket_removed_words: ({ company }) => ({ company_id: company, message_id: id, body: 'x' }),
};
