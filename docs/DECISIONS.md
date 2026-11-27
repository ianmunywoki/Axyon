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

## Clients, brand control and the books (26 Nov 2026)

Reviewed by an independent security pass before shipping; these are the decisions that came out of it.

- **Client IDs** are `CL-YY-NNNN`: the year the client joined, then a number that restarts each year. Every Kenyan client needs a KRA PIN; clients abroad give their own tax number. An invoice keeps a copy of the client and of the company's own details (name, PIN, address, how to pay) as they were when issued, so later edits never rewrite an invoice that has gone out.
- **Brand control**: only the person who registered the company (`companies.owner_user_id`) or one brand manager they appoint can change the logo, colours, letterhead or document design. The API checks it and database triggers check it again for every role except a superuser or the tables' owner. A brand manager who leaves loses the role automatically; AI agents cannot be appointed.
- **How clients pay** (paybill, bank details) can be changed only by the owner, enforced in the API and the database, with before/after in the audit log.
- **Letterheads**: the browser turns a PDF into an image with pdf.js, so the server never opens a PDF. The server accepts PNG or JPEG only, checked by content, A4 in shape, at most 3,600 px wide and 4 MB, ending cleanly (no data hidden after the image). Images are stored once by hash; every change is a new version and issued invoices keep theirs. Large uploads are refused before the body is read unless the request is fully signed in.
- **Manual journals**: the owner's post straight away. Anyone else's post straight away only if under KES 250,000 and away from control accounts (bank, M-Pesa, receivables, payables, VAT, withholding tax); otherwise a second person with approval rights must approve, never the preparer. Journals cannot be future-dated, and all manual journals show as adjustments.
- **Reviews and locks**: an account review remembers the balance and last entry it saw and shows as stale after any later posting; reviews in a locked period are final. Only the owner can lock the current month or reopen locked books, and reopening needs a reason that goes in the audit log.
- **Deployment**: the API's login role should be `NOINHERIT`, granted the three roles, and never own the tables. `AXYON_TRUST_PROXY` names the proxy in front; by default no forwarded address is trusted.
- **Still to do**: re-encode uploaded images on the server before any server-side PDF rendering ships; per-session rate limits on uploads and reports; an audited owner-transfer flow.

## 2026-11-27 · Version 3: quotes, client links, credit notes, people

- Client links are 256-bit tokens; only the SHA-256 is used for lookup, the token is kept sealed (AES-GCM, bound to company, type and document) so the team can copy it again. 180 days, one live link per document, can be switched off.
- Clients read documents through a separate database role (`axyon_public`) that can only call narrow SECURITY DEFINER functions; every read in them names the link's company explicitly, and line items go out without accounts or divisions.
- Views are counted by a beacon from the page after 2 seconds on screen, not by fetching (WhatsApp and email previews would inflate them) and not for signed-in staff.
- Quote acceptance from the link needs a name and an "I am authorised" confirmation; the audit log keeps name, role, time, IP and device.
- Fable security review (27 Nov) and fixes:
  - High: rate limit keyed on one shared address → now per link (10 writes, 120 reads a minute) plus a looser per-address cap, checked before the session lookup. Deployment must overwrite X-Forwarded-For at the edge.
  - High: a Viewer could fetch a link token and accept a quote as the client → link tokens need `invoices:create`.
  - Medium: credit notes could credit a line more than once → amounts are added up per line and capped by what earlier notes left.
  - Medium: public functions left the company switched in the caller's transaction, and one was granted to the app role → grant removed, setting cleared.
  - Medium: staff answers could race a client's answer → quote rows locked for changes; staff answers only change open quotes.
  - Low: re-invited former members now rejoin; nobody can change or remove someone whose role is beyond their own; concurrent first share no longer fails.
  - Open: server-side re-encoding of images; keep /d/ and /join/ addresses out of web server logs; owner transfer.
