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

## 2026-12-02 · Version 4: suppliers, bills, online payments, cash flow

- **Suppliers** are `SUP-YY-NNNN`, one per KRA PIN in a company. A supplier without a PIN can be paid, but its bills are flagged (the expense may be disallowed).
- **Bills** claim input VAT only with an eTIMS invoice number and the supplier's PIN. Withholding tax is worked out on the bill and taken off when it is paid; paying a bill needs `bills:approve`. A supplier's invoice number is compared without spaces, dashes or case, so the same bill can't be booked twice.
- **Online payments** (Paystack, M-Pesa STK) are set up per company by the owner only. Keys are sealed (AES-GCM, bound to the company and field) and never sent back to a browser. Nothing is posted until the provider confirms directly: Paystack by re-reading the transaction (reference, KES, exact amount, test/live mode); M-Pesa by Safaricom's status query, with the amount taken from our own record.
- **Webhooks**: Paystack's are accepted only with a valid `Paystack-Signature` (HMAC-SHA512 with the signing secret, within 5 minutes); the older key-signed header is accepted only while no signing secret is set. M-Pesa callbacks are unsigned, so each prompt has its own callback address carrying a one-off token (only its hash is stored).
- **Paying twice**: an online payment for an invoice already paid another way is kept as the client's credit (account 2025). A payment code already in the books, typed in by hand or received online, is never counted twice: it goes to a person instead.
- **Phones**: at most 3 M-Pesa prompts an hour and 5 a day to one number, counted across every company on the server; only a working invoice link counts.
- Fable security review (2 Dec) and fixes:
  - High: percent-encoded paths (`/v1/%70ublic/…`) reached the public routes past the rate limits and log redaction → any path with `%` is refused first.
  - High: a "still processing" answer from Safaricom marked a prompt failed, and a paid callback for a prompt whose push reply was lost was dropped → only final result codes fail a prompt; the callback's own token ties it to the prompt and settles it.
  - Medium: a resent Paystack webhook was ignored even when the first try hadn't finished → handled again until it reaches a final answer; open card payments are re-checked when the client reopens the link.
  - Medium: when the status query beat the callback, the receipt carried the checkout id, not the M-Pesa code → wait up to two minutes for the code; if it comes later it is kept on the payment, so typing it in by hand is caught.
  - Medium: a payment that couldn't be posted (for example in a locked period) stayed pending for ever → posted on today's date instead, or held for a person.
  - Medium: changing only the public key could flip test/live → both keys must agree, and Paystack's own `domain` must match.
  - Medium: the phone limit ran before the link was checked and per company only → after the link, across companies.
  - Low: query counter race closed; duplicate guards tightened; webhook evidence kept without card, email or phone; the token-lookup policies now apply only to the role that owns the lookup functions.
- **Before going live**: a public https address for webhooks and callbacks; the edge must overwrite X-Forwarded-For; a scheduled sweep of payments still open after an hour (today they are re-checked when the client returns or the provider retries).
- **Open**: applying or refunding client credit; the KES 24,000 monthly withholding threshold (for the accountant to confirm); booking Paystack fees and payouts at settlement.

## 2026-12-02 · Recovery codes for two-step sign-in

Someone who lost their phone could not sign in at all. Now they can sign in once per recovery code, then move two-step sign-in to a new phone. Reviewed by Fable (security reviews v5 and v5b, 2 Dec); the fixes are folded in below. Schema: migrations 0007 and 0008.

