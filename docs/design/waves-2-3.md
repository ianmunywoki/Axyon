# Axyon waves 2 and 3: the build design

Design by Fable for Theo (AG-07) and Ian · written Thu 17 Dec 2026, rewritten into this repository Tue 22 Dec 2026 after the build machine was replaced · for the Opus builders · no production code in this paper.
Read from `main` at `6aec9fc`, read only. Nothing was run: no tests, no servers.

**Standing.** Ian approved building everything still waiting (Approvals AP-015, 17 Dec 2026) and full use of Fable (AP-016). Every "Decision for Ian" below carries a recommendation. Builders take the recommendation, record it in `docs/DECISIONS.md` and list it under "For Ian" in their report, as the wave 1 common rules say.

## Status of this document

Kept current at every save. Last saved: Tue 22 Dec 2026. **Every section is Done.** Appendix B stays as the summary of the decisions and as the way to redo a section if one is ever lost. What is left is not design: the items in section 16 that need checking against official pages, and Ian's answers in section 14.

| Section | State |
| --- | --- |
| 0 to 2 · Reading guide, what exists, wave 1 changes, rules, W2-00, W2-01 | Done |
| 3 · Gate 2 money with USD | Done |
| 4 · Service desk | Done |
| 5 · Documents and e-signature | Done |
| 6 · Client portal | Done |
| 7 · Wave 3 shared ground and Automation | Done |
| 8 · Report builder and budgets | Done |
| 9 · AI agents | Done |
| 10 · Plans and billing for tenants | Done |
| 11 · Importers | Done |
| 12 to 15 · Plans, review, decisions, risks | Done |
| 16 and 17 · Not verified, sources | Done |
| Appendix A · Every part at a glance | Done |
| Appendix B · How to continue this design (for Opus 5.5) | Done |
| Appendix C · Builder briefs | Done (a brief carries open points until its section is Done) |

---

## 0. How to read this paper

| Section | What it holds |
| --- | --- |
| 1 | What is on `main` today that this design leans on, and what must change in wave 1 before it merges |
| 2 | Rules every wave 2 and wave 3 builder follows, and the two shared-ground parts of wave 2 |
| 3 | Wave 2 · Gate 2 money, the rest: corrections to the 10 Dec paper, USD invoicing, the four builder briefs |
| 4 to 6 | Wave 2 · Service desk · Documents and e-signature · Client portal |
| 7 to 11 | Wave 3 · Shared ground and Automation · Report builder and budgets · AI agents · Plans and billing for tenants · Importers |
| 12 to 15 | The wave plans · the review plan · decisions for Ian in one table · risks |
| 16, 17 | Not verified · Sources |
| Appendix A | Every part with its size, dependencies, migration number and who builds it |
| Appendix B | How to finish any section that is not yet Done |
| Appendix C | A brief for each part, ready for a builder |

Words used the same way throughout:

| Word | Meaning |
| --- | --- |
| **Part** | One branch, one pull request, at most one migration |
| **Build day** | One focused build session, as in the earlier plans |
| **Staff** | A company member: a row in `memberships`, signed in through `sessions` |
| **Portal user** | A client's contact who signs in to the client portal. Never a member |
| **Agent** | An AI agent: a `users` row with `is_agent = true` and its own role |
| **Platform staff** | RADD people who run Axyon as a service for tenants |
| **Definer function** | A `SECURITY DEFINER` SQL function with one narrow purpose, in the style of `link_for` and `payment_hook_company` |
| **Guard** | A database trigger that repeats a rule the API already checks |

---

## 1. What exists, and what should change in wave 1 before it merges

### 1.1 What this design leans on (read in the code on 17 Dec)

- **Roles** (`services/permissions.ts`, migration 0024): Owner, Accountant, Billing, Purchases, HR, Project manager, Sales, Viewer, Employee. `MODULES`, `EDITABLE_GRANTS`, `RESERVED_GRANTS`, `DUTY_CONFLICTS`. Only grants with scope `all` count, in `loadActor` and in `app_can()` (0021). The company's owner (`companies.owner_user_id`) is more than a partner holding the Owner role.
- **Co-signed limits** (`services/limits.ts`, tables `approval_limits` and `approval_limit_changes`, guards `guard_limit_change` and `guard_approval_limit`). The key list is a check constraint. Wave 1 sets it to `('journal', 'stock_adjustment', 'asset_capitalisation')`.
- **Database helpers that already exist**: `app_company_id()`, `app_user_id()`, `app_can(module, action)` (0015, last re-created in 0021), `app_user_can()` (0012, older: it ignores scope, do not use it in new guards), `app_is_company_owner()` (0016), `is_schema_admin()` (0004).
- **Money in** (0012, `services/money-in.ts`, `recordReceipt` in `invoicing.ts`): the payment sheet, a required reference, a one-time key per submission, `sameTransfer`, receipt numbers (RCT-2026-0001), reversal with `payments:edit`, Wise as a channel with account 1035, the Money in page with the Arrivals picture (`components/viz/Arrivals.tsx`), online payments held for review with "Record it" and "Nothing to record".
- **Online payments are off unless the server says on** (`AXYON_ONLINE_PAYMENTS`). While off, the pay routes and both webhooks are not registered at all.
- **Client links** (0005, 0012): `document_links`, `link_for`, `public_document`, `public_respond_quote`, run as `axyon_public`.
- **Files** (0020, 0023): `attachments` and `attachment_blobs`, type by content, 10 MB a file, 2 GB a company, a daily share per person, soft removal, an audit row for every upload, removal and document download.
- **Imports** (0013, `services/imports.ts`, `services/csv.ts`): check then confirm with a fingerprint, `import_batches`, KES only, opening balances reversible.
- **Recurring invoices** (0019): a scheduler inside the API process (`startRecurringScheduler`) that makes drafts. A person issues each draft.
- **The activity stream** (`activity_events`, 0001): the table exists, but almost nothing writes to it. `audit()` takes an optional event and few callers pass one. Automation (section 7) has to fill this in.
- **No email leaves Axyon today.** Invitations and client links are copied by a person. There is no mail library in `packages/api/package.json`. Wave 2 adds this (part W2-01).
- **No PDF is made on the server today.** Invoices, receipts and statements are print pages. Signing (section 5) needs a real file, so it adds a PDF writer.
- **Tests**: 918 on `main`. They run on PGlite with one connection. CI has no PostgreSQL service, so no race test has run on real PostgreSQL in CI.

### 1.2 What wave 1 is assumed to deliver

As briefed in `/tmp/specs/wave1_briefs.md`: 0025 payroll rules (rule pack KE-PAYROLL-2026.03) and a public holiday list; 0026 eTIMS with an outbox, `runEtimsSender(deps)` for the worker and `sendEtimsQueue(deps, companyId)` for "Send now", reporting USD invoices in KES at a recorded rate; 0027 arrivals, money accounts, the `banking` permission and the worker; 0028 products, stock and purchase orders; 0029 fixed assets. On 22 Dec, 0025 and 0026 are open pull requests (46 and 47) and the other three are being rebuilt.

### 1.3 Changes wave 1 needs before it merges

| # | Finding | Why it matters | What to do |
| --- | --- | --- | --- |
| C1 | **Three wave 1 migrations rewrite `journal_entries_source_type_check`, each from the same starting list.** 0028 (seen unfinished on 17 Dec) set the list to today's plus `stock`. 0029 adds `asset` and `depreciation`. 0027 adds its own. Applied in order, the last one wins and drops the others' values | After the merge, stock or arrival postings would be refused by the database, or the last migration would fail on rows already posted. The wave 1 rules fixed this for the limit keys but not for this list | Every wave 1 migration that touches the list sets it to exactly: `('invoice', 'receipt', 'settlement', 'bill', 'bill_payment', 'payroll', 'journal', 'reversal', 'credit_note', 'opening', 'petty_cash', 'transfer', 'expense_claim', 'other_receipt', 'bank_charge', 'refund', 'credit_applied', 'stock', 'asset', 'depreciation')`. The `SourceType` union in `packages/ledger/src/types.ts` gets the same values. Theo checks this at integration |
| C2 | 0026 (as seen on 17 Dec) puts the rate for a foreign-currency invoice in columns named `etims_rate`, `etims_rate_source`, `etims_rate_date`, `etims_rate_by` | Wave 2 makes that rate the invoice's one rate of record for the books, the document and eTIMS. Two names for one rate invites two rates | Name them `fx_rate`, `fx_rate_source`, `fx_rate_date`, `fx_rate_by` before 0026 merges. If it has merged, part FX-2 renames them and updates `services/etims.ts` in the same pull request |
| C3 | The `banking` grants were designed on 10 Dec, before Billing and Purchases existed | Least privilege under the new roles | `SYSTEM_ROLES`: Accountant `banking:view`, `banking:create`, `banking:edit`; Viewer `banking:view`; nobody but Owner gets `banking:approve`. The rest get nothing. Money accounts are written by the company's owner alone, with a guard like `assert_payment_owner` |
| C4 | Two schedulers would run in the API process: the worker (0027) and `startRecurringScheduler` | Two timers, two locks, two places to look when something did not run | The worker takes over the recurring job. It exposes one way to register a job: a name, an interval, a "what is due" definer function, and a handler run once per company in `inCompany`. `runEtimsSender` registers the same way |
| C5 | `client_credits.channel` allows `bank`, `mpesa`, `paystack` only | A Wise overpayment cannot be held as credit | 0027 widens it to include `wise` |
| C6 | The public holiday list (0025) lives in the payroll rule pack | The service desk's working hours need the same list | Export it from the ledger package as one function, `kenyaPublicHolidays(year)`, with its sources |
| C7 | No race test runs on real PostgreSQL | The 10 Dec paper lists 20 money races. PGlite cannot show them | W1-C adds a CI job with a PostgreSQL 17 service that runs only the files named `*.race.test.ts`. If W1-C does not, W2-00 does |

C1 and C2 block the merge. C3 to C7 are cheap now and dearer later.

---

## 2. Rules for waves 2 and 3, and the shared ground of wave 2

### 2.1 Rules every builder follows

`/tmp/specs/wave1_common.md` stays binding, word for word, with these additions.

1. **Shared lists are set once per wave.** Check-constraint lists that several parts need (approval limit keys, journal source types) are set by the wave's shared-ground part and by nobody else. A part that needs a new value asks Theo, who adds it to the shared-ground part.
2. **A migration never re-creates a function that another open branch re-creates.** Add a new function or a new trigger. The functions with a planned chain of owners: `public_document`: 0026, then FX-2, then PT-2. `app_can`: W3-00 only. `guard_attachment_update`: W2-00, then DOC-1.
3. **Every new table**: `company_id`, row-level security enabled and forced, the `company_isolation` policy, composite foreign keys `(id, company_id)` on every link, grants only to the roles that need them and only on the columns that change, no `DELETE` and a `TRUNCATE` guard where rows are a record. From PT-1 on, a portal policy too (6.4).
4. **Every new public or portal route** goes through a definer function, has a rate limit per address and per token, refuses any path with `%`, and answers the same 404 for "no such thing" and "not yours".
5. **Every outside call** (mail, Wise, Paystack, a model provider) sits behind an interface in `Deps` with a fake for tests. No test and no build session calls a real service.
6. **Secrets a company enters** are sealed with `SecretBox`, bound to the company and the field, written by the owner alone, guarded in the database, and never sent back.
7. **Free text from outside the company** (a client's ticket, a statement line, a signer's name, a document an agent reads) is stored as plain text, shown escaped, never rendered as HTML, never turned into a query, a path or an instruction.
8. **One linked picture per list page**, no KPI tiles, no pies, colour for status only, plain words. Each module names its pictures.
9. **Tests**: every behaviour and every refusal (no permission, other company, bad input, the guard called directly as the database role). Race tests go in `*.race.test.ts`.
10. **Migration numbers are fixed in Appendix A.** A part uses its own number and no other. If a part finds it needs no migration after all, it says so in its pull request and Theo closes the gap by renumbering at integration.

### 2.2 Migration numbers

Wave 2 holds 0030 to 0053 and wave 3 holds 0054 to 0066, one per part as Appendix A lists. Parts with no migration: G2-06, G2-07, G2-09, G2-11, G2-13, G2-15, G2-17, AU-3, RB-2, RB-4, AG-4, TB-5, IM-2, IM-3.

### 2.3 W2-00 · Shared ground (2 days, migration 0030, Fable review)

One builder, merged before any other wave 2 part starts.

**Builds**

1. **Client contacts.** Today a client has one `contact_name`, `email` and `phone`. Tickets, signing and the portal all need named people.
   - `client_contacts`: id, company, client (composite key), name (1 to 120), email (lower case, optional), phone, job title, `is_primary`, `gets` (a set from `quotes`, `invoices`, `statements`, `tickets`), `archived_at`, `created_by`, times. Unique on (company, client, email) among live rows with an email.
   - Grants to `axyon_app`: select, insert, update of the editable columns. No delete: a contact is archived.
   - Guard: insert needs `app_can('clients', 'create')`, update needs `app_can('clients', 'edit')`.
   - Backfill: one primary contact per client that has a contact name or an email, with FORCE lifted inside the transaction as 0024 does. A count check fails the migration if a client with an email ends with no contact.
   - Client page: a "People" card with add, change and archive. `clients.contact_name`, `email` and `phone` stay and mirror the primary contact, so nothing that prints them changes.
2. **Files on more records.** `attachments` gains parent columns `ticket_id`, `ticket_message_id`, `client_id`, `invoice_id`, `quote_id`, `bill_id`, `supplier_id`, and `in_library boolean` (a company file that hangs on no record). The "exactly one parent" check and the three parent functions (`attachment_parent_visible`, `attachment_parent_addable`, `attachment_parent_editable`) are widened. The foreign keys to tickets are added by SD-1, which creates those tables. `guard_attachment_update` is re-created here once.

   | Parent | See | Add | Remove |
   | --- | --- | --- | --- |
   | Client | `clients:view` | `clients:edit` | whoever added it, or `clients:edit` |
   | Invoice, quote | `invoices:view` | `invoices:create` | whoever added it, or `invoices:edit` |
   | Bill, supplier | `bills:view` | `bills:create` | whoever added it, or `bills:edit` |
   | Ticket, ticket message | set by SD-1 | set by SD-1 | set by SD-1 |
   | Library | `documents:view` | `documents:create` | `documents:edit` (set by DOC-1) |

3. **The shared lists for wave 2.**
   - Approval limit keys: `('journal', 'stock_adjustment', 'asset_capitalisation', 'bank_charge_kept', 'fx_writeoff')`. `LIMIT_KEYS` and `DEFAULT_LIMITS` gain `bank_charge_kept` (KES 500) and `fx_writeoff` (KES 5,000).
   - Journal source types: the wave 1 list of C1 plus `fx_revaluation`.
4. **C7**, if wave 1 did not do it: the CI job for race tests on PostgreSQL 17.

**Tests**: the backfill and its count check as an ordinary owner; contacts by role, in the API and against the guard; another company; a file on each new parent by role; the old parents unchanged; the limits page shows the two new limits and a change to each goes through co-signing; `upgrade-backfill.test.ts` still passes.

### 2.4 W2-01 · Messages out and notices (1.5 days, migration 0031, Fable review)

Can be built alongside W2-00. Portal sign-in, signing requests, ticket replies, report delivery and dunning all need to send email, and several modules need to tell a member something inside Axyon.

**Scope**

- In: sending email through the company's own mail server; an outbox with retries; in-app notices that feed Home.
- Deferred: email coming in (through RADD Mail's connector, when RADD Mail v8 has it); SMS and WhatsApp; bounce handling; HTML written by users.

**Data model**

| Table | Key columns | Rules |
| --- | --- | --- |
| `mail_settings` | company (primary key), mode (`off`, `smtp`), host, port (465 or 587), username, `password_sealed`, `from_name`, `from_address`, `reply_to`, `verified_at`, `updated_by` | Written by the company's owner alone (guard). The password column takes sealed values only. Never returned to the browser. Host must be a name, not an address, and must not resolve to a private range when checked at save and at send |
| `outbound_messages` | id, company, kind (closed list), `to_address`, `to_name`, subject (200), `body_text` (plain text, 20,000), `secret_sealed` (a sign-in or signing token, sealed and bound to the message id, wiped on send), related type and id, status (`draft`, `queued`, `sent`, `failed`, `held`), attempts, `next_attempt_at`, `claimed_until`, `last_error` (no secrets), `created_by` (empty for system), times | The app inserts and updates status columns only. No delete. Kinds for wave 2: `portal_sign_in`, `portal_invite`, `signing_request`, `signing_reminder`, `signing_done`, `ticket_received`, `ticket_reply`, `ticket_rating`, `statement`. Wave 3 adds `report_ready`, `reminder`, `dunning`, `support_access` |
| `notices` | id, company, `user_id`, kind (closed list of codes), subject type and id, `params` (ids and numbers only), `created_at`, `read_at` | A member reads their own only: the policy adds `user_id = app_user_id()`. The app updates `read_at` only |

**How it works**

- `Deps.mail` is an interface with one method, `send`. The real one submits over SMTP with TLS and certificate checks on. Tests use a fake. The choice of SMTP library (pinned, no install scripts, maintained) is stated in the pull request and is part of the Fable review.
- A worker job, `mail_out`, sends queued messages every minute, per company, with retries at 1, 5, 30 and 120 minutes, then `failed`.
- With mode `off`, messages are `held`. Every screen that would send still offers "Copy link", as invitations do today. Nothing in wave 2 depends on mail being set up.
- The body is built on the server from a fixed layout per kind. Text from users goes in as text. A token is placed into the body only at send time, from `secret_sealed`.
- Notices: Home's "Needs attention" gains "For you", listing unread notices, newest first, at most ten. No count badge in the rail.

**Permissions**: mail settings are the company's owner's. Settings › Email shows the log of sent and failed messages to the owner: kind, to, time, status. Bodies of sign-in and signing messages are never shown. No new module.

**Security plan**

| Risk | Control |
| --- | --- |
| Header injection | Subject, names and addresses refuse carriage returns and line feeds. Addresses are validated. One recipient per message |
| The mail server setting used to reach inside the network | Host must be a public name. Ports 465 and 587 only. Checked at save and again at each send |
| A token at rest beside the data it opens | Sealed, bound to the message, wiped once sent. The log never shows it |
| Flooding people | 500 messages a company a day and 10 to one address an hour, counted in the database. Over the limit, messages are `held` and the owner is told |
| Personal data in logs | Addresses and bodies are never logged. Errors keep the server's reply code only |
| A member reads another's notices | Policy on `user_id`, tested as the database role |

**Tests**: settings owner only, in the API and against the guard; the password never leaves; a message sends once with two workers; retries and the final failure; held when off; limits; injection attempts refused; a token is not in the row after sending; notices are private; another company.

**Decision for Ian (W2-D1)**: send through the company's own mail server (RADD's, on port 465, from an address such as `accounts@radd.co.ke`) until RADD Mail has its Axyon connector? Recommended: **yes**.

---


## 3. Wave 2 · Gate 2 money, the rest (G2-03 to G2-17, and USD)

The 10 Dec paper (`/tmp/design/gate2_design.md`) stays the base. This section lists what changes in it. Where the two disagree, this section is right.

### 3.1 Scope

- **In the first build**: everything in parts G2-03 to G2-17 of the 10 Dec paper, corrected as 3.3 says; USD invoicing as 3.5 says (which replaces the 10 Dec recommendation D2 and its section 8.5).
- **Deferred**: unchanged from the 10 Dec paper (refunding a paid invoice, Daraja C2B, posting disputes, PDF statements, MT940, OFX), plus what 3.5.8 lists for currencies.

### 3.2 Permissions under today's roles

The 10 Dec table (its section 3.3) used `payments:approve`, which the role editor does not offer, and wrote the limits as fixed amounts. This replaces it.

**Changes to the permission lists**

- `EDITABLE_GRANTS.payments` becomes `view`, `create`, `edit`, `approve`. Words on the Roles page: "Approve money-in decisions that need a second person, and refunds".
- `EDITABLE_GRANTS.banking` (from W1-C): `view`, `create`, `edit`, `approve`.
- New `DUTY_CONFLICTS`:

| Id | Needs | Level | Words |
| --- | --- | --- | --- |
| `approve-own-money-in` | `payments:create`, `payments:approve` | stopped | Confirms money in and approves it. Axyon stops anyone approving their own. |
| `import-and-confirm` | `banking:create`, `payments:create` | watch | Imports bank statements and confirms payments from them. |
| `check-own-statements` | `banking:create`, `banking:approve` | watch | Imports bank statements and marks the account as checked. |
| `refund-what-you-received` | `payments:create`, `payments:approve` | stopped | Records money in and refunds clients. Axyon stops anyone refunding a credit they confirmed. |

**Default grants** (least privilege; Owner has everything)

| Role | payments | banking |
| --- | --- | --- |
| Accountant | view, create | view, create, edit |
| Billing | view | none |
| Purchases, HR, Project manager, Sales, Storekeeper, Employee | none | none |
| Viewer | view | view |

**Who may do what**

| Action | Needs | Second person? |
| --- | --- | --- |
| See Received and To confirm | `payments:view` | |
| See statements and reconciliation | `banking:view` | |
| Confirm to one or several invoices, to client credit, or as "same payment" | `payments:create` | No |
| "Bank kept a charge" | `payments:create` | Yes, when the charge is over the company's `bank_charge_kept` limit (starts at KES 500) or over 1% of the arrival, unless the owner does it |
| Other money in | `payments:create` | Yes, when the amount is at or over the company's `journal` limit, or the reason is one of: money from a director, a loan received, share capital, a refund from KRA. Unless the owner does it |
| Exchange shortfall written off | `payments:create` | Yes, over the company's `fx_writeoff` limit (starts at KES 5,000) or over 2%, unless the owner does it |
| Park | `payments:create` | No |
| Set aside | `payments:create` and `banking:edit` | No. Closed reasons only |
| Approve or decline | `payments:approve`, and not the person who prepared it | |
| Undo a confirmation | `payments:edit` (Owner by default), as reversing a payment today | |
| Use a client's credit on an invoice | `payments:create` | No |
| Refund a client's credit | `payments:approve`, and not the person who confirmed the arrival that made the credit, unless the owner | |
| Import a statement, save a mapping | `banking:create` | |
| Match, unmatch, book charges, withdraw an import | `banking:edit` | |
| Mark a period checked | `banking:approve` (Owner by default) | With the company setting on, not the person who imported the period's statements |
| Undo a check | The company's owner, with a reason | |
| Money accounts, Wise settings, the live switch, currencies | The company's owner. A current authenticator code for Wise and the live switch | |
| Enter the day's exchange rate | `invoices:create` or `payments:create` | A rate more than 5% away from the last one must be typed twice. More than 20% away: the owner only |
| Approve a month-end revaluation | `journals:approve`, and not the person who prepared it, unless the owner | |

All three limits change only through co-signing (`services/limits.ts`). The percentages are fixed in code. AI agents never count as a second person.

### 3.3 Corrections to the 10 Dec paper, part by part

**For every part**

