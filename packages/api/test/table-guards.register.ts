/**
 * THE REGISTER: every table a role of the app can write, each command it holds (with its columns, for
 * UPDATE), what covers that command, and the grants the cover asks for ("oneself": it looks at who is
 * signed in; "owner": the company's owner; "member": any active member).
 *
 * To add a table or change a guard: run table-guards.test.ts and it prints the lines as the database has
 * them. Read each against the route it belongs to (access-matrix.test.ts has what each route asks), then
 * put it here. A new table the sample company leaves empty also needs a row in ROWS.
 */
export const REGISTER: Record<string, string> = {
  'axyon_app account_reviews':
      'INSERT account_reviews_guard [oneself, reports:edit] · UPDATE account_reviews_guard [oneself, reports:edit] · DELETE account_reviews_guard [oneself, reports:edit]',
  'axyon_app accounts':
      'INSERT accounts_guard [owner] · UPDATE (name) accounts_guard [owner]',
  'axyon_app activity_events':
      'INSERT activity_events_guard [assets:approve, assets:create, assets:edit, invoices:create, oneself, payments:create, payments:edit]',
  'axyon_app approval_limit_changes':
      'INSERT approval_limit_changes_guard [controls:approve, controls:edit, oneself, owner] · UPDATE approval_limit_changes_guard [controls:approve, controls:edit, oneself, owner]',
  'axyon_app approval_limits':
      'INSERT approval_limits_guard [oneself] · UPDATE approval_limits_guard [oneself]',
  'axyon_app arrival_allocations':
      'INSERT arrival_allocations_guard [oneself, payments:create, payments:edit] · UPDATE (reversed_by_entry reversed_at) arrival_allocations_guard [oneself, payments:create, payments:edit]',
  'axyon_app arrival_evidence':
      'INSERT arrival_evidence_guard [oneself, payments:create]',
  'axyon_app arrival_refs':
      'INSERT arrival_refs_guard [oneself, payments:create, payments:edit] · UPDATE (released_at released_by) arrival_refs_guard [oneself, payments:create, payments:edit]',
  'axyon_app arrivals':
      'INSERT arrivals_guard [oneself, payments:create, payments:edit] · UPDATE (amount_minor state client_id reversed_by reversed_at updated_at) arrivals_by [oneself, payments:create, payments:edit] + arrivals_guard [oneself, payments:create, payments:edit]',
  'axyon_app asset_categories':
      'INSERT asset_categories_add [assets:edit, oneself] · UPDATE (name method life_months rate_bp asset_account accum_account expense_account tax_class archived_at updated_at) asset_categories_change [assets:edit]',
  'axyon_app asset_custody':
      'INSERT asset_custody_guard [oneself] + asset_custody_add [assets:edit] · UPDATE (returned_on returned_by condition_in return_note) asset_custody_guard [oneself] + asset_custody_change [assets:approve, assets:edit]',
  'axyon_app asset_depreciation':
      'INSERT asset_depreciation_add [assets:approve, assets:edit] · UPDATE (undone_at) asset_depreciation_change [assets:edit]',
  'axyon_app asset_disposals':
      'INSERT asset_disposals_guard [assets:approve, assets:edit, oneself, owner] + asset_disposals_add [assets:edit] · UPDATE (status decided_by decided_at decision_note book_value_minor catch_up_minor gain_minor vat_minor journal_entry_id) asset_disposals_guard [assets:approve, assets:edit, oneself, owner] + asset_disposals_change [assets:approve, assets:edit]',
  'axyon_app attachment_blobs':
      'INSERT attachment_blob_add [oneself]',
  'axyon_app attachments':
      'INSERT attachment_add [bills:create, bills:view, clients:edit, clients:view, crm:create, crm:view, desk:create, documents:create, documents:view, invoices:create, invoices:view, oneself, projects:edit, projects:view] · UPDATE (comment_id activity_id draft deleted_at deleted_by) attachments_guard [oneself] + attachments_ticket_removal [desk:edit] + attachment_change [bills:edit, clients:edit, crm:edit, desk:edit, documents:edit, invoices:edit, oneself, projects:create, projects:edit]',
  'axyon_app audit_log':
      'INSERT audit_log_who [member, oneself, owner]',
  'axyon_app bill_payments':
      'INSERT bill_payments_duties [oneself, owner] + bill_payments_with_entry [bills:approve, oneself]',
  'axyon_app bills':
      'INSERT bills_match_guard [oneself, owner, purchasing:approve, purchasing:view] + bills_recorded_by [bills:create, oneself] + bills_with_entry [bills:approve, oneself] · UPDATE (status match_status match_decided_by match_decided_at match_note match_sole_signer) bills_match_guard [oneself, owner, purchasing:approve, purchasing:view] + bills_with_entry [bills:approve, oneself]',
  'axyon_app capitalised_bill_lines':
      'INSERT capitalised_bill_lines_add [assets:create, oneself]',
  'axyon_app catalogue_items':
      'INSERT catalogue_items_added [inventory:edit, invoices:edit, oneself] + catalogue_items_stock_guard [inventory:edit, invoices:edit] · UPDATE (name description unit unit_price_minor vat revenue_account division active updated_at etims_item_class etims_item_type etims_pkg_unit etims_qty_unit etims_tax_type etims_origin etims_item_code kind sku inventory_account cost_account purchase_price_minor reorder_level reorder_qty track_batches track_expiry track_serials) catalogue_items_stock_guard [inventory:edit, invoices:edit]',
  'axyon_app client_contacts':
      'INSERT client_contacts_1_guard [clients:create, clients:edit, oneself] · UPDATE (name email phone job_title is_primary gets archived_at updated_at) client_contacts_1_guard [clients:create, clients:edit, oneself]',
  'axyon_app client_credits':
      'INSERT client_credits_recorded [oneself, payments:create]',
  'axyon_app clients':
      'INSERT clients_guard [clients:create, clients:edit, oneself] + clients_mirror_contact [clients:edit, oneself] · UPDATE (name country kra_pin tax_id email phone address contact_name payment_terms_days default_division withholds_income_tax withholds_vat notes archived_at updated_at) clients_guard [clients:create, clients:edit, oneself] + clients_mirror_contact [clients:edit, oneself]',
  'axyon_app companies':
      'UPDATE (legal_name kra_pin trading_name vat_registered address phone email website brand_manager_id payment_instructions) companies_brand_manager [oneself, owner] + companies_details [oneself, settings:edit]',
  'axyon_app company_branding':
      'INSERT company_branding_keeper [brand keeper] · UPDATE company_branding_keeper [brand keeper]',
  'axyon_app credit_notes':
      'INSERT credit_notes_guard [invoices:edit, oneself] · UPDATE (etims_number etims_number_at etims_number_by) credit_notes_etims_number_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app crm_activities':
      'INSERT crm_activities_guard [crm:create, crm:edit, oneself] · UPDATE (done_at) crm_activities_guard [crm:create, crm:edit, oneself]',
  'axyon_app crm_deals':
      'INSERT crm_deals_guard [crm:create, crm:edit, oneself] · UPDATE (title client_id value_minor expected_close owner_id division stage_id lost_reason closed_at quote_id notes updated_at stage_since) crm_deals_guard [crm:create, crm:edit, oneself]',
  'axyon_app crm_leads':
      'INSERT crm_leads_guard [crm:create, crm:edit, oneself] · UPDATE (person_name company_name email phone phone_key source owner_id status disqualified_reason division notes client_id converted_at updated_at) crm_leads_guard [crm:create, crm:edit, oneself]',
  'axyon_app crm_stages':
      'INSERT crm_stages_guard [crm:admin, crm:view, oneself] · UPDATE (name position probability archived_at) crm_stages_guard [crm:admin, crm:view, oneself]',
  'axyon_app custody_leaver_overrides':
      'INSERT custody_leaver_overrides_add [oneself, owner]',
  'axyon_app depreciation_runs':
      'INSERT depreciation_runs_guard [assets:edit, oneself] + depreciation_runs_add [assets:edit] · UPDATE (status undone_by undone_at undo_reason undo_entry_id) depreciation_runs_guard [assets:edit, oneself] + depreciation_runs_change [assets:edit]',
  'axyon_app desk_counters':
      'INSERT company_isolation [desk:create, desk:view] · UPDATE (last) company_isolation [desk:create, desk:view]',
  'axyon_app document_events':
      'INSERT document_events_guard [invoices:create, invoices:edit, oneself, payments:create, payments:edit]',
  'axyon_app document_links':
      'INSERT document_links_guard [invoices:create, invoices:edit, oneself] · UPDATE (revoked_at) document_links_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app document_number_floors':
      'INSERT document_number_floors_guard [invoices:create, invoices:edit, oneself, owner, settings:edit] · UPDATE (last_used updated_by updated_at) document_number_floors_guard [invoices:create, invoices:edit, oneself, owner, settings:edit]',
  'axyon_app employee_pay':
      'INSERT employee_pay_not_own [owner] + employee_pay_add [payroll:create] · UPDATE (basic_salary_minor allowances deductions personal_relief updated_by updated_at resident employment_type disability_cert_number disability_cert_expires post_retirement_medical_minor mortgage_interest_minor relief_note) employee_pay_not_own [owner] + employee_pay_change [payroll:create]',
  'axyon_app employees':
      'INSERT employees_link_guard [owner, payroll:view] + employees_add [hr:create] · UPDATE (full_name id_type id_number date_of_birth phone email next_of_kin_name next_of_kin_phone next_of_kin_relation job_title division start_date contract_type end_date kra_pin nssf_number shif_number pay_method bank_name bank_branch bank_account mpesa_phone status left_on left_reason user_id updated_at) employees_leaver_equipment [oneself] + employees_link_guard [owner, payroll:view] + employees_change [hr:edit]',
  'axyon_app equipment_items':
      'INSERT equipment_items_guard [oneself] + equipment_items_add [assets:create] · UPDATE (name serial_number cost_minor acquired_on location condition notes status updated_at) equipment_items_guard [oneself] + equipment_items_change [assets:edit]',
  'axyon_app etims_code_fetches':
      'INSERT etims_code_fetches_writer [invoices:edit, owner] · UPDATE etims_code_fetches_writer [invoices:edit, owner] · DELETE etims_code_fetches_writer [invoices:edit, owner]',
  'axyon_app etims_codes':
      'INSERT etims_codes_writer [invoices:edit, owner] · UPDATE etims_codes_writer [invoices:edit, owner] · DELETE etims_codes_writer [invoices:edit, owner]',
  'axyon_app etims_devices':
      'INSERT etims_devices_owner [owner] · UPDATE etims_devices_owner [owner]',
  'axyon_app etims_item_classes':
      'INSERT etims_item_classes_writer [invoices:edit, owner] · UPDATE etims_item_classes_writer [invoices:edit, owner] · DELETE etims_item_classes_writer [invoices:edit, owner]',
  'axyon_app etims_item_seq':
      'INSERT etims_item_seq_guard [inventory:edit, invoices:edit, member, oneself] · UPDATE etims_item_seq_guard [inventory:edit, invoices:edit, member, oneself]',
  'axyon_app etims_registered_items':
      'INSERT etims_registered_items_guard [invoices:create, invoices:edit, oneself] · UPDATE etims_registered_items_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app etims_settings':
      'INSERT etims_settings_owner [owner] · UPDATE etims_settings_owner [owner]',
  'axyon_app etims_submissions':
      'INSERT etims_submissions_guard [invoices:create, invoices:edit, oneself] · UPDATE (attempts worker_tries next_attempt_at claimed_until last_error_code last_error last_attempt_at) etims_submissions_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app expense_claim_counters':
      'INSERT expense_claim_counters_guard [inventory:edit, invoices:edit, member, oneself] · UPDATE (last) expense_claim_counters_guard [inventory:edit, invoices:edit, member, oneself]',
  'axyon_app expense_claims':
      'INSERT expense_claims_guard [claims:approve, oneself, owner] + claims_submit [oneself] · UPDATE (status decided_by decided_at reject_reason paid_by paid_at payment_date channel box_id reference journal_entry_id) expense_claims_guard [claims:approve, oneself, owner] + claims_decide [claims:approve]',
  'axyon_app expense_receipts':
      'INSERT receipts_upload [oneself] · UPDATE (attached) receipts_attach [oneself]',
  'axyon_app file_space_policy':
      'INSERT company_isolation [oneself, owner] · UPDATE company_isolation [oneself, owner]',
  'axyon_app fixed_assets':
      'INSERT fixed_assets_guard [oneself, owner] + fixed_assets_add [assets:create] · UPDATE (tag name serial_number residual_minor location condition warranty_end insurance_end notes status disposed_on accumulated_minor depreciated_through updated_at) fixed_assets_guard [oneself, owner] + fixed_assets_change [assets:approve, assets:edit]',
  'axyon_app goods_receipts':
      'INSERT goods_receipts_guard [inventory:create, oneself]',
  'axyon_app import_batches':
      'INSERT import_batches_by [clients:create, invoices:create, invoices:edit, journals:create, oneself, owner, settings:edit] · UPDATE (reversed_at reversed_by reversal_entry_id reversal_reason) import_batches_by [clients:create, invoices:create, invoices:edit, journals:create, oneself, owner, settings:edit]',
  'axyon_app invitations':
      'INSERT invitations_guard [oneself, owner, users:create, users:delete, users:edit] · UPDATE (revoked_at) invitations_guard [oneself, owner, users:create, users:delete, users:edit]',
  'axyon_app invoices':
      'INSERT invoices_guard [invoices:create, invoices:edit, oneself, owner, payments:create, payments:edit, settings:edit] · UPDATE (status credited_minor etims_number etims_number_at etims_number_by fx_rate fx_rate_source fx_rate_date fx_rate_by) invoices_etims_number_guard [invoices:create, invoices:edit, oneself] + invoices_fx_rate_guard [invoices:create, oneself] + invoices_guard [invoices:create, invoices:edit, oneself, owner, payments:create, payments:edit, settings:edit]',
  'axyon_app journal_entries':
      'INSERT journal_entries_source_guard [assets:approve, assets:create, assets:edit, bills:approve, bills:create, claims:approve, inventory:approve, inventory:create, invoices:create, invoices:edit, journals:approve, journals:create, oneself, owner, payments:create, payments:edit, payroll:approve, pettycash:approve, pettycash:create, pettycash:edit, settings:edit]',
  'axyon_app journal_lines':
      'INSERT journal_lines_source_guard [assets:approve, assets:create, assets:edit, bills:approve, bills:create, claims:approve, inventory:approve, inventory:create, invoices:create, invoices:edit, journals:approve, journals:create, oneself, owner, payments:create, payments:edit, payroll:approve, pettycash:approve, pettycash:create, pettycash:edit, settings:edit]',
  'axyon_app journal_requests':
      'INSERT journal_requests_guard [journals:approve, journals:create, oneself] · UPDATE (status decided_by decided_at decision_note entry_id) journal_requests_guard [journals:approve, journals:create, oneself]',
  'axyon_app leave_requests':
      'INSERT leave_add [hr:create, oneself] · UPDATE (status decided_by decided_at decision_note) leave_requests_not_own [owner] + leave_change [hr:approve]',
  'axyon_app letterhead_images':
      'INSERT letterhead_images_keeper [brand keeper]',
  'axyon_app letterheads':
      'INSERT letterheads_keeper [brand keeper] · UPDATE (active) letterheads_keeper [brand keeper]',
  'axyon_app mail_settings':
      'INSERT mail_settings_guard [oneself, owner] + owner_only [owner] · UPDATE (mode host port username password_sealed from_name from_address reply_to) mail_settings_guard [oneself, owner] + owner_only [owner]',
  'axyon_app memberships':
      'UPDATE (role_id status) memberships_guard [oneself, owner, users:delete, users:edit]',
  'axyon_app money_accounts':
      'INSERT money_accounts_owner [oneself, owner] · UPDATE (name last_four hint_words opening_date archived_at updated_by updated_at) money_accounts_owner [oneself, owner]',
  'axyon_app month_end_steps':
      'INSERT month_end_steps_guard [oneself, reports:edit] · UPDATE (state figures note done_by done_at) month_end_steps_guard [oneself, reports:edit] · DELETE month_end_steps_guard [oneself, reports:edit]',
  'axyon_app notices':
      'INSERT notices_guard [oneself] + notices_request [desk:edit] · UPDATE (read_at) notices_guard [oneself] + own_notices_read [oneself]',
  'axyon_app outbound_messages':
      'INSERT outbound_messages_guard [oneself, owner] + outbound_messages_ticket [oneself] + company_isolation [oneself, owner] · UPDATE (status) outbound_messages_guard [oneself, owner] + outbound_messages_ticket [oneself] + company_isolation [oneself, owner]',
  'axyon_app pay_run_items':
      'INSERT pay_run_items_not_own [owner] + pay_run_items_add [payroll:create] · DELETE pay_run_items_not_own [owner] + pay_run_items_remove [payroll:create]',
  'axyon_app pay_run_lines':
      'INSERT pay_run_lines_add [payroll:create] · UPDATE (released) pay_run_lines_change [payroll:approve] · DELETE pay_run_lines_remove [payroll:create]',
  'axyon_app pay_runs':
      'INSERT pay_runs_add [oneself, payroll:create] · UPDATE (pay_date rule_pack status approved_by approved_at self_approved journal_entry_id totals) pay_runs_guard [oneself, owner] + pay_runs_change [payroll:approve, payroll:create]',
  'axyon_app payment_attempts':
      'INSERT payment_attempts_moves [oneself, payments:create] · UPDATE (status checkout_id provider_reference detail receipt_id queries last_query_at updated_at) payment_attempts_moves [oneself, payments:create]',
  'axyon_app payment_events':
      'INSERT payment_events_guard [oneself] · UPDATE (processed_at outcome) payment_events_guard [oneself]',
  'axyon_app payment_settings':
      'INSERT payment_settings_owner [oneself, owner] · UPDATE payment_settings_owner [oneself, owner] · DELETE payment_settings_owner [oneself, owner]',
  'axyon_app payroll_payments':
      'INSERT payroll_payments_add [payroll:approve]',
  'axyon_app payroll_settings':
      'INSERT payroll_settings_add [oneself, owner] · UPDATE payroll_settings_change [oneself, owner]',
  'axyon_app period_locks':
      'INSERT period_locks_guard [oneself, owner, reports:approve] · UPDATE period_locks_guard [oneself, owner, reports:approve]',
  'axyon_app petty_cash_boxes':
      'INSERT petty_cash_boxes_guard [oneself, pettycash:create, pettycash:edit] · UPDATE (name custodian_id float_minor archived_at updated_at) petty_cash_boxes_guard [oneself, pettycash:create, pettycash:edit]',
  'axyon_app petty_cash_counts':
      'INSERT petty_cash_counts_guard [oneself, owner, pettycash:approve, pettycash:create] · UPDATE (status approved_by approved_at journal_entry_id) petty_cash_counts_guard [oneself, owner, pettycash:approve, pettycash:create]',
  'axyon_app petty_cash_movements':
      'INSERT petty_cash_movements_guard [claims:approve, oneself, pettycash:approve, pettycash:create, pettycash:edit]',
  'axyon_app petty_cash_topups':
      'INSERT petty_cash_topups_guard [oneself, pettycash:create]',
  'axyon_app petty_cash_vouchers':
      'INSERT petty_cash_vouchers_guard [oneself, owner, pettycash:approve, pettycash:create, pettycash:edit] · UPDATE (status journal_entry_id approved_by approved_at rejected_by reject_reason voided_by voided_at void_reason void_entry_id) petty_cash_vouchers_guard [oneself, owner, pettycash:approve, pettycash:create, pettycash:edit]',
  'axyon_app projects':
      'INSERT project_create [projects:create] · UPDATE (name client_id division owner_id start_date end_date status budget_minor billing_type rate_minor person_rates description updated_at) project_edit [projects:edit]',
  'axyon_app purchase_orders':
      'INSERT purchase_orders_guard [bills:create, inventory:create, oneself, owner, purchasing:approve, purchasing:create] · UPDATE (supplier_id location_id status order_date expected_on lines net_minor vat_minor gross_minor notes updated_at approved_by approved_at sent_at cancelled_by cancelled_at cancel_reason) purchase_orders_by [bills:create, inventory:create, oneself, purchasing:approve, purchasing:create] + purchase_orders_guard [bills:create, inventory:create, oneself, owner, purchasing:approve, purchasing:create]',
  'axyon_app quotes':
      'INSERT quotes_guard [invoices:create, invoices:edit, oneself] · UPDATE (status responded_at responded_name responded_via invoice_id) quotes_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app receipts':
      'INSERT receipts_recorded_by [oneself, payments:create] · UPDATE (reversed_at reversed_by reversal_reason reversal_entry_id) receipts_reversal [oneself, payments:edit]',
  'axyon_app recurring_invoice_drafts':
      'INSERT recurring_invoice_drafts_guard [invoices:create, invoices:edit, oneself] · UPDATE (status invoice_id decided_by decided_at) recurring_invoice_drafts_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app recurring_invoices':
      'INSERT recurring_invoices_guard [invoices:create, invoices:edit, oneself] · UPDATE (next_date made_count status updated_at ended_by ended_at) recurring_invoices_guard [invoices:create, invoices:edit, oneself]',
  'axyon_app role_permissions':
      'INSERT role_permissions_owner_only [owner] · UPDATE role_permissions_owner_only [owner] · DELETE role_permissions_owner_only [owner]',
  'axyon_app roles':
      'INSERT roles_owner_only [owner] · UPDATE roles_owner_only [owner] · DELETE roles_owner_only [owner]',
  'axyon_app stock_counts':
      'INSERT stock_counts_guard [inventory:approve, inventory:create, oneself, owner] · UPDATE (status counted_on reason lines value_minor net_value_minor submitted_at decided_by decided_at decision_note journal_entry_id) stock_counts_guard [inventory:approve, inventory:create, oneself, owner]',
  'axyon_app stock_locations':
      'INSERT stock_locations_guard [inventory:edit, oneself, settings:edit] · UPDATE (name kind active) stock_locations_guard [inventory:edit, oneself, settings:edit]',
  'axyon_app stock_movements':
      'INSERT stock_movements_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, oneself, owner]',
  'axyon_app stock_settings':
      'INSERT stock_settings_guard [owner] + company_isolation [oneself, settings:edit] · UPDATE (enabled valuation allow_negative updated_by updated_at) stock_settings_guard [owner] + company_isolation [oneself, settings:edit]',
  'axyon_app stock_values':
      'INSERT stock_values_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, owner] · UPDATE (quantity value_minor layers last_receipt updated_at) stock_values_guard [inventory:approve, inventory:create, invoices:create, invoices:edit, owner]',
  'axyon_app suppliers':
      'INSERT suppliers_guard [bills:create, bills:edit, oneself] · UPDATE (name country kra_pin tax_id email phone contact_name resident wht_category default_account payment_terms_days notes archived_at updated_at) suppliers_guard [bills:create, bills:edit, oneself]',
  'axyon_app task_comments':
      'INSERT comment_create [oneself]',
  'axyon_app tasks':
      'INSERT task_create [oneself, projects:create] · UPDATE (project_id title description assignee_id due_date priority status checklist completed_at updated_at) tasks_guard [oneself, projects:create, projects:edit] + task_update [oneself, projects:create, projects:edit]',
  'axyon_app ticket_events':
      'INSERT ticket_events_guard [oneself]',
  'axyon_app ticket_messages':
      'INSERT ticket_messages_guard [desk:create, desk:edit, oneself] · UPDATE (removed_at removed_by) ticket_messages_guard [desk:create, desk:edit, oneself] + ticket_messages_removed [oneself]',
  'axyon_app ticket_removed_words':
      'INSERT NOTHING',
  'axyon_app tickets':
      'INSERT tickets_1_guard [clients:view, desk:create, desk:edit, oneself] + tickets_2_keep [oneself] + tickets_events [oneself] + company_isolation [desk:view, oneself] · UPDATE (client_id contact_id subject priority status assignee_id group_name category merged_into) tickets_1_guard [clients:view, desk:create, desk:edit, oneself] + tickets_2_keep [oneself] + tickets_events [oneself] + company_isolation [desk:view, oneself]',
  'axyon_app time_bills':
      'INSERT time_bill_access [invoices:create] · UPDATE (status invoice_id) time_bill_access [invoices:create] · DELETE time_bill_access [invoices:create]',
  'axyon_app time_entries':
      'INSERT time_create [oneself, projects:edit] · UPDATE (project_id task_id entry_date hours note billable time_bill_id invoice_id updated_at) time_entries_guard [invoices:create, oneself, projects:edit] + time_update [invoices:create, oneself, projects:edit] · DELETE time_entries_guard [invoices:create, oneself, projects:edit] + time_delete [oneself, projects:edit]',
  'axyon_app vehicle_fuel':
      'INSERT vehicle_fuel_add [assets:create, oneself]',
  'axyon_app vehicle_trips':
      'INSERT vehicle_trips_add [assets:create, oneself]',
  'axyon_app vehicles':
      'INSERT vehicles_add [assets:edit, oneself] · UPDATE (registration logbook_number make_model inspection_due service_due_on service_due_km odometer_km rate_per_km_minor updated_by updated_at) vehicles_change [assets:create, assets:edit, oneself]',
  'axyon_app wht_certificates':
      'INSERT wht_certificates_guard [oneself, payments:create]',
  'axyon_auth recovery_codes':
      'INSERT NOTHING · UPDATE (used_at) NOTHING · DELETE NOTHING',
  'axyon_auth sessions':
      'INSERT NOTHING · UPDATE NOTHING',
  'axyon_auth user_audit_log':
      'INSERT NOTHING',
  'axyon_auth user_credentials':
      'INSERT NOTHING · UPDATE NOTHING',
  'axyon_provisioner accounts':
      'INSERT accounts_guard [owner]',
  'axyon_provisioner audit_log':
      'INSERT audit_log_who [member, oneself, owner]',
  'axyon_provisioner companies':
      'INSERT NOTHING',
  'axyon_provisioner invitations':
      'UPDATE (accepted_at accepted_user_id) invitations_guard [oneself, owner, users:create, users:delete, users:edit]',
  'axyon_provisioner memberships':
      'INSERT memberships_guard [oneself, owner, users:delete, users:edit] · UPDATE (role_id status) memberships_guard [oneself, owner, users:delete, users:edit]',
  'axyon_provisioner money_accounts':
      'INSERT money_accounts_founding [a new company] + money_accounts_owner [oneself, owner]',
  'axyon_provisioner private_deployment':
      'INSERT NOTHING',
  'axyon_provisioner role_permissions':
      'INSERT role_permissions_owner_only [owner]',
  'axyon_provisioner roles':
      'INSERT roles_owner_only [owner]',
  'axyon_provisioner subscriptions':
      'INSERT NOTHING',
  'axyon_provisioner user_credentials':
      'INSERT NOTHING',
  'axyon_provisioner users':
      'INSERT NOTHING',
  'axyon_provisioner workspaces':
      'INSERT NOTHING',
};

