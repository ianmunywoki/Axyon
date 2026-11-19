# Architecture and product decisions

## 2026-11-19 · Sign-in security
- Two-step verification is mandatory for every person. Authenticator apps (TOTP) first; passkeys next.
- Passwords: scrypt (N=2^17, r=8, p=1), at least 12 characters; hashes are upgraded on sign-in when settings rise.
- Sessions: 256-bit random tokens, stored only as SHA-256 hashes, sent only in an HttpOnly, Secure, SameSite=Strict cookie. Replaced after the second step. 1-hour idle and 12-hour absolute limits.
- Five failed passwords or codes lock the account for 15 minutes. Unknown emails get the same answer in the same time.
- Authenticator seeds are sealed with AES-256-GCM using `AXYON_SECRET_KEY`, which lives with the API, not the database.

## 2026-11-19 · Separate database roles for sign-in, sign-up and tenant work
`axyon_auth` alone reads credentials and sessions. `axyon_provisioner` alone creates workspaces and companies. `axyon_app` does everything else, always inside one company under row-level security. A bug in tenant code cannot read password hashes or another company's data.

## 2026-11-19 · Documents post through the ledger engine, then the database checks again
The API validates every posting with the same `Ledger.check()` used in the engine tests, then writes it; the database's own triggers re-check balance and locked periods at commit. Postings for a company are serialised with an advisory lock so entry and invoice numbers never collide.

A running record. Newest first. Each entry: the decision, why, and what it rules out.

## 2026-11-19 · Ledger engine first, in Core
The ledger is built before any screen, and every invoice, payment, bill and journal posts through it from day one. Reconstructing books later from documents is error-prone, and "every figure comes from recorded transactions" must be true from the first invoice.

## 2026-11-19 · Money in whole cents
All amounts are integers of minor units. No floating point anywhere money is calculated. Rates are basis points.

## 2026-11-19 · Append-only, enforced twice
Posted entries are frozen in the engine and protected by database triggers that refuse updates and deletes for every role, including administrators. Corrections are reversing entries; an entry can be reversed once.

## 2026-11-19 · Dimensions, not extra accounts
Division, client, project, service, person and cost centre are tags on each journal line. The chart of accounts stays short and profitability reports come from the tags.

## 2026-11-19 · Accrual and cash from one ledger
Accrual is the book of record. Cash basis is derived: invoice and bill income and costs are recognised in proportion to how much was settled in the period; withheld taxes count as settled; manual entries count only if they touch a cash account.

## 2026-11-19 · Tax rules are versioned data
Kenyan rates, thresholds and due days live in rule packs with effective dates and a review status. Past periods keep the rules that applied then. Packs stay `draft-unreviewed` until an ICPAK-registered accountant signs them.

## 2026-11-19 · Reporting framework per company
IFRS for SMEs by default for private companies; switchable to full IFRS, IPSAS accrual or non-profit. Accounts that apply only under one framework (e.g. IFRS 16 leases) are tagged and hidden elsewhere.

## 2026-11-19 · One subscription runs one company
Enforced in the schema: `companies.subscription_id` is unique and must belong to the same workspace. A workspace holds several companies only with a subscription each.

## 2026-11-19 · Tenant isolation in the database
Shared database, shared schema, `company_id` on every company row, PostgreSQL row-level security with `FORCE`. The app connects as `axyon_app` and sets `app.company_id` and `app.user_id` per transaction. With no company set, the app sees nothing.

## 2026-11-17 · Modular monolith, TypeScript, PostgreSQL
One codebase and one database, with strict module boundaries so any module can be split out later. See the Product Requirements and Architecture doc.