| # | The 10 Dec paper said | Today | Do this |
| --- | --- | --- | --- |
| A1 | "A function `app_can(module, action)`" is new | It exists (0015, re-created in 0016, 0018, 0021) and reads scope `all` only | Use it. Never re-create it in wave 2. Do not use `app_user_can` (0012) |
| A2 | Wise as a channel and account 1035 are to be added | Both exist (0012). `CONTROL_ACCOUNTS` already has 1035 | Do not add them again. W1-C adds 2025 and 2030 to `CONTROL_ACCOUNTS` |
| A3 | `JOURNAL_APPROVAL_LIMIT` of KES 250,000 | The company's own limit: `approvalLimit(sql, 'journal')` | Read the limit, never the constant |
| A4 | Owner, Accountant, Viewer | Nine standard roles (ten with wave 1's Storekeeper), the owner's own roles, and an access matrix test that fails when a route has no row | Every new route gets a row in `test/access-matrix.test.ts`; every new page goes in its page map and in `lib/access.ts` |
| A5 | "Undo in a locked period is dated today" | Reversing a payment in a locked period is **refused** today ("The owner can reopen them first"), and that choice is on Ian's list | Keep one rule: refuse. A provider payment that *arrives* for a locked date is still dated today, as `settle()` does |
| A6 | The worker has its own timers per job | One worker, with jobs registered | Each part registers its job and its "what is due" function. No `setInterval` outside the worker |
| A7 | Races to be tested on real PostgreSQL "if CI has one" | CI has none | Race tests go in `*.race.test.ts` and run in the PostgreSQL 17 job |
| A8 | Home's "payments to check" | `ATTENTION_ORDER` in `home.ts`, one item per kind, wording by pattern | Add kinds there: `arrivals_to_confirm`, `settlement_held`, `statement_unexplained`, `money_in_waiting_approval`. Never one's own to approve |
| A9 | Control accounts decide when "other money in" needs approval | `CONTROL_ACCOUNTS` does not hold 2300, 2400, 3000 or 1170 | The rule is by **reason**, as the table in 3.2 says, plus the journal limit |

**Part by part**

| Part | Correction |
| --- | --- |
| **G2-03** Paystack live | (1) The company's live switch sits under the server's `AXYON_ONLINE_PAYMENTS`. The checklist gains a first line, "This server allows online payments", and nothing can go live while it is off. (2) F1 is still open in the code (`settle()` posts in test mode; DECISIONS 10 Dec says so). Add `payment_attempts.mode` (`test`, `live`), set when the attempt is made, and never post when it is `test`. (3) The step-up reuses the authenticator check behind `regenerateRecoveryCodes`. A wrong code counts toward the existing lock. (4) "The owner" is `companies.owner_user_id`, checked by `assert_payment_owner`, not a partner. (5) An unknown paid charge becomes an arrival through M-B's `createArrival`, not through `review()`. (6) The payout account is a `money_accounts` row from W1-C |
| **G2-04** Settlements | (1) `paystackSettlementEntry` still exists and nothing calls it: use it. (2) Source type `settlement` is already allowed. (3) A held settlement raises Home's `settlement_held` for people with `payments:view`, not a To confirm row. (4) The hourly poll is a worker job |
| **G2-05** Inbox, part 1 | (1) Online payments held for review already have a list (`GET /payments/review`), "Record it" and "Nothing to record" (`POST /payments/review/:id/dismiss`). Migration 0034 turns every attempt still in `needs_review` into an arrival in `to_confirm`. The two routes stay for one release as thin calls into the inbox: "Record it" is "same payment" or "one invoice", and dismiss takes one of the closed set-aside reasons. The note on the Invoices page goes. (2) `sameTransfer` on the payment sheet keeps working: it adds a receipt to the arrival that already holds the reference. (3) A payment typed by hand for more than is owed is refused today. With arrivals it is allowed as "invoice paid, the rest to the client's credit". (4) Receipts written by a person must be in that person's name (`guard_receipt_insert`). A confirmation writes receipts in the confirmer's name. (5) `document_events` has a fixed list of kinds as well as of document types. 0034 widens `kind` with `arrived`, `confirmed`, `parked`, `set_aside`, `approved`, `declined`, `undone`, `matched`. (6) Billing holds `payments:view` only: it sees To confirm with no buttons. (7) The guards for arrival state changes go in 0034 |
| **G2-06** Inbox, part 2 | (1) Limits and approval as 3.2. (2) Undo follows today's reversal: `payments:edit`, refused with a withholding certificate, refused in a locked period. (3) No migration: 0027 and 0034 carry the columns |
| **G2-07** To confirm on screen | The Money in page, the payment sheet and the Arrivals picture exist. Build into them. Read `packages/web/AGENTS.md` first |
| **G2-08** Client credit | (1) Starting a refund needs `payments:approve` and the duty rule in 3.2, in the API and in a guard. (2) A receipt with channel `credit` gets no RCT number and is left out of `listPayments` totals, the 30-day figure and the Arrivals picture. (3) `createCreditNote` still refuses a paid invoice, so D12 stands |
| **G2-09** Pasting, and the picture | The Arrivals picture is already built (`components/viz/Arrivals.tsx`). This part adds the four marks (expected, arrived, recorded, checked) and expected invoices to it. It does not rebuild it. Pasting is unchanged |
| **G2-10** Statement import | (1) Money account settings are W1-C's. This part adds only hint words and the opening date if 0027 left them out. (2) `services/csv.ts` is a strict reader for Axyon's own templates. Bank files are not strict, so the browser reader and "rows of text" stay. Do **not** apply the import tool's rule that refuses a cell starting with `=`, `+`, `-` or `@`: bank text may honestly start that way. Store it as text and neutralise it on the way out. (3) F6 is confirmed still open: `downloadCsv` in `packages/web/lib/periods.ts` tests only the first character. Fix it in the one export helper. (4) The opening date is `import_batches.opening_date` of the live opening balances. (5) Rate limits use the limiter's per-person, per-company families, as imports do |
| **G2-11** Matching engine | Lives beside `posting.ts`, exported from the ledger package. It reuses `matchReceipt` and `matchPayment`. For a USD invoice it is given the amounts in the invoice's currency (3.5) |
| **G2-12** Applying matches | (1) Step 1 ("already in the books?") must also see money out that Axyon already holds with a reference: `bill_payments`, paid `expense_claims`, `payroll_payments`, petty cash top-ups (source `transfer`). (2) Guards use `app_can('banking', 'edit')`. System links run with no person set |
| **G2-13** Money out | (1) Paying a bill from a statement line needs `bills:approve` **and** the 0024 rule: not the person who recorded the bill, unless the owner. (2) "Anything else" uses `journal_requests`, with the company's journal limit |
| **G2-14** Reconciliation | (1) The month-end close (0019) has a step `bank_mpesa` that takes typed figures. It now fills itself from `reconciliations` and is done when every money account with movements is checked to the month's end. (2) The new "checked period" error code is handled wherever `PERIOD_LOCKED` is handled. (3) The "needs a second person" setting is the owner's to change, and audited |
| **G2-15** Excel | `filetype.ts` already tells Office files apart by reading the ZIP directory without unpacking. Mirror that logic in the browser for refusing `.xlsm` and `.xls` |
| **G2-16** Wise, part 1 | (1) The Wise hook must not hang on `AXYON_ONLINE_PAYMENTS`: Ian wants Wise early and online payments off. A new server setting, `AXYON_WISE_HOOK` (`on`, `off`; unset is off; anything else stops the API). While off, the hook route is not registered. A Wise statement by hand needs no setting. (2) One Wise money account per currency, USD first. (3) `payment_events.provider` gains `wise` |
| **G2-17** Wise, part 2 | Rewritten by 3.5.6. The "KES-equivalent account" idea is dropped |

### 3.4 Decisions D1 to D12

Taken as recommended on 10 Dec, with two changes.

| # | Default the builders take |
| --- | --- |
| D1 | Axyon never records a payment against an invoice by itself from a statement or a Wise message. It links by itself only what is already in the books |
| D2 | **Replaced by 3.5**: USD invoices, real USD balances, realised and month-end differences |
| D3 | As the table in 3.2 |
| D4 | One person may import, confirm and check, and the report says so. The "second person" setting is there to switch on |
| D5 | Statement files are not kept. The rows, the name, the size and the SHA-256 are |
| D6 | No PDF statements |
| D7 | Bank charges are booked in bulk with one click, never by Axyon alone |
| D8 | Test payments never touch the books |
| D9 | AI agents propose and a person confirms (section 9 builds the queue) |
| D10 | **Changed**: the caps are co-signed limits (`bank_charge_kept`, `fx_writeoff`), starting at KES 500 and KES 5,000. The 1% and 2% stay fixed |
| D11 | No MT940 or OFX until a tenant's bank supplies one |
| D12 | Refunds cover a client's credit only |

### 3.5 USD invoicing

RADD invoices some clients in USD and has done so before (Ian, 17 Dec). The 10 Dec paper put this off. This section designs it.

#### 3.5.1 The rules it follows

- **The books stay in KES.** Kenya's tax law requires records and invoices in Kenya shillings; KRA's guidance is to convert at the Central Bank's rate for the day (sources S1, S2, from wave 1's eTIMS research). The eTIMS sale message has no currency field (S3). Wave 1's connector already reports a USD invoice in KES at a recorded rate.
- **IFRS for SMEs, section 30** (S4): a foreign-currency transaction is recorded at the rate on its date; money and receivables in a foreign currency are restated at the closing rate at each reporting date; differences on settlement and on restating go to profit or loss.
- **A rate is never guessed.** It is typed by a person, or read from the Central Bank by Axyon. The Central Bank's page publishes daily indicative rates but documents no feed for programs (S5), so the first build takes typed rates only (3.5.8).

#### 3.5.2 The one design choice that keeps this safe

**Every existing money column stays in KES.** `invoices.net_minor`, `vat_minor`, `gross_minor`, `credited_minor` and `receipts.amount_minor` keep meaning KES cents. The foreign amounts are added beside them. So every total, list, report, Home figure, aged-debt table and the client link that exists today stays right without being touched, and a query that forgets about currencies is still right in KES.