/**
 * What no guard asks the person about, why, and who accepted that. Nothing goes in here because it is
 * inconvenient: a table a person's action writes belongs behind a guard.
 */
const REVIEW = 'Waiting: the security review of the table guards’ pull request, then Theo';
const SIGN_IN = 'Sign-in itself, before anyone is known. This role alone holds it, and the app’s role can’t. ';
const SIGN_UP = 'Written when a company signs up or someone joins, before anyone is known. ';
export const NO_PERSON: Record<string, { why: string; accepted: string }> = {
  'axyon_app ticket_removed_words': { why: 'Written by a trigger alone, when a message is removed (0044): ticket_removed_words_guard refuses any statement of a person’s own.', accepted: REVIEW },
  'axyon_auth recovery_codes': { why: SIGN_IN + 'A code is spent once (recovery_codes_spend_only).', accepted: REVIEW },
  'axyon_auth sessions': { why: SIGN_IN + 'A session is made and ended here.', accepted: REVIEW },
  'axyon_auth user_audit_log': { why: SIGN_IN + 'What happened to a person’s own account; never changed.', accepted: REVIEW },
  'axyon_auth user_credentials': { why: SIGN_IN + 'Passwords and the second step.', accepted: REVIEW },
  'axyon_provisioner companies': { why: SIGN_UP + 'A private deployment takes no second one (0010).', accepted: REVIEW },
  'axyon_provisioner private_deployment': { why: SIGN_UP + 'One row, for the one company, never changed (0010).', accepted: REVIEW },
  'axyon_provisioner subscriptions': { why: SIGN_UP + 'Insert only.', accepted: REVIEW },
  'axyon_provisioner user_credentials': { why: SIGN_UP + 'Insert only, one row a person: an existing password can’t be replaced.', accepted: REVIEW },
  'axyon_provisioner users': { why: SIGN_UP + 'Insert only, one account an address.', accepted: REVIEW },
  'axyon_provisioner workspaces': { why: SIGN_UP + 'Insert only.', accepted: REVIEW },
};