- **When**: 10 codes are made the moment someone finishes setting up their authenticator app, and shown in that one response only. A new set can be made from Settings › Sign-in and security; that needs a current authenticator code as well as the signed-in session, so a stolen session alone can't mint codes. A new set replaces the old one in the same transaction: every earlier code stops working at once.
- **Format**: 10 characters from Crockford's alphabet (digits and letters without I, L, O or U), shown as `XXXXX-XXXXX`: about 50 random bits each. Typing is forgiving: capitals, spaces and dashes don't matter, O is read as 0, and I or L as 1.
- **Storage**: only a keyed fingerprint of each code is kept (HMAC-SHA256 under a key derived from `AXYON_SECRET_KEY`, so a database dump alone can neither read nor test codes). The fingerprint also covers the person's id, so a row copied to another account never matches, the same idea as binding authenticator seeds to their owner. A database trigger lets a code be marked used once and never un-marked, for every role.
- **Using one**: it replaces the 6-digit code at the second step of sign-in. A code is spent in the same statement that checks it (`… and used_at is null returning`), so it can't be used twice, even by two sign-ins at the same moment. The session records that it passed by recovery code. Someone using a recovery code has usually lost a device, so **every other session ends**, the lost phone's included; the page says how many. The reply also says how many codes are left, and the next screen offers moving to a new phone.
- **Moving to a new phone** (Settings, or straight after a recovery sign-in): the person gives their password again, plus a code from the old phone, or a recovery code (spent), or nothing more if this session signed in with a recovery code in the last 10 minutes (so someone who used their last code isn't stranded). The new key is only staged, sealed, for 10 minutes, and only the session that started can finish; the old phone keeps working until a code from the new one is confirmed. Then, in one transaction: the new key replaces the old one, recovery codes are replaced (shown once), every other session ends, half-signed-in ones included, and this session is replaced. Five wrong codes from the new phone drop the staged key. Wrong passwords here are limited per person, not per address (the session is what could be stolen, and it can be used from anywhere): after 5 in 15 minutes the session that made them is ended (audited once), and other sessions of the person just wait. There is **no "turn two-step off" switch** for anyone, admins and support included, and a company admin can't reset someone's second step: a person belongs to themselves, not to one company.
- **Wrong codes lock the account**: 5 wrong codes in a row (authenticator, recovery, or the extra check for new codes or a new phone) pause sign-in for the account. Each pause in a row lasts twice as long as the one before (15 minutes, 30, an hour… up to a day); only a passed second step starts the count again. Signing in with the right password never clears a pause or the count, and the pause is checked again on the locked row after the slow password check, so a sign-in that overlaps a pause can't wipe it (Fable H1). Every code check locks the person's credentials row first, so parallel guesses are counted one at a time.
- **Wrong passwords never lock the account** (Fable M2). Before, five wrong passwords from anyone locked it, so a stranger could keep the owner out (and, now, out of their recovery codes), and the different answer showed which emails have accounts. Wrong passwords are now limited per client address and email (5 in 15 minutes) and per client address (50 in 15 minutes); an IPv6 address counts by its /64, since one home or phone connection has all of them. Each attempt is counted when it arrives, before the slow password check, so a burst meets the same limit as a trickle; a right password gives its attempt back, so it is never held back beyond the normal limit. A wrong password gets the same answer, after the same work, whether the email is unknown, known or paused; only the right password learns of a pause. The limits are kept in memory in each API process, like the other request limits.
- **Which address is the client's** (Fable v5b N1). Behind the Next.js rewrite every request reaches the API from the web server's address, so a limit per address would be a limit on everyone. A loopback or private address (or anything that isn't an address) therefore never gets a per-address limit of its own, only the per-email one. `AXYON_TRUST_PROXY` is now read properly: the web server's address or a comma-separated list of addresses and CIDR ranges (the supported setting); a whole number of proxies (which Fastify on its own would silently ignore); `true`; anything else stops start-up. In production the API logs one warning at start-up when it isn't set.
- **Deployment requirement**: an edge in front of the web server that overwrites `X-Forwarded-For` with the real client address; the web server not reachable any other way; `AXYON_TRUST_PROXY` set to the web server's address; the API's port not reachable from outside. Without the edge, a client can write its own address into the header; without the setting, sign-in limits can only count per email, so a stranger can delay one person's sign-in by 15 minutes with 5 wrong passwords, and audit logs show the web server's address.
- **Accepted for now** (Fable v5b N5): someone who knows the password can keep the owner out of the second step, recovery codes included, for up to 24 hours at a time by entering 5 wrong codes a day, and today the owner can't change the password. The answer is a password change flow (to build) plus notices to the person when the account is paused.
- **Audit**: sign-in security happens before a company is chosen and belongs to the person, so it goes into a per-person log (`user_audit_log`), append-only (`UPDATE`, `DELETE` and `TRUNCATE` refused for every role) and readable only by `axyon_auth`. It records setup, codes made, used (with how many remain and how many devices were signed out) and refused, wrong sign-in codes, every pause (with its length), refused attempts to make codes or move phones, and each move to a new phone. It never holds a code, fingerprint, key, password or token. Looking at the count is not logged (nothing secret is shown). The company `audit_log` now refuses `TRUNCATE` too.
- **People who set up two-step sign-in earlier** have no codes. The count says 0 and Settings asks them to make a set.
- **Still to do**: email (there is no mail system yet) when a recovery code is used, a new set is made, the account is paused or the phone is moved, and until then a one-time notice at the next sign-in; after a second pause in a day, asking for a new password (there is no password change yet); "N wrong codes since you last signed in" after sign-in; showing people their own history from `user_audit_log`; a deliberately slow path for someone with no phone and no codes left (a verified email link, a wait of a few days with notices, cancellable), so nobody improvises one by editing the database; a password change flow (closes the 24-hour lock-out above); sharing the password limits between API processes when there is more than one; a count of wrong passwords per email across addresses that raises an event (Fable N3); a cap on password checks in flight per address; `TRUNCATE` guards on the journal tables, which have the same gap as the audit log had.

## 2026-12-02 · Version 5: interactive visuals, sortable tables, the dock and the command bar

Design direction by Fable (anti-slop rules, one signature visual per page, motion system); built and checked on screen.
- **One mark is one document.** Each list page has one visual where every shape is a real invoice, quote, bill, supplier or client. Hover a shape and its table row lights up (and back); click to pick it and the table filters to it, with a "Showing: …" chip. The pick is kept in the address as kind and id only; its label is always worked out from the page's own data, never read from the address. Each visual prints a total that equals the table footer.
  - Invoices, "Lifelines": unpaid invoices from issue to due date, a red tail for each day late, thickness for the amount owed, most overdue on top; "Send reminder" opens the send dialog.
  - Quotes, "The Decision Line": Lost | Waiting | Won on one KES scale, with a shrinking line for time left to answer.
  - Bills, "Pay Calendar": the next 35 days with each bill on its due date, the running total to pay, and the KRA withholding date on the 20th; drag across days to add them up.
  - Suppliers, "The Hundred": 100 dots, each 1% of this year's spend; hollow dots are still owed.
  - Clients, "Rhythm": the top 8 clients month by month, with what each owes and who has gone quiet.
- **Colour means status only**: red overdue, green paid or won, amber expiring or tax; data in the company's action colour. No pies, gradients or KPI card rows.
- **Sortable tables, everywhere**: click a column title to sort, again to reverse. Text A to Z first, amounts and dates largest or latest first, codes in reading order (INV-2026-0009 before -0010), blanks last, status by urgency. `aria-sort` on the sorted column; headers stick while scrolling on wide screens. Rows slide to their new place (a deliberate exception to "sorting doesn't animate": it shows where a row went).
- **Rail**: the main menu sits in the middle of the screen; with a mouse it magnifies like the macOS Dock with the name under the icon; a pill marks the current page; Up/Down move between items. Off for touch, narrow screens and reduced motion.
- **Command bar (⌘K / Ctrl K, or /)**: go to any page, create a document, or find invoices, quotes, bills, clients and suppliers by number, name, code or KRA PIN. Opens instantly (no animation); lists only what the person's role allows; its cache is per person and company; recents are cleared at sign-out. One-key shortcuts (/, G then a letter, N then a letter) can be switched off per device.
- **Reports hub**: Everyday, Tax, For your accountant; large icons, plain descriptions and one live figure per report from `GET /reports/glimpse`, each figure only for someone allowed to open that report.
- **Motion**: ease-out for arrivals, nothing loops or bounces, under 600ms per page, page changes fade and rise 8px (React ViewTransition), everything off with reduced motion.
- **Bills keeps its name** (Ian, 2 Dec).

## 2026-12-02 · A private deployment: RADD's own company on its own address

Ian's direction (2 Dec): the first build is free to everyone at radd.co.ke, runs at axyon.radd.co.ke, and ian@radd.co.ke has full control of it. The commercial platform follows on axyon.co.ke. Both run the same code; two settings tell them apart.

- **Two settings, read at start-up.** `AXYON_ALLOWED_EMAIL_DOMAINS` limits who may hold an account. `AXYON_OWNER_EMAIL` makes the deployment private to one company. With neither set, nothing changes: open sign-up, one-month trial, any email domain. A value that cannot be read stops the API with a plain message, as does an owner outside the allowed domains (the owner could never sign in). It never falls back to open sign-up.
- **Allowed email domains** are compared whole, after lower-casing and dropping surrounding spaces and trailing dots. A sub-domain passes only if it is listed; there are no wildcards. The rule is checked at sign-up, when inviting, when an invitation is read or accepted, at sign-in, and on every request that carries a session. At sign-in an outside address gets the same answer, after the same work, as an unknown one, whether or not an account exists, and nothing is counted against that account. An invitation to an outside address reads as not found. Where domains are limited, an address is stored without a trailing dot, so one mailbox is one account. Axyon has no way to change an account's email yet; when it gains one, it must use the same check.
- **The private company is created from the server, never from the web.** On a private deployment public sign-up is closed to everyone, always, with one answer. `npm run provision` creates the company for the configured owner and refuses if any company exists (one lock, one transaction). Why not let the owner's address sign up on the web: sign-up cannot yet prove that a person controls an address, so anyone who knew the owner's address could take the owner's seat first. Whoever can run the command already holds the database. This rules out a second company on a private deployment by any public route.
- **No charge.** Migration 0009 adds `subscriptions.no_charge`. The private company's subscription is `active`, has no trial date, and the database refuses any other state while the flag is set, so later billing code cannot block the company by mistake. No application role can update a subscription. The plan is recorded as `enterprise` so that no plan limit ever applies. The sign-in and sign-up pages ask the API whether sign-up is open and show no trial, plan or price where it is closed.
- **The host name is a setting, not code.** `AXYON_PUBLIC_URL` is the only place it appears. Session cookies are tied to whichever host serves them, and share and invitation links are built from the address in the browser. Moving to another address is a DNS change and this setting. One thing to settle before passkeys are built: a passkey is tied to the host name it was made on.
- **Open**: on a private deployment sign-up cannot be used to start again, so an owner who forgets the password has no way back in without a database administrator until a password change flow is built (already listed above); a lost phone is covered by recovery codes. Addresses are not verified by a message, so an invitation is the only proof of who joins. The domain rule lives in the API's settings, not in the database. On the open platform sign-up still says when an address is already taken.