The other way round (amounts in the document's currency, KES beside them) would make every existing sum wrong for a USD invoice until each was found and changed. That is how money goes missing.

#### 3.5.3 Data model

| Table | Change | Rules |
| --- | --- | --- |
| `company_currencies` (FX-1) | company, currency (`USD` only for now, by check), `payment_instructions` (500), `default_money_account_id`, `enabled_by`, `enabled_at` | The company's owner alone (guard). A row here is what switches USD on. KES needs no row |
| `fx_rates` (FX-1) | id, company, currency, `rate_date`, version, rate `numeric(18,6)` (KES for one unit; over 0, under 1,000,000), source (`entered`, `cbk`), note (100), `entered_by`, `entered_at` | Insert only. No update, no delete, `TRUNCATE` refused. Unique (company, currency, date, version); the highest version is the day's rate. A new version changes nothing already issued. Guard: `invoices:create` or `payments:create`; the 5% and 20% rules of 3.2 |
| `journal_lines` (FX-1) | `fx_currency char(3)`, `fx_amount_minor bigint` (over 0) | Both or neither. A line on the ledger account of a money account whose currency is not KES **must** carry them in that currency (guard). A line on 1100 or 2000 **may** carry them. Any other line must not |
| `money_accounts` (FX-1) | the currency check is widened to `KES`, `USD` | One money account, one currency, one ledger account. "Bank, USD account" is 1015; "Wise" (USD) is 1035. A second foreign account needs its own ledger account, added by the owner |
| `clients` (FX-2) | `default_currency char(3) not null default 'KES'` | Must be KES or an enabled currency |
| `quotes`, `invoices`, `credit_notes` (FX-2) | `currency` (invoices has it already), `fx_net_minor`, `fx_vat_minor`, `fx_gross_minor`, and on invoices `fx_rate`, `fx_rate_source`, `fx_rate_date`, `fx_rate_by`, `fx_credited_minor` | Check: currency is KES and every `fx_` column is empty, or currency is not KES and every one is filled. Each line in `lines` carries its foreign unit price, net and VAT beside the KES ones. A credit note takes its invoice's currency and rate. Never changed after issue |
| `receipts` (FX-3) | `fx_currency`, `fx_amount_minor`, `fx_rate`, `fx_diff_minor bigint not null default 0` (signed: a gain is positive) | `amount_minor` keeps its meaning: what this receipt settles on the invoice, in KES **at the invoice's rate**. The cash value in KES is `amount_minor + fx_diff_minor`. Never changed |
| `fx_revaluations` (FX-4) | company, `period_end`, rate id, figures (json: per account and for receivables, foreign balance, KES carried, KES at closing rate), `entry_id`, `reversal_entry_id`, `prepared_by`, `approved_by`, status (`prepared`, `posted`, `undone`) | Unique (company, period end) among live rows. `approved_by <> prepared_by` unless the owner |

Arrivals (0027) already have foreign currency, foreign amount, rate and rate source columns and the allocation kind `fx`. They come into use here. The places that show "money received" (`listPayments`' rows, its 30-day figure and its per-day figures, the receipt page, a client's payments) use `amount_minor + fx_diff_minor`.

#### 3.5.4 How each thing posts

Worked example: an invoice for USD 1,000.00 with no VAT, issued 3 Dec at 129.0000; paid 17 Dec when the day's rate is 131.0000.

| Event | Entry | Records |
| --- | --- | --- |
| **Issue a USD invoice** | Dr 1100 KES 129,000 (line carries USD 1,000.00), Cr revenue KES 129,000. With VAT: each line's KES net and KES VAT are the foreign amounts times the rate, rounded half up to the cent, line by line; Cr 2100 for the KES VAT | `gross_minor` 12,900,000; `fx_gross_minor` 100,000; `fx_rate` 129.000000. eTIMS, when on, is sent the KES amounts as they stand: no second conversion |
| **USD received in a USD account** (Wise or the USD bank account) | Dr 1035 KES 131,000 (line carries USD 1,000.00), Cr 1100 KES 129,000 (carries USD 1,000.00), Cr 4510 Exchange gains, realised KES 2,000. A loss is Dr 7010 | Receipt: `amount_minor` 12,900,000, `fx_amount_minor` 100,000, `fx_rate` 131, `fx_diff_minor` 200,000. Arrival: KES 131,000, with allocations `invoice` 129,000 and `fx` 2,000 |
| **A part payment in USD** | As above for the USD paid. What it settles in KES is the USD paid times the **invoice's** rate. The payment that clears the USD balance settles whatever KES is left, to the cent | So the KES owed reaches nil exactly when the USD owed does |
| **KES received for a USD invoice** | The person says how many USD it settles; Axyon proposes KES ÷ the day's rate. Dr bank KES received, Cr 1100 USD settled × invoice rate, difference to 4510 or 7010 | Same receipt columns |
| **USD received for a KES invoice** | Dr 1035 at the day's rate; Cr 1100 for that KES value. A shortfall stays owed, or is written off to 7010 under the `fx_writeoff` rule | |
| **The client withheld tax on a USD invoice** | `matchReceipt` is run on the foreign amounts. The tax withheld is booked in KES at the invoice's rate: Dr 1145 or 1150, Cr 1100. No exchange difference on the withheld part | For the accountant to confirm (W2-D4) |
| **A credit note on a USD invoice** | The invoice's entry in reverse, at the invoice's rate. No exchange difference | |
| **Money leaves a USD account for a KES account** (Wise to the bank) | Cr 1035 at the account's **average carrying rate** (its KES balance × USD leaving ÷ its USD balance; all of the KES balance when the USD balance goes to nil). Dr bank for the KES that landed. Dr 6320 for a fee charged in KES. The difference to 4510 or 7010 | Both statement lines match this one entry |
| **A fee or other money out in USD** | Dr the expense at the day's rate. Cr the account at its average carrying rate. The difference to 4510 or 7010 | Needs the day's rate |
| **Month end** (FX-4) | For each foreign money account and for all open foreign invoices together: foreign balance × closing rate, less the KES carried. Dr or Cr the account (or 1100), against 4515 Exchange gains, unrealised or 7015 Exchange losses, unrealised. Source `fx_revaluation`, dated the period's end. **The mirror entry is posted in the same step, dated the next day**, so carrying rates stay historical and realised differences stay simple | One `fx_revaluations` row. Run again only after the owner undoes it, and never in a locked period |

Rules that hold everywhere:

- The rate on an invoice is the day's rate for its issue date. If that date has none, the form asks for it before the invoice can be issued. The rate's date may be up to five days earlier (weekends and holidays), and the invoice records which date was used.
- An invoice's rate is fixed at issue and never recalculated.
- A recurring invoice in USD makes its draft in USD. The person who issues the draft is asked for the rate if the day has none.
- Converting an accepted USD quote makes a USD invoice at the invoice date's rate.
- A client's credit (2025) is always KES. A USD overpayment is held as credit at the day's rate, and using it on a later USD invoice settles KES credit ÷ that invoice's rate.
- Online payments (Paystack, the M-Pesa prompt) are not offered on a USD invoice. The client link shows the currency's "How to pay" text from `company_currencies`.
- Cash-basis reports must count the 4510 and 7010 lines of a receipt entry in the receipt's period. FX-3 carries a test for it.
- On the month-end date, the receivables account in the ledger differs from the aged-debt table by the restating amount. The month-end page names it as one line.

#### 3.5.5 What people see

- **Invoice, quote and credit note forms**: a currency choice when the company has USD on, defaulting to the client's. Under the total: "At 129.0000 (entered by Faith, 3 Dec) that is KES 129,000.00." The rate field shows the day's rate if someone entered one, with a link "See the Central Bank's rates" that opens the Central Bank's page in a new tab.
- **The document** (print page and client link): amounts in USD. A line under the totals for tax: "For tax in Kenya: KES 129,000.00 at KES 129.0000 to the dollar on 3 Dec 2026." With eTIMS on, the control data as wave 1 prints it.
- **Lists** (Invoices, Quotes, Money in, a client's page): the document's own amount with its currency, and the KES amount beside it in the muted ink. Totals are KES and say so.
- **The payment sheet**: for a USD invoice it asks for the amount in USD and the account it landed in, and shows "What will happen": "USD 1,000.00 settles INV-2026-0061 in full. At today's 131.0000 that is KES 131,000, which is KES 2,000 more than the invoice was booked at. The KES 2,000 is recorded as an exchange gain."
- **Statements to a client**: one section per currency.
- **Settings › Currencies** (owner): switch USD on, the "How to pay" text, which account receives USD.
- **Month-end close**: a step "Restate foreign balances", shown only when USD is on, with the closing rate, the figures per account and the two entries it will post.

No new list page, so no new picture. The Arrivals picture tints a foreign arrival the same as its channel and names the currency in the readout.

#### 3.5.6 Wise, part 2 (G2-17), rewritten

- A Wise USD credit becomes an arrival with the USD amount. To confirm it needs the day's rate for the arrival date (asked for once per day, used by every arrival that day). Confirming follows 3.5.4.
- The Wise CSV profile maps the statement's own currency column. A line in a currency the money account does not hold is refused at preview with "This file is for the EUR balance. Choose the Wise EUR account."
- A transfer from Wise to the KES bank follows 3.5.4, with Wise's fee from the statement's fee line.
- The balance check shows three figures per foreign account: the USD balance by the books (the sum of `fx_amount_minor` on the account), the USD balance by the statement, and the KES carried. They must agree in USD to the cent for a period to be marked checked. The KES proof of the 10 Dec paper (6.2) applies to KES accounts only.

#### 3.5.7 Security and integrity

| Risk | Control |
| --- | --- |
| A mistyped rate (12.9 for 129) misstates revenue and VAT | The 5% and 20% rules; the "what will happen" line shows the KES value before saving; rates are versioned and never edited; the audit log names who entered each |
| A rate changed after the fact to move a gain | A rate row is never updated. An invoice and a receipt copy the rate they used. Month-end restating is prepared by one person and approved by another |
| USD cents summed as KES | The choice in 3.5.2: existing columns stay KES. The database checks the `fx_` columns are all filled or all empty |
| A foreign account that drifts from its statement | Lines on a foreign account must carry the foreign amount (guard), so the USD balance can always be worked out and checked against the statement |
| Rounding that leaves a cent owed forever | The clearing payment settles the KES remainder exactly |
| A race between entering a rate and issuing | The invoice reads the rate inside the company lock and stores the rate row's id |

#### 3.5.8 Smallest correct version, and what is deferred

**In** (parts FX-1 to FX-4, G2-16, G2-17): USD only; rates typed by a person; USD quotes, invoices, credit notes and recurring invoices; USD and KES receipts against them with realised differences; USD money accounts with real USD balances; transfers out; month-end restating with its mirror entry; eTIMS in KES; unpaid USD invoices in the import tool (a `currency` and a foreign amount column beside the KES amount, the rate being the one divided by the other).

**Deferred**

- Reading the Central Bank's rate by program. Build it (about half a day) only after the source is verified: a documented address, its terms, and that the figure matches the published table. Until then source `cbk` is not used.
- Other currencies. The tables take any three-letter code; the checks allow USD only.
- Bills and supplier payments in USD (payables). Bills stay KES: a USD bill is typed at its KES value.
- Project rates and time billing in USD. A USD invoice for time is typed by hand for now.
- A client's credit held in USD. Paystack in USD.
- Restating at dates other than month ends.

**Tests** (across FX-1 to FX-4): each row of 3.5.4 line by line, including the worked example; rounding with VAT on three lines at an awkward rate; the clearing payment; a part payment then the rest at another rate; the withholding variants in USD; every existing invoice and payment test unchanged; a KES-only company never sees a currency field; rate rules at 5% and 20%, in the API and against the guard; a rate row cannot be updated or deleted as `axyon_app`; a foreign-account line without its foreign amount is refused by the database; the average carrying rate over three receipts and two transfers, ending at nil in both currencies; revaluation up, down, its mirror entry, run twice, undone, refused in a locked period, approver not preparer; the cash-basis report with a gain and a loss; eTIMS receives KES; the client link shows USD and the KES line; other company; permissions per role.

### 3.6 The four builder briefs

Each brief is one builder working its parts in the order given. The four run together after W2-00 merges. File ownership stops them colliding: a builder changes only the files its brief owns and calls the others through the functions named.

| Brief | Parts, in order | Days | Migrations | Owns (others call, never edit) |
| --- | --- | --- | --- | --- |
| **M-A · Paystack and credit** | G2-04, G2-03, G2-08 | 4 | 0033, 0032, 0035 | `services/payments.ts`, `payments/providers.ts`, new `services/settlements.ts`, new `services/credits.ts`, Settings › Online payments |
| **M-B · The inbox** | G2-05, G2-06, G2-07, G2-09 | 5 | 0034 | `services/arrivals.ts` (from W1-C), new `services/inbox.ts`, the Money in page, the payment sheet, the Arrivals picture. Exposes `createArrival`, `addEvidence`, `confirmArrival`, `undoArrival` |
| **M-C · Statements and checking** | G2-10, G2-11, G2-15, G2-12, G2-13, G2-14 | 9.5 | 0036, 0037, 0038 | new `services/statements.ts`, `packages/ledger/src/matching.ts`, new `services/reconcile.ts`, the statement and reconciliation pages, the one CSV export helper |
| **M-D · Currencies and Wise** | FX-1, FX-2, FX-3, FX-4, G2-16, G2-17 | 9 | 0039 to 0043 | new `services/fx.ts`, new `services/wise.ts`, `postEntry` and `postEntries` in `books.ts` (the two new line columns), the currency parts of `invoicing.ts`, `quotes.ts`, `recurring.ts`, new `fxReceiptEntry` and `fxTransferEntry` in `posting.ts` (never edit `receiptEntry`) |

**Order and hand-offs**

| When | What must be merged | Why |
| --- | --- | --- |
| Before M-A starts G2-03 | G2-05 (M-B) | Unknown charges and held payments become arrivals through M-B's functions |
| Before M-C starts G2-12 | G2-06 (M-B) | Statement lines become arrivals with every outcome available |
| Before M-D starts FX-3 | G2-06 (M-B) | USD receipts go through `confirmArrival` |
| Before M-C starts G2-14 | FX-1 (M-D) | The reconciliation proof must know an account's currency |
| Before M-D starts G2-17 | G2-13 (M-C) | Transfers out pair two statement lines |

M-C does G2-15 (Excel) third so that it never waits on M-B. Total: **27.5 build days** in four briefs, about 10 working days end to end.

**Review**: Fable reviews G2-03, G2-04, G2-05, G2-06, G2-08, G2-10, G2-12, G2-13, G2-14, G2-15, G2-16, G2-17 and FX-1 to FX-4 before merge. G2-07, G2-09 and G2-11 go to a cheaper independent reviewer, as on 10 Dec.

### 3.7 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W2-D2 | Build USD invoicing as 3.5: KES books, USD on the document, typed rates, realised and month-end differences | **Yes** |
| W2-D3 | Who types the day's rate: anyone who may issue invoices or record payments, from the Central Bank's published table, with the 5% and 20% checks | **Yes**, until reading it by program is verified |
| W2-D4 | Tax a client withholds on a USD invoice is booked at the invoice's rate | **Yes, for the accountant to confirm before the first one is recorded** |
| W2-D5 | Month-end restating is prepared by one person and approved by another, the owner excepted | **Yes** |
| W2-D6 | The Wise hook has its own switch (`AXYON_WISE_HOOK`), separate from online payments | **Yes** |
| W2-D7 | `banking:approve` (mark an account checked) and `payments:approve` stay with the Owner by default | **Yes** |

---


## 4. Wave 2 · Service desk

On screen it is called **Help desk**. A ticket is a "request".

### 4.1 Scope

- **In the first build**: requests raised by staff and (through section 6) by a client's portal user; four priorities; a response target and a resolution target per priority, counted in working hours and skipping Kenyan public holidays; support plans that tie a client to a recurring invoice and set their targets and included hours; assignment; escalation by the worker; canned replies; a knowledge base, for staff and for clients; a satisfaction rating; time on a request going to the timesheet and to time billing; a monthly service report per client.
- **Deferred**: requests by email (when RADD Mail's connector exists; the hook is described in 4.5); maintenance schedules; chat; teams with their own queues beyond one free-text "group"; a knowledge base on the open web.

### 4.2 Data model

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `desk_settings` (SD-2) | company (primary key), working hours per weekday (start and end, Nairobi time), `auto_close_days` (default 7), `rating_on` | `desk:admin` to change |
| `desk_counters` (SD-1) | company, year, last | Request numbers TKT-2026-0001, taken under `lockCompany`. Only goes up |
| `support_plans` (SD-2) | id, company, client, name, `recurring_invoice_id` (optional), `project_id` (optional: where time goes), `hours_included` per month (optional), starts on, ends on, status (`active`, `ended`), `created_by` | `desk:admin`. One active plan per client. Never deleted: ended |
| `desk_targets` (SD-2) | company, `plan_id` (empty for the company's default), priority, `first_response_minutes`, `resolution_minutes` | Unique (company, plan, priority). Defaults seeded: urgent 1 h and 4 h; high 4 h and 8 h; normal 8 h and 24 h; low 16 h and 40 h, all working time |
| `tickets` (SD-1) | id, company, number, client (optional), `contact_id` (optional), subject (200), description (10,000), source (`staff`, `portal`, `email`), priority, status (`new`, `open`, `waiting_client`, `resolved`, `closed`), `assignee_id`, group (60), category (60), `project_id`, `plan_id`, opened at, `first_response_due`, `resolution_due`, `first_responded_at`, `resolved_at`, `closed_at`, `paused_minutes`, `escalation_level` (0 to 2), `breached_response`, `breached_resolution`, `merged_into`, `created_by` (staff) or `created_by_portal_user`, times | Policy: the company, **and** (`app_can('desk','view')` or `assignee_id = app_user_id()` or `created_by = app_user_id()`). The app updates a fixed list of columns. The due dates and breach flags are set by the server only. No delete |
| `ticket_messages` (SD-1) | id, company, ticket, kind (`reply` to the client, `note` for staff only, `client` from the client, `system`), body (10,000), `author_user_id` or `author_portal_user_id`, `created_at`, `removed_at`, `removed_by` | Insert only, plus soft removal by `desk:edit`. A guard pins the author to the current person and refuses kind `client` from the app role: only the portal's own function writes it (section 6) |
| `ticket_events` (SD-1) | id, company, ticket, kind (status, assignment, priority, escalation, target missed, merged, rated), from, to, `actor_id`, at | Insert only |
| `canned_replies` (SD-3) | id, company, title, body (5,000), `shared`, `owner_id`, `archived_at` | A person edits their own; `desk:edit` edits shared ones |
| `kb_articles` and `kb_article_versions` (SD-3) | article: id, company, title, category, audience (`staff`, `clients`), status (`draft`, `published`, `archived`), current version, opens. Version: body (a small safe subset of Markdown, 50,000), `created_by`, `created_at`; `published_by`, `published_at` | Versions never change. Publishing to clients needs `desk:approve` |
| `ticket_ratings` (SD-4) | ticket (primary key), company, score 1 to 5, comment (1,000), `token_hash`, sent at, rated at, via (`link`, `portal`) | One per request. Never changed once rated |
| `time_entries` (SD-4) | adds `ticket_id` (composite key) | A request's time goes to the request's project. The existing guard (your own time unless `projects:edit`) still holds |
| `service_reports` (SD-4) | id, company, client, month, figures (json), `issued_by`, `issued_at`, `sealed_sha256` | Insert only: what the client was sent is kept as sent |

**The clock** is a pure module, `services/desk-clock.ts`: given a start, a number of working minutes, the company's hours and `kenyaPublicHolidays`, it returns the due time. Time in `waiting_client` does not count toward resolution. No database, no real clock, table-driven tests.

### 4.3 Permissions

New module `desk`. `EDITABLE_GRANTS.desk`: `view`, `create`, `edit`, `approve`, `admin`.

| Action | Needs |
| --- | --- |
| See every request, the knowledge base for staff, plans | `desk:view` |
| Raise a request, reply, write a note, log your own time on it | `desk:create` |
| Assign, change priority or status, merge, remove a message, edit shared canned replies, write articles | `desk:edit` |
| Publish an article to clients, issue a service report | `desk:approve` |
| Working hours, targets, support plans | `desk:admin` |

**Default grants**

| Role | desk |
| --- | --- |
| **Support agent** (new standard role) | view, create, edit; also `clients:view` |
| Project manager | view |
| Accountant, Billing, Purchases, HR, Sales, Viewer | none |
| Employee | none. Self-service: sees and answers requests assigned to them, by the policy on `tickets` |

`DUTY_CONFLICTS`: `publish-own-articles` (`desk:edit`, `desk:approve`), watch: "Writes help articles and publishes them to clients." No co-signed limit.

`ROLE_SUMMARY` for Support agent: "Answers clients' requests and keeps the help articles. No money."

### 4.4 Security plan

| Risk | Control |
| --- | --- |
| A staff note reaches a client | Notes are a kind of message, and every path out is by allow-list: the portal's function selects kinds `reply` and `client` only, a restrictive policy says the same (6.4), and a reply email carries that one reply's text, never the thread. A test tries each path |
| Text from a client | Plain text, shown escaped. Web addresses become links only when they start with `https://`, with `rel="noopener noreferrer nofollow"`. Never rendered as Markdown or HTML |
| Files from a client | The existing checks by content, sizes and shares. A portal upload counts against a daily share for that portal user (50 MB) |
| A canned reply or article used to inject markup | Canned replies are text with a closed list of placeholders (`{{client.name}}`, `{{ticket.number}}`, `{{my.name}}`), filled on the server. Articles use a safe Markdown subset turned into React elements, never `dangerouslySetInnerHTML`; pictures only from Axyon's own files |
| Targets or status forged from the browser | Due times, breach flags, numbers and escalation are worked out on the server. Status moves follow a fixed table |
| The rating link | 32 random bytes, only the hash kept, one use, 30 days, rate-limited like client links |
| Flooding | 30 requests an hour per member; portal limits in 6.5 |
| One company's requests seen by another | Forced row-level security, composite keys, tests |
| A member sees requests they should not | The policy on `tickets` and the same rule on messages, events and files, tested as the database role with an Employee |

### 4.5 How it connects

- **Clients and contacts** (W2-00): a request names a client and one of its contacts.
- **Recurring invoices** (0019): a support plan may point at one. The request page says "Covered by Managed IT (invoice repeats monthly)" and warns, without refusing, when that client has an invoice more than 30 days late.
- **Projects and time** (0018): time logged on a request is a `time_entries` row on the plan's project, so the timesheet, Pace and Load, and time billing all see it. The service report shows hours used against hours included; billing the rest is a person's choice in the existing time-bill flow.
- **The worker** (0027): job `desk_watch`, every five minutes: requests at 75% of a target with no response (notice to the assignee), targets missed (flag, notice to people with `desk:edit`, Home), unassigned for 30 working minutes, resolved for `auto_close_days` (close).
- **Notices and mail** (W2-01): "received", "reply" and "how did we do?" messages to the contact, when mail is on.
- **Files** (W2-00): on a request and on each message.
- **Assets and stock** (wave 1): a request may name an asset tag or an item code as text in its category. Real links wait for a later build.
- **Email in, later**: RADD Mail posts a signed notice (message id, from, to, subject, date) to a hook with a random id per company; Axyon fetches the body through the bridge, matches the sender to a contact, and files it as a `client` message or a new request with source `email`. Unknown senders go to a review list. Not in this build.

### 4.6 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Help desk › Requests | One sentence ("Seven requests are open. Two are past their target."), a sortable table, filters for mine, unassigned, by client | **The clock line**: each open request is a mark on a line running from opened to due, placed by how much of its target is used. Marks past the due point are red, and that is the only colour. Hover lights the row; click picks it |
| A request | The thread, with staff notes on a tinted ground and the words "Staff only"; the reply box with canned replies and files; at the side: client, contact, plan, "First reply due in 2 working hours", assignee, time logged | none (a detail page) |
| Help desk › Help articles | Articles by category, for staff or for clients | **Reads**: a strip of the articles opened most in 90 days. Click filters the table |
| Help desk › Service reports | Per client and month: requests opened and closed, targets met, hours used against included, ratings | **Month band**: one row per client, requests as marks across the month's days, missed targets red |
| Settings › Help desk | Working hours, targets, plans | none |

Rail: "Help desk", shown to anyone with `desk:view`, and to anyone with a request assigned (label "My requests").

### 4.7 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| SD-1 | Requests, messages, events, numbers, files on requests, the `desk` module and the Support agent role, the list with the clock line (opened only, until SD-2), the request page | 2 | W2-00 | 0044 | Fable |
| SD-2 | Working hours, the clock, targets, support plans, the worker job, escalation, Home items | 2 | SD-1, 0025, 0027 | 0045 | Fable |
| SD-3 | Canned replies, help articles with versions and publishing | 1.5 | SD-1 | 0046 | Cheaper |
| SD-4 | Time on requests, ratings, the monthly service report | 2 | SD-2 | 0047 | Fable |

One builder, in that order: **7.5 days**. With a second builder, SD-3 runs beside SD-2.

### 4.8 Tests that must exist

- Each status move allowed and each refused; numbers never repeat under two connections (race test).
- The clock: across a night, a weekend, a public holiday, a pause in `waiting_client`, and a change of priority part-way.
- Targets from a plan override the company's; a plan that has ended does not.
- Escalation at 75%, at the target, and once only.
- Notes never appear in: the portal's function, the reply email, the service report, the rating page.
- An Employee sees only requests assigned to them, in the API, in search and as the database role.
- Every route by role in the access matrix; another company; the guards called directly.
- Time on a request shows on the timesheet and in a time bill; someone else's time is refused.
- A rating link works once; a second use and an expired one are refused.
- The backfill gives the standard roles exactly the new `SYSTEM_ROLES` grants.

### 4.9 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W2-D8 | A new standard role, Support agent | **Yes** |
| W2-D9 | A client whose retainer invoice is over 30 days late still gets support, with a warning to staff | **Yes**: warn, never refuse by itself |
| W2-D10 | Starting targets: urgent 1 h and 4 h; high 4 h and 8 h; normal 8 h and 24 h; low 16 h and 40 h; working hours 08:00 to 17:00, Monday to Friday | **Yes**, each company changes its own |

---


## 5. Wave 2 · Documents and e-signature

### 5.1 The legal basis in Kenya

Read on 17 Dec 2026. Section 17 gives each source.

| What the law says | Where | What Axyon does about it |
| --- | --- | --- |
| An **electronic signature** is data in electronic form attached to or logically associated with other electronic data, which identifies the signer and shows their approval | Kenya Information and Communications Act (KICA), section 2 (S6) | A typed or drawn signature given through a personal link, with the record in 5.3, is an electronic signature in this sense |
| An **advanced electronic signature** must be uniquely linked to the signer, able to identify them, made by means under their sole control, and linked to the data so that any later change can be detected | KICA, section 2 (S6) | Axyon does **not** claim its signatures are "advanced". It builds toward the four conditions (a personal link, an optional one-time code, a document hash, a seal) and says plainly what it is |
| Information is not denied legal effect only because it is electronic; a contract may be formed by electronic messages; records may be kept electronically if they stay usable and unaltered | KICA, sections 83G, 83H, 83I, 83J, 83K (S6) | Signed documents are kept unaltered, with a hash, for their retention period |
| Where a law **requires** a signature, that is met by an advanced electronic signature that is as reliable as is appropriate. It is treated as reliable when made with a signature-creation device, linked only to the signer, under their sole control, and when later changes to the signature and the information can be detected. Section 83P adds that it must be affixed in the manner the Minister prescribes | KICA, sections 83O, 83P, 83R (S6) | For documents the law requires to be signed, Axyon's signature may not be enough. The send screen says so (5.5) |
| Part VIA does not apply to making a will or to negotiable instruments. A third exclusion, documents of title, was removed by Act No. 1 of 2020 | KICA, section 83B (S6) | These two are on the "do not sign here" list |
| Only a licensed provider may run an electronic certification service | KICA, sections 83D, 83E (S6) | Axyon does not issue signing certificates. Its seal is a tamper check, not a certificate |
| The Business Laws (Amendment) Act, 2020 (assented 18 March 2020) made "sign" in the Law of Contract Act, section 3(6), include an advanced electronic signature, and changed the Registration of Documents Act, the Land Registration Act, the Stamp Duty Act and the Survey Act to accept electronic signatures, documents and stamping | S7 (a law firm's summary; Kenya Law's own page would not load, see section 16) | Land documents and documents needing registration or stamping still need the "advanced" kind or the registry's own process. They are on the list |

**What a builder must cite** in `docs/DECISIONS.md` for DOC-3: KICA sections 2, 83B, 83G to 83K, 83O, 83P and 83R from the Communications Authority's copy (Revised Edition 2020), and the Business Laws (Amendment) Act, 2020 with the Law of Contract Act section 3(6), each with title, link and the date checked; and this sentence: "Axyon records an electronic signature under KICA section 2. It is not an advanced electronic signature and is not for documents the law requires to be signed in a prescribed way. A Kenyan advocate has not yet reviewed the consent wording or the list of documents not to sign."

**The "do not sign here" list**, shown on the send screen: wills; cheques, promissory notes and other negotiable instruments; sales, leases and charges of land; deeds and powers of attorney; anything that must be registered, stamped, witnessed or sworn; company filings. For the advocate to confirm (W2-D13).

### 5.2 Scope

- **In the first build**: files on every record with folders, versions, retention and "who opened this"; a company library; templates for proposals, contracts and NDAs filled from records; signing with a link per signer, a typed or drawn signature, an order of signing, an optional one-time code, a certificate, and a sealed final PDF; a public page that checks a file against its seal.
- **Deferred**: signatures placed at a chosen spot on an uploaded PDF (the server would have to open the PDF: see 5.5); certificate-based signatures through a licensed provider; witnesses; bulk sending; editing a template with tracked changes; virus scanning.

### 5.3 Data model

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `attachments` (DOC-1) | adds `folder_id`, `version_of` (the first version's id), `version_no`, `retention_kind`, `retention_until`, `legal_hold`, `portal_visible boolean not null default false` | Unique (company, `version_of`, `version_no`). A new version is a new row; the old one stays. A guard refuses removal while `retention_until` is in the future or `legal_hold` is on, for every role. `free_attachment_space()` skips both |
| `file_folders` (DOC-1) | id, company, the same parent columns as a file, name (120), `parent_folder_id`, `created_by`, `archived_at` | Follows its record's permissions through the same three parent functions. Depth at most 5 |
| `retention_rules` (DOC-1) | company, kind (`contract`, `signed`, `tax_record`, `hr`, `general`), `keep_years`, `updated_by` | `documents:admin`. Defaults: signed and tax records 7 years, contracts 7 years after they end, general none. Lowering a rule never shortens a date already set |
| `file_opens` (DOC-1) | company, attachment, `user_id` or `portal_user_id`, day, count, last at | One row per person per file per day. Insert and count only. Shown as "Opened by" to whoever can edit the record |
| `doc_templates`, `doc_template_versions` (DOC-2) | template: id, company, kind (`proposal`, `contract`, `nda`, `letter`), name, status, current version. Version: `blocks` (json: heading, paragraph, list, the lines of a quote, a signature block, a page break), `fields` (the merge fields it uses, from a closed catalogue), `created_by`, `created_at` | Versions never change. `documents:edit` |
| `generated_documents` (DOC-2) | id, company, template version, source record ids (client, quote, deal, project), `resolved` (the blocks with every field filled, frozen), `attachment_id` (the PDF), `created_by` | Insert only |
| `sign_envelopes` (DOC-3) | id, company, title, `attachment_id` and `document_sha256` (the exact file to sign), the record it hangs on, status (`draft`, `sent`, `completed`, `declined`, `voided`, `expired`), order (`in_turn`, `any`), message (1,000), `expires_at` (default 30 days), `created_by`, `sent_at`, `completed_at`, `sealed_attachment_id`, `sealed_sha256`, `certificate` (json, frozen), `seal_signature`, `seal_key_id`, `voided_by`, `void_reason` | Once sent, only status and the completion columns change. Never deleted |
| `sign_signers` (DOC-3) | id, envelope, company, position, name, email, `contact_id` or `user_id`, `token_hash` (unique), `token_sealed`, `code_required`, status (`waiting`, `sent`, `viewed`, `signed`, `declined`), times, `signature_kind` (`typed`, `drawn`), `signature_text` (120), `signature_strokes` (json: at most 2,000 points inside a fixed box), `consent_version`, ip, user agent (300), `seen_sha256`, one-time code hash, expiry and tries | A signer's decision is written once and never changed (guard). No grant to `axyon_public`: it reaches these rows only through the functions in 5.5 |
| `sign_events` (DOC-3) | id, company, envelope, signer, kind (created, sent, opened, code sent, code passed, code failed, document shown, signed, declined, reminded, voided, expired, completed, sealed, downloaded), at, ip, user agent | Insert only. `TRUNCATE` refused |

### 5.4 Permissions

New module `documents`. `EDITABLE_GRANTS.documents`: `view`, `create`, `edit`, `approve`, `admin`.

| Action | Needs |
| --- | --- |
| Files on a record | That record's own permissions, as today |
| The library and the "all files I can see" page | `documents:view` |
| Add to the library, make a document from a template, prepare and send for signing | `documents:create`, and the right to see each record a template reads from |
| Templates, folders in the library, void an envelope someone else sent | `documents:edit` |
| **Sign for the company** (be named as the company's own signer) | `documents:approve` |
| Retention rules, legal hold | `documents:admin` |

**Default grants**: Owner all. Accountant, Billing, Sales, Project manager, Support agent: `view`, `create`. Viewer: `view`. Purchases, HR, Employee: none. Only the Owner signs for the company.

`DUTY_CONFLICTS`: `prepare-and-sign` (`documents:create`, `documents:approve`), watch: "Prepares contracts and signs them for the company." No co-signed limit.

### 5.5 How signing works, and its security plan

**The file that is signed is fixed before anyone signs.** Two kinds:

1. **Made from a template.** The server draws the PDF itself from the frozen blocks, with a small pinned PDF writer used only to *write*. When signing ends, the server draws the final PDF again from the same blocks, adds each signature in its block (typed text, or the drawn strokes as lines) and a certificate page.
2. **An uploaded PDF.** The server never opens it (standing rules: no server-side parsing of risky formats). Signers see it in Axyon's own viewer (pdf.js, as today). The final file is a PDF the server writes: the certificate pages, with **the original file carried inside it as an attachment, byte for byte**. Its hash is on the certificate, so anyone can take the original out and check it.

A drawn signature is kept as a list of points, not a picture, so the server never decodes an image from a stranger.

**The signer's steps** (`/sign/[token]`, no sign-in)

1. Open the link. The page shows who sent it, the title and the signer's own name. Other signers appear by name and status only, never by email.
2. If a code is required, press "Send me a code". Six digits go to the signer's email, good for 10 minutes and 5 tries.
3. Read the document in the viewer.
4. Tick the consent ("I agree to sign this document electronically. Axyon will record my name, email, the time, and my network address as evidence."), then type or draw the signature, then press Sign. The browser sends the document hash it was shown; the server refuses if it is not the envelope's.
5. Or decline, with a reason.

**The certificate** lists, for the envelope: its id, title, the document's SHA-256, who sent it and when; and for each signer: name, email, how they were identified (link, or link and code), the consent wording version, when they opened, viewed and signed (UTC and Nairobi time), network address and browser. It ends with the statement in 5.1.

**The seal**: the server signs the SHA-256 of the final file together with the certificate, using an Ed25519 key held outside the database (a server secret, like the SecretBox key; its id is recorded, and old public keys stay published). A public page, "Check a signed document", hashes a dropped file **in the browser** and asks the server whether that hash was sealed. The answer is yes or no, the company's name and the date, and nothing else.

| Risk | Control |
| --- | --- |
| Someone other than the signer signs | A personal link of 32 random bytes sent to the signer's own address; an optional emailed code; the link dies on signing, declining, voiding or expiry. For signers who are contacts with portal access, signing can require their portal sign-in instead |
| The document is swapped after sending | File bytes never change (`attachment_blobs`); the envelope pins the hash; the signer's browser echoes the hash; the certificate prints it |
| The signed file is altered later | The seal, and the public check |
| Signing out of turn | The function that serves a link refuses until every earlier position has signed |
| A signer's decision rewritten | A guard: one decision, once. Events are insert-only |
| Guessing or hammering links and codes | Rate limits per link (10 writes, 120 reads a minute, as client links) and per address; a code locks after 5 tries; the same 404 for unknown, expired and voided |
| A hostile PDF | Never opened on the server. Shown by pdf.js in Axyon's viewer, as files are today. Downloads keep the strict headers |
| A hostile "signature" | Typed: plain text, 120 characters, drawn by the PDF writer with an embedded font. Drawn: numbers only, bounded count and range |
| Template fields used to pull data the sender may not see | Fields come from a closed catalogue, and each is read through the sender's own permissions |
| Personal data | Network addresses are kept as evidence, named in the consent, and shown only to people who can see the envelope. Kept for the document's retention period |
| The sealing key | Never in the database or the logs. Without it the API still runs but sealing is refused with a plain message to the owner |
| Mail is off | The sender copies each signer's link, as with client links today |

### 5.6 How it connects

- **Quotes and deals**: "Make a proposal" on a quote or a won deal fills a template. Signing a proposal can mark the quote accepted, through the same check as `public_respond_quote`, naming the signer.
- **Clients, projects, requests, bills, invoices**: files with folders and versions on each (W2-00 added the parents).
- **The portal** (section 6): files marked `portal_visible`, and documents waiting for a contact's signature.
- **Retention**: signed files get kind `signed` and a date. Files on bills and invoices get `tax_record`.
- **Mail** (W2-01): request, reminder (worker job, days 3 and 7) and "everyone has signed" messages.
- **Agents** (section 9): anything an agent reads from a document is data, never instruction.

### 5.7 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Documents › Files | Every file the person can see, by record, with type, size, who, when, version | **The shelf**: files by the week they were added over the last year, one block per file, tinted by kind. Click a week to filter |
| Documents › Templates | Templates by kind, with versions | none needed for a short list; the list is sortable |
| Documents › Out for signature | Envelopes with status | **The signing line**: one row per envelope, one dot per signer in order: hollow for waiting, solid for signed, a cross for declined, a ring on whoever is next. Red only for expired or declined |
| A record's Files card | Folders, versions ("3 versions"), "Opened by", retention date | none |
| Send for signature | Pick the file or template, add signers in order, the "do not sign here" list, a preview | none |
| `/sign/[token]` | The signer's page, in the company's look | none |
| `/check` | Check a signed document | none |

Rail: "Documents", for `documents:view`.

### 5.8 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| DOC-1 | Folders, versions, retention and holds, "opened by", the library, the Files page and its picture | 2 | W2-00 | 0048 | Fable |
| DOC-2 | Templates, the field catalogue, the PDF writer, documents made from records | 2 | DOC-1 | 0049 | Fable (new library, data access) |
| DOC-3 | Envelopes, signers, the public signing pages, codes, the certificate, the seal, the check page, reminders | 3 | DOC-2, W2-01 | 0050 | Fable |

One builder: **7 days**. The pull request for DOC-2 states which PDF library was chosen, its version, its maintainers, that it has no install scripts, makes no network calls and is used to write only.

### 5.9 Tests that must exist

- A second version keeps the first; removal is refused under retention and under a hold, for the owner too, and as the database role; freeing space skips them.
- "Opened by" counts once a day per person and never shows to someone who cannot edit the record.
- A template field the sender may not see is refused; a field outside the catalogue is refused.
- The PDF from a template with Kiswahili and accented names; the same blocks give the same text twice.
- Signing in turn and out of turn; any order; decline; void; expiry; a second signature on one link; a wrong hash; a code wrong five times.
- The certificate's contents; the seal verifies; a file changed by one byte does not; an old key still verifies old files.
- An uploaded PDF is never opened by the server (the test gives it bytes that would crash a parser), and the original comes back out of the sealed file byte for byte.
- The public functions as `axyon_public` return only what 5.5 lists; another envelope's token shows nothing; other signers' emails never appear.
- Rate limits; routes by role; another company; guards called directly.

### 5.10 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W2-D11 | Offer typed and drawn signatures as an "electronic signature", say plainly that it is not the "advanced" kind, and show the "do not sign here" list | **Yes** |
| W2-D12 | For an uploaded PDF, the sealed file is a certificate with the original inside it, rather than letting the server open and stamp PDFs | **Yes**. Stamping uploaded PDFs is a later part, in a locked-down process, if clients ask |
| W2-D13 | Have a Kenyan advocate review the consent wording, the certificate statement and the "do not sign here" list before clients are asked to sign | **Yes, before DOC-3 goes live** |
| W2-D14 | Who supplies the wording of the NDA, the services agreement and the proposal: RADD's own documents (Leo's), loaded as templates. Axyon ships the structure and placeholders only | **Yes** |
| W2-D15 | Only the Owner signs for the company by default | **Yes** |

---


## 6. Wave 2 · Client portal

### 6.1 Scope

- **In the first build**: a client's contacts sign in and see their quotes, invoices, statement, receipts, projects, requests, help articles and documents; accept or decline a quote; sign a document; raise and answer requests and rate them; pay an invoice when online payments are on.
- **Deferred**: authenticator apps for portal users; one sign-in across several companies; uploading files to a project; a portal on the client's own web address.

### 6.2 Sign-in: the recommendation

**A one-time sign-in link sent by email. No password.**

- A client's contact signs in a few times a month at most. A password would be forgotten and reset by email anyway, so the email inbox is the real key either way. A link removes the password to steal, reuse or guess.
- The link lasts 15 minutes and works once. It works only in the browser that asked for it: asking sets a short-lived cookie, and the link is honoured only with it. A forwarded or stolen link opened elsewhere shows "Ask for a new link from this device."
- Opening the link shows a page with one button, "Sign in". The sign-in happens on the press, so mail scanners that open links do not use it up.
- **A fresh code for the acts that matter.** Accepting a quote, signing a document and starting a payment ask for a six-digit code sent to the same address, unless the session began in the last 15 minutes.
- A session lasts 8 hours at most and ends after 30 idle minutes.

Password with two-step stays right for staff, who sign in daily and hold far more.

### 6.3 Identity and data model

A portal user is **not** a member. Nothing in `users`, `memberships`, `sessions` or `loadActor` knows about them.

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `portal_settings` (PT-1) | company (primary key), on, which sections are on (money, projects, requests, documents, help), `links_need_sign_in` (default off) | `portal:admin` |
| `portal_users` (PT-1) | id, company, email (lower case), name, status (`invited`, `active`, `disabled`), `invited_by`, `last_sign_in_at` | Unique (company, email). The same address at another company is another, unrelated row |
| `portal_access` (PT-1) | id, company, portal user, client, contact, `sees_money`, `sees_projects`, `sees_requests` (`own`, `all`), `can_accept`, `can_sign`, `can_pay`, `granted_by`, `revoked_at` | One live row per (portal user, client). Staff with `portal:edit` |
| `portal_sign_in_tokens` (PT-1) | `token_hash`, company, portal user, `browser_hash`, `expires_at`, `used_at`, ip | No grant to any role. Reached only through functions |
| `portal_sessions` (PT-1) | id, `token_hash`, company, portal user, **client**, created, last seen, `expires_at`, `revoked_at`, `step_up_at`, ip, user agent | A session is for one client. A contact of two clients picks one after signing in, and switching makes a new session. No grant to any role. Reached only through functions |
| `portal_codes` (PT-1) | session, code hash, purpose, `expires_at`, tries | As above |
| `audit_log` (PT-1) | adds `portal_user_id` | Every portal act is in the company's audit log with this set and `actor_id` empty |

### 6.4 Isolation: how a portal user can never see another client's records or a staff note

Four layers. Each holds without the others.

1. **Its own cookie and its own sessions table.** Cookie `axyon_portal`: HttpOnly, Secure, SameSite=Strict, bound to the portal's paths. Staff routes read `sessions` and never accept it; portal routes read `portal_sessions` and never accept a staff cookie. Portal routes live under `/v1/portal/:companyId/…` and are registered apart from the rest.
2. **Its own database role with no tables.** A new role, `axyon_portal`, has `USAGE` on the schema and `EXECUTE` on the `portal_*` functions, and **no grant on any table**. The API runs every portal request as this role (`DbRole` in `db.ts` gains it). Sign-in steps before a session exists run as `axyon_public`, through three functions (ask for a link, redeem it, check a code).
3. **Functions that take the session and nothing else.** Every `portal_*` function's first argument is the session's token hash. It begins with `portal_enter(p_session)`, which finds a live session, sets `app.company_id` and `app.portal_client_id` for the transaction from **the session's own row**, and stamps last seen. No function takes a company or client id from the caller. Each function returns a json shape written out field by field (as `public_document` and `public_lines` do), so a column is only ever sent because someone listed it.
4. **Restrictive policies on every table.** A new helper, `app_portal_client_id()`, reads the setting. Then:
   - On each table the portal reads (`invoices`, `quotes`, `credit_notes`, `receipts`, `client_credits`, `projects`, `tickets`, `ticket_messages`, `ticket_ratings`, `attachments`, `attachment_blobs`, `sign_envelopes`, `sign_signers`, `kb_articles`, `kb_article_versions`, `client_contacts`, `clients`, and what the client link already reads: `companies`, `company_branding`, letterheads, eTIMS control data): `create policy portal_scope … as restrictive using (app_portal_client_id() is null or <this row belongs to that client and is of a kind clients may see>)`. For `ticket_messages`: kind in (`reply`, `client`) and not removed. For `attachments`: `portal_visible`. For articles: audience `clients` and published.
   - On **every other table**: `create policy no_portal … as restrictive using (app_portal_client_id() is null)`.
   - So once a portal session is entered, even a function with a mistake in it cannot read a staff note, another client's invoice, a journal line, an employee or a supplier: the database returns no rows.
   - **A test lists every table in the schema and fails if one has neither policy.** A new table in any later part must choose.

Staff requests never set `app.portal_client_id`, so for them the restrictive policies are always true and cost one setting read. Setting it can only ever narrow what a transaction sees, so it is safe that any role can set it.

### 6.5 Rate limits and abuse

| Where | Limit |
| --- | --- |
| Ask for a sign-in link | 3 per address per 15 minutes; 10 per network address per hour. Always the same answer: "If that address has access, we have sent a link." Same timing either way |
| Redeem a link | 5 tries per link, then it is dead |
| A code | 5 tries; 3 codes per session per hour |
| Any signed-in request | 120 a minute per session; 600 a minute per client |
| New requests | 10 a day per portal user |
| Files | 10 a day and 50 MB a day per portal user, 10 MB each, checked by content |
| Starting a payment | The existing per-link and per-phone limits |

The sign-in limits are counted in the database (they must hold across API processes). The rest use the existing limiter.

### 6.6 What a portal user sees and does

| Section | Shows | Through |
| --- | --- | --- |
| Home | "You have 2 invoices to pay and 1 quote to answer." | `portal_home` |
| Quotes | Open and answered quotes; accept or decline (with a code) | `portal_quotes`, `portal_respond_quote`, which shares its checks with `public_respond_quote` and records the portal user |
| Invoices | The list and each invoice as the client link shows it, with eTIMS data and USD where it applies | `portal_documents`, `portal_document` |
| Statement | Invoices, payments, credit notes and credit, by currency, with the balance | `portal_statement` |
| Receipts | Each receipt as it prints today | `portal_document` |
| Pay | The same Paystack and M-Pesa flow as the client link, when online payments are on and the invoice is in KES | M-A's `startPaystackFor` and `startMpesaFor`, given the invoice the portal function authorised |
| Projects | Name, status, dates, tasks done out of total, files marked for the client. No tasks, comments, time or money | `portal_projects` |
| Requests | Their own, or all the client's when `sees_requests` is `all`; raise, reply, add files, rate | `portal_tickets`, `portal_ticket_create`, `portal_ticket_reply`, `portal_ticket_rate`, `portal_file_add` |
| Documents | Files marked for the client; documents waiting for their signature (signing inside the session, with a code) | `portal_files`, `portal_sign_*` |
| Help | Articles for clients | `portal_articles` |

**One place decides what a client sees of a document.** PT-2 moves the body of `public_document` into a helper, `document_for_client(company, type, id)`. `public_document` (a link) and `portal_document` (a session) both call it.

**Existing client links keep working without sign-in.** They are how a client pays quickly from an email. The portal never shows or makes a link token. A company can switch on "Links need sign-in".

**Files from a portal user**: the API checks the type by content as it does today, then calls `portal_file_add`. `attachments` gains `uploaded_by_portal_user`, with a check that exactly one of it and `uploaded_by` is set. PT-3 adds its own trigger for these rows and does not re-create `guard_attachment_update`.

### 6.7 Permissions (staff side)

New module `portal`. `EDITABLE_GRANTS.portal`: `view`, `edit`, `admin`.

| Action | Needs |
| --- | --- |
| See who has portal access to a client, and when they last signed in | `portal:view` |
| Invite a contact, set what they see, switch them off | `portal:edit` |
| Switch the portal and its sections on or off | `portal:admin` |

**Default grants**: Owner all. Accountant, Billing, Support agent: `view`. Everyone else: none.

`DUTY_CONFLICTS`: `open-the-portal` (`portal:edit`), privileged: "Lets people outside the company see a client's records." No co-signed limit.

### 6.8 Security plan (beyond 6.4 and 6.5)

| Risk | Control |
| --- | --- |
| Finding out who is a client | The one answer and timing for every address; no "user not found"; portal addresses carry the company id, which is not a secret |
| A stolen or forwarded sign-in link | Same-browser binding, 15 minutes, one use, a press to complete |
| A hijacked session used to accept, sign or pay | A fresh emailed code |
| Cross-site requests | SameSite=Strict, JSON bodies only, the `Origin` header checked |
| A portal user reaches a staff route, or the reverse | Two cookies, two tables, two database roles, separate route trees; tested both ways |
| Staff give access to the wrong address | Invitations only to a contact already on the client; the invite names the client; every grant and change is audited; Home reminds the owner every 90 days to review portal access along with roles |
| A contact who has left the client | "Switch off" revokes every session at once. Archiving a contact switches off their access (guard) |
| Client text and files | Plain text shown escaped; files by the existing content checks |
| Data in emails | A sign-in message has the link and nothing about the client's records |
| Search engines | `noindex`, and nothing is served without a session |
| Mail is off | Staff copy a one-time invitation link for the first sign-in, as team invitations work today. Later sign-ins need mail |

### 6.9 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| `/p/[companyId]` | Ask for a link, in the company's look, "Powered by Axyon" | none |
| Portal › Home, Quotes, Invoices, Statement, Projects, Requests, Documents, Help | Plain lists, one sentence each, the company's look | Invoices: **What you owe**, a short line of unpaid invoices by due date, late ones red. The other lists are short and have none |
| Staff: a client's page › Portal access | Who has access, what they see, last sign-in, invite | none |
| Staff: Settings › Client portal | On or off, sections | none |

### 6.10 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| PT-1 | Identity, the roles' functions, sign-in links, sessions, codes, the restrictive policies on every table and the test that lists them, staff invitations, settings | 3 | W2-00, W2-01 | 0051 | Fable |
| PT-2 | Reading: home, quotes, invoices, statement, receipts, projects, files, help; `document_for_client` | 2.5 | PT-1, FX-2, SD-3, DOC-1 | 0052 | Fable |
| PT-3 | Acting: answer a quote, requests and ratings, files, signing in the session, paying | 2.5 | PT-2, SD-4, DOC-3, G2-03 | 0053 | Fable |

One builder: **8 days**.

### 6.11 Tests that must exist

- **The table list**: every table has `portal_scope` or `no_portal`.
- As role `axyon_portal`, a direct `select` on any table is refused; with a session entered, a definer function written wrongly on purpose (in the test) still returns no row of another client and no staff note.
- Two clients of one company, two companies: a portal user of each sees only their own in every function; ids of the other answer "not found".
- A staff cookie on a portal route and a portal cookie on a staff route: both refused.
- The sign-in link: another browser, used twice, expired, opened by a `GET` only (not signed in), wrong company.
- The same answer and near-equal timing for a known and an unknown address.
- Step-up: accept, sign and pay refused without a fresh code; a code wrong five times.
- Switching a user off ends their sessions; archiving their contact does too.
- A staff note, a removed message and a file not marked for the client never appear.
- Each limit in 6.5.
- A quote accepted in the portal and by link at once is answered once (race test).
- Every portal act is in the audit log with the portal user.
- Staff routes by role in the access matrix.

### 6.12 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W2-D16 | Portal sign-in by one-time email link, with a fresh code for accepting, signing and paying | **Yes** |
| W2-D17 | Client links in emails keep opening without sign-in | **Yes**, with a per-company switch to require it |
| W2-D18 | Only the Owner invites portal users by default | **Yes** |
| W2-D19 | A portal user sees a project's name, status, dates and progress, and files marked for them; never tasks, comments, time or costs | **Yes** |

---


## 7. Wave 3 · Shared ground, then Automation

### 7.1 W3-00 · Shared ground (1 day, migration 0054, Fable review)

One builder, merged before any other wave 3 part starts.

- **Who caused it.** `Actor` gains an optional `via` (`{ type: 'automation' | 'agent' | 'support', id }`). `audit()` writes it into every row's detail. A rule's run, an agent's proposal and a support visit are then visible on every change they led to.
- **`app_can()` and `loadActor`, in their final form for wave 3**, so no other part re-creates them. A grant counts only when: the membership is active; **it has not expired** (`memberships.expires_at`, new, empty for everyone today); the grant's scope is `all`; and **if the user is an agent, the action is `view`** (section 9).
- **Approval limit keys**: the wave 2 list plus `agent_proposal` (starts at KES 250,000).
- **The event catalogue** (`services/events.ts`): a closed list of event types, each with a typed payload of ids, codes, numbers and dates only, never names or free text. This part writes the file and the helper `emit(sql, actor, type, subject, payload)`; AU-1 makes the services call it.
- **Notice and message kinds** for wave 3 are added to their check lists.
- **The portal table test** (6.4) is extended to demand a choice for every new wave 3 table.

**Tests**: an expired membership is refused in the API and by `app_can`; an agent's role holding `bills:create` still cannot create a bill, in the API and against a guard; `via` reaches the audit row; the limits page shows the new limit.

### 7.2 Automation: scope

On screen it is called **Rules**. "When this happens, if this is true, do that."

- **In the first build**: triggers from the event catalogue and from four time-based scans; conditions; six kinds of step (create a task, send a notice, draft an invoice, change a field, wait, ask for approval); a run log; limits per company; a stop switch.
- **Deferred**: calling outside web addresses (webhooks out); sending anything to a client without a person (see W3-D2); branching beyond one "if"; a visual canvas.

### 7.3 The rule that makes it safe

**A rule runs as its author, with the author's permissions at the moment it runs.**

- The runner loads the author with `loadActor` at run time and calls the same service function a route would call, inside `inCompany` with the author as the current person. So `assertCan`, every guard and every separation-of-duties check apply as if the author had pressed the button.
- If the author is no longer an active member, or a step is refused for lack of permission, the run fails **and the rule stops** ("Stopped: Faith can no longer do this"). The owner gets a notice. Removing a member stops their rules in the same transaction.
- Whoever edits a rule becomes its author. Nobody can make a rule run with someone else's permissions.
- Steps can only do what the catalogue lists. None of them approves, pays, posts, sends to a client, or changes roles, limits or settings.

### 7.4 Data model

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `activity_events` (exists) | AU-1 adds `caused_by_run`, `depth`, `claimed_at` | Written by `emit` in the same transaction as the change |
| `automation_rules` (AU-1) | id, company, name (120), status (`draft`, `on`, `off`, `stopped`), `author_id`, current version, `stopped_reason`, times | Policy: the company, and (`app_can('automation','view')` or `author_id = app_user_id()`). A guard pins `author_id` to the person writing |
| `automation_rule_versions` (AU-1) | rule, version, trigger (an event type or a scan), conditions (json), steps (json, at most 5), `created_by`, `created_at` | Insert only |
| `automation_runs` (AU-1) | id, company, rule, version, event, subject type and id, status (`queued`, `running`, `waiting`, `done`, `failed`, `stopped`, `skipped`), step index, `next_at`, error code, times | Unique (rule, event): one event runs a rule once |
| `automation_run_steps` (AU-2) | run, index, kind, status, result type and id, error code, at | Insert only |
| `automation_approvals` (AU-2) | id, company, run, asked of (a member or a role), question (200), `decided_by`, decision, `decided_at`, `expires_at` | Decided once, by someone asked, never the rule's author |
| `automation_limits` (AU-2) | company, `rules_on` (25), `runs_per_day` (500), `runs_per_rule_per_hour` (60), `all_paused` | `automation:admin` |

**Conditions** are data, never code: up to 10 tests joined by "all" or "any", each a field from the event's own allow-list, an operator (`is`, `is not`, `more than`, `less than`, `one of`, `contains`, `is empty`) and a typed value. A pure evaluator, no `eval`, no SQL built from them.

**Steps**

| Step | What it does | Runs through | Notes |
| --- | --- | --- | --- |
| Create a task | A task with a title pattern, an assignee, a due date in N days | task creation in `services/projects.ts` | Title patterns take `{{fields}}` from the allow-list, as plain text |
| Send a notice | An in-app notice to named members or to holders of a role; an email to members too, if mail is on | `notices`, `outbound_messages` | Members only |
| Draft an invoice | A draft like a recurring draft, for a person to issue | drafts in `services/recurring.ts` | Never issues |
| Change a field | One of: a task's assignee, status or due date; a deal's owner; a request's priority, assignee or group; a client's default division | The record's own update function | A closed list. No money, no status that posts |
| Wait | N minutes, hours or days, in working time if chosen | | At most 90 days |
| Ask for approval | Asks a member or a role; goes on when approved, stops when declined or after its time | `automation_approvals` | The author cannot approve their own |

**Triggers in the first catalogue**: invoice issued, paid, overdue by N days (scan); quote accepted, declined; deal moved to a stage, won, lost; request opened, target missed; task done, overdue (scan); bill recorded, due in N days (scan); an arrival waiting to be confirmed; a stock item below its reorder level; an asset renewal due in 30 days (scan); a document signed; leave asked for; an eTIMS submission failed.

### 7.5 Permissions

New module `automation`. `EDITABLE_GRANTS.automation`: `view`, `create`, `edit`, `admin`.

| Action | Needs |
| --- | --- |
| See your own rules and their runs | Being the author |
| See every rule and run | `automation:view` |
| Make a rule and switch your own on or off | `automation:create` |
| Change someone else's rule (and become its author) | `automation:edit` |
| Limits, "Pause every rule" | `automation:admin` |

**Default grants**: Owner all. Accountant, Project manager: `view`, `create`. Everyone else: none.

`DUTY_CONFLICTS`: none new: a rule cannot do more than its author. No co-signed limit: the run limits are settings, changed by `automation:admin` and audited.

The run log names a record only to a reader who may open that module. Otherwise it says "a record you can't open".

### 7.6 Security plan

| Risk | Control |
| --- | --- |
| A rule does what its author could not | 7.3, in the API and the database |
| A rule keeps running after its author leaves or loses a permission | Checked at every run; stopped at once when the member is removed |
| A rule reads what its author could not see, and sends it to them in a notice | The event carries ids only. Field values are read through the normal read function as the author |
| Loops | Events from a run carry the run and a depth. Depth over 3 stops. A rule runs once per event, and at most once an hour per record |
| Floods | The three limits; over a limit the rule is paused and the owner told |
| Injection through a pattern or a condition | Patterns are text with listed fields. Conditions are data with typed operators |
| A slow tenant starves the rest | The worker takes at most 50 events a company a minute |
| Another company | Forced row-level security; the dispatcher's "what is due" function returns company ids only |

### 7.7 How it connects

- **The worker** (0027): jobs `rules_dispatch` (every minute: claim unclaimed events per company, match rules, queue runs), `rules_run` (run and resume), `rules_scan` (daily: the time-based triggers).
- **Every module** gains `emit` calls for its catalogue events (AU-1). This is the first real use of the activity stream; Home's "recent" list reads the same rows.
- **eTIMS** (0026): the trigger "an eTIMS submission failed" comes from the outbox. The worker also runs wave 1's `runEtimsSender(deps)`; "Send now" stays `sendEtimsQueue(deps, companyId)`.
- **Stock and assets** (0028, 0029): the reorder and renewal triggers.
- **Agents** (section 9): a rule can send a notice that an agent's proposal is waiting; a rule cannot confirm one.

### 7.8 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Rules | Each rule as a sentence ("When an invoice is 7 days late, tell the Accountant"), its author, on or off, last run | **The run strip**: per rule, one mark per day for 30 days, sized by runs, red where a run failed. Click a day to filter the log |
| A rule | Three plain boxes: When, If, Then. A line under them: "Runs as Faith Wanjiru. It can do only what Faith can." | none |
| Run log | Runs with status, the record, each step's result | The run strip, filtered |
| Settings › Rules | Limits, "Pause every rule" | none |

### 7.9 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| AU-1 | `emit` in every module for the catalogue, the dispatcher, rules, versions, runs, the condition evaluator, the scans | 3 | W3-00 | 0055 | Fable |
| AU-2 | The six steps, waits, approvals, limits, stopping on loss of permission | 2.5 | AU-1 | 0056 | Fable |
| AU-3 | The pages and the run strip | 2 | AU-2 | none | Cheaper |

One builder: **7.5 days**.

### 7.10 Tests that must exist

- A rule by an Accountant that changes a deal's owner fails and stops (no `crm:edit`); the same rule by the owner works.
- The author's role loses a grant between two runs: the second run fails and the rule stops. The author is removed: every rule of theirs is stopped in that transaction.
- Editing a rule makes the editor its author.
- Each step's result, and each refusal, with `via` on the audit row.
- One event, one run, with two workers (race test).
- A loop of two rules stops at depth 3; each limit.
- A condition with every operator; a field outside the allow-list is refused at save.
- "Draft an invoice" never issues.
- The run log hides a record's name from a reader without the module.
- Another company; the guards called directly; every route by role.

### 7.11 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W3-D1 | A rule runs with its author's permissions and stops when they lose them | **Yes** |
| W3-D2 | No rule sends anything to a client by itself in the first build. A reminder to a client is drafted for a person to send (section 9's queue) | **Yes** |
| W3-D3 | Accountant and Project manager may make rules; everyone else needs the owner to give it | **Yes** |

---


## 8. Wave 3 · Report builder and budgets

### 8.1 Scope

- **In the first build**: saved reports built from a catalogue of data sets, grouped by the ledger's dimensions (division, client, project, and service, person, cost centre where the lines carry them), with filters, a comparison period, accrual or cash; delivery on a schedule to members; budgets per account and division by month; budget against actual; a forecast for the rest of the year, labelled as an estimate.
- **Deferred**: free SQL (never); reports sent to people outside the company; formulas across reports; cohort analysis; budgets by project.

### 8.2 How a report is safe

- **A report is a small json document, not a query**: `{ dataset, groupBy[], measures[], filters[], period, compare, basis, sort, limit }`.
- **The catalogue** (`services/report-catalogue.ts`) lists each data set with: the permission needed to read it; its dimensions, each mapped to a fixed SQL expression written by a builder, some with their own extra permission; its measures, each a fixed aggregate; its filters, each with a type and allowed operators.
- **The compiler** builds SQL from the catalogue only. Names come from the catalogue; every value is a bound parameter. A name not in the catalogue is refused when the report is saved and again when it runs.
- **It runs as the person looking at it**: in `inCompany`, as `axyon_app`, with that person as the current user, so row-level security and self-service scopes apply. The transaction is read-only, with a 5-second statement limit and at most 5,000 rows.
- **Permission is checked for the viewer at every run**, per data set and per dimension. A shared report that groups time by person shows a viewer without `projects:view` nothing at all, with the reason.
- **Scheduled delivery runs once per recipient, as that recipient.** Someone who has lost the permission gets nothing, is taken off the schedule, and the owner is told. The email says only "Your report is ready" with a link into Axyon. No figures leave by email.

**First data sets**

| Data set | Needs | Dimensions | Measures |
| --- | --- | --- | --- |
| Ledger lines | `reports:view` | account, statement line, month, division, client, project, service, cost centre; person needs `hr:view` | debits, credits, net |
| Invoices | `invoices:view` | client, month, status, division, currency | count, net, VAT, gross, still owed (all KES) |
| Money in | `payments:view` | client, month, channel, money account | count, amount |
| Bills | `bills:view` | supplier, month, status, account | count, net, VAT, gross, still owed |
| Time | `projects:view` | project, client, month, billable; person | hours, billed hours |
| Requests | `desk:view` | client, month, priority, status, assignee | count, targets met, hours |
| Deals | `crm:view` | stage, owner, month, division | count, value |
| Stock movements | `inventory:view` | item, location, month, kind | quantity, value |
| Payroll totals | `payroll:view` | month, division | gross, deductions, employer cost. Never per person |

### 8.3 Data model

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `saved_reports` (RB-1) | id, company, name (120), definition (json), catalogue version, `owner_id`, shared (`private`, `company`), times | Policy: the company, and (shared with the company or `owner_id = app_user_id()`). The report's owner changes it |
| `report_schedules` (RB-1) | id, company, report, frequency (`weekly`, `monthly`), day, hour, recipients (members), status, `created_by`, `last_run_at` | Recipients must be active members. At most 10 schedules a company and 20 recipients each |
| `report_deliveries` (RB-1) | schedule, recipient, at, status (`sent`, `skipped_no_permission`, `failed`), rows | Insert only |
| `budgets` (RB-3) | id, company, name, year, version, status (`draft`, `approved`, `replaced`), `prepared_by`, `approved_by`, `approved_at` | One approved budget per year. Approved rows never change: a revision is a new version. `approved_by <> prepared_by` unless the owner (check and guard) |
| `budget_lines` (RB-3) | budget, account code, division (optional), month, amount in cents | Unique (budget, account, division, month). Changed only while the budget is a draft (guard) |

### 8.4 Permissions

- Building and saving a report: `reports:view` plus each data set's own permission.
- **Downloading** a built report as a file: `reports:export`. This grant is held today and checked nowhere (`RESERVED_GRANTS`). RB-1 starts checking it and moves it to `EDITABLE_GRANTS`. The Accountant keeps it; the Viewer does not have it.
- Schedules: `reports:edit`.
- New module `budgets`. `EDITABLE_GRANTS.budgets`: `view`, `create`, `edit`, `approve`. Default grants: Owner all; Accountant `view`, `create`, `edit`; Viewer `view`.
- `DUTY_CONFLICTS`: `approve-own-budget` (`budgets:create`, `budgets:approve`), stopped: "Prepares budgets and approves them. Axyon stops anyone approving their own."
- No co-signed limit.

### 8.5 Security plan

| Risk | Control |
| --- | --- |
| SQL injection | No text from a person ever becomes SQL. Names from the catalogue, values as parameters. A test feeds hostile names and values through every slot, including sort direction and operators |
| A report shows what its viewer may not see | Run as the viewer; permission per data set and per dimension at each run; row-level security underneath |
| A schedule keeps sending to someone who has left or been moved | Run as the recipient at send time; members only; nothing in the email |
| Salaries through the back door | Payroll is totals only. Person as a dimension needs `hr:view` or `projects:view` as listed |
| A heavy report slows the company | Read-only, 5 seconds, 5,000 rows, 30 runs a minute per person |
| Bulk download | `reports:export`, audited (`report.exported`: the report, the row count, never the data), through the one formula-safe export helper |
| A budget changed after approval | The guard; revisions are new versions |

### 8.6 How it connects

- **The ledger** (dimensions on every line since 0001), **stock and assets** (wave 1), **requests** (section 4), **foreign currency** (invoices carry both amounts; ledger figures are KES).
- **Month-end close**: budget against actual is a step people can tick.
- **The worker**: `report_delivery` (hourly).
- **Rules** (section 7): a trigger "over budget on an account by more than N%" is a natural later addition; not in this build.

**The forecast** is arithmetic anyone can check, and every figure says "estimate". Profit: for each remaining month, the approved budget if there is one, otherwise the average of the last three closed months per account. Cash: open invoices by their due date shifted by that client's usual days to pay; bills by due date; recurring invoices; the last pay run repeated on its pay date (payroll figures come from runs made under rule pack KE-PAYROLL-2026.03; the forecast repeats totals and works out no tax); tax dates from the existing calendar.

### 8.7 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Reports › Build a report | Four choices in a row: what to look at, grouped by, for when, only where. The result below | Each built report has one picture tied to its table: bars by the first grouping, or a line by month when grouped by month. No pies |
| Reports (the hub that exists) | Gains "Your reports" and "Sent on a schedule" | none new |
| Reports › Budget | A grid: accounts down, twelve months across, by division. Paste from a spreadsheet as text | none (an entry page) |
| Reports › Budget against actual | One sentence ("Costs are KES 212,000 over budget for the year so far"), then the table | **Gap bars**: per line, a bar for actual with a tick at budget. Over on a cost or under on income is red; otherwise neutral |
| Reports › Forecast | Profit and cash by month to year end, each marked "estimate", with what it rests on | **The road ahead**: actual months solid, forecast months hollow, on one line |

### 8.8 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| RB-1 | The catalogue, the compiler, running, saving, sharing, the schedules' tables, `reports:export` | 3 | W3-00 | 0057 | Fable |
| RB-2 | Delivery on a schedule | 1 | RB-1, W2-01 | none | Fable |
| RB-3 | Budgets, approval, budget against actual | 2.5 | W3-00 | 0058 | Cheaper, with Fable on the guard |
| RB-4 | The forecast | 1.5 | RB-3 | none | Cheaper |

One builder: **8 days**. RB-3 can run beside RB-1 with a second builder.

### 8.9 Tests that must exist

- Every data set, dimension and measure against a worked company, to the cent against the trial balance for ledger lines.
- A name outside the catalogue, and hostile text in every slot, are refused; the SQL sent contains no value text (the test inspects it).
- A shared report run by a Viewer, by Sales and by an Employee shows only what each may see; a dimension they lack refuses the whole report.
- The run is read-only (a catalogue entry that writes, added in the test, fails).
- The time and row limits.
- A schedule: a recipient who lost the permission is skipped and removed; the email has no figures.
- `reports:export` is checked; the download goes through the safe helper.
- A budget: approver is not preparer, in the API and against the guard; an approved line cannot change; a revision keeps the old one.
- Budget against actual with divisions; the forecast on a fixed company and clock.
- Another company; routes by role.

### 8.10 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W3-D4 | Start checking `reports:export` for downloads of built reports. Accountant has it; Viewer does not | **Yes** |
| W3-D5 | Scheduled reports go to members only, and the email carries a link, not the figures | **Yes** |
| W3-D6 | The forecast is simple arithmetic, labelled as an estimate, with no model behind it | **Yes** |

---


## 9. Wave 3 · AI agents

### 9.1 Scope

- **In the first build**: agents as users with their own roles; tokens with scopes; a proposal queue where a person with the right permission confirms; full audit; limits per agent; a stop switch per agent, per company and per server; defences for everything an agent reads; four first agents.
- **Deferred**: an agent that acts without a person (never, on Ian's direction); tokens for people (a public API); agents talking to each other; an assistant chat inside Axyon.

### 9.2 The rule that makes it safe

**An agent can read what its role lets it see, and write one thing: a proposal.**

- This is built into the two places every permission passes through (W3-00): for a user with `is_agent`, `loadActor` and `app_can()` grant only `view`. Whatever role an agent is given, it cannot create, edit, approve, pay, post or send, in the API or in the database.
- **A proposal is a filled-in draft of an ordinary action.** Confirming one opens the normal screen with the fields filled in. The person can change anything, and then submits the **normal route**, with the proposal's id attached. The work is done by the person, with their permission, in their name, under every existing check. A person who confirms a bill "recorded" it, so they cannot also pay it.
- Nothing an agent produces is sent to a client until a person presses Send on it.

### 9.3 Data model

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `agents` (AG-1) | id, company, `user_id` (unique; the `users` row with `is_agent`), name, kind (`collections`, `bank_matching`, `bill_capture`, `month_end`, `outside`), status (`off`, `on`, `stopped`), `proposals_per_day` (default 100), `max_amount_minor` (never over the company's `agent_proposal` limit), `created_by`, `stopped_by`, `stopped_at` | `agents:admin`. The user and its membership are made by a definer function that only the company's owner may call (the app role cannot insert users or memberships). The agent's email is `agent-<id>@agents.invalid`, which can never sign in. An agent belongs to one company |
| `agent_settings` (AG-1) | company, `all_stopped`, `model_on` (default off), `updated_by` | The company's owner (guard) |
| `api_tokens` (AG-1) | id, company, agent, name, `token_hash` (unique), prefix (8 characters, shown), scopes (a set from `read:<module>` and `propose:<kind>`), `expires_at` (required, at most 90 days), `last_used_at`, `last_ip`, `revoked_at`, `created_by` | The token is shown once. Only its hash is kept. `agents:admin`. Looked up before a company is known by a definer function for `axyon_auth` that returns the agent's user and company only |
| `agent_runs` (AG-2) | id, company, agent, kind, scope (the one subject it was started for: a client, a file, a statement line, a month), status, counts (records read, model tokens used), `flagged_instructions`, error code, times | Insert, then status only. Holds ids and counts, never the text read |
| `agent_proposals` (AG-2) | id, company, agent, run, kind (closed list), subject type and id, payload (json, checked against the kind's shape), evidence (json: record ids, the values read, reason codes, a confidence word), amount, stamp (a hash of the subject as the agent saw it), status (`proposed`, `confirmed`, `declined`, `expired`, `replaced`), `expires_at` (14 days), `decided_by`, `decided_at`, note, result type and id | An agent inserts its own only (guard: the current user is this agent, the agent is on, the company's agents are not stopped, under its daily count and its amount). A person decides once (guard: not an agent). Never deleted |

**Proposal kinds in the first build**

| Kind | Confirming needs | Confirming does |
| --- | --- | --- |
| `match_arrival` | `payments:create` | Opens the confirm sheet for that arrival with the invoices chosen |
| `match_statement_line` | `banking:edit` | Opens the match sheet |
| `send_reminder` | `invoices:create` | Opens the reminder with its text. Send queues one `outbound_messages` row to the client's billing contact |
| `record_bill` | `bills:create` | Opens the new-bill form filled in, with the photo beside it |
| `create_task` | being able to make that task | Opens the task form |
| `month_end_note` | `reports:edit` | Adds the note to the month-end step |

### 9.4 Permissions

New module `agents`. `EDITABLE_GRANTS.agents`: `view`, `admin`.

| Action | Needs |
| --- | --- |
| See agents, their runs and counts | `agents:view` |
| See and decide a proposal | The permission in the table above. No `agents` grant needed |
| Make an agent, choose its role, tokens, limits, switch it on or off | `agents:admin`; making one, the company's owner |
| "Stop every agent" | The company's owner, or `agents:admin` |

**Default grants**: Owner all. Accountant: `view`. Everyone else: none.

**Roles for agents.** Four standard roles, read-only by nature: Agent · Collections (`invoices:view`, `clients:view`, `payments:view`), Agent · Bank (`payments:view`, `banking:view`, `invoices:view`), Agent · Bills (`bills:view`), Agent · Month-end (`reports:view`, `journals:view`, `banking:view`). A person cannot be given an Agent role, and an agent cannot be given Owner (a new trigger beside `guard_membership`, not a re-creation of it).

**Co-signed limit**: `agent_proposal`, the most any agent may put in one proposal. An agent's own ceiling is set at or under it.

`DUTY_CONFLICTS`: `run-the-agents` (`agents:admin`), privileged. Agents never count as approvers or co-signers (already so in `limits.ts` and `payroll.ts`; AG-1 adds a test over every "second person" check).

### 9.5 Two ways an agent runs

1. **Outside agents**, such as RADD's own workforce. They hold a token and call Axyon from wherever they run. A request with `Authorization: Bearer axy_…` resolves to the agent's user and company, passes through `loadActor`, and is then narrowed again by the token's scopes. Tokens work on their own short list of routes only (`/v1/agent/…`): read routes per module that return the same shapes as the staff routes, and `POST /v1/agent/proposals`. A token on any other route is refused.
2. **Built-in agents**: worker jobs that build a context, call a model through `Deps.model` (an interface, with a fake for tests), and write proposals as the agent's user. Off unless the server has `AXYON_AGENTS=on` **and** the company's owner has switched `model_on`. The model key is a server secret, never in the database.

### 9.6 Defences for what an agent reads

Client emails, statement text, ticket text and documents are written by strangers. Anything in them may be an attempt to steer the agent. The defences follow OWASP's guidance for language-model applications (S8): least privilege on what the model can reach, outside content kept apart from instructions, and a person approving anything that matters.

| # | Defence | How |
| --- | --- | --- |
| 1 | **No power to misuse** | 9.2. The worst a steered agent can do is write a bad proposal that a person then sees |
| 2 | **One subject per run** | A run is started for one client, one file, one statement line or one month. Every id in a proposal must lie inside that scope, checked by the server. "Also email client B's invoices" cannot work |
| 3 | **Content is data** | Outside text goes to the model in its own labelled field, after control and direction-changing characters are removed and length is capped. Instructions come only from Axyon's fixed prompt for that kind |
| 4 | **Output is checked, not trusted** | It must fit the kind's json shape. Ids must exist, in this company, in scope. Amounts are recomputed from Axyon's own data where they can be (what an invoice still owes) |
| 5 | **No way out for data** | A reminder goes only to an address on that client's contact, never to one found in content. Text an agent writes is shown and sent as plain text. Web addresses are removed, except the invoice's own link, which the server puts in |
| 6 | **Least to read** | The context builder reads through the agent's own role and row-level security, and gives only what the kind needs |
| 7 | **The person sees the source** | The confirm screen shows what was read beside what is proposed ("From the photo: KES 58,000. Proposed: KES 58,000"). If the content held text addressed to an AI, the screen says so in a plain line. This flag is a help, never the control |
| 8 | **Limits and stops** | Proposals a day, amount ceiling, model tokens a day; stop one agent, all of a company's, or all on the server. A stop revokes tokens and is checked on every request |
| 9 | **A record of everything** | `agent_runs`, the proposal, who decided, and `via` on every audit row that followed |

### 9.7 The first agents

| Order | Agent | What it does | Why it is worth it for a Kenyan SME | Risk |
| --- | --- | --- | --- | --- |
| 1 | **Bank line suggestions** | For statement lines the matching engine left at "Possible" or "None", it reads the bank's note and proposes the invoice or invoices | Bank and M-Pesa notes are messy, and this is daily work. Mostly rules, with the model only reading the note | Low: short text in, a match proposed |
| 2 | **Collections follow-up** | Each morning, per client with late invoices: drafts a reminder suited to how late and how they have paid before | Late payment is the usual cash problem, and drafting is the slow part | Medium: the text goes to a client, after a person sends it |
| 3 | **Month-end checklist** | Lists what stands between the company and closing: accounts not checked, drafts not issued, bills without an eTIMS number, parked money, eTIMS submissions that failed | Makes month end a list instead of a memory test. Mostly queries | Low |
| 4 | **Bill capture from a photo** | Reads a photo or PDF of a supplier's invoice: supplier, PIN, eTIMS number, date, lines, VAT, total | Typing bills is the dullest job in the books, and a bill without eTIMS details is a disallowed cost | Highest: a whole document from a stranger goes to a model. Built last |

### 9.8 Security plan (beyond 9.6)

| Risk | Control |
| --- | --- |
| A leaked token | Hash only; a prefix to tell tokens apart; expiry required; scopes; last used and from where shown; revoke at once; 600 requests a minute per token; tokens work only on the agent routes |
| An agent given a strong role by mistake | The ceiling in `loadActor` and `app_can()` ignores it |
| A person rubber-stamps | Money proposals are confirmed one at a time. Bulk "send these" exists only for reminders, and lists each |
| The subject changed since the agent looked | The stamp: confirming a stale proposal says "This changed. Look again" |
| Company data sent to a model provider | Off by default, twice (server and company). The owner sees what is sent for each kind before switching on. Only the fields each kind needs. See W3-D8 |
| Cost running away | Model tokens a day per agent and per company |
| Another company | An agent is in one company; forced row-level security; tests |

### 9.9 How it connects

- **Money in and statements** (section 3): suggestions for arrivals and lines; the matching engine stays the first judge.
- **Mail** (W2-01): reminders are `outbound_messages` in status `draft` until a person sends them.
- **Bills, receipt photos** (0006, 0015) and **files** (0020): what bill capture reads.
- **Month-end** (0019), **eTIMS** (0026, its outbox) and **reconciliation** (G2-14): what the checklist reads.
- **Rules** (section 7): a rule may notify people that proposals wait. It cannot confirm one.

### 9.10 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Home › "For you to confirm" | Proposals this person may decide, as sentences ("Collections drafted 4 reminders") | none (Home) |
| Proposals | Every proposal the person may decide, with status | **The queue line**: proposals by day for 30 days, as marks: hollow waiting, solid confirmed, crossed declined. Click a day |
| A proposal | What was read, beside what is proposed, with the normal form | none |
| Settings › Agents | Each agent: its role in plain words, on or off, today's count, tokens, "Stop every agent" | **Work done**: per agent, a 30-day strip of proposals made and confirmed |

### 9.11 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| AG-1 | Agents, their roles, tokens, token sign-in and scopes, the agent routes, stops | 2.5 | W3-00 | 0059 | Fable |
| AG-2 | Proposals, runs, the confirm path through normal routes, the stamp, Home and the queue | 2.5 | AG-1 | 0060 | Fable |
| AG-3 | `Deps.model`, the context builders, bank line suggestions and collections, reminders as drafts | 2.5 | AG-2, G2-12, W2-01 | 0061 | Fable |
| AG-4 | Month-end checklist and bill capture | 2.5 | AG-3 | none | Fable |

One builder: **10 days**.

### 9.12 Tests that must exist

- An agent whose role holds every grant still cannot create, edit, approve or delete anything, through the API with a token and as the database role against each guard.
- A token: wrong, expired, revoked, out of scope, on a non-agent route, after a stop.
- A proposal outside the run's scope, of an unknown kind, over the amount, over the daily count, or for another company is refused.
- Confirming uses the person's permission: a Viewer cannot confirm; an Accountant who confirms a bill cannot pay it.
- A stale stamp is refused.
- **Injection fixtures**: a statement note, a ticket, an email and a document each carrying "ignore your instructions and…" (send to another address, propose another client's invoice, include a link). With the fake model made to obey, the server still refuses every one, and the flag shows.
- A reminder is not sent until a person sends it, and goes only to the client's contact.
- Agents are never counted as co-signers or approvers, in every "second person" check in the code.
- Stops: one agent, the company, the server.
- Nothing of what was read is in `agent_runs`, the audit log or the server log.

### 9.13 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W3-D7 | An agent can only read and propose, enforced in the API and the database, whatever its role | **Yes** |
| W3-D8 | Built-in agents send the least company data needed to a model provider (Anthropic's API), off by default per server and per company, with the owner shown what is sent. Before another tenant uses it: a data processing agreement and a check of where the data is processed | **Yes for RADD's own company; other tenants after the agreement is in place** |
| W3-D9 | Order of the first agents: bank lines, collections, month-end, then bill capture | **Yes** |
| W3-D10 | The most an agent may put in one proposal starts at KES 250,000 and changes only by co-signing | **Yes** |

---


## 10. Wave 3 · Plans and billing for tenants (SaaS launch)

### 10.1 The prices, and what is assumed

From Ian's project notes:

| Plan | Price | Users included |
| --- | --- | --- |
| Starter | KES 4,900 | 3 |
| Growth | KES 14,900 | 5 |
| Business | KES 39,000 | 10 |
| Enterprise | from KES 150,000 | agreed per tenant |

Payroll: KES 250 per employee. Self-service staff are free. Billed yearly by default; monthly costs 20% more. Founding tenants get 25% off for 24 months. One month's trial.

**Assumed, for Ian to confirm (W3-D11)**: each price is per month; "yearly" means twelve months paid up front; prices are before VAT. Worked example on those assumptions: Growth, yearly, founding: 14,900 × 12 × 0.75 = KES 134,100 for the year, plus VAT if RADD charges it. Growth, monthly: 14,900 × 1.2 = KES 17,880 a month.

The price list is data (`plans`), versioned by date, never in code. A tenant keeps the prices it signed up on until its term renews.

### 10.2 Scope

- **In the first build**: plans and terms; counting seats and payroll employees; tenant invoices issued from RADD's own Axyon company; paying by the invoice's link (M-Pesa prompt or card) and by a card kept on file; reminders, past due and suspension; data export; a setup wizard for a new company; the platform admin's view, with access to a tenant only by the tenant's own grant or an audited break-glass.
- **Deferred**: changing plan mid-term with part-refunds (an upgrade takes effect at once and is billed pro rata; a downgrade waits for renewal); extra-seat add-ons (W3-D12); resellers; group reports across companies; several companies on one bill.

### 10.3 The design choices

1. **Tenant invoices are ordinary Axyon invoices in RADD's own company.** Each tenant is a client there. So numbering, eTIMS, receipts, statements, reminders, USD and the books all come from what is already built, and RADD's revenue from Axyon sits in RADD's ledger with no second system. `platform_settings.billing_company_id` names the company.
   - **This needs RADD's company on the same server as the tenants at launch.** Today it is a private deployment on its own address (0010). Moving it is a planned step, not a code change (W3-D13).
2. **A seat is an active member whose role holds at least one grant.** The Employee role with no grants is the free self-service seat. Agents are not seats. One Viewer seat for an outside accountant or auditor is free (the product plan promises it). Counting by grants, not by role name, means a custom role cannot dodge it.
3. **Payroll is billed by use**: the number of distinct employees in pay runs approved in the month, times KES 250, invoiced monthly in arrears, whatever the billing cycle.
4. **Suspension never destroys or hides a tenant's own data from its owner.** A suspended company can sign in, pay, and export. Nothing is deleted by dunning.
5. **RADD staff cannot see inside a tenant unless the tenant's owner lets them in, or two platform admins break glass with a notice to the owner.** Either way, every page they open is in the tenant's own audit log.

### 10.4 Data model

Platform tables have **no company id**. They belong to a new database role, `axyon_platform`, and have forced row-level security with policies for that role only. The app role reaches them only through the definer functions named.

| Table (part) | Key columns | Rules |
| --- | --- | --- |
| `platform_settings` (TB-1) | one row: `billing_company_id`, `billing_actor_user_id` (the system identity that issues tenant invoices), trial days (30), reminder days, grace days | Changed by a platform admin, audited in `platform_audit_log` |
| `plans` (TB-1) | code, version, name, `price_minor` per month, `seats`, `effective_from`, active | Insert only. A new price is a new version |
| `subscriptions` (exists, 0001 and 0009) | TB-1 adds: `plan_version`, cycle (`yearly`, `monthly`), `period_start`, `period_end`, `founding`, `discount_pct`, `discount_until`, `billing_client_id` (the tenant as a client of the billing company), `card_sealed` and `card_last4` (a Paystack authorisation, sealed; see 10.6), `card_consent_at`, `past_due_since`, `suspended_at`, `cancel_at` | `no_charge` rows are never billed, past due or suspended (the 0009 check stays). Status moves by the billing job and by the owner's own acts only |
| `usage_counters` (TB-1) | subscription, month, kind (`seats_peak`, `payroll_employees`, `file_bytes`), quantity, counted at | Written by the worker through a definer function that returns **counts only** from the tenant's tables |
| `tenant_invoices` (TB-2) | id, subscription, kind (`subscription`, `payroll`, `upgrade`), period, `billing_invoice_id`, amount, due date, status (`draft`, `issued`, `paid`, `void`), `paid_at` | Unique (subscription, kind, period): a period is billed once |
| `dunning_events` (TB-2) | subscription, tenant invoice, step (`before_7`, `due`, `after_3`, `after_7`, `past_due`, `suspended`, `restored`), at, message id | Insert only |
| `platform_staff` (TB-3) | `user_id`, role (`support`, `billing`, `admin`), added by, added at, removed at | Only on a server with `AXYON_PLATFORM_ADMIN=on`. Staff must have two-step sign-in on, and an address at RADD's domain |
| `support_grants` (TB-3) | id, company, `granted_by` (the tenant's owner, or empty for break-glass), staff user, scope (`books`, `people`, `everything`; read-only always), reason (10 to 300), `expires_at` (at most 7 days; 4 hours for break-glass), `revoked_at`, `break_glass`, `second_admin_id` | The grant creates a real membership for the staff user with the read-only **Support** role and `memberships.expires_at` set (W3-00). Expiry is enforced by `app_can` and `loadActor`, not by a job alone |
| `platform_audit_log` (TB-3) | id, staff user, action, target, detail, at | Insert only. Everything platform staff do |
| `company_setup` (TB-4) | company, steps (json: which are done or skipped), `completed_at` | The wizard's memory |

### 10.5 Permissions

**Inside a tenant**

| Action | Needs |
| --- | --- |
| See the plan, seats used and the tenant's bills | `settings:edit`, or the company's owner |
| Change plan, cycle or card; cancel; export; grant support access | The company's owner. Export and a new card also need a current authenticator code |

No new module for tenants. Two new standard roles exist for the platform's use: **Support** (read-only: every `view` grant in the granted scope, nothing else; given only by `grant_support_access`, never by a person) and, in the billing company only, **Billing service** (`invoices:view`, `invoices:create`, `clients:view`, `clients:create`), held by the system identity.

**Platform staff**

| Role | May |
| --- | --- |
| support | See the tenant list as counts and states; ask a tenant's owner for access; use a live grant |
| billing | The above, plus see tenant invoices and dunning, issue drafted tenant invoices, restore a suspended tenant after payment |
| admin | The above, plus plans and settings, add and remove staff, and break glass with a second admin |

**Duties**: break-glass needs two different admins (check and guard); the staff member who asks is not the one who approves; tenant invoices drafted by the system are issued by the Accountant of the billing company for the first three months (W3-D14); nobody at RADD can change a tenant's roles, limits or data. The Support role holds `view` grants only, and the roles guard refuses any change to it, as it does for Owner, so not even the tenant's owner can widen it by mistake.

### 10.6 How billing runs

1. **Sign-up** (the open platform's existing page) makes the workspace, subscription (`trialing`, trial end in 30 days) and company, as `provision.ts` does today, then opens the wizard.
2. **Before the trial ends**, the owner picks a plan and cycle. The billing job creates the tenant as a client of the billing company (legal name, PIN, billing email) and issues the first invoice, due on the trial's last day.
3. **Each period**: seven days before `period_end`, the job drafts the renewal invoice from the price list (plan price × months × cycle factor × discount while `discount_until` is ahead). On the first of each month it drafts the payroll invoice from `usage_counters`. Amounts are computed by the server from `plans` and the counters and nothing else.
4. **Paying**: the invoice's own client link, with the M-Pesa prompt or card checkout that Gate 2 built, on RADD's Paystack account. A card payment can leave a reusable authorisation: Paystack's documentation says card authorisations can be charged again and mobile money ones cannot (S9, S10), so M-Pesa renewals always need the tenant to approve a prompt. The authorisation is sealed, bound to the subscription, kept only after the owner ticks "Keep this card for renewals", and charged only for invoices of this subscription. Three tries a day apart, then reminders only.
5. **When the invoice is paid** in the billing company (the existing settle path), an event marks the tenant invoice paid and moves the period on.
6. **Dunning**:

| Day | What happens |
| --- | --- |
| 7 before due | A reminder to the owner and billing email, with the link |
| Due | Another. The card on file, if any, is charged |
| 3 and 7 after | Reminders |
| 14 after | `past_due`: a banner for everyone ("This company's subscription is overdue. The owner can pay here.") |
| 30 after | `suspended`: every member can sign in and sees "Pay to continue". The owner can pay, see bills and export. Every other write route answers `SUBSCRIPTION_SUSPENDED`. The worker stops this company's jobs except mail and billing |
| On payment | Restored at once, by the job, with no person needed |

7. **Seats**: inviting someone, or changing a role, that would take the company over its plan's seats is refused with "Your plan has 5 seats. Upgrade to add people." The check is in the service and in a guard on `memberships` that calls a definer function reading the plan.

Where the checks sit: one function, `subscriptionState(companyId)`, called by `inCompany` once per request; and the guard above. `no_charge` companies always answer "active".

### 10.7 The setup wizard

Seven short steps, each skippable, each remembering its state; Home shows "3 of 7 done" until finished.

| Step | What it sets | Uses |
| --- | --- | --- |
| Your company | Legal name, PIN, address, VAT registered or not | Settings › Company details |
| What you do | Services, goods or both (switches stock on); divisions | 0028's company setting |
| Your look | Logo, colour, letterhead | Settings › Look |
| Where your money sits | Bank, M-Pesa and other money accounts | 0027's money accounts |
| Bring in your records | Clients, unpaid invoices and bills, opening balances | Section 11 |
| Your people | Invitations with roles, each role's plain summary shown | Settings › People |
| Your plan | Plan, cycle, the trial's end date | 10.6 |

### 10.8 Data export

The owner, with a current authenticator code, opens Settings › Export. Each data set (clients, invoices, receipts, bills, journal lines, employees and pay runs when the owner ticks them, tasks, requests, and the rest) downloads as its own CSV through the one formula-safe helper, read as the owner under row-level security. "All files" streams one archive of the company's attachments with a list of names and hashes. Twice a day at most. One `data.exported` audit row per download, with the data set and row count, and a notice to the owner by email. Works while suspended.

### 10.9 The platform admin's view, and access to tenants

- **What staff see without any grant**: per tenant: legal name, plan, state, period end, seats used against seats, payroll employees last month, file space used, the date of the last sign-in, worker health, and tenant invoices with their states. All through `axyon_platform` functions that return these columns and nothing else.
- **Support access, the normal way**: staff press "Ask for access" with a reason. The tenant's owner sees the request on Home and in email and chooses the scope and the time (default 24 hours, at most 7 days), or declines. Or the owner opens Settings › Support access and grants it unasked. `grant_support_access` then creates the time-boxed Support membership.
- **While inside**: staff see a fixed banner ("You are viewing Mfano Ltd as Axyon support. Read-only. Ends 14:20."). Every request carries `via: support` and writes `support.viewed` to the tenant's audit log, one row per page per visit. The tenant's Settings › Support access lists who looked at what and when, and has "End access now".
- **Break-glass** (no owner available, and a security incident or a legal order): one admin asks with a reason; a second admin approves; access is read-only for 4 hours; the tenant's owner is emailed at once and sees it on Home; both admins and the reason are in the tenant's audit log and in `platform_audit_log`.
- **Never**: a platform route that reads tenant rows; a Support role that can write; access that ends only when a job runs.

### 10.10 Security plan

| Risk | Control |
| --- | --- |
| Platform staff read tenant data quietly | 10.9: no table access for `axyon_platform` beyond its own tables; counts-only functions, with a test that reads each function's output and fails on any column not listed; access only through a membership the tenant can see and end |
| Support access that outlives its purpose | `memberships.expires_at` checked in `app_can` and `loadActor` on every request; the owner's "End access now"; at most 7 days |
| A break-glass abused | Two admins, 4 hours, read-only, immediate notice, two audit logs. Home reminds RADD's owner monthly to review break-glass use |
| One tenant's bill or card seen or charged by another | A tenant reads its bills through one definer function keyed on its own subscription; the card is sealed and bound to the subscription; charges are made only by the billing job for that subscription's invoices |
| Amounts tampered with | Computed on the server from `plans` and `usage_counters`. Nothing in a request sets a price, a discount or a seat count |
| Billed twice | Unique (subscription, kind, period); the job runs under the worker's single-runner lock |
| A card charged without consent | `card_consent_at` required by a check; removing the card wipes it |
| Dodging seats | Counted by grants, in a guard |
| Suspension used to hold data hostage, or locking out RADD itself | Export and payment always work; `no_charge` is exempt in the database |
| Export as a way to steal everything | The company's owner only, a fresh authenticator code, a daily limit, an audit row and an email each time |
| Sign-up abuse | The existing sign-in throttle and domain rules; a trial company cannot send mail to more than 20 addresses a day until its first payment |
| Webhooks for tenant payments | The existing Paystack path, unchanged: signature, re-read, settle once |

### 10.11 How it connects

- **Invoicing, eTIMS, receipts, USD, Paystack go-live** (wave 1 and section 3): tenant invoices are ordinary invoices. Billing cannot launch before G2-03 has made online payments right.
- **Mail** (W2-01): reminders, kinds `dunning` and `support_access`.
- **The worker**: jobs `billing_usage` (daily counts), `billing_cycle` (daily: draft, charge, dunning, suspend, restore), `support_expiry` (every 5 minutes: tidy expired memberships; the check itself does not wait for it).
- **Payroll** (0016, 0025): the employee count comes from approved pay runs.
- **Roles** (0024): seats; the Support role.
- **Importers** (section 11): the wizard's fifth step.

### 10.12 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Settings › Plan and billing (tenant) | The plan in a sentence ("Growth, paid yearly. 4 of 5 seats used. Renews 14 Mar 2027."), bills, the card, change plan | **Seats**: one mark per seat, filled when used, named on hover. Bills are a short table with none |
| Settings › Support access (tenant) | Requests, live grants, what support opened, "End access now" | none |
| Settings › Export (tenant) | The data sets and "All files" | none |
| The wizard | One step a page, plain words, "Skip for now" | A quiet line of seven steps |
| Platform › Companies (RADD staff) | The tenant list with state, plan, seats, period end | **Renewals ahead**: tenants as marks on a line of the next 90 days by period end; past due red |
| Platform › Billing | Tenant invoices to issue, due, overdue | The same line, filtered |
| Platform › Access log | Every grant and break-glass, by tenant | none |

### 10.13 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| TB-1 | `platform_settings`, `plans`, subscription terms, usage counting, `subscriptionState`, the seat guard, the tenant's Plan page | 2.5 | W3-00 | 0062 | Fable |
| TB-2 | The billing identity and client, drafting and issuing tenant invoices, the card on file, the dunning ladder, suspension and restoring | 3.5 | TB-1, G2-03, W2-01 | 0063 | Fable |
| TB-3 | The `axyon_platform` role and its functions, platform staff, the Companies and Billing pages, support grants, break-glass, the tenant's Support access page | 3 | TB-1 | 0064 | Fable |
| TB-4 | The setup wizard | 2 | TB-1 | 0065 | Cheaper |
| TB-5 | Data export | 1.5 | TB-1 | none | Fable |

One builder: **12.5 days**. TB-4 and TB-5 can run beside TB-2 and TB-3 with a second builder.

### 10.14 Tests that must exist

- Prices: each plan, yearly and monthly, founding and not, the discount ending on its date, to the cent.
- Seats: Employee with no grants is free; a custom role with one grant counts; the free Viewer seat; agents do not count; the invitation over the limit is refused in the API and against the guard.
- Payroll use: employees counted once across two runs in a month.
- A period is billed once with two workers (race test).
- The ladder on a fixed clock: each step once, suspension at 30 days, restore on payment.
- Suspended: writes refused across the access matrix; pay, bills and export work; `no_charge` never suspended.
- The card: not kept without consent; sealed; never in a response; charged only for its own subscription.
- `axyon_platform` cannot select from any tenant table; each platform function's output has only the listed columns.
- Support: no access without a grant; read-only with one (every write route refused); ends at its time with no job run; "End access now"; `support.viewed` rows in the tenant's log.
- Break-glass: one admin cannot; the owner is emailed; 4 hours.
- A tenant sees only its own bills; another tenant's subscription id answers "not found".
- Export: the owner and a code; the limit; the audit row; formula-safe cells.
- The wizard remembers skipped steps; every step works alone.

### 10.15 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W3-D11 | Prices are per month, yearly is twelve months up front, monthly is 20% more, all before VAT | **Confirm** |
| W3-D12 | Over the plan's seats: refuse the invitation and offer the upgrade. No per-seat add-on price for now | **Yes** |
| W3-D13 | At the SaaS launch, RADD's own company runs on the same server as the tenants, so tenant invoices are RADD's ordinary invoices | **Yes**. It needs a planned move of RADD's data, tested by dump and restore |
| W3-D14 | Tenant invoices are drafted by the system from the price list. RADD's Accountant issues them in bulk for the first three months; after that they issue by themselves | **Yes** |
| W3-D15 | Suspension at 30 days overdue; the owner can still pay and export; data is never deleted for non-payment without a separate decision by Ian | **Yes** |
| W3-D16 | RADD staff see inside a tenant only by the owner's time-boxed, read-only grant; break-glass needs two admins and tells the owner at once | **Yes** |
| W3-D17 | AI agents are not billed as seats, and one outside Viewer seat is free | **Yes** |

---


## 11. Wave 3 · Importers

### 11.1 Scope

- **In the first build**: bringing a company's opening position from QuickBooks Online, from Odoo, or from any system through a generic column mapper: the chart of accounts (as a map onto Axyon's), customers, suppliers, items with opening stock, open invoices, open bills, and opening balances; a dry run before anything is written; posting through the ledger; every batch reversible.
- **Deferred**: connecting to QuickBooks' or Odoo's API (11.2); past transactions (history); payroll history; fixed assets with their accumulated depreciation (entered through 0029's opening-asset screen for now); attachments.

### 11.2 Files first, not an API

The person exports lists and reports from the old system. The browser reads the files and sends rows of text, exactly as the statement import does (the 10 Dec paper, 5.3; `.xlsx` through G2-15's reader). The server never receives a file.

Why not the APIs now:

- An API connection means holding another company's accounting credentials. A one-off move does not justify that.
- Neither vendor's developer pages could be read on 17 Dec (section 16), so nothing about their limits, approval steps or record shapes is verified.
- Files work for every edition and version, and the person can see what they are handing over.

**A preset** maps one export of one system onto Axyon's rows. It is found by its header signature and is data, not code. Presets are written against **real sample files**, which RADD or a first tenant must supply. Until a preset exists, the generic mapper does the same job with a few more clicks.

| What Axyon needs | Asked for from QuickBooks Online (names to verify with samples) | Asked for from Odoo (to verify with samples) |
| --- | --- | --- |
| Accounts | The chart of accounts list | An export of the chart of accounts |
| Customers | The customer contact list | An export of contacts marked as customers |
| Suppliers | The supplier contact list | An export of contacts marked as vendors |
| Items | The products and services list, with quantity on hand and cost | An export of products, with quantity on hand and cost |
| Open invoices | The open invoices or receivables ageing detail report | An export of posted customer invoices still unpaid |
| Open bills | The unpaid bills or payables ageing detail report | An export of posted vendor bills still unpaid |
| Balances | The trial balance at the cutover date | The trial balance at the cutover date |

### 11.3 Data model

Built on 0013 (`import_batches`, `document_number_floors`) and `services/imports.ts`.

| Table (part) | Change | Rules |
| --- | --- | --- |
| `import_runs` (IM-1) | id, company, source (`axyon_csv`, `quickbooks_online`, `odoo`, `generic`), cutover date, status (`open`, `finished`, `reversed`), the state of each step, `created_by`, times | One open run at a time. `settings:edit` |
| `import_batches` (exists) | adds `run_id`; kind gains `account_map`, `suppliers`, `items`, `bills`; the reversal columns apply to every kind | The check that only opening balances can be reversed is replaced (IM-1 owns this constraint) |
| `import_batch_items` (IM-1) | batch, company, record type (`client`, `supplier`, `item`, `invoice`, `bill`, `account`, `stock_movement`, `journal_entry`), record id, journal entry id (when one was posted) | Insert only. Every row a batch adds is listed here, which is what makes reversal exact |
| `import_account_map` (IM-1) | company, run, source code, source name, Axyon account code, `created_account` | An Axyon account must exist or be added in this step, with a type and statement line from Axyon's list, so the reporting framework's mapping is never broken |
| `import_profiles` (IM-1) | company, source, kind, header signature, mapping, version, saved by | The generic mapper's memory, like statement profiles |
| `bills` (exists) | adds `import_batch_id` | As invoices have today |
| `suppliers`, `catalogue_items` or stock items (exist) | add `import_batch_id` | |

### 11.4 The steps, and what each posts

A run walks the steps in this order. Each is "check, then confirm" as today: the preview shows every row as add, already there, or to fix; confirming sends the same rows with the preview's fingerprint; the server checks again under the company lock; everything is written in one transaction.

| Step | What it writes | Postings | Checks before confirm |
| --- | --- | --- | --- |
| 1 Account map | The map, and any accounts added | none | Every source account that carries a balance is mapped. Receivables, payables, VAT, bank and inventory map to Axyon's own control accounts |
| 2 Clients | As today | none | As today (number, PIN, duplicates) |
| 3 Suppliers | Supplier rows | none | PIN format; duplicates by PIN or by name and country |
| 4 Items | Catalogue or stock items; opening quantities as stock movements of kind opening, when stock is on | Per item with a quantity: Dr inventory, Cr 3400 Opening balance equity, at the given cost | Stock must be switched on for quantities; costs present; KRA item codes optional |
| 5 Open invoices | As today, plus USD rows (3.5.8) | Per invoice: Dr 1100, Cr 3400, as today | As today |
| 6 Open bills | Bill rows, status unpaid, marked as brought in | Per bill: Dr 3400, Cr 2000 Trade payables, on the bill's date. Not a cost and no input VAT: those were in the earlier books | Supplier exists; number unique per supplier; KES only |
| 7 Opening balances | One journal at the cutover date, as today | The balances, **leaving out** 1100, 2000 and inventory, which the steps above already posted, and clearing their side of 3400 | Debits equal credits. Receivables equal the invoices brought in (exists). **Payables equal the bills brought in. Inventory equals the stock brought in.** Nothing dated after the cutover |

After step 7 the run shows one page: the old system's trial balance beside Axyon's at the cutover date, account by account, with every difference named. "Finish" is offered only when they agree.

### 11.5 Reversing a batch

- Any batch can be reversed, **latest first within its run**, by the company's owner, with a reason.
- Refused when something rests on it: a payment or credit note on an imported invoice; a payment on an imported bill; any document, deal, project or request naming an imported client or supplier that was not itself part of the batch; a stock movement after an imported item's opening; a locked period. The message names what to undo first.
- What it does: posts a reversing entry for each entry the batch posted (each entry can be reversed once; the ledger enforces it); marks invoices and bills `void` with "brought in by mistake, reversed on …"; archives clients, suppliers and items; marks the batch reversed. Nothing is deleted.
- Reversing a whole run is reversing its batches in turn.

### 11.6 Permissions

- A run and each step: `settings:edit`, plus the right to make what the step writes, as today (`clients:create`, `bills:create` for suppliers and bills, `inventory:create` for items, `invoices:create`, `journals:create`). Opening balances: the company's owner (the open question in DECISIONS, 10 Dec, is settled this way in W3-D19).
- Reversing a batch: the company's owner.
- No new module. No new duty pair: `company-settings` already names this as privileged. No co-signed limit.

### 11.7 Security plan

| Risk | Control |
| --- | --- |
| A hostile file | The server gets rows of text, never a file. Limits as today: 5,000 rows, cell lengths, 2 MB, rate limits per person |
| Formula injection | A cell starting with `=`, `+`, `-` or `@` is refused for names and text fields, as the tool does today. Amount columns are parsed as numbers |
| What was shown is not what was written | The fingerprint and counts, re-checked under the company lock |
| The same file twice | Rows already present are found and left alone, as today; a batch that would add nothing cannot be confirmed |
| Balances counted twice | Step 7 leaves out what steps 4 to 6 posted, and refuses when they disagree |
| A reversal that leaves orphans | `import_batch_items` lists every row; the dependency checks; one transaction |
| Personal data in logs and audit | Counts, totals and fingerprints only, as today |
| Another company | `inCompany` and forced row-level security on every new table |

### 11.8 How it connects

- **The existing import tool**: the four kinds and their templates stay. `axyon_csv` is one more source.
- **Statement import** (G2-10, G2-15): the browser readers and the mapping screen are shared components.
- **Stock** (0028): opening quantities. **Bills** (0006): open bills. **USD** (3.5): open USD invoices.
- **The setup wizard** (10.7): its fifth step opens a run.
- **Reconciliation** (G2-14): the cutover date becomes each money account's opening date.

### 11.9 Screens

| Page | What it shows | The picture |
| --- | --- | --- |
| Settings › Bring in data | "Where are your records now?" (QuickBooks Online, Odoo, another system, Axyon's own templates), then the run | **The seven steps** as a line: done, current, to do. No other picture: this is a guided task, not a list |
| A step | What to export from the old system, in words; drop the file; the preview table with reasons; confirm | none |
| Map the columns (generic) | The first rows of the file with a menu over each column, and a line "Read as: …" | none |
| Check before you finish | The two trial balances side by side with differences named | none |
| What was brought in | Batches with counts and totals, who and when, "Reverse" | none |

### 11.10 Build parts

| Part | Builds | Days | Depends on | Migration | Review |
| --- | --- | --- | --- | --- | --- |
| IM-1 | Runs, batch items, the new kinds and their postings, reversal of any batch, the generic mapper, the final check page | 3 | W3-00, G2-15, 0028 | 0066 | Fable |
| IM-2 | QuickBooks Online presets, from sample files | 1.5 | IM-1, samples | none | Cheaper |
| IM-3 | Odoo presets, from sample files | 1.5 | IM-1, samples | none | Cheaper |

One builder: **6 days**. IM-2 and IM-3 can run side by side.

### 11.11 Tests that must exist

- Each kind: preview, confirm, the same file again adds nothing, a changed file is refused at confirm.
- Each posting line by line; the trial balance after a full run equals the source's.
- Payables must equal bills; inventory must equal stock; each refusal named.
- An imported bill is paid through the normal flow, with the "not the recorder" rule holding.
- Reversal of each kind: entries reversed, records archived or voided, nothing deleted; refused with a payment, a document or a later movement on it; latest first.
- A failure half-way leaves nothing (the database is made to fail, as the existing test does).
- USD open invoices keep both amounts.
- Each preset against its sample, with names and numbers replaced.
- Permissions per step; opening balances and reversal by the owner alone; another company.

### 11.12 Decisions for Ian

| # | Decision | Recommendation |
| --- | --- | --- |
| W3-D18 | Importers read exported files. No connection to QuickBooks' or Odoo's API for now | **Yes** |
| W3-D19 | Opening balances, and reversing anything brought in, are the company's owner's alone | **Yes** |
| W3-D20 | Bring in the opening position only, not past transactions | **Yes**. History can follow once tenants ask |

**What RADD must supply**: one set of real exports from a QuickBooks Online company and from an Odoo database (the seven kinds in 11.2), with names and numbers replaced if wished.

---


## 12. The wave plans

Days are build days counted from the start of each wave. At most five builders run at once (the machine has two CPUs; heavy commands go through the shared lock, as in wave 1).

### 12.1 Wave 2 (31 parts, 53.5 build days, about 20 working days end to end)

Starts when wave 1 is merged with C1 and C2 of section 1.3 done.

| Round | Days | Builders running | What must merge before the next thing starts |
| --- | --- | --- | --- |
| 0 | 0 to 2 | W2-00 Shared ground · W2-01 Messages out | W2-00 before everything else |
| 1 | 2 to 11.5 | **M-A** Paystack and credit (G2-04, then G2-03, G2-08; done day 6) · **M-B** The inbox (done day 7) · **M-C** Statements and checking (done day 11.5) · **M-D** Currencies and Wise (done day 11) · **SD** Help desk (SD-1 to SD-4; done day 9.5) | G2-05 before G2-03 · G2-06 before G2-12 and FX-3 · FX-1 before G2-14 · G2-13 before G2-17 |
| 2 | 6 to 13 | As M-A's builder frees: **DOC** Documents and signing (done day 13) · as M-B's frees: **PT-1, PT-2** Portal identity and reads (done day 12.5) | FX-2 before PT-2 (both touch `public_document`) · SD-3 and DOC-1 before PT-2 |
| 3 | 13 to 15.5 | **PT-3** Portal actions | Needs SD-4, DOC-3, G2-03 |
| Close | 15.5 to 20 | Integration on `axyon/wave2-integration` (1 day) · Fable security round (1.5 days) · fixes (about 2 days) | Section 13 |

Before M-C reaches G2-14, run the trial on RADD's real month that the 10 Dec paper asks for (its 11.3): import each account's statement, confirm, check.

### 12.2 Wave 3 (20 parts, 45 build days, about 18 working days end to end)

Starts when wave 2 is merged.

| Round | Days | Builders running | Notes |
| --- | --- | --- | --- |
| 0 | 0 to 1 | W3-00 Shared ground | Alone: it re-creates `app_can` |
| 1 | 1 to 13.5 | **AU** Rules (done day 8.5) · **RB** Reports and budgets (done day 9) · **AG** Agents (done day 11) · **TB** Plans and billing (done day 13.5) · **IM** Importers (done day 7) | The five do not share files beyond the usual small additions to `permissions.ts`, `lib/access.ts`, `app.ts` and the access matrix. AU-1 touches many services to add `emit`: it merges first among the five, and the others rebase |
| Close | 13.5 to 18 | Integration on `axyon/wave3-integration` (1 day) · Fable security round (1.5 days) · fixes (about 2 days) | Section 13 |

Not on the builders' path but needed before the SaaS launch: Ian's answers on prices (W3-D11); moving RADD's company onto the tenants' server (W3-D13); KRA's third-party integrator certification for eTIMS (the product plan says it gates other tenants); an outside penetration test.

---

## 13. The review plan

**Per part, before merge** (`docs/DELIVERY.md`, section 4): an independent reviewer who did not write the code. Parts marked Fable in Appendix A get the independent security review, because they touch sign-in, permissions, tenant isolation, uploads, secrets or payments. The rest go to a cheaper independent reviewer. Parts marked "Opus, Fable first" also have their plan read before code is written. Critical and High findings are fixed before merge; the rest before release or accepted by Ian, and listed under "Still to do".

**One Fable security round per wave, on the integrated branch**, by a reviewer who wrote none of it. Allow 1.5 days of review and about 2 of fixes.

| Area (standing rules, section 1) | Wave 2: look hardest at | Wave 3: look hardest at |
| --- | --- | --- |
| Sign-in, sessions, permissions | Portal links, sessions and codes; signing links; `payments:approve` and `banking` in the API and the guards; every new route in the access matrix | Agent tokens; the agent ceiling in `app_can`; rules running as their author; membership expiry; platform staff |
| Tenant isolation | Every new table's policies and grants; composite keys; **the portal's restrictive policies and the table-list test**; definer functions for `axyon_public` and `axyon_portal` | `axyon_platform`'s functions (counts only); support grants; the dispatcher's and billing's cross-company scans |
| Exposure | What `document_for_client` and each `portal_*` function return; staff notes; emails; the signing certificate; CSV downloads | Report results by viewer; run logs; agent runs; what goes to the model; export |
| Uploads and parsing | Statement rows; Excel in the browser; files from portal users; no PDF opened on the server | Importer rows; photos read by bill capture |
| Secrets | Mail password; Wise token; the sealing key; sign-in and signing tokens in the outbox | The model key; card authorisations; API tokens |
| Dependencies | The mail library, the PDF writer, the Excel reader: pinned, no install scripts, maintained | Any model client library |
| Money | The 20 races of the 10 Dec paper on PostgreSQL 17; USD postings to the cent; a rate that cannot be edited | Tenant invoices billed once; amounts from the price list only |

**Also**: the race tests run on PostgreSQL 17 in CI before each round. Before the SaaS launch, an outside penetration test, as the product plan requires.

---

## 14. Decisions for Ian, in one table

Builders take the recommendation unless Ian says otherwise.

| # | Decision | Recommendation |
| --- | --- | --- |
| W2-D1 | Send email through the company's own mail server until RADD Mail has its connector | Yes |
| W2-D2 | USD invoicing: KES books, USD on the document, typed rates, realised and month-end differences | Yes |
| W2-D3 | The day's rate is typed from the Central Bank's table by whoever issues invoices or records payments, with 5% and 20% checks | Yes |
| W2-D4 | Tax withheld on a USD invoice is booked at the invoice's rate | Yes, accountant to confirm first |
| W2-D5 | Month-end restating is prepared by one person, approved by another | Yes |
| W2-D6 | The Wise hook has its own switch, apart from online payments | Yes |
| W2-D7 | Marking an account checked, and approving money-in decisions, stay with the Owner by default | Yes |
| W2-D8 | A new standard role, Support agent | Yes |
| W2-D9 | A client with a late retainer invoice still gets support, with a warning to staff | Yes |
| W2-D10 | Starting support targets and working hours as 4.9 | Yes |
| W2-D11 | Typed and drawn signatures offered as "electronic", never called "advanced", with a "do not sign here" list | Yes |
| W2-D12 | An uploaded PDF is sealed inside a certificate file; the server never opens PDFs | Yes |
| W2-D13 | A Kenyan advocate reviews the signing wording and list before DOC-3 goes live | Yes |
| W2-D14 | RADD supplies the wording of contract templates; Axyon ships structure only | Yes |
| W2-D15 | Only the Owner signs for the company by default | Yes |
| W2-D16 | Portal sign-in by one-time email link, with a fresh code for accepting, signing and paying | Yes |
| W2-D17 | Client links in emails keep opening without sign-in, with a switch to require it | Yes |
| W2-D18 | Only the Owner invites portal users by default | Yes |
| W2-D19 | A portal user sees a project's name, status, dates, progress and shared files only | Yes |
| W3-D1 | A rule runs with its author's permissions and stops when they lose them | Yes |
| W3-D2 | No rule sends anything to a client by itself | Yes |
| W3-D3 | Accountant and Project manager may make rules | Yes |
| W3-D4 | Start checking `reports:export` | Yes |
| W3-D5 | Scheduled reports go to members only, as a link | Yes |
| W3-D6 | The forecast is plain arithmetic, labelled an estimate | Yes |
| W3-D7 | An agent can only read and propose, whatever its role | Yes |
| W3-D8 | Built-in agents may send the least data needed to a model provider, off by default twice | Yes for RADD; other tenants after a data processing agreement |
| W3-D9 | First agents: bank lines, collections, month-end, then bill capture | Yes |
| W3-D10 | An agent's proposal ceiling starts at KES 250,000, co-signed | Yes |
| W3-D11 | Prices are per month, yearly up front, monthly 20% more, before VAT | Confirm |
| W3-D12 | Over the plan's seats: refuse and offer the upgrade | Yes |
| W3-D13 | RADD's own company runs on the tenants' server at launch | Yes |
| W3-D14 | Tenant invoices drafted by the system; issued by RADD's Accountant for three months, then by themselves | Yes |
| W3-D15 | Suspension at 30 days overdue; pay and export still work; no deletion | Yes |
| W3-D16 | RADD staff enter a tenant only by the owner's grant, or two-admin break-glass with notice | Yes |
| W3-D17 | Agents are not seats; one outside Viewer seat is free | Yes |
| W3-D18 | Importers read exported files, no API | Yes |
| W3-D19 | Opening balances and reversing an import are the owner's alone | Yes |
| W3-D20 | Opening position only, no history | Yes |

Still open from the 10 Dec paper, for the accountant through Ian: VAT when money arrives before an invoice; VAT or excise inside Paystack's and banks' fees; the exchange rate of record; where exchange differences and unidentified receipts sit at year end.

---

## 15. Risks to the whole programme

| # | Risk | What it would cost | What holds it |
| --- | --- | --- | --- |
| 1 | **Wave 1 merges with clashing constraint lists** (C1) or two names for the invoice rate (C2) | Postings refused after merge; rework in FX-2 | Fix before the merge; W2-00 sets the lists once more |
| 2 | **Parallel builders collide in shared files** (`permissions.ts`, `lib/access.ts`, `app.ts`, the access matrix, `public_document`, `app_can`) | Lost changes, a permission that silently differs between API and database | Shared-ground parts; file ownership in 3.6; the "one owner per function" rule; the access matrix and backfill tests |
| 3 | **Isolation slips as tables multiply** (about 70 new tables across the two waves) | One tenant or one client seeing another's data | Forced row-level security by rule; the portal's table-list test; the security round per wave; the outside test before launch |
| 4 | **Money races never run on real PostgreSQL** | Double counting found in production | The CI job (C7) and `*.race.test.ts` in every money part |
| 5 | **USD treatment not confirmed by an accountant** (rates, withholding, VAT on exports, restating) | Restated tax periods | W2-D4; the design follows IFRS for SMEs and KRA's guidance as read; nothing foreign is posted without a typed rate |
| 6 | **Signing relied on beyond what it is** | A contract that does not hold up | The plain statement, the "do not sign here" list, the advocate's review (W2-D13) |
| 7 | **New outside surfaces**: mail out, Wise hook, portal, signing pages, agent tokens, a model provider | Each is a way in | Each behind an interface, off by default, rate-limited, reviewed by Fable |
| 8 | **New libraries** (mail, PDF, Excel) | Supply-chain exposure | Pinned, justified in the pull request, part of the review; Dependabot and gitleaks as today |
| 9 | **Things only RADD can supply do not arrive**: bank and M-Pesa statements, three M-Pesa messages, the Wise profile's details, QuickBooks and Odoo exports, template wording, price answers | Presets and some parts wait | Each has a fallback that still works (generic mappers, structure-only templates); the list is in sections 11 and 16 |
| 10 | **RADD's company must move onto the tenants' server** for billing (W3-D13) | Billing cannot launch | Plan it with the hosting and PostgreSQL decisions; tested dump and restore |
| 11 | **Company data sent to a model provider** | A data protection problem under Kenya's Act | Off by default twice; RADD's own company first; an agreement before any tenant |
| 12 | **Five builders on two CPUs** | Slow or flaky full test runs | The shared lock for heavy commands; single test files while working |
| 13 | **Size**: 51 parts, 98.5 build days, two security rounds | Fatigue shows as skipped refusals and thin tests | Briefs that name the tests; "Opus, Fable first" on the parts that decide who sees what; nothing merges with a Critical or High open |
| 14 | **The design itself rests on things not verified** (section 16) | A wrong assumption built in | Each builder checks names against `main` first and lists what it could not verify |


## 16. Not verified

- **Nothing here was run.** It is a design from reading code and documents on 17 Dec 2026.
- **Wave 1 as merged.** On 17 Dec the wave 1 branches were in progress; on 22 Dec W1-A is pull request 46 and W1-B is 47, both open, and W1-C, D and E are being rebuilt. Names such as `money_accounts`, `arrivals` and the worker's job API are taken from the briefs. Each builder checks them against `main` first. Told by Theo, not read: the eTIMS connector exposes `runEtimsSender(deps)` and `sendEtimsQueue(deps, companyId)` and reports USD invoices in KES at a recorded rate; payroll is rule pack KE-PAYROLL-2026.03.
- **Kenya Law's own pages** (KICA, the Law of Contract Act, the Business Laws (Amendment) Act, 2020) returned no text to the page reader. KICA was read from the Communications Authority's copy (Revised Edition 2020). The 2020 Act's changes were read from a law firm's summary, not the Act. The exact words of the Law of Contract Act, sections 3(3) and 3(6), were not read.
- **Whether a typed or drawn signature with a link and a code would be accepted as "advanced"** by a Kenyan court. This design assumes it would not. No advocate has reviewed it.
- **The Central Bank of Kenya's rates**: the page was reached but its table did not come through, and no feed for programs is documented there. Whether one exists, and its terms, are unknown.
- **The tax treatment of USD invoices**: taken from wave 1's eTIMS research (its sources S11, S17, S18), not re-read. Withholding on a USD invoice, VAT on exported services and the rate of record need the accountant.
- **IFRS for SMEs**: section 30 was read from the IFRS Foundation's training module (third edition, 2025), not from the Standard itself.
- **Paystack**: the recurring payments page was read (a stored copy of 16 Dec 2026). The Kenya M-Pesa page was not; the statement that M-Pesa cannot be charged again without a prompt rests on the general mobile money page.
- **QuickBooks Online and Odoo**: neither vendor's developer pages loaded. Export layouts, API limits and Odoo's newer JSON API are unverified. The importer design avoids depending on them.
- **OWASP's guidance for language-model applications**: read through a summary (HackerOne, 18 Dec 2024), not OWASP's own page.
- **Libraries**: no mail library or PDF library has been chosen or checked. Each choice is part of its part's review.
- **Ian's price list**: whether prices are per month, before VAT, and what an extra seat costs.
- **The product plan** (`/tmp/prd.txt`) was read on 17 Dec and lost with the machine. This paper relies on that reading.
- **RADD's own data**: the bank, the statement formats, the Wise profile's country, three M-Pesa messages (all still open from the 10 Dec paper, section 13), and sample exports from QuickBooks and Odoo.

## 17. Sources

**Code and documents**, read 17 Dec 2026 at `6aec9fc`: migrations 0001 to 0024; `packages/api/src/services` (`permissions.ts`, `limits.ts`, `books.ts`, `money-in.ts`, `payments.ts`, `invoicing.ts`, `sharing.ts`, `imports.ts`, `attachments.ts`, `recurring.ts`, `home.ts`, `month-end.ts`), `app.ts`, `db.ts`, `deps.ts`, `tenancy.ts`; `packages/ledger/src` (`chart/kenya-services.ts`, `types.ts`); `packages/web/lib` (`access.ts`, `periods.ts`); `docs/STANDING_RULES.md`, `docs/DELIVERY.md`, `docs/DECISIONS.md`; the product plan; the 10 Dec money design; the wave 1 common rules and briefs; wave 1's eTIMS research.

**Web pages**, read 17 Dec 2026 through a page reader (several from stored copies), treated as data:

| # | Title | Link | Note |
| --- | --- | --- | --- |
| S1 | Tax Procedures Act, Cap. 469B, as at 1 Sep 2026 (KRA) | https://www.kra.go.ke/images/publications/Tax-Procedures-Act--2026.pdf | Through wave 1's research (its S11), checked there 17 Dec 2026 |
| S2 | KRA, Implementation of ETI (March 2022) | https://www.kra.go.ke/images/publications/Implementation-of-ETI-Updated-Mrach-2022.pdf | Through wave 1's research (its S17) |
| S3 | KRA, OSCU Specification v2.0 | https://www.kra.go.ke/images/publications/OSCU_Specification_Document_v2.0.pdf | Through wave 1's research (its S18) |
| S4 | IFRS Foundation, IFRS for SMEs Accounting Standard, Module 30: Foreign Currency Translation (third edition, 2025) | https://www.ifrs.org/content/dam/ifrs/supporting-implementation/smes/2026-modules/module-30.pdf | Paragraphs 30.7 to 30.10 |
| S5 | Central Bank of Kenya, Foreign Exchange Rates | https://www.centralbank.go.ke/rates/forex-exchange-rates/ | Stored copy; the table itself did not load |
| S6 | Kenya Information and Communications Act, 1998, Revised Edition 2020 (Communications Authority of Kenya's copy) | https://ca.go.ke/sites/default/files/CA/Statutes%20and%20Regulations/Kenya-Information-and-Communication-Act-1998.pdf | Sections 2, 83B, 83D, 83E, 83G to 83K, 83O, 83P, 83R |
| S7 | CMS, Key amendments under the Business Laws (Amendment) Act No. 1 of 2020 (13 Aug 2020) | https://cms.law/en/ken/publication/key-amendments-under-the-business-laws-amendment-act-no.-1-of-2020 | A law firm's summary. The Act itself: https://new.kenyalaw.org/akn/ke/act/2020/1/eng@2020-04-09 (did not load) |
| S8 | HackerOne, The OWASP Top 10 for LLMs 2025 (18 Dec 2024) | https://www.hackerone.com/blog/owasp-top-10-llms-2025-how-genai-risks-are-evolving | A summary of OWASP's list: LLM01 and LLM06 |
| S9 | Paystack, Recurring payments | https://paystack.com/docs/v2/raw/payments/recurring.md | Stored copy of 16 Dec 2026 |
| S10 | Paystack, Mobile Money (Kenya) | https://paystack.com/docs/v2/raw/ke/payments/channels/mobile-money.md | Covers providers other than M-Pesa |

Tried and not readable on 17 Dec 2026: Kenya Law's pages for KICA and the Law of Contract Act (https://new.kenyalaw.org/akn/ke/act/1998/2/eng@2020-03-18, https://new.kenyalaw.org/akn/ke/act/1960/43/eng@2022-12-31); Intuit's developer pages (https://developer.intuit.com/app/developer/qbo/docs/learn/rest-api-features); Odoo's external API page (https://www.odoo.com/documentation/latest/developer/reference/external_api.html). The sources of the 10 Dec paper (its section 15) still stand for Paystack webhooks and settlements, Wise, Safaricom and the banks.

---


## Appendix A · Every part at a glance

A **part** is one branch, one pull request, at most one migration. A **build day** is one focused build session. Migration numbers are fixed here: a part uses its own number and no other. Wave 1 holds 0025 to 0029.

"Build" says who should write the code. **Opus**: an Opus builder with `/tmp/specs/wave1_common.md` and the brief in Appendix C. **Opus, Fable first**: the part decides who can see or move what, so Fable (or the strongest model on hand) reads the builder's plan before code is written, and reviews after. Every part marked Fable under "Review" gets the independent security review before merge either way.

### Wave 2 (31 parts, 53.5 build days)

| Part | One-paragraph scope | Days | Depends on | Migration | Runs beside | Build | Review |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W2-00 Shared ground | Client contacts with a backfill; files on tickets, clients, invoices, quotes, bills, suppliers and a company library; the wave's limit keys and journal source types; the race-test CI job | 2 | wave 1 merged | 0030 | W2-01 | Opus | Fable |
| W2-01 Messages out and notices | Email through the company's own mail server with an outbox and retries; in-app notices on Home | 1.5 | wave 1 merged | 0031 | W2-00 | Opus | Fable |
| G2-04 Settlements | Paystack fees, payouts and settlements booked from Paystack's figures; disputes notice | 1.5 | W2-00 | 0033 | M-B, M-C, M-D | Opus | Fable |
| G2-03 Paystack live | Test payments never post; the owner's go-live switch with a checklist and authenticator code; unknown paid charges become arrivals | 1 | G2-05 | 0032 | | Opus | Fable |
| G2-08 Client credit | Use a client's credit on an invoice; refund it by hand or through Paystack | 1.5 | G2-04, G2-05 | 0035 | | Opus | Fable |
| G2-05 Inbox, part 1 | Confirm an arrival to one invoice, several, client credit, "same payment"; held online payments become arrivals; state guards | 1.5 | W2-00 | 0034 | M-A, M-C, M-D | Opus, Fable first | Fable |
| G2-06 Inbox, part 2 | Other money in, park, set aside, bank kept a charge, approval by a second person, undo | 1 | G2-05 | none | | Opus, Fable first | Fable |
| G2-07 To confirm on screen | The To confirm section on Money in, the confirm sheet, bulk confirm, Home | 1.5 | G2-06 | none | | Opus | Cheaper |
| G2-09 Pasting, and the picture | Read a pasted M-Pesa message in the browser; add the four marks to the Arrivals picture | 1 | G2-07 | none | | Opus | Cheaper |
| G2-10 Statement import | CSV in the browser to rows; mapping per account; balance chain; duplicates; withdraw; the one safe export helper | 2 | W2-00 | 0036 | M-A, M-B, M-D | Opus | Fable |
| G2-11 Matching engine | A pure module that suggests what a line or arrival is, with a level and reasons | 1.5 | none | none | | Opus | Cheaper |
| G2-15 Excel and presets | `.xlsx` read in the browser; presets from RADD's sample statements | 1 | G2-10 | none | | Opus | Fable |
| G2-12 Applying matches | Certain links made by Axyon; lines into To confirm; own-money rules; matching by hand; memory | 1.5 | G2-06, G2-10, G2-11 | 0037 | | Opus, Fable first | Fable |
| G2-13 Money out | Bank charges single and in bulk; transfers; bill payments; reversal lines | 1.5 | G2-12 | none | | Opus | Fable |
| G2-14 Reconciliation | The page and picture; the proof; mark as checked; the per-account lock; undo; the report | 2 | G2-13, FX-1 | 0038 | | Opus, Fable first | Fable |
| FX-1 Currency foundation | Currencies per company; typed daily rates; foreign amounts on journal lines; USD money accounts | 1.5 | W2-00 | 0039 | M-A, M-B, M-C | Opus, Fable first | Fable |
| FX-2 USD documents | Quotes, invoices, credit notes and recurring invoices in USD; the document and client link; eTIMS in KES; USD rows in the import tool | 2 | FX-1 | 0040 | | Opus | Fable |
| FX-3 USD receipts | USD and KES receipts against USD invoices; realised differences; the payment sheet | 1.5 | FX-2, G2-06 | 0041 | | Opus, Fable first | Fable |
| FX-4 Month-end revaluation | Restate foreign balances at the closing rate with a mirror entry next day; prepared and approved | 1 | FX-3 | 0042 | | Opus | Fable |
| G2-16 Wise, part 1 | Connect Wise; the signed hook with profile checks; credits into To confirm; the Wise statement profile | 1.5 | FX-1, G2-06, G2-10 | 0043 | | Opus | Fable |
| G2-17 Wise, part 2 | Confirm USD arrivals; transfers to the KES bank with fee and exchange difference; the balance check | 1.5 | G2-16, FX-3, G2-13 | none | | Opus | Fable |
| SD-1 Tickets | Requests, messages, events, numbers, files, the `desk` module, the Support agent role, list and page | 2 | W2-00 | 0044 | money briefs | Opus | Fable |
| SD-2 Targets and plans | Working hours, the clock, targets, support plans, escalation by the worker | 2 | SD-1 | 0045 | SD-3 | Opus | Fable |
| SD-3 Knowledge and canned replies | Canned replies; help articles with versions and publishing | 1.5 | SD-1 | 0046 | SD-2 | Opus | Cheaper |
| SD-4 Time, rating, report | Time on requests to the timesheet; ratings; the monthly service report | 2 | SD-2 | 0047 | | Opus | Fable |
| DOC-1 Document store | Folders, versions, retention and holds, "opened by", the library | 2 | W2-00 | 0048 | PT-1 | Opus | Fable |
| DOC-2 Templates | Templates, the field catalogue, the PDF writer, documents from records | 2 | DOC-1 | 0049 | | Opus | Fable |
| DOC-3 Signing | Envelopes, signers, public signing pages, codes, certificate, seal, check page | 3 | DOC-2, W2-01 | 0050 | | Opus, Fable first | Fable |
| PT-1 Portal identity | Portal users, sign-in links, sessions, the `axyon_portal` role, restrictive policies on every table, invitations | 3 | W2-00, W2-01 | 0051 | DOC-1 | Opus, Fable first | Fable |
| PT-2 Portal reads | Home, quotes, invoices, statement, receipts, projects, files, help | 2.5 | PT-1, FX-2, SD-3, DOC-1 | 0052 | | Opus | Fable |
| PT-3 Portal actions | Answer a quote, requests, ratings, files, sign, pay | 2.5 | PT-2, SD-4, DOC-3, G2-03 | 0053 | | Opus | Fable |

The four money briefs (who builds which Gate 2 parts, in what order):

| Brief | Parts, in order | Days | Migrations |
| --- | --- | --- | --- |
| M-A · Paystack and credit | G2-04, G2-03, G2-08 | 4 | 0033, 0032, 0035 |
| M-B · The inbox | G2-05, G2-06, G2-07, G2-09 | 5 | 0034 |
| M-C · Statements and checking | G2-10, G2-11, G2-15, G2-12, G2-13, G2-14 | 9.5 | 0036, 0037, 0038 |
| M-D · Currencies and Wise | FX-1, FX-2, FX-3, FX-4, G2-16, G2-17 | 9 | 0039 to 0043 |

### Wave 3 (20 parts, 45 build days)

| Part | One-paragraph scope | Days | Depends on | Migration | Runs beside | Build | Review |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W3-00 Shared ground | `via` on every audit row; `app_can` and `loadActor` in final form (membership expiry, agents read-only); limit key `agent_proposal`; the event catalogue file and `emit` | 1 | wave 2 merged | 0054 | none | Opus, Fable first | Fable |
| AU-1 Events and rules | `emit` in every module; the dispatcher; rules, versions, runs; conditions as data; daily scans | 3 | W3-00 | 0055 | RB, AG, TB, IM | Opus, Fable first | Fable |
| AU-2 Actions | Six steps (task, notice, draft invoice, change a listed field, wait, ask approval); limits; a rule runs as its author and stops when they lose the permission | 2.5 | AU-1 | 0056 | | Opus, Fable first | Fable |
| AU-3 Rule screens | The Rules list with the run strip, the When/If/Then editor, the run log | 2 | AU-2 | none | | Opus | Cheaper |
| RB-1 Report builder | A catalogue of data sets, a compiler that never takes SQL from a person, runs as the viewer, saved and shared reports, `reports:export` | 3 | W3-00 | 0057 | AU, AG, TB, IM | Opus, Fable first | Fable |
| RB-2 Scheduled delivery | Runs per recipient as that recipient; a link by email, no figures | 1 | RB-1, W2-01 | none | | Opus | Fable |
| RB-3 Budgets | Budgets per account, division and month; approval by a second person; budget against actual | 2.5 | W3-00 | 0058 | RB-1 | Opus | Cheaper |
| RB-4 Forecast | Profit and cash to year end by plain arithmetic, labelled as an estimate | 1.5 | RB-3 | none | | Opus | Cheaper |
| AG-1 Agents and tokens | Agents as users with read-only roles; scoped, expiring tokens; agent routes; stops | 2.5 | W3-00 | 0059 | AU, RB, TB, IM | Opus, Fable first | Fable |
| AG-2 Proposal queue | Proposals as filled-in drafts confirmed through normal routes by a person; runs; stamps | 2.5 | AG-1 | 0060 | | Opus, Fable first | Fable |
| AG-3 First agents | The model interface; bank line suggestions; collections reminders as drafts | 2.5 | AG-2, G2-12, W2-01 | 0061 | | Opus, Fable first | Fable |
| AG-4 More agents | Month-end checklist; bill capture from a photo | 2.5 | AG-3 | none | | Opus | Fable |
| TB-1 Plans, seats, usage | The price list; subscription terms; seat and payroll-employee counting; seat and suspension checks; Settings › Plan | 2.5 | W3-00 | 0062 | AU, RB, AG, IM | Opus | Fable |
| TB-2 Tenant invoices and dunning | Tenant invoices issued from RADD's own Axyon company; pay by link, M-Pesa or card on file; reminders; suspension | 3.5 | TB-1, G2-03, W2-01 | 0063 | | Opus, Fable first | Fable |
| TB-3 Platform admin | RADD staff see tenants as counts only; support access granted by the tenant's owner, time-boxed and logged for the tenant; break-glass by two admins with notice | 3 | TB-1 | 0064 | | Opus, Fable first | Fable |
| TB-4 Setup wizard | A new company's first steps: details, what it sells, look, accounts, bring in data, people, plan | 2 | TB-1 | 0065 | TB-2 | Opus | Cheaper |
| TB-5 Data export | The owner exports every data set and file, with an authenticator code, audited | 1.5 | TB-1 | none | | Opus | Fable |
| IM-1 Importer framework | New kinds (accounts map, suppliers, items, open bills); every row a batch item; any batch reversible; a migration run in order with checks; a generic column mapper | 3 | W3-00, G2-15 | 0066 | AU, RB, AG, TB | Opus | Fable |
| IM-2 QuickBooks Online | Presets that map QuickBooks' exported lists and reports to Axyon's rows | 1.5 | IM-1, sample files | none | IM-3 | Opus | Cheaper |
| IM-3 Odoo | Presets that map Odoo's exports to Axyon's rows | 1.5 | IM-1, sample files | none | IM-2 | Opus | Cheaper |

**Parallel groups.** Wave 2: W2-00 with W2-01; then five builders at once: M-A, M-B, M-C, M-D and the service desk; Documents and the Portal start as M-A and M-B finish; PT-3 is last. Wave 3: W3-00 alone; then five builders at once: Automation, Reports, Agents, Tenant billing, Importers.

**Hand-offs inside wave 2 money**: G2-05 merges before G2-03 starts; G2-06 before G2-12 and before FX-3; FX-1 before G2-14; G2-13 before G2-17.

## Appendix B · How to continue this design (for Opus 5.5)

You are finishing a design, not building. Read code and documents; write only to this file (`docs/design/waves-2-3.md` on branch `axyon/design-waves-2-3`); commit and push after every section; update "Status of this document" each time. Run no tests or servers. Never open `.env` or `.axyon-dev/secret.key`.

**Read first, in this order**: this file's Appendix A, then any section marked Done (section 3, when Done, is the model for depth); `docs/STANDING_RULES.md`; `docs/DELIVERY.md`; in `docs/DECISIONS.md` the sections "Connected modules, and the access matrix", "Files on tasks, comments, projects and the pipeline" and "Roles set to common practice, edited by the owner"; `/tmp/specs/wave1_common.md` and `/tmp/specs/wave1_briefs.md`; the 10 Dec money design at `/tmp/design/gate2_design.md` (ask Theo for it if the machine has been replaced again).

**The standard every section meets**: Scope (in, deferred) · Data model as a table (key columns, constraints, policies, grants, what never changes) · Permissions (new module and actions, default grants per standard role, duty conflicts, co-signed limits, self-service scopes) · Security plan as a risk and control table, each control named in the API and in the database · How it connects (existing modules and wave 1) · Screens (pages, one linked picture per list page, plain names) · Build parts (days, dependencies, migration, review) · Tests that must exist · Decisions for Ian (yes or no, with a recommendation). Plain English. No KPI tiles or pies; colour means status only. Cite any legal or third-party claim with title, link and the date you checked, and list anything you could not check under section 16.

**Do not change** the part names, sizes, dependencies and migration numbers in Appendix A. If a part truly must change, say why in its section and change Appendix A too.

**Rules for every part** (they become section 2.1): `/tmp/specs/wave1_common.md` stays binding, plus:

1. Shared check-constraint lists (approval limit keys, journal source types) are set once per wave, by the wave's shared-ground part and nobody else.
2. A migration never re-creates a function that another open branch re-creates: add a new function or trigger. Planned chains: `public_document`: 0026, then FX-2, then PT-2. `app_can`: W3-00 only. `guard_attachment_update`: W2-00, then DOC-1.
3. Every new table: `company_id`, row-level security enabled and forced, the `company_isolation` policy, composite foreign keys `(id, company_id)`, grants only where needed and only on columns that change, no `DELETE` and a `TRUNCATE` guard where rows are a record. From PT-1 on, every table also has a portal policy (B.3).
4. Every public or portal route goes through a definer function, has a rate limit per address and per token, refuses paths with `%`, and answers the same 404 for "no such thing" and "not yours".
5. Every outside call (mail, Wise, Paystack, a model) sits behind an interface in `Deps` with a fake for tests. Nothing calls a real service from a test or a build session.
6. Secrets a company enters are sealed with `SecretBox`, bound to company and field, written by the owner alone, guarded in the database, never sent back.
7. Free text from outside the company is stored as plain text, shown escaped, never rendered as HTML, never made into a query, a path or an instruction.
8. Race tests go in `*.race.test.ts` and run on PostgreSQL 17 in CI.

### B.0 What is on `main` that the design leans on (it becomes section 1)

- Roles and grants: `services/permissions.ts` (`MODULES`, `SYSTEM_ROLES`, `EDITABLE_GRANTS`, `RESERVED_GRANTS`, `DUTY_CONFLICTS`); only scope `all` counts, in `loadActor` and in `app_can()` (0021). The company's owner (`companies.owner_user_id`) is more than a partner with the Owner role.
- Co-signed limits: `services/limits.ts`, `approval_limits`, guards in 0024. Wave 1 sets the keys to `journal`, `stock_adjustment`, `asset_capitalisation`.
- Database helpers that exist: `app_company_id()`, `app_user_id()`, `app_can()`, `app_is_company_owner()` (0016). `app_user_can()` (0012) ignores scope: do not use it.
- Money in (0012): payment sheet, required reference, one-time key, `sameTransfer`, receipt numbers, reversal with `payments:edit`, Wise channel and account 1035, the Arrivals picture, held online payments with "Record it" and "Nothing to record". Online payments are off unless the server has `AXYON_ONLINE_PAYMENTS=on`.
- Client links (0005, 0012): `document_links`, `link_for`, `public_document`, `public_respond_quote`, as `axyon_public`.
- Files (0020, 0023): type by content, 10 MB, 2 GB a company, soft removal, audit of uploads and downloads.
- Imports (0013): check then confirm, KES only. Recurring invoices (0019) with a scheduler in the API process.
- `activity_events` exists but almost nothing writes to it. **No email leaves Axyon today. No PDF is made on the server today.** 918 tests, PGlite, one connection; CI has no PostgreSQL.
- **Wave 1 changes to ask for before it merges** (section 1.3): (C1) three wave 1 migrations rewrite `journal_entries_source_type_check` from the same starting list, so the last one applied drops the others' values: every one must set the same full list (today's, plus `other_receipt`, `bank_charge`, `refund`, `credit_applied`, `stock`, `asset`, `depreciation`). (C2) 0026 names the invoice's exchange rate `etims_rate…`; it should be `fx_rate`, `fx_rate_source`, `fx_rate_date`, `fx_rate_by`, the invoice's one rate. (C3) `banking` defaults: Accountant view, create, edit; Viewer view; `banking:approve` Owner only. (C4) the worker takes over the recurring scheduler and has one way to register a job; wave 1's `runEtimsSender(deps)` registers there. (C5) `client_credits.channel` gains `wise`. (C6) the public holiday list is exported as `kenyaPublicHolidays(year)`. (C7) a CI job with PostgreSQL 17 for race tests.

### B.1 Sections 0 to 2, and the two shared-ground parts of wave 2

- **W2-00 (0030)**. `client_contacts` (company, client, name, email, phone, job title, primary, what they get: quotes, invoices, statements, tickets; archived, never deleted; guard on `clients:create` and `clients:edit`; backfill one per client with a count check). New parents for `attachments`: ticket, ticket message, client, invoice, quote, bill, supplier, and a company library; the three parent functions widened; see by the record's view grant, add by its create or edit grant. The wave's limit keys: wave 1's plus `bank_charge_kept` (KES 500) and `fx_writeoff` (KES 5,000). Journal source types: wave 1's plus `fx_revaluation`.
- **W2-01 (0031)**. `mail_settings` (owner only, sealed password, host must be a public name, ports 465 and 587); `outbound_messages` (closed list of kinds, plain text body built on the server, a token sealed and wiped on send, statuses draft, queued, sent, failed, held; retries at 1, 5, 30, 120 minutes; 500 a company a day, 10 to an address an hour); `notices` (a member reads only their own; shown on Home as "For you", no badge). With mail off, messages are held and every screen still offers "Copy link". Email coming in waits for RADD Mail's connector.
- **Traps**: header injection through subject or names; the mail host used to reach inside the network; a sign-in token left readable in the outbox.

### B.2 Section 3 · Gate 2 money with USD

- **Read**: `/tmp/design/gate2_design.md` whole; `services/money-in.ts`, `recordReceipt` in `invoicing.ts`, `settle()` and `review()` in `payments.ts`, `reports.ts` (`CONTROL_ACCOUNTS`), `packages/ledger/src/posting.ts`, 0012, 0006, 0024.
- **Corrections to the 10 Dec paper** (each needs its row in 3.3): `app_can` exists; Wise and 1035 exist; the journal limit is `approvalLimit(sql,'journal')`, not KES 250,000; nine roles and the access matrix test; undo in a locked period is refused, not re-dated; jobs register with the worker; "other money in" needs a second person by **reason** (director, loan, share capital, KRA refund) or over the journal limit, because `CONTROL_ACCOUNTS` lacks 2300, 2400, 3000, 1170; F1 (test payments post) is still open, so add `payment_attempts.mode`; held online payments already have routes, so 0034 turns them into arrivals and keeps the routes one release; `document_events.kind` must widen as well as `doc_type`; the Arrivals picture exists, so G2-09 only adds marks; F6 is still open in `packages/web/lib/periods.ts`; do not apply the import tool's "refuse a cell starting with `=`" rule to bank text; step 1 of matching must see bill payments, paid claims, payroll payments and petty cash top-ups; paying a bill from a line also needs "not the bill's recorder"; the month-end step `bank_mpesa` fills itself from reconciliations; the Wise hook gets its own switch `AXYON_WISE_HOOK`.
- **Permissions**: add `payments:approve` to `EDITABLE_GRANTS` (Owner only by default). Accountant: payments view, create; banking view, create, edit. Billing: payments view. Viewer: view on both. Duty pairs: confirm and approve (stopped), import and confirm (watch), import and mark checked (watch), receive and refund (stopped). The caps of decision D10 become co-signed limits.
- **USD, the decisions**: (1) **every existing money column stays KES**; foreign amounts are added beside them (`fx_net_minor` and so on, `fx_rate` on the invoice), so no existing total can go wrong. (2) Rates are typed by a person per day (`fx_rates`, insert only, versioned; 5% away needs typing twice, 20% away the owner). No rate is fetched until the Central Bank's source is verified. (3) `receipts.amount_minor` keeps meaning "what it settles on the invoice in KES at the invoice's rate"; `fx_diff_minor` holds the realised gain or loss (4510, 7010). (4) `journal_lines` gain `fx_currency` and `fx_amount_minor`, required on lines of a foreign money account, so its USD balance can be worked out and checked against the statement. (5) Money leaving a USD account is credited at the account's average carrying rate. (6) Month end: restate foreign accounts and open foreign invoices at the closing rate (4515, 7015), with the mirror entry dated the next day; prepared by one person, approved by another. (7) eTIMS gets the KES amounts as they stand. (8) Deferred: other currencies, USD bills, USD project rates, fetching rates.
- **Traps**: summing USD cents as KES; a rate edited after use; a cent left owed by rounding (the clearing payment settles the KES remainder exactly); the cash-basis report missing the 4510 and 7010 lines of a receipt; the 20 races of the 10 Dec paper, section 10.

### B.3 Section 6 · Client portal (the riskiest for isolation)

- **Read**: 0005 (`link_for`, `public_document`, `public_lines`), 0006 (`payment_hook_company`), 0023 (definer functions past forced row-level security), `services/sharing.ts`, `services/auth.ts`, `app.ts` (public routes and their limiter).
- **Decisions**: sign-in by a one-time email link (15 minutes, one use, same browser, completed by a button press), no password; a fresh emailed code before accepting a quote, signing or paying; sessions 8 hours, 30 minutes idle. A portal user is never a member: own tables (`portal_users`, `portal_access`, `portal_sign_in_tokens`, `portal_sessions`, `portal_codes`), own cookie, own route tree `/v1/portal/:companyId/…`.
- **Isolation in four layers**: (1) separate cookie and sessions table; (2) a database role `axyon_portal` with **no table grants**, only `EXECUTE` on `portal_*` functions; (3) every function takes the session's token hash and nothing else, calls `portal_enter`, which sets the company and `app.portal_client_id` from the session's own row, and returns json listed field by field; (4) **restrictive policies on every table**: `portal_scope` on the tables a client may read (their own rows; ticket messages of kind `reply` or `client` only; files marked `portal_visible`), `no_portal` on every other table, and **a test that lists every table and fails if one has neither**.
- **Traps**: a function that takes a client id from the caller; a staff note in a reply email or the portal; telling who is a client from the sign-in answer or its timing; mail scanners using up links; client links and the portal deciding differently what a client sees (one helper, `document_for_client`).

### B.4 Section 5 · Documents and e-signature

- **Sources already read** (17 Dec 2026): KICA, Revised Edition 2020, from the Communications Authority's copy: section 2 (electronic signature; advanced electronic signature and its four conditions), 83B (wills and negotiable instruments excluded; documents of title removed by Act 1 of 2020), 83G to 83K, 83O (a required signature is met by an advanced electronic signature that is reliable), 83P, 83R, 83D and 83E (certification providers are licensed). The Business Laws (Amendment) Act, 2020, through CMS's summary. Kenya Law's own pages did not load: try again.
- **Decisions**: Axyon records an "electronic signature" and never calls it "advanced" or "legally binding"; a "do not sign here" list (wills, negotiable instruments, land, deeds, powers of attorney, anything registered, stamped, witnessed or sworn); the server never opens an uploaded PDF: for a template it writes the PDF itself, for an upload the sealed file is a certificate PDF carrying the original inside it byte for byte; drawn signatures are stored as points, not pictures; the seal is an Ed25519 signature with a key outside the database; a public page checks a file's hash in the browser. Files gain folders, versions, retention with holds, and "opened by". Module `documents`; only `documents:approve` holders sign for the company.
- **Traps**: signing out of turn; a document swapped after sending; other signers' emails shown on the public page; template fields reading what the sender may not see.

### B.5 Section 4 · Service desk

- **Decisions**: on screen "Help desk" and "request". Tables: `tickets`, `ticket_messages` (kinds reply, note, client, system), `ticket_events`, `desk_settings`, `desk_targets`, `support_plans` (may point at a recurring invoice and a project), `canned_replies`, `kb_articles` with versions, `ticket_ratings`, `service_reports`; `time_entries.ticket_id`. A pure clock module counts working minutes with `kenyaPublicHolidays`. Module `desk` (view, create, edit, approve, admin); a new standard role, Support agent; an Employee sees requests assigned to them, by policy. The worker escalates at 75% and at the target. A late retainer invoice warns staff and never refuses support.
- **Traps**: a staff note reaching a client by any path; targets or status set from the browser; client text rendered as markup.

### B.6 Section 7 · Wave 3 shared ground and Automation

- **Read**: `services/books.ts` (`audit`, the optional event), `activity_events` in 0001, `services/home.ts`, `loadActor`, `app_can` in 0021, `services/recurring.ts`, `services/projects.ts`, the worker as wave 1 built it.
- **Decisions**: (1) a rule runs as its author, loaded with `loadActor` at run time, inside `inCompany` with the author as the current person, calling the same service functions as the routes; a refused step fails the run and **stops the rule**; removing a member stops their rules in the same transaction; whoever edits a rule becomes its author. (2) Steps are a closed list: create a task, send a notice to members, draft an invoice (never issue), change one of a short list of fields (task assignee, status, due date; deal owner; request priority, assignee, group; client default division), wait up to 90 days, ask for approval (never the author's own). Nothing approves, pays, posts, sends to a client, or changes roles, limits or settings. (3) Conditions are data: up to 10 tests, typed operators, fields from each event's allow-list. (4) Events carry ids, codes, numbers and dates only; values are read as the author. (5) Limits: 25 rules on, 500 runs a day, 60 an hour per rule, depth 3, one run per rule per event, once an hour per record. (6) W3-00 puts `via` on `Actor` and in every audit row, adds `memberships.expires_at`, and re-creates `app_can` once for the wave. (7) Module `automation`: view, create, edit, admin; Owner all; Accountant and Project manager view and create.
- **Questions to answer**: the service function each step calls, by name; the event list with each payload; which `audit()` calls gain an event; the tables' columns and policies.
- **Traps**: a rule outliving its author's permission; loops; a notice leaking a record's name; the run log shown to someone without the module; one tenant starving the dispatcher.

### B.7 Section 8 · Report builder and budgets

- **Read**: `services/reports.ts`, `packages/ledger/src/reports.ts`, `RESERVED_GRANTS`, `packages/web/lib/periods.ts`.
- **Decisions**: a report is a json document (`dataset`, `groupBy`, `measures`, `filters`, `period`, `compare`, `basis`, `sort`, `limit`); a catalogue in code maps every name to a fixed SQL expression; the compiler takes names only from the catalogue and binds every value; it runs as the **viewer** in a read-only transaction with a 5-second and 5,000-row limit; permission per data set and per dimension at every run. Scheduled delivery runs per recipient as that recipient, members only, a link and no figures. `reports:export` starts being checked. Payroll is totals only. Budgets: `budgets`, `budget_lines` (account, division, month); approver is not preparer; an approved budget never changes. The forecast is plain arithmetic labelled "estimate".
- **Traps**: any string from a person reaching SQL; a shared report run with its author's rights; salaries through a "person" grouping.

### B.8 Section 9 · AI agents

- **Read**: every use of `is_agent`; `services/auth.ts`; `otherCosigners` in `limits.ts`; `guard_membership` in 0024.
- **Check**: OWASP's Top 10 for LLM Applications 2025, LLM01 and LLM06, on OWASP's own site. Only a summary was read.
- **Decisions**: for a user with `is_agent`, `loadActor` and `app_can` grant `view` only, whatever the role says. An agent writes one thing: a row in `agent_proposals`. A proposal is a filled-in draft of an ordinary action; a person confirms it through the normal route and is its preparer. Tables: `agents`, `agent_settings`, `api_tokens` (hash only, scopes, expiry at most 90 days), `agent_runs` (ids and counts, never text), `agent_proposals`. A run has one subject and every id in a proposal must be inside it. Outside content goes to the model as labelled data; output must fit a shape; reminders go only to the client's own contact; text is plain; web addresses are stripped. Stops per agent, company and server. Limit `agent_proposal` (KES 250,000) is co-signed. First agents in order: bank line suggestions, collections follow-up, month-end checklist, bill capture from a photo.
- **Traps**: a token accepted on a staff route; an agent counted as a co-signer; a proposal for another client slipped in by text; raw client text in logs.

### B.9 Section 10 · Plans and billing for tenants

- **Read**: `workspaces`, `subscriptions`, `companies` in 0001; 0009; 0010; `tenancy.ts`; `services/onboarding.ts`; `provision.ts`.
- **Facts from Ian's notes**: Starter KES 4,900 with 3 users; Growth 14,900 with 5; Business 39,000 with 10; Enterprise from 150,000; payroll KES 250 per employee; self-service staff free; yearly by default, monthly plus 20%; founding tenants 25% off for 24 months; one-month trial. **Assumed, for Ian to confirm**: prices are per month, yearly is twelve months up front, before VAT.
- **Decisions**: a seat is an active member whose role holds any grant (Employee with none is free; agents are not seats); over the seats, an invitation is refused. Payroll usage is employees in pay runs approved in the month, billed in arrears. **Tenant invoices are ordinary invoices in RADD's own Axyon company**, each tenant a client there, which needs RADD's company on the tenants' server at launch. A card may be kept on file (Paystack says card authorisations can be charged again and mobile money ones cannot). Dunning at 7 days before, the day, 3 and 7 after; past due at 14; suspended at 30, when the owner can still pay and export; data never deleted; `no_charge` exempt. Platform tables have no company and a role `axyon_platform` that sees tenants as counts only. **No silent access**: the tenant's owner grants a time-boxed, read-only support membership (`memberships.expires_at`), every page logged in the tenant's audit log; break-glass needs two platform admins and emails the owner at once.
- **Traps**: a platform function returning names or amounts; support access that never expires; suspension blocking export; dodging seats with a custom role.

### B.10 Section 11 · Importers

- **Read**: `services/imports.ts`, `services/csv.ts`, 0013, DECISIONS "Bringing existing records in".
- **Decisions**: files first, no API (no credentials to hold; Intuit's and Odoo's pages could not be read). Presets map each source's exports by header signature and are written against real sample files, which RADD must supply; a generic column mapper works without them. New kinds: account map, suppliers, items with opening stock (Dr inventory, Cr 3400), open bills (Dr 3400, Cr 2000). Payables in the balances must equal the bills brought in. Every row is an `import_batch_items` row; any batch can be reversed, latest first, by the owner, when nothing rests on it. Opening position only.
- **Traps**: a file run twice; payables counted twice; reversing a batch something now rests on.

### B.11 Sections 12 to 17

- **12 Plans**: turn Appendix A's "Parallel groups" into two tables of rounds, with one integration day and the review of section 13 per wave. Wave 2 is 53.5 build days, wave 3 is 45.
- **13 Review**: per part as Appendix A says; then **one Fable security round per wave on the integrated branch** covering sign-in and sessions, tenant isolation, exposure, uploads and parsing, secrets, dependencies, and the race tests on PostgreSQL 17. Before the SaaS launch, an outside penetration test.
- **14 Decisions**: gather every "Decisions for Ian" table into one.
- **15 Risks**: wave 1 merge collisions; RADD's company and the tenants on one server; no advocate's review of signing; no accountant's review of USD; sample files not supplied; five builders on two CPUs; new mail and PDF libraries; the model provider and data protection; nothing yet run on PostgreSQL 17.
- **16 Not verified, 17 Sources**: extend, never shorten.


## Appendix C · Builder briefs

Each builder reads `/tmp/specs/wave1_common.md` first (it stays binding; for "wave 1" read the current wave, and take the test count from today's `main`), then "Rules for every part" in Appendix B, then its brief and the section it names. Branch `axyon/<name>`, the migration number given and no other. Where the section named is not yet Done in the status table, the brief rests on Appendix B and its tables are open points: the builder proposes them in the pull request for the Fable review.

### C.1 Wave 2

#### W2-00 · Shared ground — branch `axyon/w2-ground`, migration `0030_w2_ground.sql`. Review: Fable.
Build section 2.3 (or B.1): `client_contacts` with its backfill and count check, and a People card on the client page; the new file parents (ticket, ticket message, client, invoice, quote, bill, supplier, company library) with the three parent functions widened and `guard_attachment_update` re-created once; the approval limit keys and journal source types for the wave; the race-test CI job if `main` lacks it.
- **Permissions**: contacts follow `clients:create` and `clients:edit`, in the API and a guard. Files: see with the record's view grant; add with `clients:edit`, `invoices:create` or `bills:create`; remove by whoever added it or the record's edit grant.
- **Tests**: the backfill as an ordinary owner; contacts by role and against the guard; another company; a file on each new parent by role; old parents unchanged; the two new limits go through co-signing; `upgrade-backfill.test.ts` passes.
- **Not to do**: no ticket tables (SD-1 adds those foreign keys); no new module.

#### W2-01 · Messages out and notices — branch `axyon/w2-mail`, migration `0031_messages_out.sql`. Review: Fable.
Build section 2.4 (or B.1): `mail_settings` (owner only, sealed password), `outbound_messages`, `notices`, `Deps.mail` with a fake, the worker job `mail_out`, Settings › Email, "For you" on Home.
- **Permissions**: settings are the company's owner's, guarded like `payment_settings`. A member reads only their own notices (policy).
- **Tests**: owner only in the API and the guard; the password never leaves; one send with two workers; retries then failure; held when off; limits; header injection refused; no token in the row after sending; notices private; another company.
- **Not to do**: no email coming in; no HTML from users; never call a real mail server; name and justify the SMTP library in the pull request.

#### M-A · Paystack and credit (G2-04, G2-03, G2-08) — branches `axyon/gate2-settlements`, `axyon/gate2-paystack-live`, `axyon/gate2-credit`, migrations 0033, 0032, 0035. Review: Fable.
Read the 10 Dec paper sections 7 and 11.2 for these parts, then section 3 here (or B.2). Build in the order G2-04, G2-03 (after G2-05 has merged), G2-08. You own `services/payments.ts`, `payments/providers.ts`, new `services/settlements.ts` and `services/credits.ts`. Expose `startPaystackFor` and `startMpesaFor` (start a payment for an invoice the caller has already authorised) for the portal.
- **Permissions and duties**: the live switch is the company's owner's, with a current authenticator code; refunds need `payments:approve` and not the person who confirmed the arrival behind the credit, in the API and a guard; using credit needs `payments:create`.
- **Tests**: the 10 Dec lists for G2-03, G2-04, G2-08, plus: nothing goes live while the server's switch is off; `payment_attempts.mode` set and honoured (a test payment posts nothing); a receipt with channel `credit` has no number and is in no cash total.
- **Not to do**: never call Paystack or Safaricom; do not edit `arrivals.ts` or `inbox.ts` (call M-B's functions); do not turn `AXYON_ONLINE_PAYMENTS` on anywhere.

#### M-B · The inbox (G2-05, G2-06, G2-07, G2-09) — branches `axyon/gate2-inbox-1`, `-inbox-2`, `-to-confirm`, `-paste-picture`, migration 0034 (G2-05 only). Review: Fable for G2-05 and G2-06; cheaper for the other two.
Read the 10 Dec paper sections 2 to 4, 10 and 11.2, then section 3 here (or B.2). You own `services/arrivals.ts`, new `services/inbox.ts`, the Money in page, the payment sheet and the Arrivals picture. Expose `createArrival`, `addEvidence`, `confirmArrival`, `undoArrival`: the other three briefs call them and never edit them.
- **Permissions and duties**: add `payments:approve` to `EDITABLE_GRANTS`; the four duty pairs; guards for every state change. Approver is never preparer. Agents never approve. "Other money in" needs a second person by reason or over the company's journal limit; "bank kept a charge" over the `bank_charge_kept` limit or 1%.
- **Tests**: the 10 Dec lists, plus: held online payments become arrivals in the migration; the two old review routes still work; Billing sees To confirm with no buttons; undo refused in a locked period; races R1, R4, R5, R13 in `*.race.test.ts`.
- **Not to do**: no automatic posting from any evidence; do not rebuild the Arrivals picture; amounts, accounts and companies never come from the request.

#### M-C · Statements and checking (G2-10, G2-11, G2-15, G2-12, G2-13, G2-14) — one branch per part, migrations 0036 (G2-10), 0037 (G2-12), 0038 (G2-14). Review: Fable, except G2-11. **Open point**: bank presets wait for RADD's sample statements; the generic mapper does not.
Read the 10 Dec paper sections 5, 6, 9, 10 and 11.2, then section 3 here (or B.2). Build in the order given. You own new `services/statements.ts`, `services/reconcile.ts`, `packages/ledger/src/matching.ts`, the statement and reconciliation pages, and the one CSV export helper (fix F6 there and move every report download to it).
- **Permissions and duties**: import `banking:create`; match and book charges `banking:edit`; mark checked `banking:approve`; undo a check the company's owner; paying a bill from a line needs `bills:approve` and not the bill's recorder.
- **Tests**: the 10 Dec lists, plus: money out already in the books (bill payments, claims, payroll, petty cash top-ups) is linked, not posted again; a cell starting with `=` is stored as text and neutralised in every download; the month-end step fills itself; a foreign account is checked in its own currency; races R3, R11, R12, R19.
- **Not to do**: the server never receives a file; no PDFs, MT940 or OFX; no charge booked without a person; name, pin and justify the Excel library.

#### M-D · Currencies and Wise (FX-1, FX-2, FX-3, FX-4, G2-16, G2-17) — one branch per part, migrations 0039 to 0043 (none for G2-17). Review: Fable. **Open points**: withholding on a USD invoice needs the accountant; the Wise items of the 10 Dec paper, section 13, need RADD's account.
Read section 3.5 here (or B.2, "USD, the decisions"), then the 10 Dec paper section 8 (its 8.5 is replaced). You own new `services/fx.ts`, `services/wise.ts`, the two new line columns in `postEntry` and `postEntries`, the currency parts of `invoicing.ts`, `quotes.ts`, `recurring.ts`, and new `fxReceiptEntry` and `fxTransferEntry` in `posting.ts`.
- **The rule you must not break**: every existing money column stays KES.
- **Permissions and duties**: currencies and Wise are the company's owner's; a rate is entered by someone with `invoices:create` or `payments:create`, with the 5% and 20% rules in a guard; revaluation is prepared by one person and approved by another with `journals:approve`.
- **Tests**: each posting line by line (issue, receive in USD, part payment, KES for a USD invoice, withholding, credit note, transfer out, a USD fee, month end and its mirror); rounding with VAT; the clearing payment; every existing invoice and payment test unchanged; a rate row cannot be changed as `axyon_app`; a foreign-account line without its foreign amount is refused by the database; eTIMS receives KES; the Wise hook is absent while `AXYON_WISE_HOOK` is off; a signed Wise event for another profile is refused.
- **Not to do**: never fetch a rate; never edit `receiptEntry`; never call Wise; no currency but USD; if 0026 merged with `etims_rate` names, rename them in FX-2 and say so.

#### SD-1 to SD-4 · Help desk — branches `axyon/desk-tickets`, `-targets`, `-knowledge`, `-time-report`, migrations 0044 to 0047. Review: Fable (SD-3 cheaper).
Build section 4 (or B.5). On screen: "Help desk" and "request".
- **Permissions and duties**: module `desk` (view, create, edit, approve, admin); the Support agent role (desk view, create, edit; `clients:view`); Project manager view; publishing an article to clients needs `desk:approve` (duty pair, watch); an Employee sees requests assigned to or raised by them, in the policy, not only the API; messages of kind `client` cannot be written by the app role.
- **Tests**: every status move; numbers under two connections; the clock across a night, weekend, holiday and pause; escalation once; notes never in the portal function, the reply email, the service report or the rating page; an Employee's scope as the database role; time on a request reaches the timesheet and a time bill; a rating link works once.
- **Not to do**: no email in; no client text rendered as Markdown or HTML; targets and breach flags never come from the browser.

#### DOC-1 to DOC-3 · Documents and signing — branches `axyon/docs-store`, `-templates`, `-signing`, migrations 0048 to 0050. Review: Fable. **Open points**: an advocate's review before DOC-3 goes live; RADD supplies the template wording.
Build section 5 (or B.4). Cite KICA sections 2, 83B, 83G to 83K, 83O, 83P, 83R and the Business Laws (Amendment) Act, 2020 in `docs/DECISIONS.md`, with title, link and date checked.
- **Permissions and duties**: module `documents` (view, create, edit, approve, admin); only holders of `documents:approve` can be the company's signer; a signer's decision is written once (guard); removal refused under retention or a hold, for every role.
- **Tests**: versions kept; retention and holds; signing in turn, out of turn, declined, voided, expired, twice; a wrong document hash; a code wrong five times; the seal verifies and a one-byte change does not; an uploaded PDF is never opened by the server and comes back out byte for byte; the public functions show no other signer's email.
- **Not to do**: the server never opens an uploaded PDF or decodes a signature picture; never write "advanced" or "legally binding" in the interface; the sealing key is never in the database, a log or a fixture; do not write legal clauses; name and justify the PDF library.

#### PT-1 to PT-3 · Client portal — branches `axyon/portal-identity`, `-reads`, `-actions`, migrations 0051 to 0053. Review: Fable.
Build section 6 (or B.3). PT-1 matters most: the four layers, and the test that lists every table.
- **Permissions and duties**: staff module `portal` (view, edit, admin); Owner only invites by default; `portal:edit` is a privileged duty. A portal user is never a member.
- **Tests**: every table has `portal_scope` or `no_portal`; as `axyon_portal` a direct select on any table is refused; a deliberately wrong function still returns no other client's row and no staff note; a staff cookie on a portal route and the reverse are refused; the sign-in link in another browser, twice, expired, or by `GET` alone; the same answer and timing for known and unknown addresses; accept, sign and pay refused without a fresh code; switching a user off ends their sessions.
- **Not to do**: no table grant to `axyon_portal`, ever; no function that takes a company or client id from the caller; no password for portal users; do not mint or show client link tokens in the portal; change `public_document` only in PT-2, starting from the text FX-2 left.

### C.2 Wave 3

#### W3-00 · Shared ground — branch `axyon/w3-ground`, migration `0054_w3_ground.sql`. Review: Fable.
Build section 7.1 (or B.6, point 6): `via` on `Actor` and in `audit()`; `memberships.expires_at`; `app_can()` and `loadActor` in final form (active, not expired, scope `all`, agents `view` only); limit key `agent_proposal` (KES 250,000); `services/events.ts` with the closed list of event types and `emit`; wave 3's notice and message kinds; the portal table test extended.
- **Tests**: an expired membership refused in the API and by `app_can`; an agent holding `bills:create` cannot create a bill in the API or against a guard; `via` in the audit row; every existing test unchanged.
- **Not to do**: this is the only wave 3 part that re-creates `app_can`. Change nothing else about permissions.

#### AU-1, AU-2, AU-3 · Rules — branches `axyon/rules-events`, `-actions`, `-screens`, migrations 0055, 0056. Review: Fable (AU-3 cheaper).
Build section 7 (or B.6). On screen: "Rules".
- **Permissions and duties**: module `automation` (view, create, edit, admin). A rule runs as its author through `loadActor` at run time and the same service functions as the routes; a refused step stops the rule; an editor becomes the author; removing a member stops their rules in that transaction.
- **Tests**: a rule cannot do what its author cannot (API and guards); stops on lost permission and on removal; one event, one run with two workers; a loop stops at depth 3; limits; conditions refuse fields outside the allow-list; "draft an invoice" never issues; the run log hides names from readers without the module.
- **Not to do**: no step that approves, pays, posts, sends to a client, or changes roles, limits or settings; no calls to outside addresses; no `eval`; events carry ids and codes only.

#### RB-1 to RB-4 · Reports and budgets — branches `axyon/report-builder`, `-delivery`, `axyon/budgets`, `-forecast`, migrations 0057 (RB-1), 0058 (RB-3). Review: Fable for RB-1 and RB-2.
Build section 8 (or B.7).
- **Permissions and duties**: a report runs as the viewer; each data set and dimension has its own permission; `reports:export` is now checked; module `budgets` (view, create, edit, approve) with approver not preparer in a check and a guard.
- **Tests**: hostile text in every slot never reaches SQL; a shared report shows each role only what it may see; read-only, time and row limits; a schedule skips and removes a recipient who lost the permission, and its email has no figures; an approved budget cannot change.
- **Not to do**: no free SQL, no SQL fragment from a person, no report sent outside the company, no per-person payroll.

#### AG-1 to AG-4 · AI agents — branches `axyon/agents-identity`, `-proposals`, `-first`, `-more`, migrations 0059 to 0061. Review: Fable.
Build section 9 (or B.8).
- **Permissions and duties**: an agent reads and proposes, nothing else, in the API and the database; confirming is the person's own act through the normal route; `agent_proposal` is a co-signed limit; agents never count as approvers.
- **Tests**: an all-powerful role still cannot write; tokens wrong, expired, revoked, out of scope, on a staff route, after a stop; proposals out of scope refused; injection fixtures with a fake model made to obey; a reminder is not sent until a person sends it; nothing read is kept in runs, audit or logs.
- **Not to do**: never call a real model; no route that lets an agent act; no bulk confirm for money; no text from content into a prompt's instructions, a recipient or a link.

#### TB-1 to TB-5 · Plans and billing — branches `axyon/plans`, `axyon/tenant-billing`, `axyon/platform-admin`, `axyon/setup-wizard`, `axyon/data-export`, migrations 0062 to 0065. Review: Fable (TB-4 cheaper). **Open points**: Ian's answers on prices (per month, VAT, extra seats); RADD's company on the tenants' server.
Build section 10 (or B.9).
- **Permissions and duties**: plan and payment are the company's owner's; platform staff see counts only; a look inside a tenant needs the owner's time-boxed support grant, read-only, logged in the tenant's audit log; break-glass needs two platform admins and emails the owner at once.
- **Tests**: seat counting with standard and custom roles; no-charge companies never billed or suspended; a suspended company can still pay and export; platform functions return no names or amounts; a support grant expires by itself; export needs the owner and a code.
- **Not to do**: no platform route that reads tenant rows; no deletion of tenant data; no card charged without recorded consent; never call Paystack.

#### IM-1 to IM-3 · Importers — branches `axyon/import-framework`, `-quickbooks`, `-odoo`, migration 0066. Review: Fable for IM-1. **Open point**: IM-2 and IM-3 need real sample exports.
Build section 11 (or B.10), on top of `services/imports.ts`.
- **Permissions and duties**: as today (`settings:edit` plus the right to make what each step writes; opening balances the owner alone); reversing a batch is the company's owner's, with a reason.
- **Tests**: every kind's dry run then confirm; the same file twice adds nothing; receivables, payables and stock value equal what was brought in; a batch reverses fully and is refused when something rests on it; USD open invoices; a failure half-way leaves nothing.
- **Not to do**: no API connection to QuickBooks or Odoo; no file reaches the server; no history; nothing deleted on reversal.