/**
 * Tables every member writes in the ordinary course, their own row or one of the company's counters.
 * `own` names whose row it is: the probes use somebody else's, and write in somebody else's name.
 * `insert`: adding one's own is for any member. `columns`: what any member may change.
 */
export const MEMBERS: Record<string, { own?: string; insert?: boolean; columns?: string[]; why: string }> = {
  expense_claim_counters: { columns: ['last'], why: 'The number of one’s own claim: any member hands claims in, and it only moves up by one.' },
  expense_receipts: { own: 'uploaded_by', insert: true, why: 'A photo of a receipt for one’s own claim (0015): any member adds their own.' },
};

/**
 * How a probe of this table is made, where the plain one would not reach the guard. `pick`: which row;
 * `with`: what it changes in it first; `says`: the guard's own words where it looks at the row before the
 * grant. (The grant behind those is proven by hand: money-in, hr-payroll and assets tests.)
 */
export const PROBE: Record<string, { pick?: string; with?: Record<string, unknown>; says?: RegExp }> = {
  pay_run_items: { pick: `run_id in (select id from pay_runs where status = 'draft')`, says: /this pay run is no longer a draft/ },
  pay_run_lines: { pick: `run_id in (select id from pay_runs where status = 'draft')`, says: /this pay run is no longer a draft/ },
  receipts: { pick: 'reversed_at is null', says: /a payment is reversed once, and a reversal stays/ },
  asset_custody: { pick: 'returned_on is null', says: /Someone who has left can't be given equipment/ },
  journal_entries: { with: { entry_date: new Date().toISOString().slice(0, 10), seq: 999_999 }, says: /needs at least two lines/ },
};

/** Functions that write with their owner's rights, by the role that may call them: past every guard and policy, so each says what it does. */
export const DEFINERS: Record<string, string> = {
  'axyon_app free_attachment_space': 'Empties files removed long ago; asks for the company’s owner itself (0023).',
  'axyon_public public_document': 'What a client sees through a link; notes that it was opened (0005, 0012, 0026).',
  'axyon_public public_respond_quote': 'A client’s answer to a quote, by its link (0005).',
  'axyon_worker etims_record_sent': 'What KRA returned for a document that was sent (0026, 0027).',
  'axyon_worker mail_claim': 'Takes the next message to send (0031).',
  'axyon_worker mail_record_failed': 'A message that could not be sent (0031).',
  'axyon_worker mail_record_sent': 'A message that was sent (0031).',
  'axyon_worker worker_claim': 'Takes a job (0027).',
  'axyon_worker worker_finish': 'Finishes a job (0027).',
};

type Make = (x: { company: string; owner: string }) => Record<string, unknown>;
const id = '00000000-0000-4000-8000-000000000001';
const at = '2026-12-01T08:00:00Z';
const bytes = (n: number) => `\\x${'00'.repeat(n)}`;
/** A row for each table the sample company leaves empty, written past the triggers and foreign keys. Its checks still hold. */
export const ROWS: Record<string, Make> = {
  approval_limit_changes: ({ company, owner }) => ({ company_id: company, key: 'journal', from_minor: 0, to_minor: 100, reason: 'For the probe', proposed_by: owner }),
  approval_limits: ({ company }) => ({ company_id: company, key: 'journal', amount_minor: 100 }),
  asset_disposals: ({ company, owner }) => ({ company_id: company, asset_id: id, kind: 'write_off', disposal_date: '2026-12-01', proceeds_minor: 0, vat_code: 'exempt', reason: 'For the probe', requested_by: owner }),
  capitalised_bill_lines: ({ company, owner }) => ({ company_id: company, bill_id: id, line_no: 1, cost_minor: 100, created_by: owner }),
  client_credits: ({ company }) => ({ company_id: company, client_id: id, channel: 'paystack', amount_minor: 100, journal_entry_id: id, arrival_id: id }),
  custody_leaver_overrides: ({ company, owner }) => ({ company_id: company, employee_id: id, reason: 'For the probe', holding: 'A laptop', created_by: owner }),
  document_number_floors: ({ company, owner }) => ({ company_id: company, doc_type: 'invoice', year: 2025, last_used: 5, updated_by: owner }),
  etims_code_fetches: ({ company }) => ({ company_id: company, list: 'codes', mode: 'sandbox', fetched_at: at, rows_kept: 1 }),
  etims_codes: ({ company }) => ({ company_id: company, cls: '10', code: 'U', name: 'Piece' }),
  etims_devices: ({ company }) => ({ company_id: company, mode: 'sandbox', kra_pin: 'P051234567A', branch_id: '00', device_serial: 'AXYON-1' }),
  etims_item_classes: ({ company }) => ({ company_id: company, code: '81111500', name: 'Software' }),
  etims_registered_items: ({ company }) => ({ company_id: company, mode: 'sandbox', item_code: 'KE3NTU0000001', fingerprint: 'x' }),
  etims_settings: ({ company }) => ({ company_id: company }),
  etims_submissions: ({ company, owner }) => ({ company_id: company, mode: 'sandbox', kind: 'sale', invoice_id: id, invc_no: 1, status: 'queued', created_by: owner }),
  expense_receipts: ({ company, owner }) => ({ company_id: company, kind: 'claim', image: bytes(120), width: 200, height: 200, uploaded_by: owner }),
  file_space_policy: ({ company, owner }) => ({ company_id: company, person_daily_bytes: 20_000_000, updated_by: owner }),
  import_batches: ({ company, owner }) => ({ company_id: company, kind: 'clients', file_sha256: bytes(32), row_count: 1, added: 1, skipped: 0, created_by: owner }),
  letterhead_images: ({ company }) => ({ company_id: company, sha256: bytes(32), image: bytes(10), type: 'image/png' }),
  letterheads: ({ company, owner }) => ({ company_id: company, version: 1, first_hash: bytes(32), margins: {}, created_by: owner }),
  mail_settings: ({ company }) => ({ company_id: company }),
  outbound_messages: ({ company, owner }) => ({ company_id: company, kind: 'mail_test', to_address: 'a@b.example', subject: 'Hello', body_text: 'Hello', status: 'draft', created_by: owner }),
  payment_attempts: ({ company }) => ({ company_id: company, invoice_id: id, provider: 'paystack', reference: 'AXP-PROBE-1', amount_minor: 100, status: 'created' }),
  payment_events: ({ company }) => ({ company_id: company, provider: 'paystack', event_key: 'probe', body: {} }),
  payroll_settings: ({ company, owner }) => ({ company_id: company, updated_by: owner }),
  ticket_removed_words: ({ company }) => ({ company_id: company, message_id: id, body: 'x' }),
};
