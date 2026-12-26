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
- **Still to do**: re-encode uploaded images on the server before any server-side PDF rendering ships; per-session rate limits on uploads and reports (done 10 Dec 2026, Gate 1 A3: per person, per company); an audited owner-transfer flow.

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
  - Bills, "Pay Calendar": the next 35 days with each bill on its due date, the running total to pay, and the KRA withholding date on the 20th; drag across days to add them up. (Corrected 8 Dec 2026: withholding tax is due five working days after each payment. See "Review of version 5 (34d7183): fixes".)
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

## 2026-12-04 · Review follow-ups: settings that fail closed, private mode in the database, the delivery path

From the independent reviews of pull requests 5 and 6 (Fable, 2 Dec 2026). Neither left a Critical or High finding. This entry closes the Medium findings and one Low before Gate 1 goes live, and lists everything still open under "Still to do". Reviewed again before merge, as `docs/DELIVERY.md` requires.

- **The kind of deployment is stated, never inferred** (pull request 6, M-1). A new setting, `AXYON_DEPLOYMENT`, is `private` or `open`. `private` needs both `AXYON_OWNER_EMAIL` and `AXYON_ALLOWED_EMAIL_DOMAINS`. `open` must not have an owner, and may have the domains. The server (`npm start`) does not start without it. A setting that is present but blank is an error, not "unset". So is one private setting without the other, an owner on a deployment marked `open`, either setting with `AXYON_DEPLOYMENT` missing, and a kind that is neither word (the message does not repeat what was written). Before, a blank or mistyped `AXYON_OWNER_EMAIL` started RADD's host as the open platform, and a missing domain list started it as private to any email domain. This replaces "with neither set, nothing changes" in the entry of 2 Dec: development and the tests still run as the open platform when none of the three is present, but a server never does. It rules out a private deployment that accepts any email domain.
- **The database records that it is private** (pull request 6, M-2). Migration 0010 adds `private_deployment`, which holds one row at most. `npm run provision` writes the row in the transaction that creates the company. While it exists the database refuses every further company, for every role, the administrator included (a trigger on `companies`, SQLSTATE `P0010`), and the row cannot be changed, removed or emptied by anyone. Among the application roles only the provisioner can read it or add it. The row is accepted only for a database that holds exactly one company. A company insert and the record exclude each other through one advisory lock (the number the set-up already used), and a company can be created only in a READ COMMITTED transaction, so the check always sees a record committed a moment before. Sign-up reads the record before anything that was sent and gives the one "sign-up is closed" answer, and if the record appears after that look, the database refuses the company in the same transaction and the answer is the same. Making a private deployment open again is a deliberate act by a database administrator. No setting and no application role can do it. A database that already held one never-charged company and nothing else is recorded as private when the migration is applied.
- **The settings must agree with the database before the API serves anyone.** Before it listens, the server reads the record. It stops when the database is private and the settings are not, when the settings name an owner other than the company's, when the settings say private and the database holds a company the set-up did not create, when migration 0010 is missing, and when the database cannot be read. The messages name no address and no connection detail. This rules out starting the API before its database is reachable, and it rules out turning an open platform's database into a private deployment.
- **The set-up command reads a password only from a terminal** (pull request 6, L-3). `npm run provision` refuses piped or redirected input before it reads, opens or looks up anything, so `echo … | npm run provision` cannot leave the owner's password in a shell history.
- **A link's life is set by the clock that judges it.** An invitation (7 days) and a client link (180 days) had their expiry stamped by the application clock and judged by the database clock. The database now stamps both. This was found because three invitation tests on `main` began to fail on 3 Dec 2026: they hold the application clock at 26 Nov, so the 7 days ran out in real time. Nothing changes for people, since the two clocks agree in production.
- **How a change reaches `main`** (pull request 5, M-1 to M-5 and L-1 to L-4, in `docs/DELIVERY.md`). Approved scope comes before any branch. Only Dan, Theo or Ava merges. A review counts for the commit it read, and a commit added afterwards is reviewed before merge. Critical and High findings block the merge; every other finding is fixed before release or accepted by Ian, and is listed here until then. A change with a risk for Ian to weigh waits for his answer. Merging Dependabot's pull requests is marked as a proposal: until Ian answers, they are reviewed and reported, not merged. The document says who wrote it, that the phase security review is separate from the merge review, and that CI also runs the secret scan. A new section 9 says what to do when a change reaches `main` without a pull request.
- **Ian's standing rules are in the repository, as a copy** (pull request 5, M-1). `docs/STANDING_RULES.md` is a byte-for-byte copy of Ian's `CLAUDE.md` under a header that says it is a copy, that the Mac file stays the master, when it was taken and how to check it. It is not named `CLAUDE.md` at the top of the repository: that name would collide with the master when `main` is copied to the Mac folder, and whether build sessions load it as their own instructions is for Ian to say.
- **Known commit without a pull request**: `34d7183` (Version 5, 2 Dec 2026) reached `main` directly, before the delivery path existed, as did every commit before it. Two Fable security reviews of its sign-in part (recovery codes) are recorded above. No review of the rest of that commit is recorded in this repository.
- **Still to do**, from the review of pull request 6:
  - L-1, open. Addresses are not verified by a message, so on a private deployment whoever holds an invitation link becomes that address. Fix: verify the address by a message once invitations go out by email. Until then Ian accepts it or not.
  - L-2, closed on 25 Dec 2026 ("Go-live lows"). Plus-addressing is accepted (`ian+1@radd.co.ke` is a second account), so a member allowed to invite could make a second identity. Fix: refuse `+` in the local part where domains are limited. Until then Ian accepts it or not.
  - L-4, open. An owner who forgets the password has no way back in on a private deployment without a database administrator. Fix: the password change flow, before RADD depends on the deployment. Until then the owner's password is kept in RADD's password manager.
  - The allowed email domains still live only in the settings. The database records that a deployment is private, not which domains it accepts, so an API restarted with a wider list would accept it. Fix: record the domains with `private_deployment` and compare them at start-up.
  - At go-live, on the real host: the start-up log reads "Private deployment for ian@radd.co.ke: public sign-up closed, accounts limited to radd.co.ke.", and `GET /v1/auth/options` answers `{"signUp":"closed"}`.
  - Not yet proved on the real host or by a person at a real terminal: this work was tested on the embedded database, on a scratch PostgreSQL 16 with several connections at once, and through a pseudo-terminal.
- **Still to do**, from the review of pull request 5:
  - M-3, open, for Ian: may the build agents merge Dependabot's pull requests under the merge rule, or does he approve those?
  - L-4, for Ian to confirm: a change with a risk for him to weigh waits for his answer before merge. The document states this; he can reverse it.
  - For Ian: an after-the-fact review of Version 5 (`34d7183`) before Gate 1 goes live, or not.
  - For Ian: the Mac copy of `main` (`docs/DELIVERY.md`, section 8) is still a proposal.
  - For Ian: whether the standing rules should also sit at the top of the repository as `CLAUDE.md`, so that build sessions load them without being told to.
- **Still to do**, found while doing this work:
  - **The owner cannot remove a period lock altogether.** Reopening with no date makes the API run `delete from period_locks`, and migration 0001 gives the app role select, insert and update on that table, never delete. The database refuses, nothing changes, nothing is written to the audit log, and the owner is told "Your role does not allow this", which is the wrong reason. Moving the lock back to an earlier date works. A test records this. Not changed here, because whether a lock may ever be removed is a decision about who can reopen books. Proposed fix: keep the database as it is (a lock is moved back, never deleted), and have the API refuse a missing date with a plain message that asks for the date to reopen back to. The other way is to grant delete, guarded as below.
  - **Reopening books is owner-only in the API alone.** The app role may update `period_locks`, and no database trigger checks who is asking, unlike brand and payment details. The standing rules ask for role checks in the API and again in the database. Proposed fix: a trigger on `period_locks` that lets only the company owner move a lock back (and delete it, if that is ever allowed), in the style of `guard_brand_manager`.
  - The bill list and a supplier's total for the year read today's date from the database clock, while the rest of the API uses its own clock. No test fails on it. Fix when either is next touched.
  - The test counts in the README's package table are out of date.

## 2026-12-02 · Changing your password

Settings › Sign-in and security now has a Password card (`POST /v1/me/password`). There is no email system yet, so there is no "forgot password" by email. This closes the gap left open by Fable v5b N5: someone who knows the password and keeps pausing the owner's second step can now be shut out with a new password.
- **Who**: only a fully signed-in session, and only for its own person (the body names no one). It needs the current password plus either a current authenticator code (replay-protected, and a wrong one counts towards the pause like any wrong code) or the session having passed its second step in the last 10 minutes. Someone who has just signed in needs no second code; a stolen long-lived session alone can't change it. The API says which applies (`GET /v1/me/password`: `codeNeeded`, `codeFreeForSeconds`, `setAt`), worked out from the session's own record, never the browser's clock.
- **Wrong current passwords** are limited per person, with one budget shared with "move to a new phone" (5 in 15 minutes, counted before the slow check, each refusal audited); the session that runs into the limit is ended, others just wait. They never lock the account. The password is checked before the code, so only someone with the password can push the pause.
- **The new password** must meet the sign-up rules (12 to 256 characters, at least 5 different characters, not containing the first part of the email address), differ from the current one, and is hashed with the same scrypt settings. These are checked first, uncounted, with messages that say what to change; the web app shows the same rules as people type (`lib/passwordRules.ts`, kept in step by a test).
- **On success, in one transaction**: the new hash (and `password_set_at`), every other session ended (half-signed-in ones too), this session replaced (new cookie), and `password.changed { signedOutOthers, via }` in `user_audit_log`. The pause is left alone; a right code clears the count of wrong ones, as every passed second step does. Without a code the new session keeps the time of its original second step, so changes can't stretch the 10 minutes; a session that has just signed in can change the password even while sign-in is paused, since no code is checked. A change also drops a new phone staged by any session (all of them end or are replaced). Of two changes at the same moment, only one goes through; the other finds its session belongs to the old password (or the password it checked is no longer right) and changes nothing.
- **Timing**: the new hash is made whether or not the current password is right, so both answers take about as long.
- **A session belongs to the password it signed in with** (migration 0011). `user_credentials.password_version` goes up with every change; every session records the version it was signed in with (the code always says which; the column keeps a default of 1 so a build from before 0011, still running during a deploy or after a rollback, can go on signing people in). A session from an older version is refused everywhere: by the session look-up, and again on the locked credentials row at the second step and at every step-up (`lockSecondStep`), before any code is checked or counted. Ending sessions is still done too; the version is what makes it airtight.
- **Fable security review v6 (2 Dec) and fixes**:
  - Medium M1: a sign-in whose password check finished before a change but whose session was written after it survived the change, as a half-signed-in session that could still pause the account; and a sign-in re-hashing an old-settings hash could write the old password back over the new one. Fixed: sign-in's last transaction compares the stored hash, on the locked row, with the one it checked; if it moved, the answer is the wrong-password one, the attempt stays counted and nothing is written. The re-hash is written only over the hash it replaces. Plus the password version above.
  - Low L3: requests with the right password ran slow hashes uncounted (30 password changes during a pause, two hashes each, all answered 429). Now: a password change with a code, and every move to a new phone, are answered "paused" before any hashing (these are signed-in sessions, which can already see a pause); at sign-in a right password during a pause keeps its attempt counted (sign-in still tells only the right password about a pause); and the process has at most 32 password checks in flight (sign-in, re-checks, changes, sign-up, joining), refusing more with 503 `BUSY` before anything is counted or remembered. Per person they were already capped, since attempts still being checked count.
  - Low L4: the limiter's memory grew without bound within a window (300,000 long emails from a shared address: 173 MB). Emails are now kept as a 22-character hash, and the counts have a ceiling: past 100,000, new ones from shared addresses are refused; past 200,000, from anyone. Refused means "try again later", never uncounted. With the cap on checks in flight in front, new counts can't be made faster than passwords can be checked, so the ceiling is a backstop. Long emails that share their first 320 characters, which used to share a count, are now told apart.
  - Not taken here: L8 (public-link and webhook limits keyed on the raw address) is outside sign-in and goes with M3's IPv6 work.
- **Still to do**: email notice of a change (and a one-time notice at the next sign-in until then); asking for a new password after a second pause in a day; passkeys; checking new passwords against known breached ones; sharing the password limits and the cap on checks in flight between API processes; the slow recovery path for someone whose password an attacker has changed (Fable v6, Info). The email-name rule refuses any password containing a very short local part (for example "jo@…"); it is the sign-up rule, kept as is.

## 2026-12-02 · Deployment package

Gate 1 item A5: everything needed to run Axyon at https://axyon.radd.co.ke on any Linux server with Docker, before a hosting provider is chosen. The runbook is `docs/DEPLOY.md`.
- **One server, five containers** (`deploy/docker-compose.yml`): Caddy at the edge, the Next.js web server, the API, PostgreSQL 17, and a one-shot migrate job. No container publishes a port: Caddy runs on the host's network and binds 80 and 443 itself (so the host firewall applies). The API and the database sit on internal Docker networks; the API has a separate way out, with no ports, to reach Paystack and Safaricom. Host-agnostic on purpose; a managed Postgres can replace the bundled one (documented).
- **Exactly one API container.** Sign-in and request limits are kept in memory in each API process; until they are shared, a second replica would double them.
- **The client's address.** Caddy throws away every `X-Forwarded-*`, `Forwarded` and similar header a client sends and sets `X-Forwarded-For` to the address that connected; Next.js passes it on unchanged (checked in its proxy code: it only adds the header when missing); the web server has a fixed address on the internal network and `AXYON_TRUST_PROXY` names exactly that address, so the API believes the header from nobody else. This meets the deployment requirement from the 27 Nov and 2 Dec reviews. Caddy is on the host's network (Fable v6 M3) because behind a published port Docker replaces IPv6 visitors' addresses with the bridge's, so every IPv6 visitor would have shared one address; it reaches the web server at a fixed address on the `edge` bridge, and its admin endpoint is off (on the host's network every local process could have reconfigured it).
- **Migrations** (`npm run migrate`, `packages/api/src/migrate.ts`): run as the schema owner `axyon_owner` from `MIGRATION_DATABASE_URL`, which only the migrate job is given; a superuser or a `BYPASSRLS` role is refused, because the SECURITY DEFINER functions the migrations create run as their owner. Each migration runs in its own transaction with the row that records it (the file's own `BEGIN`/`COMMIT` are replaced by the runner's; any other transaction control is refused, and a `COMMIT` hidden mid-line is caught afterwards). An advisory lock makes concurrent deploys take turns. Applied migrations are recorded in `axyon_schema_migrations` with the SHA-256 of the file (the same as `sha256sum`); an applied file that has changed stops everything, as does a new file numbered before one already applied. A migration waits at most 30 s for a table lock so it never stalls the live API. `--check` changes nothing and exits 1 if anything is pending or wrong. Tests prove the runner, as an ordinary owner role, builds exactly the schema the tests build by applying the files directly. The development database (`dev-db.ts`) keeps its own simpler list; it is not used in production.
- **Migration 0010 changed before its first use by the runner** (7 Dec, on moving this package onto `main` with the private deployment of pull requests 6 and 10). As `axyon_owner` the runner could not apply it, on any database, empty ones included: its one-off look for a deployment set up before it turned row security off to count every company, which under `FORCE ROW LEVEL SECURITY` only a superuser or a `BYPASSRLS` role may do, and the runner refuses both (it must: the migrations' SECURITY DEFINER functions run as their owner). The nine deployment tests that failed after the move all came from this. The look now lifts FORCE from `companies` and `subscriptions` for its count and for the record that may follow, and puts it back before the block ends. All of it happens inside the migration's own transaction, which keeps both tables locked until it ends: no other session ever sees them without FORCE, and a failure rolls everything back, FORCE included. A role that doesn't own the tables still stops rather than guess. The schema 0010 makes is unchanged. No database had recorded 0010 through the runner (it never could), and development databases record names only, so no database holds the old checksum. New tests apply 0010 as an ordinary owner under forced row-level security, with and without a deployment to record, and check that FORCE is back afterwards. The password migration of this branch became 0011.
- **Database roles** (`deploy/postgres/bootstrap.sql`, run by an administrator once; the bundled Postgres runs it on first start): `axyon_owner` (login, owns the schema, ordinary); the four `NOLOGIN` roles, created here so the owner never needs `CREATEROLE`; `axyon_api` (login, `NOINHERIT`, a member of the four, `WITH INHERIT FALSE` from PostgreSQL 16). No password is written anywhere in the repository: they come from the server's `deploy/.env` or are set with psql's `\password`. `CONNECT` on the database is for these two logins only.
- **The API refuses to start** unless `NODE_ENV` is `development` or `test` (Fable v6 L1: a typo, "staging" or no `NODE_ENV` gets the checks; the image sets `production`), unless: `DATABASE_URL` and a random 32-byte `AXYON_SECRET_KEY` are present; `AXYON_PUBLIC_URL` is a bare https address; `AXYON_PAYMENTS_DEMO` is not set at all; the API was not given `MIGRATION_DATABASE_URL`; its login role is not a superuser, has none of `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`, is `NOINHERIT`, is a member of the four roles and can switch to no other (owner, administrator, `pg_*`), and owns nothing (database, schema, tables, functions); the four roles have no extra powers or memberships either; and the schema has every migration of the build, unchanged. Each refusal is one sentence with the fix; nothing secret is printed. A schema newer than the build is allowed (rollback), with a note. `GET /ready` (beside `/health`) answers 200 only if the database answers within 2 s, as the least-privileged role; neither is under `/v1`, so neither is reachable from outside.
- **Images** (`Dockerfile`): multi-stage, `node:22.23.4-bookworm-slim` pinned by tag and digest (as are `postgres:17.12-bookworm` and `caddy:2.11.9-alpine` in the compose file; all three confirmed with `docker buildx imagetools inspect`, and Dependabot's `docker` and `docker-compose` updates keep them current), `npm ci --ignore-scripts`, production dependencies only (the API image has none of the web app's), development entry points removed, npm/yarn/corepack removed from the run-time images, files owned by root and read-only to the `node` user, `HEALTHCHECK` on `/ready` and on the sign-in page. No secret is a build argument or in a layer; `.dockerignore` keeps `.env*`, `deploy/`, `.axyon-dev/`, `.git`, tests and `node_modules` out of the build. The web image uses Next.js's standalone output, switched on only by the image build (`AXYON_WEB_STANDALONE=1`), so `next dev`, `next build` and `next start` are unchanged elsewhere. Next.js fixes rewrites at build time, so the API's internal address (`AXYON_API_URL`) is a build argument, and the build fails if the `/v1` rewrite is missing.
- **Containers** run with read-only root file systems, all capabilities dropped (the edge keeps only binding to 80/443), `no-new-privileges`, an init process, and logs capped at 50 MB each.
- **Secrets** (Fable v6 M2): `deploy/gen-secrets.sh` makes `deploy/.env` (mode 600) and fills every empty secret from `/dev/urandom` through pipes, writing with the shell's own `printf`, so no secret is ever an argument to a command: none reaches sudo's log (which records full command lines), the process list or shell history. It never changes a value already there. The first runbook's `sudo sed … $(openssl rand …)` would have logged every value; it was never run anywhere. `deploy/rotate-db-password.sh` changes `axyon_api`'s or `axyon_owner`'s password the same way, in Postgres first (on psql's standard input) and then in `.env`. Tests run both scripts with every command wrapped to record its arguments and check no secret appears there.
- **Backups** (`deploy/backup.sh`, nightly systemd timer): `pg_dump` custom format streamed into `age`, encrypted to a public key, hashed on the way through a FIFO; the private key and a copy of `AXYON_SECRET_KEY` are kept offline (a restore is useless without that key). Each backup has a **signed manifest** (Fable v6 M4): its size and SHA-256, the SHA-256 of the dump inside, the migrations recorded and the number of tables with forced row-level security, signed with an Ed25519 key that lives on the server outside the backup folder (OpenSSL, on every server); its public half is kept offline. Retention (Fable v6 L5) keeps the newest backup of each of the last 14 days and of each of the last 8 ISO weeks, however many runs a day; manual runs (`--manual`, before updates) go to their own folder; old backups are removed only after the off-site hook succeeds. A failed night runs `deploy/alert.sh` (`OnFailure=`; a chat webhook and/or a command), and an optional dead man's switch is pinged after each good backup; webhook and ping addresses are never on a command line.
- **Restores** (`deploy/restore.sh`): refuse a backup whose manifest signature, size or SHA-256 don't check out, before decrypting anything (`--unverified` only by explicit choice). The decrypted-stream form (key kept on the operator's machine) needs the signed manifest or its dump SHA-256, and holds what arrives encrypted to a one-off key in memory until it matches. pg_restore and every check of the copy run as `axyon_restore`, an ordinary role (`BYPASSRLS` to read back, member of `axyon_owner`, no password, socket only; `deploy/postgres/restore-role.sql`), connected as itself rather than `SET ROLE` from a superuser (from there a dump could `RESET ROLE`), so a forged dump can't run programs or read server files; tests show it can rebuild a schema with forced row-level security and hand everything to `axyon_owner`, and can't escalate. Afterwards: everything owned by `axyon_owner`, migrations and forced-RLS tables as in the manifest, every journal entry balanced. Never over a database with tables. Restore drill before go-live and monthly, on another machine.
- **Start-up checks added in v6**: a trust setting that lets a client choose its own address (`true`, a hop count, a range reaching the public internet) is refused unless `AXYON_TRUST_PROXY_ACKNOWLEDGED=yes`, and then warned about at every start (L1); a database that isn't local or private needs `sslmode=verify-full` (also for the migrate job); the four roles may not log in; everything in the schema must belong to one ordinary role (not a superuser or `BYPASSRLS` owner, not several owners); the login role may hold no rights of its own and none of the roles may create objects in the schema (L2). A public address that can't be read is no longer repeated in the refusal (it could hold a password). In service, `/v1` requests arriving with a private or missing client address log a warning at once and then every 15 minutes: a broken edge is noticed, not lived with.
- **Start-up order, with the private deployment** (7 Dec). `server.ts` reads the deployment settings first (`tenancy.ts`, everywhere: `AXYON_DEPLOYMENT` is required), then runs the start-up checks above, then checks the settings against the database's own record (`deployment.ts`, everywhere). Its first log line says which rules are in force. One check was added to `startup.ts`, only where `tenancy.ts` lets something through on purpose: on a server, `AXYON_OWNER_EMAIL` or `AXYON_ALLOWED_EMAIL_DOMAINS` holding a stand-in (`<owner>@…`, `REPLACE_ME`) or a domain kept for examples and tests (`example.com`, `.net`, `.org`, `.example`, `.test`, `.invalid`, `.localhost`; README's own example is `you@example.com`) stops the API, and stops the set-up command, which would record that owner for good. Development and the tests still use such domains. The owner's address is never repeated in the message. Nothing `tenancy.ts` checks is checked twice. CI's image check now expects "AXYON_DEPLOYMENT is not set" from the bare image, then "DATABASE_URL is not set" once the three deployment settings are given.
- **Public-link and webhook limits** (L8) count an address as the sign-in limits do (an IPv6 /64 is one), and an address that can't tell clients apart gets no per-address bucket, so one visitor can't fill a shared one for everyone. Tests drive the deployed layout (requests from the web server's address carrying real IPv4 and IPv6 visitors): a stranger's wrong passwords hold back only the stranger; a /64 rotating through emails is capped at 50 as one address; a public-link visitor's 600 a minute are theirs alone.
- **Public sign-up is closed from the first start** (L7), and since 7 Dec the stack is a private deployment. The API's container gets `AXYON_DEPLOYMENT`, `AXYON_OWNER_EMAIL` and `AXYON_ALLOWED_EMAIL_DOMAINS` from `deploy/.env`, and Compose refuses every command until each has a value. `.env.example` sets `private` and leaves the owner and the domains empty, with `radd.co.ke` only as an example in its comments. `gen-secrets.sh` never fills them, and lists those still empty. The web server gets none: its pages ask the API (`GET /v1/auth/options`). The owner no longer signs up through a gap opened in the edge (`AXYON_SIGNUP_ALLOW_FROM` is gone): he runs the set-up command himself, at a terminal on the server, in the API's container with a TTY (`docker compose … run --rm --no-deps api node packages/api/dist/provision.js`; the image has no npm). He types the password; it refuses piped input. Then he signs in and sets up two-step sign-in. No agent runs the command or holds his credentials. The edge still answers 404 to `/v1/signup*`, for everyone, always. It is harmless: nobody calls it on a private deployment. And it is one more lock: before the company exists, an API started with the wrong settings still can't let a stranger create one first. The `/signup` page is no longer blocked: the web app shows "Sign-up is closed" with a way to sign in, where the edge gave a bare 404, a dead end for a signed-in person with no company, whom the app sends there. The runbook and the go-live checklist check the log line "Private deployment for … public sign-up closed …", `{"signUp":"closed"}` from `/v1/auth/options`, and a restart of the API after the set-up (it then checks its settings against the new record). Invitations are unaffected.
- **CI**: a new `images` job builds both images (never pushed); the API must refuse to start without its settings and the migrate command without its database; neither image may run as root or contain `.env`, key, `.npmrc` or deployment files; the web image must serve pages read-only; both are scanned with Trivy 0.77.0 (pinned and checksum-verified like gitleaks; fails on critical vulnerabilities that have a fix, lists high ones). All actions are pinned to the commit of their release (`actions/checkout` and `actions/setup-node` v4.4.0, confirmed with `git ls-remote`). The test job installs `age` for the backup scripts' tests (`deploy-scripts.test.ts`), which run age, OpenSSL and flock for real.
- **To confirm with the tax adviser**: VAT Act s.43 requires records to be kept in Kenya; until confirmed otherwise, the server and every backup copy stay with providers whose storage is in Kenya. Also how long backups must be kept (14 daily and 8 weekly cover about two months).
- **Not verified here** (no Docker daemon in the build environment): the image builds; the compose stack running end to end; Caddy's certificate, headers, host networking and the real IPv4/IPv6 addresses it sees (the runbook's step 11 `curl -4`/`curl -6` check is required at first deployment); the bootstrap and restore-role scripts under psql (their SQL was checked on PostgreSQL 17, except the database-level `CONNECT` grants, which the embedded test database can't run); pg_dump/pg_restore against a real Postgres (the scripts are tested with stand-ins for `docker` and `pg_dump`, and the restore role's permissions on PGlite); the systemd units beyond `systemd-analyze verify`; the set-up command in the API's container through `sudo docker compose run` at a real terminal (its refusal of piped input and its prompts were tested through a pseudo-terminal). The CI job and the first deployment are where these are proven.
- **Still to do**: a stack for the open platform (axyon.co.ke): this one requires an owner and its edge refuses `/v1/signup` (the application-level switch to close sign-up, listed here before, is `AXYON_DEPLOYMENT=private`); sharing rate limits between API processes; a scheduled sweep of payments still open after an hour; an egress allowlist for the API (only Paystack and Safaricom); image signing and a registry once CI publishes images; shipping container logs off the server before go-live (Fable v6 L9, a hosting decision); a tool to re-seal everything under a new `AXYON_SECRET_KEY`; Docker secrets files instead of environment variables for the two login passwords the postgres container keeps after first start.

## 2026-12-07 · Axyon's logo, and where it shows

- Ian's final logo set (Radd WIP/Axyon/axyon-logo-final, spec v1.0: Flow symbol + Flow capitals; ink #0B0C0E, axis blue #2D4BD8, #7D93FF on dark) is in `packages/web/public/brand/` (SVG masters, used as supplied, never retyped) and as the browser icons (`app/favicon.ico`, `app/icon.svg`, `app/apple-icon.png`).
- **Sign-in says Axyon**: the horizontal logo leads the sign-in panel (above the form on phones), with "Axyon by RADD" at the foot.
- **Inside, the company leads**: each company's own logo stays top left of the menu. Axyon signs quietly (Ian chose option A, 7 Dec): a small grey Axyon symbol under the account button, full colour with "Axyon · by RADD" on hover or keyboard focus, and an "Axyon by RADD" line at the bottom of the account menu. No page footer.
- Invitation expiry now uses the database clock, like every check of it (a test had started failing once its fixed date was more than 7 days old).

## 2026-12-08 · Review of pull request 11: fixes before merge

Fable's independent review of pull request 11 at `3034327` (password change, deployment package, logo) found no Critical or High issue: one Medium and three Low. All four are dealt with on the same branch, and the change is reviewed again before merge, as `docs/DELIVERY.md` requires.
- **M1, the session default** (`0011_password_version.sql`). The migration dropped the default on `sessions.password_version` after filling it. During a deploy, or after the code is rolled back with the schema kept, an older build inserts sessions without the column and every sign-in would fail. The default of 1 now stays; the code still always writes the version. 0011 has never been applied anywhere outside tests (it is not on `main`), so changing it before first use is safe. A test checks both columns keep the default.
- **L1, more than one `sslmode`** (`startup.ts`). `?sslmode=verify-full&sslmode=disable` passed the check, though the driver may obey the second. The check now needs exactly one `sslmode`, set to `verify-full`. Tests cover both orders and a repeat.
- **L3, where the signing key is** (`gen-secrets.sh`). It read `BACKUP_SIGNING_KEY` only from the environment, while `backup.sh` also reads `deploy/.env`: a path set only in the file got a key made in the default place, and backups then failed to find theirs. It now looks the same way as `backup.sh` (environment, then the last line in the env file, quotes removed, then the default) and refuses a relative path. Tested.
- **L2, the web server's port** (`docker-compose.yml`, `DEPLOY.md`). With Caddy on the host's network, the web server is at `172.30.20.10:3000` on a bridge, and anything that reaches it skips Caddy (it can choose its own forwarded address, and skips the edge's sign-up refusal; the API and the database still refuse sign-up). The bridge is now named `axyon-edge`; the runbook requires Docker Engine 28.0 or later (which drops routed traffic to unpublished container ports), forbids `gateway_mode_ipv4=nat-unprotected` (which undoes that) and two settings about published ports that nothing here needs, and adds a `DOCKER-USER` rule in `/etc/ufw/after.rules` that drops new connections to `172.30.20.0/24` that don't come from the bridge. Step 11 and the go-live checklist check it from another machine. Processes on the server itself can still reach the web server; the runbook says to run nothing else there.
- **Not verified here** (no Docker daemon or firewall in the build environment): the `DOCKER-USER` rule loading through ufw and surviving a Docker restart; the routed check from another machine. Both are in step 11 for the first deployment.
- **Still to do**: closing the local path to the web server (a shared secret header between Caddy and Next.js, or a Unix socket), if anything other than Axyon ever has to run on the server.

## 2026-12-08 · Review of version 5 (34d7183): fixes

Fable's after-the-fact review of `34d7183` (`docs/DELIVERY.md` section 9, approved by Ian on 7 Dec 2026, AP-010) found no Critical or High finding, six Medium (M6 already fixed in `3d5fbd6`) and seventeen Low. This entry closes the Medium findings and the Low findings Ian asked for, on branch `axyon/gate1-v5-review-fixes`. The change touches what the browser keeps for a session and adds a rate limit, so it gets the security review as well as the merge review before it reaches `main`.

- **M1. Totals never come from a cut list.** New `GET /invoices/summary` (needs `invoices:view`, as the list does; computed in SQL under row-level security over every invoice) gives what clients owe, how much is overdue and how many invoices there are. The Invoices headline now comes from it, and it equals Reports › Money owed by age (tested). The list request also loads every unpaid invoice (`status=open`, oldest due date first, up to 5,000 rather than 500), so Lifelines and the Unpaid and Overdue filters never lose the oldest overdue invoices; if there are ever more unpaid invoices than that, Lifelines says it shows the ones due longest ago, of how many. Past the newest 500, the Invoices page says how many older paid invoices aren't listed and its search also asks the server, and so does the command bar's. The Quotes page says when its figures count only the newest 500 quotes; the Clients page says when its list stops at 500 clients, and the "Last 12 months" column is renamed after the month it really starts from when the invoices list was cut.
- **M2. Withholding tax is due to KRA five working days after the payment, not by the 20th.** KRA's withholding-tax pages say so (the rule since the Finance Act 2023). The due date is worked out once, in the ledger (`withholdingTaxDueDate`, from a new rule-pack field `withholdingIncomeTaxDueWorkingDays: 5`): five working days after the payment date, skipping Saturdays and Sundays. `GET /bills/summary` now gives the withholding tax still to come by due date (`whtUpcoming`) instead of a total "due by the 20th"; the Pay Calendar puts a pin on each of those dates, the new-bill page and the "payment recorded" note say five working days (the note gives the date), and the code comments say the same. VAT stays the 20th, as do PAYE and instalment tax on Home. **To be confirmed by the accountant**, like the other draft tax rules (the rule pack's open question is updated). Limits: Axyon has no list of Kenyan public holidays, so they are not skipped, and the date shown can be a day or two early, never late; Axyon doesn't record paying KRA yet, so a due date that has passed is not shown, rather than shown as overdue when it may have been paid. (Changed after review: such a date now stays on the Bills page as "was due" for two weeks; see below.)
- **M3. One answer to "what do I owe suppliers".** "You owe" means what the suppliers will be paid: unpaid bills less the withholding tax kept back for KRA. Bills, Suppliers, a supplier's own page, The Hundred's readout and the command bar all use it. The API sends the gross beside it (`owedGross` on suppliers and on the bills summary), and where the two differ the page says so: "That is what they will be paid: KES 629,532 billed, less KES 6,000 withholding tax you pay to KRA." The Hundred's hollow dots stay a share of gross spend, worked out from the gross.
- **M4. The one-key shortcuts can be switched off.** Settings › You › Keyboard shortcuts (a new page, next to Sign-in and security, so the sign-in page being changed on another branch is untouched) has one checkbox, saved on this device, and lists the shortcuts the person's role offers. ⌘K / Ctrl K always works. The command bar's footer says where the setting is, and its screen-reader help says it too.
- **M5. Wide tables scroll sideways.** A table card clips (so its headers stick to the top of the window) only while its table fits; when the table is wider, the card is marked and scrolls sideways instead, and the headers scroll with it. The page's own column can no longer be pushed wider than the window by a table (before, at 1024px the VAT summary pushed the whole page sideways). Checked on screen at 1024 and 1280px: VAT summary scrolls in its card at 1024 and fits at 1280; aged receivables, bills, invoices, suppliers and clients fit at both.
- **L1 and L2. Nothing from the command bar outlives the session.** Recents keep only the kind and id of what was opened, never a name, number, amount or KRA PIN, and are shown only once the live list has loaded and still holds them, with the words from the server; older recents that carried words are rewritten without them. When a session ends (Sign out in any tab, or the API answering that the session is gone: idle, expired, ended from another device, or a second step owed), the recents are cleared and every tab drops the command bar's lists from memory, including a list still on its way. Sign out in one tab signs the other tabs out of the page too, and ends with a full page load. Drafts are still cleared only at Sign out, so a session that runs out doesn't lose what someone was typing.
- **L3. A limit on the report glimpse.** 20 a minute per person per company, with the existing limiter (the page asks once); the 21st gets 429. Another person is not held back (tested).
- **L4. A pick from the address must match something.** Each page accepts only the kinds of pick its visual makes, and once its data has loaded drops a pick from the address that matches nothing here, along with `?pick=`. A bill picked by a link and since paid opens with "All" bills, and an archived client with "Archived" clients, so the pick is not hidden behind a filter. Picks made on the page are left as they are.
- **L5.** Rhythm's total says how much of it went to archived clients and to invoices with no client record, which the Clients table doesn't list.
- **L6.** The VAT glimpse says "so far" while its month hasn't ended (`soFar` in the glimpse).
- **L7.** Lifelines calls its inner bar "Settled so far" (payments, credit notes and tax the client withheld), and the readout says so.
- **L8.** "Send reminder" only for someone who can send; others get "Open". The Hundred's "See bills" is "Show this supplier", which is what it does.
- **L9.** In the command bar, Company details and tax and Online payments are offered to people with `settings:edit`, Company look and Letterhead to the owner and brand manager. Anyone can still read those pages from Settings.
- **L10.** A key event with no key (browser autofill) no longer throws. "Some documents didn't load" is in the live status line too, so it is announced.
- **L11.** Each visual's keyboard list is one Tab stop; the arrows, Home and End move inside it.
- **L13.** A stored sort choice is used only if it names one of the table's own columns.
- **L16.** "Owing you" opens with whoever owes most at the top.
- **L17.** The sort comment now says what the code does; a hidden service row no longer flashes to full strength when it reappears after a sort. Design note: a drag across days in the Pay Calendar can't be done from the keyboard; the week buttons pick whole weeks, and that is accepted.
- **Also closed**: "The bill list and a supplier's total for the year read today's date from the database clock" (4 Dec, Still to do). Both now use the API's clock in Kenya, so "this year" is right in the first hours of 1 January.
- **Tests**: 26 new: 275 before and 301 after on the version reviewed (15 test files, now 17); 401 before and 427 after on `main` once pull request 11 had merged (19 files, now 21). The web app's own pure functions are now tested too (`packages/web/test`; the test set-up knows the web app's `@/` paths).
- **Still to do**:
  - L12 (closed 10 Dec 2026, see "Rate limits on uploads and reports (Gate 1, A3), and the open Low findings"): new recovery codes can still be lost by a one-key shortcut or the Back button. Left out while pull request 11 changed the sign-in area; it has merged, so these three go in a follow-up change.
  - L14 (closed 10 Dec 2026, same entry): the client address is stored at any length in `sessions` and `user_audit_log`. Same reason.
  - L15 (closed 10 Dec 2026, same entry): wrong codes are counted only between the owner's own sign-ins; answered by the "N wrong codes since you last signed in" notice already listed under the recovery codes entry. Same reason.
  - M2: the accountant to confirm five working days for withholding income tax (and withholding VAT); a list of Kenyan public holidays, so they move the date; recording the payment to KRA, so a date gone by can be shown as paid or late.
  - L3, the rest: one failing report still blanks every glimpse tile. Keeping the rest would need each figure in its own savepoint.
  - The command bar searches the server only for invoices; quotes are still read as the newest 500, and the page says so.
- **Independent review of this change** (Fable, `0e7e9bc`, 8 Dec: Critical 0, High 0, Medium 1, Low 5, Info 6). Fixed on the same branch:
  - N1 (Medium): withholding tax disappeared once its date passed, and a payment entered late (dated more than five working days back) was never shown. `/bills/summary` now also returns `whtPast`: dates passed in the last two weeks, and any payment entered in the last two weeks whatever its date. The Bills page says when each was due and asks for a check on iTax, since Axyon doesn't record paying KRA. The "payment recorded" note says "was due… pay it now" for a late entry. `bill_payments.created_at` is now written on the API's clock, like the dates it is compared with.
  - N2 (Low): the glimpse limit was keyed on the company id as typed, so the same id in capitals started a fresh count. Keyed on the id in lower case now; tested.
  - N3 (Low): if the unpaid invoices failed to load, the chart vanished silently and the filters fell back to the newest 500. Now said on the page.
  - N4 (Low): the wide-table watcher let go of nothing; it now stops watching tables that have left the page.
  - N5 (Low): sign-out showed success even when the server was never told. It now tries twice; if both fail it still clears this device, and the sign-in page says the session stays open until an hour passes without use.
  - For the accountant (M2): the code counts the payment day as day 0 (paid Monday, due the next Monday); confirm that, which public holidays move the date, and what applies to withholding VAT.
  - Process (Ian, 8 Dec): this fix commit is checked by a cheaper independent reviewer, not Fable; Fable is kept for sign-in, permissions, tenant isolation and payments, and low findings are batched rather than re-reviewed one by one.
  - Still to do: N6 (done 10 Dec 2026, Gate 1 A3 entry), tests of the behaviour around the pure functions (the storage signal arriving in another tab, old recents rewritten, `invoiceSummary` with a credit note, tax withheld by the client and a void); Info items: a "signed in as someone else" signal between tabs, drafts kept when a session runs out (Ian to decide), the old-paid note also counting void and credited invoices.

## 2026-12-08 · Deployment hardening after the second review of pull request 11

Fable reviewed `a3bb6ca` (the fixes above) independently: Critical 0, High 0, Medium 0, Low 3, Info 6. Pull request 11 was merged at that commit (`ba31fe1`), as `docs/DELIVERY.md` allows with no Critical or High; the three Lows are fixed here, before any release, and this change is reviewed before merge.
- **N1, the database host could be moved** (`startup.ts`, `databaseTlsProblem`). The check judged the host written before the path, but the driver lets `?host=` (and `?port=`) replace it, so `postgres://…@postgres/axyon?host=db.example.com` passed as private and connected to a public host without TLS. For the migrate job (which holds the owner's password), an address the check couldn't read also passed. Now: an address that sets `host`, `hostaddr` or `port` in its query string is refused (also percent-encoded); one that names no host, isn't `postgres://`/`postgresql://`, or can't be read is refused. Present since the check was written; tested with each form.
- **N2, the key's folder** (`gen-secrets.sh`). Making the signing key ran `chmod 700` on its folder even when the folder was already there; with the path now read from `deploy/.env`, `BACKUP_SIGNING_KEY=/etc/backup.key` would have made `/etc` root-only (an outage). Only a folder the script makes is made root-only now, and a key directly in `/`, `/etc`, `/root`, `/var` and similar system folders is refused. Tested: an existing folder keeps 755; refused paths make nothing.
- **N3, proof the firewall rule works** (`DEPLOY.md`). Listing `DOCKER-USER` proved nothing (ufw creates the chain either way, and with Docker's nftables firewall there is no jump to it). Step 3 now checks `firewall-backend` isn't set, and step 10 checks that `FORWARD` jumps to `DOCKER-USER` and that the rule is there exactly once after two `ufw reload`s. The routed test in step 11 zeroes the counters first and reads them after (corrected after the review of this change, below).
- **Info items**: the signing-key look-up now takes the last `BACKUP_SIGNING_KEY=` line even when it is empty, exactly as `backup.sh` does (I1); the runbook names `gateway_mode_ipv4=nat-unprotected` as the setting that reopens unpublished ports, and the other two as about published ports (I2); the `after.rules` block says that ufw empties `DOCKER-USER` at every reload, so any other rule there belongs in the same block (I3).
- **Not verified here**: as before, nothing on a real host (ufw, iptables, Docker 28); the empty-last-line case of I1 is not run by a test, because it would make a key in `/etc/axyon`.
- **Review of this change** (Fable, `d1561e9`: Critical 0, High 0, Medium 0, Low 1, Info 6), fixed on the same branch and reviewed again before merge:
  - L1: since Docker 28.0.2, Docker drops routed packets for a container's own address in the raw table, before `DOCKER-USER`, so step 11's reading of the Axyon rule's counter for `172.30.20.10` was always 0 and the checklist would have recorded a wrong reason. Step 11 now also tries `172.30.20.99` (in the subnet, no container), which only the Axyon rule drops, and reads Docker's raw-table counter for `.10`: both above 0 is the proof; both 0 means the provider's network didn't carry the packets.
  - I1: a host written percent-encoded (`db%2Eexample%2Ecom`, which the driver decodes) or as a bare number (`134744072`, `0x08080808`, which the C library reads as 8.8.8.8) was judged a private single-label name. Both forms are now refused.
  - I2: a wrong scheme in `DATABASE_URL` was reported twice; now once.
  - I3: with an unencoded `@` in the password, part of it could be read as the host and printed in a start-up message or log line. The host is no longer printed when the address has more than one `@`.
  - I4: the key's folder is resolved first (`realpath`), so `//etc`, `/etc/./` and `/tmp/../etc` are refused like `/etc`; `/var/tmp`, `/dev` and `/dev/shm` were added; an existing folder must belong to whoever runs the script and be writable by no one else; a link where the key goes is refused.
  - I5: the runbook names every way to switch Docker to its nftables firewall (the step 10 check catches all of them).
  - I6: the test that tries system folders runs only when not root, so a future mistake can't write into them; new tests for loose folders, links and odd spellings, the host forms above, and the API's own path.
  - Not verified here: step 11's new counters on a real host (reasoned from Docker's source by the reviewer).

## 2026-12-10 · Rate limits on uploads and reports (Gate 1, A3), and the open Low findings

Built on branch `axyon/gate1-hardening` under Ian's approval of 10 Dec 2026 (AP-011). Closes Gate 1 item A3, the three Lows left open by the review of version 5 (L12, L14, L15), the Lows of the review of pull request 10 (PR10-L2 to L5 and its two notes), L-A of the delta review of pull requests 18 and 19, and N6 of the review of pull request 19. No migration.

- **A3, per person, per company, a minute** (`app.ts`, the existing limiter, kept in memory in each API process like every other request limit). **Uploads**: 10 a minute, logo, letterhead and background picture together (the only routes that take an image). **Reports**: 60 a minute, every report together (trial balance and its account drill-down, profit and loss, money owed by age, balance sheet, cash flow, VAT, withholding). **The glimpse** keeps its own 20 a minute. The limit is chosen from the route the request matched, never from the address as typed, so a report added later under `/reports/` is limited too, and HEAD (which runs the GET handler) counts. Keyed on the person and on the company id in lower case, as the glimpse was (Fable review of pull request 19, N2), so another person in the company, or the same person in another company, is not held back, and capitals don't start a fresh count. Counted when the request arrives: before the body is read (a letterhead can be 12 MB) and before any database work; a refused upload or report counts too, someone not fully signed in is refused first and not counted. Removing an image, reading one, marking an account reviewed, the page summaries (`/invoices/summary`, `/bills/summary`) and Home are not limited here. Why these numbers: a person clicking through reports and their account drill-downs stays well under one a second for a minute; nobody uploads a logo ten times a minute; a refused request says "Wait a minute and try again". At most 10 uploads of up to 12 MB a minute per person per company, and 60 report runs.
- **L12, new recovery codes lost to a shortcut or the Back button** (`lib/leaveGuard.ts`, `RecoveryCodesPanel.tsx`, `CommandBar.tsx`). While codes on screen are unsaved, the command bar's one-key shortcuts are off, opening a page from the command bar (⌘K and Enter) asks first, and Back asks first: an extra history entry for the same address means Back lands on the same page, where it asks; staying keeps the codes, leaving goes on back without a second "leave site?" prompt. Once the box "I've saved these" is ticked the extra entry is taken away again, so a later Back goes where people expect. Reload, closing the tab and links were already asked about.
- **L14, the client address at any length** (`security/client-address.ts`, `recordedAddress`). Sessions, the person's audit log and a client's answer to a quote now store the address only if it is an IPv4 or IPv6 address, in its plain form (at most 45 characters, IPv4 written as IPv4, no IPv6 zone); anything else is stored as nothing. Tested through a trusted proxy with 5,000 characters in `X-Forwarded-For`.
- **L15, wrong codes between the owner's sign-ins**: the notice the review asked for. When someone signs in (authenticator or recovery code), the API counts, from the person's own audit log, the wrong codes entered after their last sign-in and before this one began, of any kind that counts towards the pause (sign-in codes, recovery codes, and codes at the extra checks for new recovery codes, a new phone or a new password; wrong passwords are not codes), and the pauses they caused. Only when there were any, the answer carries `sinceLastSignIn { wrongCodes, pauses }`, and the sign-in page says "Since you last signed in, 4 wrong codes were entered for your account. If that wasn't you, someone may know your password…", with "Change my password" (Settings › Sign-in and security, where no code is needed for 10 minutes) and "It was me, continue". After a recovery code it is a note on the screen that follows. The person's own slips during this sign-in are not counted. Nothing new is stored.
- **PR10-L1** was already fixed on `main` (`ba31fe1`, pull request 11): migration 0010 lifts FORCE from `companies` and `subscriptions` inside its own transaction for its one-off count and puts it back before the block ends, and tests apply it as an ordinary owner. Checked, not changed.
- **PR10-L2, the owner's password shown when the answers are pasted ahead** (`provision-run.ts`). What is typed is now shown only while a plain question is waiting for its answer, and hidden again the moment that answer's line ends; answers typed or pasted ahead of their question are never shown. Tested with all five answers pasted at the first question, and with both passwords typed before they are asked.
- **PR10-L3, no test loaded `server.ts`** (`test/server-startup.test.ts`). The entry point is now loaded as it runs, with its database driver standing in for an embedded database: it stops with no `AXYON_DEPLOYMENT` (before it creates a connection pool), with a blank one, with open settings on a private database, with another owner's address, and when the database can't be read (without printing why). Removing `requireKind` or the check against the database each makes a test fail (tried).
- **PR10-L4, settings checked against the database only at start-up**: (a) done. When a sign-up finds the database recorded as private while this API's settings say open (the database was made private after the API started), sign-up is refused as before and the server now logs why, names no address, and stops, so it must be started again with the right settings (`Deps.settingsMismatch`; `server.ts` closes and exits with 1; elsewhere it is only logged). (b) not done, see "For Ian" below.
- **PR10-L5** (`docs/DELIVERY.md`, section 1): the sentence that fixing a review finding on an approved scope needs no new approval is now marked as the build agents' reading, for Ian to confirm.
- **The review's two notes**: `tenancy.ts` no longer repeats what was written in `AXYON_ALLOWED_EMAIL_DOMAINS` (it says which entry, "the second entry") or the owner's domain in its refusals. `npm run dev:api` refuses to start when `NODE_ENV` is production or `DATABASE_URL` is set, before it opens or creates its database folder (tested).
- **L-A, withholding tax entered late, per payment** (`bills.ts`, `spendSummary`). Of the payments dated on one day, those entered late are now counted apart (`filter (where …)` sums), so an old payment no longer rides along with a late one of the same date once its own date has dropped off. Tested with two payments dated Sunday 8 November, one entered that day and one three weeks later.
- **N6, behaviour tests**: what clients owe with a part credit note, a full credit note, tax the client withheld and a void invoice (equal to Money owed by age and to the unpaid list); the end of a session arriving from another tab as a storage event (and every event that must be ignored); old recents rewritten without names (`stripOldRecents` moved to `lib/recents.ts` so it can be tested).
- **Tests**: see the pull request for the counts before and after.
- **Not verified here**: the web pages in a browser (no browser in the build environment): the Back guard with Next.js's own history handling (reasoned from its code and docs: it copies its state onto an entry added with `history.pushState` and restores the same page on Back), the notice screen, the shortcuts being off. The `P0010` path of the settings mismatch (a sign-up racing the set-up) is not driven by a test; the look before it is.
- **For Ian**:
  - PR10-L4 (b), recording the allowed email domains in the database and comparing them at start-up, is not built. The record of a private deployment can't be changed by anyone (that is its point), so recording the domains there would make widening the list later (adding a second domain) a database administrator's act rather than a change of setting. That changes who may do what, which `docs/DELIVERY.md` says needs its own approval. Recommended: record them, accept that widening needs an administrator, and build it as a small change with migration 0014. Until then an API restarted with `private`, the right owner and a wider domain list is accepted (as recorded on 4 Dec).
  - The numbers for A3 (10 uploads, 60 reports, 20 glimpses a minute per person per company) are a first choice; say if they should differ.
  - PR10-L5: does fixing a review finding on an approved scope need his go-ahead each time?
- **Still to do**: sharing all request limits between API processes (unchanged: one API process for now); for L15, wrong codes entered by another sign-in in the moments between the owner's password and code are counted at neither sign-in (they are still in the audit log); email notices remain as listed under the recovery codes entry; PR10-L4 (b) as above.

## 2026-12-10 · Money in: the payment sheet, the list of money received, receipts and reversing a payment

Gate 1, part A1, built on Option B of H-021 ("Money in"), the recommended layout; Ian had not yet chosen one, so the recommendation was taken (approval AP-011 to build the remaining parts). Part 1 only: the sheet, the page with its field and its Received list, receipts, and reversing a payment. Migration 0012.
- **One payment sheet, wherever a payment is recorded by hand** (`components/PaymentSheet.tsx`): on the invoice page, on Money in, and for an online payment held for review. It fills in what Axyon expects to arrive (after the client's withholding), offers the way this client paid last, and says what will happen before anything is saved, with the ledger's own rule (`matchPayment`, the totals form of `matchReceipt`, shared by the server and the browser). Refusals say that nothing was recorded and what to do next (open that payment; it also pays this invoice; record what is owed; use today's date; open the invoice). Field edges are drawn in the muted ink (about 5:1 against white). On a phone it rises from the bottom with Record in view.
- **The reference is required** (gap 6), 3 to 100 letters and digits (spaces and `. / - _ # :` allowed), kept in capitals.
- **A one-time key per submission** (`requestKey`, a UUID, required): the same submission sent again (a double press, a retry after a dropped connection) records nothing and answers 200 with the first payment, `replayed: true`; the same key with a different payment is refused (`REQUEST_KEY_USED`). Unique in the database per company.
- **One transfer paying two invoices** (gap 5, the part that the required reference would otherwise have made a dead end): a reference already in the books for another invoice is refused unless the person says it is the same transfer (`sameTransfer`); never twice on the same invoice. The unique index is now per way of paying, reference and invoice, among payments not reversed. The audit entry names the other receipts.
- **Wise is a way to pay** (channel `wise`), into a new account `1035 Wise` (Cash and cash equivalents), added to every company's chart by the migration and to the chart in the code. Cash and cheque are not ways to pay on `main` and were not added: a cheque is banked (Bank).
- **More than is owed is still refused when typed by hand** (gap 4 unchanged): `main` keeps an excess as the client's credit only for online payments. The refusal now says by how much and offers "Record what is owed".
- **Money in** (`/c/[companyId]/money-in`), the third tab under Sales, and in the command bar ("Money in", G then M; "Record a payment", N then P, which lands on the field). One sentence (what came in over the last 30 days, what is still to come, what is late), the field "What arrived?" (an amount, a client, an invoice number, or a client and an amount): Axyon lists the unpaid invoices it could be, each with its reason ("the same amount", "the invoice less 5% withholding tax", "… less 2% withholding VAT", both), most overdue first; with a client named, a part payment too. Matching runs in the browser over the unpaid list the person can already see (section 9). Under the field, Likely next: three unpaid invoices, most overdue first. Then Received: every payment, grouped by day while sorted by date, sortable by every column, reversed ones kept and marked and left out of the total. New route `GET /payments` (needs `payments:view`; at most 2,000, newest first, says when cut; the 30-day figure is over every payment). The unpaid invoice list now carries the amounts before VAT and the VAT, the expected amount, and (for people who may see payments) the way the client paid last.
- **Receipts** (`/money-in/[id]` and its print page): numbered RCT-2026-0001 by year (online payments too), in the company's design or letterhead through the same document component as invoices, A4 and print styles. Like an issued invoice, a receipt keeps the company's details and letterhead as they were when it was recorded; receipts from before this keep the invoice's. It shows what arrived, the tax the client kept, what was settled and what the invoice owed after it. A reversed receipt prints with a red "Reversed on … : reason" line. Route `GET /receipts/:id` (needs `payments:view`).
- **Reversing a payment** (gap 2): `POST /receipts/:id/reversal` with a reason (3 to 500 characters). It posts the mirror image of the payment's journal entry, on the payment's own date, recorded as its reversal (`reversal_of`; a database index allows one); marks the payment reversed with who, when and why; sets the invoice back to unpaid or part paid; adds "payment reversed" to the invoice's activity; writes `payment.reversed` to the audit log. Nothing is deleted. Refused: already reversed; confirmed online by Paystack or M-Pesa (that needs a refund, not built); a withholding certificate recorded against it; dated in a locked period ("The owner can reopen them first"). Every total that reads payments now leaves reversed ones out: invoices, the list and summary, the client page, Home, money owed by age, withholding certificates, the client's own link (migration 0012 replaces `public_document` with that one change), and cash flow, which counts a reversal under what it reverses. Cash-basis profit takes the income back in the period of the reversal (`ledger/reports.ts`).
- **Who may reverse: the existing `payments:edit` permission.** The permission model already has it; among the starting roles only the Owner holds it, which is H-021's recommendation (question 4). The Accountant can record payments but not reverse them. No new permission was added.
- **Role checks in the database for payments** (H-021, section 9, point 1): a payment written by a person needs `payments:create` and must be in their own name; a reversal needs `payments:edit`, in the person's own name, once. The app role may update only the four reversal columns of `receipts`, and still can't delete. Payments confirmed online are written with no person set and are not affected.
- **Online payments are off unless the deployment says on** (security review of 10 Dec 2026, H1 and I3). New setting `AXYON_ONLINE_PAYMENTS` (`on`, `off`, or unset for off; anything else stops the API, like the deployment settings). While off: the five public pay routes, both webhooks and the demo route are not registered, so they answer the same 404 as any unknown address before any payment code runs; the owner can't save provider keys (`ONLINE_PAYMENTS_OFF`); the settings page says payments are switched off; Paystack isn't offered as a way paid by hand, and a hand-recorded Paystack payment is refused (`CHANNEL_OFF`) unless Paystack is connected and on; the client's invoice link shows only "How to pay". The compose file passes it from `deploy/.env` (default `off`); `dev.ts` keeps the demo on unless it says off. The demo checkout page is served only by `next dev` (404 in a production build). The settings text no longer says test keys are safe to try: their payments are posted like real ones (H1's own fix, not posting in test mode, is still to do).
- **Online payments held for review can be closed** (review M1): recording the payment by hand with its M-Pesa code is no longer refused; it records the payment and closes the held one (`resolved`, linked to the receipt). `POST /payments/review/:id/dismiss` with a reason closes one with nothing to record (`dismissed`; needs `payments:create`; audited). The note on the Invoices page has "Record it" and "Nothing to record". Nothing automatic changes a resolved or dismissed attempt again.
- **Tests**: 431 before, 466 after (21 test files, now 24). New: `api/test/money-in.test.ts` (the sheet's refusals, double submission, one transfer for two invoices, other company, permissions, Wise, Paystack off, overpayment, the list, receipts, reversal and its refusals, every total after a reversal, the database's own checks, the switch and every refused address, review M1), `db/test/money-in.test.ts` (migration as the ordinary owner, column grants), ledger and web unit tests (matching: exact, less 5%, less 2%, both, several invoices, by client and number; what will happen; cash-basis reversal). Existing tests now send a reference and a one-time key, and expect `available` in the payment settings.
- **Checked on screen** (headless Chrome against `dev:api` and `dev:web`, 1320 and 390 pixels wide): Money in, the field and its suggestions, the sheet and its done state, the receipt and its print view (A4, reversed), the invoice page after a reversal, the settings page with payments off, the client's link. Not checked with a screen reader, in Safari, or on a real phone.
- **For Ian**:
  - The layout: Money in (Option B) was built as recommended; Ian had not chosen.
  - Who may reverse a payment: the Owner only (existing `payments:edit`). Saying yes to H-021 question 4 keeps it; if Accountants should reverse too, add `payments:edit` to their role.
  - Wise is offered as a way to pay now (H-021 question 8 is open), posting to the new account 1035; the accountant to confirm the account.
  - A reversal is dated on the payment's own date and refused when that date is locked (the brief said refuse; H-021 suggested dating it today instead).
  - `AXYON_ONLINE_PAYMENTS` refuses values other than `on` and `off` rather than reading them as off.
- **Not verified**: concurrent submissions on real PostgreSQL (the company lock and the unique index are argued, tested on PGlite only); migration 0012 on a real PostgreSQL 17 (tested on PGlite as an ordinary owner, and through the migration runner's tests); the printed receipt on paper; Safari and screen readers.
- **Still to do**:
  - After go-live, per H-021 section 8: the Arrivals picture, pasting an M-Pesa message, and To confirm (online payments that need checking move there from the Invoices page).
  - H-021 idea 9: proposing the invoices that one transfer adds up to (today the person records each with the same reference and says it is one transfer).
  - Gap 4: keeping an overpayment typed by hand as the client's credit, and a way to see, apply or refund client credit (review I5).
  - H1's own fix (never post in test or sandbox mode; record the mode on each attempt), M2 (a sweep for payments left pending), L1, L2, I2: before `AXYON_ONLINE_PAYMENTS` is ever set to on.
  - Refunds, so a payment confirmed online can be undone.
  - On a phone the Received table scrolls sideways, like the other tables; a one-column list for phones.
  - "Send the receipt" from the sheet's done state (H-021 idea 7: the client's own link already reads "Paid in full").

## 2026-12-10 · Bringing existing records in (Gate 1, A4)

Settings › Bring in data takes a company's existing records from a CSV file, in four steps: clients, unpaid invoices, opening balances, and the next invoice, quote and credit note numbers. Built as a general tool while Ian's answers to Faith's questions (H-024, section 3) are still open. No real data was brought in. Schema: migration 0013 (0012 is taken by Money in; Theo renumbers at merge if needed).

- **Each step is check, then confirm.** Upload a file or paste it, check it: every row comes back with what will happen (add, already there, or to fix) and a plain reason. Problems with the file as a whole (debits and credits that differ, a locked period, opening balances already in) stop it too. Nothing is written until the person confirms. Confirming sends the file again with the fingerprint (SHA-256) and the counts the preview showed; the server checks it all again under the company's posting lock and refuses if anything differs ("check it again"), so what is written is what was shown. Everything is written in the one transaction of the request: any failure leaves nothing behind (tested by making the database fail half-way).
- **Running the same file again adds nothing.** Rows already in Axyon are found and left alone: a client by CL number, or else by KRA PIN (or country and tax number abroad); an invoice by its number; opening balances can only be in once; a next number that is already the next number does nothing. A file where everything is already there can't be confirmed ("Nothing was added"). A row that clashes (a CL number or PIN that belongs to another client, an invoice number used by another invoice) is a problem to fix, never a silent skip.
- **Who.** The company owner and people who can change company settings (`settings:edit`, today the Owner role): the existing permission model, no new permission. Each step also needs the right to make what it writes, as if done by hand: `clients:create`, `invoices:create`, `journals:create` (opening balances, and reversing them), `invoices:edit` (next numbers). Checked in the service as well as the route.
- **Clients.** CL numbers are kept as given (CL-YY-NNNN; YY must be the year joined, and a `joined_year` column, if filled, must agree). Clients without one get the next number for the year they joined (this year if blank), after the highest number in Axyon or in the file for that year. Numbering is unchanged: a new client takes the highest number for its year plus one, so it always moves past imported numbers (tested: after CL-26-0040 comes CL-26-0041). KRA PIN as everywhere else in Axyon (A or P, nine digits, a letter); outside Kenya, a country code and tax number.
- **Unpaid invoices: the accounting (for the accountant to confirm).** Each invoice posts Dr 1100 Trade receivables (tagged with the client's CL number) and Cr 3400 Opening balance equity, on its issue date, as source `opening`. It is a normal invoice row (status issued, marked as brought in), so Money owed by age, client balances and the Invoices page count it, and it is paid through the normal flow: recorded by hand, or online from the client link (tested both, with withholding tax recognised). It is not counted as a sale: no revenue, no output VAT, left out of the VAT summary and of Home's "invoiced this month", because those sales were in the earlier books. Why this and not "through the opening balance": a lump sum in 1100 from the opening journal would have no invoice behind it to age, pay or tag with a client, and payments would credit receivables that were never debited per client. Booking each invoice keeps 1100 equal to the invoices behind it from day one.
  - KES only; VAT 16% of the amount before VAT (within KES 1) or none; anything else is refused with "ask your accountant". The one line held for an invoice is VAT `standard`, or `exempt` when there is no VAT: this matters only if a credit note is issued against it, which then reduces revenue and VAT in the credit note's month (the usual effect of a credit note).
  - An invoice can be older than Axyon's first tax rule pack (1 Jan 2026). Paying it or crediting it uses the first pack, as withholding due dates already do; invoices made in Axyon can't be dated that early, so nothing else changes.
  - Invoice numbers are kept (letters, digits and `- / . _`, up to 40). A number in Axyon's form, with or without a prefix (INV-2026-0042, RADD-INV-2026-007), moves Axyon's own numbering on past it for that year (`document_number_floors`).
- **Opening balances.** A date and one line per account (Axyon's four-digit codes; the preview shows Axyon's name beside each, and the file's own name if different). Debits must equal credits. Posted as one journal on that date, source `opening`, not an adjustment. Refused when that date is in a locked period, when opening balances are already in (reverse them first: a reversing journal on the same date, with a reason in the audit log; a reversed set stays reversed, enforced by the database), when the date is in the future, and when an unpaid invoice brought in is dated after it. **Trade receivables (1100) must equal the unpaid invoices brought in**, so the books and Money owed by age agree; the journal then leaves 1100 out (the invoices already put it there) and clears their side of 3400, so opening balance equity ends as the balances say. So unpaid invoices come in first; once opening balances are in, more invoices are refused until the balances are reversed. A note warns when Axyon already holds entries on or before the date. Income and cost accounts in the balances count towards that month's profit.
- **Next numbers.** One column, the number the next document takes (INV-2026-0042, QUO-…, CN-…). Never below a number Axyon has used, and never lower than one set before: numbers only move forward, checked in the API and by a database trigger (and the row can't be deleted). Skipped numbers are treated as used in the earlier records.
- **Files and parsing.** At most 2 MB and 5,000 rows (the body limit on these routes is 5 MB, for JSON escaping). A strict RFC 4180 reader: quoted commas, doubled quotes and line breaks inside quotes; a byte-order mark is dropped; CRLF, LF or CR. A stray quote or one left open refuses the whole file with its line number; a row with the wrong number of values is marked. Unknown, repeated or missing columns are refused. Dates only as 2026-11-15; amounts only as KES digits with at most two decimals (commas only between thousands), stored as cents. Text starting with = + - or @ is refused (a spreadsheet could run it as a formula); report downloads already escape such cells, so this is a second layer. Hidden characters are refused. Phone numbers are digits, spaces and + ( ) - only.
- **Security.** Every route runs in the company's RLS context (`inCompany`). Rate limits per person per company, counted before the body is read: 20 checks, 6 confirms, 3 reversals, 30 templates a minute. New tables `import_batches` and `document_number_floors`: RLS with FORCE, grants to `axyon_app` only, a batch is append-only except the one reversal, floors only go up. Each confirmed import is one batch row (kind, the file's SHA-256, counts, totals) and one audit entry with counts, totals and the fingerprint: never the file, names or PINs. Nothing in this path logs.
- **Templates**: one per step, the columns and one example row, with a byte-order mark for Excel.
- **Not verified**: no real data; the page was not checked on screen (shared build machine); tests run on the embedded database only. At the 5,000-row limit there: 5,000 clients in 1.5 s, 5,000 invoices checked in 0.5 s and confirmed in 8.4 s.
- **For Ian**:
  - Invoice numbers: Axyon prints INV-2026-0001; RADD's procedure (RADD-03-03, section 3.1) says RADD-INV-2026-001 and RADD-CN-2026-001. A company prefix in Axyon's own numbering is a separate change. Until then, imported RADD-INV numbers are kept and Axyon counts on from them in its own form.
  - Opening balances post control accounts (bank, VAT) without a second person when someone other than the owner with settings rights does it, unlike a manual journal. Keep, or make opening balances owner-only?
  - Numbers only move forward, even one set by mistake: there is no undo short of a database administrator. Confirm.
  - Faith's questions (H-024, section 3) are still open: whether there are clients, invoices and balances to bring in, and the opening date.
- **For the accountant**: the booking above (Dr 1100 / Cr 3400 per invoice on its issue date; 1100 in the balances replaced by the invoices); that payments on these invoices are not income on the cash basis view either; VAT on imported invoices as 16% or none, and credit notes against them; old invoices using the first rule pack; income and cost balances counting in that month's profit.
- **Still to do**: unpaid bills (Trade payables comes in as a plain balance with no bills behind it); the cash flow report shows opening bank balances as "other" money in for the month of the opening date; showing who brought each client in (the batch is kept on `clients.import_batch_id`, not shown yet); `TRUNCATE` guards on the new tables, as on the journal tables; the rate limits are in memory per API process, like the others.

## 2026-12-10 · Petty cash and staff expense claims

Built on branch `axyon/petty-cash-claims` under Ian's approval of 10 Dec 2026 (AP-011). Migration `0015_petty_cash_claims.sql`. This change adds two permission modules and so changes who may do what: it gets the security review as well as the merge review.

- **Petty cash is a tab under Spend**, beside Bills and Suppliers. A company has one or more **boxes**, each with a keeper (an active member who is a person, not an AI agent) and a float (what a top-up fills it to). Every box posts to the existing account **1030 Petty cash**; there is no sub-account per box. Each box keeps its own running record in Axyon (`petty_cash_movements`, append-only, refused `UPDATE` and `DELETE` for every role), and the boxes together equal 1030 in the ledger (tested). Sub-accounts were not used because the reports find cash by fixed account codes (`CASH_ACCOUNTS` in the ledger and API reports) and a four-digit chart has room for only nine of them between 1030 and 1100.
- **Vouchers** (money out): date, who was paid, what for, expense account, amount paid (VAT included), VAT, optional receipt photo. Posted as Dr expense (amount less VAT), Dr input VAT 1160, Cr 1030, through the ledger engine (`pettyCashVoucherEntry`, beside the bill postings). VAT only with an eTIMS invoice number and the seller's KRA PIN, as for bills; without both the voucher is refused while it carries VAT (the person enters VAT 0), never quietly changed. VAT can't be more than the standard-rate share of the amount. A voucher can't pay out more than the box holds. Numbered `PCV-YYYY-NNNN` by the voucher's year.
- **Approval**: vouchers **above** the company's limit (default KES 5,000, in `petty_cash_policy`) wait for someone else with `pettycash:approve`; nothing leaves the box or the books until then. The writer can never approve their own (API, ledger engine and a database check). The owner's own vouchers post at once, as the owner's journals do. A voucher can be turned down with a reason. **Only `pettycash:admin` (the owner) changes the limit**, so nobody raises it past their own vouchers; changes are audited with before and after.
- **Voiding**: vouchers are never deleted (no `DELETE` grant, and a trigger refuses it for every role). Voiding takes a reason and posts a reversal (linked with `reversal_of`) dated **the voucher's own date**, and puts the cash back in the box; that date must be in an open period. A voucher still waiting is withdrawn without posting.
- **Top-ups** from the bank or M-Pesa post Dr 1030, Cr 1010 or 1020 as a new source type `transfer`, which the cash flow report counts as a transfer.
- **Cash counts**: Axyon shows the books for that date beside the cash counted. A difference needs a reason and is booked, once someone else with `pettycash:approve` agrees, to a new account **6330 Cash over and short** (Dr when short, Cr when over). The owner's own count is booked at once. If the box's books for that date have moved since the count, approval is refused and the box is counted again.
- **Locked periods**: anything dated in locked books is refused before it is written (vouchers, approvals, voids, top-ups, counts and their approval, claim payments), and the ledger engine and the database trigger refuse it again.
- **Staff expense claims**: anyone in the company submits a claim with lines (date, what for, expense account, amount, optional receipt photo) and sees their own (`My claims` in the account menu). People with `claims:view` see everyone's; people with `claims:approve` approve, turn down (with a reason) and pay. Nobody approves their own claim except the owner. Paying needs `claims:approve` and posts the expenses and the payment **in one entry on the payment date** (Dr each expense, tagged with the person; Cr bank, M-Pesa or 1030), source type `expense_claim`. Paying from petty cash takes it out of the chosen box, which must hold enough. Claim numbers `CLM-YYYY-NNNN` come from a counter table, because a claimant can't see other people's claims to count them.
- **Row-level security for claims**: `expense_claims` has its own policies instead of company isolation alone: read your own, or all if `app_can('claims','view')` or `app_can('claims','approve')`; insert only as yourself and only as submitted; update only with `claims:approve`. Receipt photos (`expense_receipts`): read your own, voucher photos with `pettycash:view`, claim photos with claims view or approve; only the uploader attaches one, once. `app_can(module, action)` is a new SQL function with the same rule as the API's `Actor.can()` (the action or the module's admin, active membership, current company). Tests check the policies directly as `axyon_app`.
- **Receipt photos** follow the background picture: the browser redraws the photo as a JPEG (at most 1,600 px wide, under 2 MB), dropping location data and anything hidden; the API accepts only a JPEG by its own bytes that ends where a JPEG ends, 100 to 4,000 px each way, at most 2 MB; the body is refused before it is read unless fully signed in; 20 uploads a minute per session; at most 100 photos a day per person not yet on a voucher or claim. Served only as `image/jpeg` with `nosniff`, `inline`, `no-store`. The server still does not re-encode (as for the background); that stays on the list below.
- **Permissions** (`MODULES` gains `pettycash` and `claims`): Owner everything; Accountant view, create, edit and approve for both; Viewer view for both. So **Viewers see everyone's claims and every petty cash box**, as they see bills. Existing companies get the same grants and account 6330 from the migration, which lifts `FORCE` on `roles`, `role_permissions`, `accounts` and `companies` for that block only, as 0010 does, so the runner's ordinary owner role can do it.
- **Ledger**: new source types `petty_cash`, `transfer`, `expense_claim` (engine and database check). Cash-basis profit now counts a reversal that isn't of an invoice or bill in full when it touches cash, like the entry it reverses; before, it skipped every reversal, so a voided voucher (or a reversed manual cash journal) would have stayed in cash-basis profit.
- **For Ian**: (1) Viewers seeing everyone's claims: say if claims should be private to approvers, and `claims:view` comes off Viewer. (2) The owner's own vouchers, counts and claims need no second person, as with journals. (3) The approval limit is the owner's alone. (4) Anyone with `pettycash:create` writes vouchers in any box, not only its keeper. (5) A claim posts its expenses on the payment date, not the dates on the receipts. (6) A voided voucher is reversed on its own date, so a voucher in locked books can't be voided until they are reopened. (7) New account 6330 Cash over and short, for the accountant to confirm.
- **Not verified here**: the web pages were type-checked and built, not opened in a browser or checked on screen; the migration under the real runner as `axyon_owner` was not run here (the runner tests apply every migration as an ordinary owner).
- **Still to do**: server-side re-encoding of receipt photos (with the background picture); clearing photos never attached; petty cash and claims in the command bar and in reports (a petty cash book report, claims by person); export; a box's own page with its counts history; email to the claimant when a claim is decided or paid.

## 2026-12-10 · HR and Kenyan payroll

Built under AP-011 (Ian, 10 Dec 2026) on branch `axyon/hr-payroll`, migration `0016_hr_payroll.sql`. It adds a "People" item to the rail (employees, leave, payroll, and each person's own record) and a Kenyan payroll rule pack. **It changes who may do what** (two new modules, two new roles), so it needs Ian's word and the independent security review before merge (`docs/DELIVERY.md`, sections 1 and 4).

- **Who may do what (for Ian to confirm).** Two new modules, `hr` and `payroll`, in `permissions.ts`.
  - **Owner**: everything in both, as for every module.
  - **HR** (new system role): `hr` view, create, edit, approve; `payroll` view, create. HR prepares a pay run and cannot approve it.
  - **Accountant**: `payroll` view only, to read pay runs and check the journals. No `hr`: the Accountant reads pay runs and salaries, never people's records (ID, next of kin, bank details).
  - **Viewer**: nothing.
  - **Employee** (new system role, no permissions at all): the free seat for someone who only sees their own record, payslips and leave. Taken as the way to give the "free self-service seat" already decided; Ian to confirm.
  - Approving a pay run and recording that net pay or a statutory amount was paid need `payroll:approve` (Owner only). Downloading the return files needs `payroll:export` (Owner only): HR can't take a file of everyone's pay and ID numbers until the Owner gives HR that permission. Setting someone's pay needs `payroll:create`; approving leave needs `hr:approve`, and nobody decides their own leave except the owner.
  - Nobody sets their own pay, except the owner. Linking an account to an employee needs `payroll:view` as well as `hr:edit` (in the API and in a database trigger), because the linked account sees that employee's pay: otherwise someone who can edit records could link their own account to a colleague and read their salary.
  - Existing companies get the same roles and permissions from the migration; new companies at sign-up.
- **Privacy (Data Protection Act 2019).** Checked in the API and again in the database, row by row. New `app_can(module, action)` reads the signed-in person's role inside a policy. An employee record is read with `hr:view`, or by the employee it belongs to. Salaries are in their own table (`employee_pay`), read only with `payroll:view` or by their own employee, so reading a record never reads a salary. Pay runs, lines and payments need `payroll:view`; a payslip is also read by its own employee once the run is approved (`released`). Leave is read with `hr:view` or by its own employee; an employee can only withdraw their own waiting request. All seven tables have row-level security with FORCE and grants to `axyon_app` only. Nobody is ever deleted (no delete right on `employees`). The audit log holds the employee number and the kind of change, never a name, ID, bank detail or amount; nothing goes to the activity feed. Payslips carry only the last four characters of the bank account or M-Pesa number. Each download of a return file is written to the audit log and limited to 10 a minute per person.
- **Rule pack `KE-PAYROLL-2026.02`** (`packages/ledger/src/rules/kenya-payroll.ts`), effective 1 Feb 2026 to 31 Jan 2027, **draft-unreviewed** until an ICPAK-registered accountant reviews it (the existing decision for tax rules). Every page that shows a figure from it says so, and so does each payslip. Figures and where they were read on 10 Dec 2026:
  - PAYE monthly bands: 10% on the first 24,000; 25% on the next 8,333; 30% on the next 467,667; 32.5% on the next 300,000; 35% above 800,000. Personal relief 2,400 a month. Insurance relief 15% of premiums, at most 5,000 a month. Pension contributions deducted up to 30,000 a month. Source: KRA, PAYE Brochure 2026 (`kra.go.ke/images/publications/PAYE-Brochure-2026.pdf`). The Finance Act 2026 left the bands unchanged (PwC Kenya tax alert on the Act).
  - SHIF: 2.75% of gross pay, at least 300, no upper limit, due by the 9th (EY alert, 25 Sep 2024). Deducted before PAYE since 27 Dec 2024 (KRA public notice on the Tax Laws (Amendment) Act 2024).
  - Affordable Housing Levy: 1.5% of gross pay from the employee and 1.5% from the employer; the employee's part deducted before PAYE since 27 Dec 2024 (same KRA notice; KRA PAYE Brochure 2026).
  - NSSF year 4, from 1 Feb 2026: 6% each; lower earnings limit 9,000 (Tier I at most 540 each); upper earnings limit 108,000 (Tier II at most 5,940 each); 6,480 each at most. Source: PwC Kenya tax alert "Year 4 NSSF rates 2026".
  - NITA levy: 50 per employee per month, paid by the employer through iTax with the PAYE return, due by the 9th (KRA external notice, 30 Apr 2024; PwC Kenya note on NITA for the amount).
  - Due dates: PAYE, SHIF, NSSF, the housing levy and NITA all on the 9th of the following month.
  - Order of the sum: gross pay, less NSSF (and other pension, to the limit), SHIF and the housing levy, gives taxable pay; tax by band, less the reliefs, gives PAYE, never below zero. All amounts are kept to the cent.
  - Cross-checks in the tests: five worked examples (gross 25,000, 30,000, 50,000, 100,000 and 120,000) match, to the cent, the table published by Business Radar Kenya ("PAYE tax bands and housing levy table, Kenya 2026", 20 Oct 2026, updated 15 Nov 2026); the example at 100,000 also matches, to the shilling, PaybillKE's "KRA tax rates 2026" guide (25 Oct 2026); the NSSF figures at 50,000 and at the upper limit match PwC's alert. A KRA-published worked example was looked for and not found, so no test cites one.
- **A month with no rule pack is refused**, never worked out with the nearest pack. The pack ends on 31 Jan 2027 because NSSF year 5 starts in February 2027; January 2026 and earlier (NSSF year 3) are not covered. Until a new pack is added, a pay run for February 2027 can't be created. Ian to confirm this is the behaviour wanted (the other choice is to carry on with old limits and a warning).
- **Leave**, from the Employment Act 2007 as amended in 2021: annual 21 working days a year, earned at 1.75 a month (s.28); sick 14 days, 7 on full pay then 7 on half pay, after two months' service (s.30); maternity three months, counted as 90 calendar days (s.29); paternity two weeks, 14 calendar days (s.29(8)); pre-adoptive one month, 30 calendar days (s.29A, added in 2021). Compassionate leave is not in the Act: it is offered as a company policy of 5 days and marked as such. Balances are per calendar year; a request can't pass the year's limit or overlap another; working days leave out Saturdays and Sundays.
- **Pay runs.** One for each month. Creating one works out everyone who was employed in the month and has pay set (others are listed as skipped). One-off items (overtime, bonus, deduction, advance taken back) are added while it is a draft. Approval posts the journal through the ledger on the last day of the month: Dr 6000 salaries, 6010 employer NSSF, 6015 employer housing levy, 6020 NITA; Cr 2120 PAYE, 2125 NSSF, 2130 SHIF, 2135 housing levy, 2140 NITA, 2145 HELB, 1120 advances taken back, 2010 other deductions, 2150 net salaries. Paying net salaries and each amount owed is recorded later, in parts if need be, never more than is left (Dr the liability, Cr bank or M-Pesa). A locked period refuses the run when it is created, when it is approved, and each payment. An approved run and its lines never change (database triggers as well as the API); a correction goes in the next run as a one-off item.
- **Separation of duties.** Whoever prepared a run does not approve it. The one exception: the company owner, when nobody else can approve payroll. Then the run records `self_approved`, and the run page, the approval dialog, the payslips and the audit log all say that one person did both. The database refuses an approval by anyone but the person signed in, and a self-approval by anyone but the owner.
- **Payslips**: a printable A4 page per employee per run, in the company's colour with its logo (the invoice print approach), with the PAYE working shown. Employees open their own from "My record".
- **Home**: the tax calendar's entry on the 9th now names NITA too and, for people who may see payroll, shows what approved runs still owe that day.
- **Tests**: 431 before; 512 after (36 for the rule pack and calculations, 43 for the API and the database policies, 2 for the web wording; two existing tests now expect five standard roles, not three). Full suite and build run through the lock on 15 Dec 2026. Every refusal is tested: permission, other company, bad input, locked period, approved run, own leave, own run.
- **Not verified**:
  - No accountant or lawyer has reviewed the rule pack, the leave summary or the journal. Draft-unreviewed.
  - The official upload templates for iTax P10, the SHA remittance and the NSSF return could not be read, so the three CSV files are marked **to verify** on the page and in the code: the PAYE file follows the field order of KRA's step-by-step guide for the simplified PAYE return; the SHIF and NSSF files use the usual fields in a sensible order.
  - SHIF and NSSF figures come from EY and PwC alerts, not from the SHA and NSSF sites themselves. The Employment Act's own text was not read (WageIndicator and search results for the sections).
  - Whether a law replacing the 2,400 personal relief with new bands is in force: the Treasury proposed it in October and November 2026; no source read on 10 Dec 2026, nor a search on 15 Dec 2026, shows it enacted. If it has passed, PAYE here is wrong from its start date.
  - Housing levy due date: KRA says the 9th; the Affordable Housing Act says nine working days after the month ends. The 9th is shown.
  - Nothing was checked on screen in a browser (no dev server is run by builders). The pages typecheck and build.
  - `app_can` runs once per statement in each policy; not measured on a large company.
- **Still to do**:
  - Accountant review of the pack; a pack for NSSF year 5 before February 2027 payroll, and one for 2025 if past months are ever needed.
  - Verify the three return formats against the official templates; P9 forms at year end.
  - Not handled by the calculation: non-cash benefits, people with a disability exemption, non-residents, mortgage interest and post-retirement medical fund deductions, casual workers paid by the day, pay for part of a month (a full month is worked out, and the run says so for anyone who started mid-month), sick leave on half pay.
  - The calculation supports other pension contributions and insurance relief, but an employee's record can't hold them yet, so pay runs don't use them.
  - Reversing an approved run (today: correct in the next run). Paying on "other deductions" (2010) is not tracked.
  - Leave: public holidays, carry-over from last year, a company's own leave types and entitlements, leave years that follow the start date.
  - ID numbers and bank details are protected by row-level security but not encrypted in the database column; salary history is not kept (only the current pay and each payslip).
  - People and payroll are not in the command bar. A person's right to a copy or erasure of their data (Data Protection Act) has no page yet.
  - Deductions wording: an employee's recurring "advance" comes off every month until HR removes it; there is no balance.

## 2026-12-10 · CRM: leads, deals and the pipeline

Built under AP-011 (Ian, 10 Dec 2026), branch `axyon/crm-pipeline`, migration `0017_crm.sql`. Nothing here reaches the books.
- **Leads**: person and/or company, email, phone, where they came from (referral, website, LinkedIn, event, other), who looks after them (an active member), status (new, contacted, qualified, disqualified with a reason), division and notes. A lead with the same email, or the same phone number (compared on its last nine digits, so 0712… and +254 712… match), as another lead, or as a client for people who may see clients, is refused once with 409 `POSSIBLE_DUPLICATE` and the matches; sending it again with `allowDuplicate` adds it. The form also checks as you type. Emails and phones are never written to the audit trail.
- **Deals**: title, the lead and/or the existing client, value in KES (cents, before VAT, zero allowed), expected close, owner, division, stage, notes. Probability belongs to the stage; a deal's weighted value is value × its stage's chance. Stages change only through Move: Lost needs a reason; Won and Lost record when; moving back to an open stage clears both.
- **Stages, per company**: New 10%, Qualified 25%, Proposal sent 50%, Negotiation 75%, Won 100%, Lost 0%, written the first time a company opens its pipeline (so no change to sign-up). The owner (crm admin) can rename, re-weight, add (always before Won), reorder and archive open stages; a stage holding deals can't be archived. Exactly one Won and one Lost, which can be renamed but keep 100% and 0% and can't be archived (database checks and unique indexes).
- **Convert**: only a qualified lead, through the ordinary `createClient` (CL number, KRA PIN for a Kenyan client, tax number otherwise, no duplicate PIN), filled from the lead. Needs crm edit and clients create. The lead keeps the client's id, and its deals gain the client. A converted lead stays qualified.
- **Won deal to quote**: the quote editor opens with `?deal=`, filled with the deal's client and one line (title, value, standard VAT, division); it posts to `POST /crm/deals/:id/quote`, which always uses the deal's client, whatever is sent, creates the quote through the ordinary `createQuote`, and links it, in one transaction. One quote per deal; a deal with a quote stays won. Needs crm edit and invoices create (so, by default, the owner only). A won deal for a lead that isn't a client yet says to convert it first.
- **Activities**: call, meeting, note or follow-up, on one lead or one deal, with an owner and an optional due date (a follow-up needs one); a call, meeting or note with no date is recorded as done. Home's Needs attention shows "N follow-ups for today" (red when any is past its date) to the person they belong to, if they have crm view.
- **Pipeline page** (rail item "Pipeline", ⌘K "Pipeline", "Leads", "New lead", "New deal"; G P and N L): Board or Table. The board has a column per stage with its count, total and weighted total; a card moves by dragging, by its back/on buttons, or from the keyboard (Space picks it up, arrows choose the stage, Space puts it down, Escape cancels; announced). The table sorts by any column, with a footer total and weighted total. One visual: open deals by expected close month, one bar per month; picking a month filters the board and the table, whose footer then equals the bar. Colour only for status (green won or qualified, red lost, late or disqualified, amber contacted or due today); no tiles, no pies.
- **Permissions** (changes who may do what, for Ian): new module `crm`. Owner everything; Accountant and Viewer view; a new system role **Sales**: crm view, create and edit, clients view and create (no invoices, money or books). Stage editing is crm admin (owner). Every route checks its permission in the API and runs as `axyon_app` in the company's row-level security context; the four tables have FORCE RLS, `select`/`insert` and column-limited `update` only (no `delete`). Owners of leads, deals and activities must be members of the company (composite foreign key to memberships, and an active-member check in the API). Every link (lead, client, stage, quote) is a composite foreign key with `company_id`, so no row can point into another company.
- **Existing companies**: 0017 adds the crm grants to each company's system Owner, Accountant and Viewer roles and creates its system Sales role. A company that already has its own role called "Sales" keeps it unchanged and gets no system Sales role. To read every company under FORCE RLS, the migration lifts FORCE on `companies` only while it lists them (as 0010 does) and writes each company's roles under that company's own policy.
- **Record scope**: all deals and leads are visible to anyone with crm view. "Own deals only" is not built.
- **Tests**: 23 new in `packages/api/test/crm.test.ts` (each behaviour and refusal: no permission, another company, the database's own isolation, bad input, stage changes, won and lost, stage editing, conversion and the KRA PIN rules, the won deal's quote, the duplicate warning, Home, the migration for existing companies). 431 before, 454 after.
- **Not verified here**: the pages on screen (no dev server was run); the board's drag and keyboard moves with a screen reader; the backfill of an existing company through the migration runner as `axyon_owner` (tested with PGlite's superuser and, for an empty database, by the runner tests).
- **Still to do**:
  - For Ian: whether Sales should also make quotes (invoices create), and whether Accountants should edit deals; whether deal values are before VAT (assumed); whether a record scope (own deals only) is wanted for Sales.
  - Reporting polish: win rate, time in stage, a pipeline report under Reports, exporting.
  - Linking a lead to an existing client instead of creating one; merging duplicate leads; deleting a lead or deal (only disqualify and lose today).
  - Sample data in `npm run dev:seed`.

## 2026-12-10 · Projects, tasks and time

Built under Ian's approval of 10 Dec 2026 (AP-011), on branch `axyon/projects-tasks`, migration `0018_projects_tasks.sql`.
- **Projects**: name, client (optional, one of the company's clients), division, owner (an active member), start and end dates, status (planned, active, on hold, done, cancelled), budget in KES (optional), billing type (fixed price, time and materials, not billable) and description. Codes are `PRJ-YY-NNNN` like clients' `CL-YY-NNNN`: YY is the year the project was set up, NNNN counts from 0001 each year, per company. Projects are never deleted; they are marked done or cancelled. A done or cancelled project takes no new tasks or time.
- **Tasks**: title, description, project (optional: a task without one is a personal to-do), who does it, due date, priority (low, normal, high, urgent), status (to do, in progress, waiting, done), a checklist of up to 50 steps, and comments. "My tasks" lists your late tasks, those due today, the rest, and what you finished this week. Home's "Needs attention" shows your own late and due-today tasks, for every role.
- **Time**: person, project, task (optional, in that project), day (at most a week ahead), hours (above 0, at most 24, two decimals), note and billable (defaults to no on a not-billable project). The Timesheet shows one person's week, Monday to Sunday, by project and task. Each project shows its hours (billable, not yet billed, invoiced) and the time at its hourly rates against its budget, as one plain bar that turns red only when over.
- **Billing time**: on a time-and-materials project with a client, someone with `invoices:create` (and `projects:view`) picks unbilled billable time and makes a draft: one line per task or per person, and a separate line for each rate. Rates are stored on the project: one for the project and any per person; a person's own rate comes first. The draft (`time_bills`) holds its entries (`time_entries.time_bill_id`). The invoice editor opens with the draft's client and lines (`/invoices/new?timeBill=…`), can change the lines, and issues it through `POST /time-bills/:id/invoice`, which calls the existing `createInvoice` (every invoice check applies; the client is always the project's, whatever the request says). The entries are then marked with the invoice for good. Deleting the draft releases them. A database trigger refuses moving an entry from one draft to another, any change to invoiced time, changes to time on a draft, and deleting either; the hold itself is an `update … where time_bill_id is null` checked row by row, so two people billing the same time at once can't both succeed.
- **Permissions** (changes who may do what, for Ian to confirm): a new `projects` module. Owner gets every action; Accountant gets view and create (so can add projects and tasks, but not edit projects, edit others' tasks or enter someone else's time); Viewer gets view. Existing companies' standard roles get the same grants in the migration; new companies at sign-up. **Self-service for everyone, whatever their role**: see and move along the tasks assigned to them (status and checklist only, unless they created the task or have `projects:edit`), comment on tasks they can see, add personal tasks for themselves, and enter, change and delete their own unbilled time. Someone without `projects:view` sees only their own tasks and time, and only the names and codes of projects where a task is theirs, to log time against. Entering someone else's time needs `projects:edit`. Billing time needs `invoices:create` and `projects:view`; deleting a draft and issuing it need `invoices:create`.
- **Enforced twice**: the API checks with `assertCan` and the self-service rules; row-level security (FORCE) checks again with a new `app_can(module, action)` function that reads the signed-in person's role in the current company. Policies: projects readable with `projects:view` or a task of yours in them; tasks with `projects:view`, or yours (assigned or created); comments follow their task; time entries yours or with `projects:view`; drafts only with `invoices:create`. Two triggers limit columns: a task's assignee without `projects:edit` can change only status and checklist; someone else's time can be changed only with `projects:edit`, and only billing columns with `invoices:create`. Grants are column by column; no deletes except time entries and drafts.
- **Web**: a "Projects" rail item (for `projects:view`) with Projects, My tasks and Timesheet tabs; a sortable projects list (status by urgency, open tasks, hours, budget used); each project's page with its tasks, time (pick time to bill), budget line and invoices from time; a task page with checklist and comments; "My tasks" and "Timesheet" (and "Projects", "New project") in the command bar. People without `projects:view` reach My tasks and Timesheet from Home and the command bar.
- **Not verified here**: the pages were type-checked and built but not looked at on screen (no dev server on this shared machine); the migration's grants for existing companies were not run against a copy of real data (tests create companies after migrating, so sign-up gives them the grants).
- **Still to do**:
  - Voiding or crediting an invoice made from time leaves its time marked as invoiced. Releasing time when an invoice is voided is a decision for Ian (a credit note may cover only part of it).
  - The project list and its totals stop at 1,000 projects, and a project page shows its newest 2,000 time entries; paging when a company gets near that.
  - Editing a time entry in place on the Timesheet (today: delete and add again); entering a week in a grid.
  - A role editor that can give `projects` actions to custom roles exists only through the database today, as for every module.

## 2026-12-10 · Recurring invoices and the month-end close

Built under AP-011 (10 Dec 2026), one branch, migration `0019_recurring_month_end.sql`.

- **Recurring invoices (Sales › Repeating).** A schedule holds a client, the invoice lines, payment terms, a PO number and note, how often (monthly, quarterly, yearly), the day of the month (1 to 31, the last day in a shorter month) or "the last day", a start date, and an end date or a number of times (or neither: until ended). It is made in the existing invoice editor, from scratch ("Repeat this invoice") or from an issued invoice (its new Repeat button). The day comes from the rule each month, so day 31 gives 31 Jan, 28 Feb, 31 Mar, and "last day" gives 29 Feb in a leap year.
- **Drafts, never invoices.** On each date Axyon makes a draft in a table of its own (`recurring_invoice_drafts`), not an invoice: nothing reaches the books, the invoice numbers, a client or eTIMS until a person opens it ("Check and issue"), changes what needs changing and issues it as an ordinary invoice through the same `createInvoice`. A draft can also be skipped. Home's Needs attention shows "N repeating invoices ready to check" to anyone who can create invoices.
- **Idempotent by the database.** One draft per schedule and date is a unique key (`company_id, schedule_id, run_date`), inserted with `on conflict do nothing`. Each schedule row is locked (`for update`) while its drafts are made, and each company is taken by one instance at a time (`pg_try_advisory_xact_lock`). Nothing is kept in memory between runs.
- **The scheduler** runs inside the API process (`server.ts`, and `dev.ts`): a catch-up pass at start, then every 15 minutes. It asks one question across companies, through a security-definer function that returns company ids only (`recurring_due_companies`, executable by `axyon_app` alone, the same pattern as the payment look-ups in 0006), and then makes each company's drafts in that company's own row-level-security context as `axyon_app`. Drafts made by the scheduler are audited with no actor (`recurring.draft_made`). A long outage is caught up, at most 60 dates per schedule per pass.
- **Pause, resume, end.** Paused: no drafts. Resumed: from the next date still to come; dates passed while paused are not made. Ended: for good; drafts already made stay, to issue or skip. Each is audited. Each schedule shows its history: every draft and the invoice it became.
- **Permissions.** Viewing needs `invoices:view`; making a schedule and issuing a draft need `invoices:create`; pausing, resuming, ending and skipping need `invoices:edit`.
- **Month-end close (Reports › Month-end close).** A checklist for a chosen month, as a plain list with status marks: unpaid invoices reviewed (with the live count), supplier bills entered (live count), bank and M-Pesa balances agreed (a manual tick with the statement balances typed in, beside the book balances, until reconciliation comes in Gate 2), petty cash counted and payroll posted (manual ticks: those modules are being built in parallel, so no dependency on their tables), no journals waiting for approval (live: done by itself when none is waiting; otherwise it can only be skipped with a reason), the VAT summary looked at and withholding certificates recorded (links; the second shows the live count still missing). Each tick or skip records who and when; a skip needs a reason; a tick can be undone while the month is open. Every change is audited.
- **Closing** locks the books through the month's last day with the existing period lock (`lockPeriod`), only when every step is ticked or skipped. It needs `reports:approve`, the existing permission for locking, and keeps that lock's own rules (only dates that have passed; the current month by the owner only; locks only move forward). After closing, posting into the month is refused (`PERIOD_LOCKED`).
- **Reopening** uses the existing reopen (`unlockPeriod`): the lock moves back to the end of the month before, with a reason, audited twice (`books.reopened` and `month_end.reopened`). It needs `reports:approve` and stays **owner-only**: the brief asked for "the same permission as closing", but the standing rules keep reopening books owner-only, so the stricter rule wins (for Ian below).
- **Tests**: 19 new (`packages/api/test/recurring-month-end.test.ts`): dates (31st, 28 and 29 February, quarterly, yearly); catch-up of missed dates; idempotency: a second run, two runs at once, a run from a stale view, and a duplicate straight at the database; issuing and skipping; from an invoice; end after N times and on an end date; leap day; pause, resume, end; bad input; no permission; another company (and nothing visible with no company set). Month end: live facts; a tick recorded with who and when; skip needs a reason; balances need figures; a waiting journal keeps its step open; close refused while a step is open and without permission; close locks the period and posting is refused; ticks refused once closed; reopening owner-only, with a reason, audited; no permission; another company.
- **Not verified here**: the scheduler on a real PostgreSQL with two API instances (the tests run on PGlite, one connection, so "at once" is serialised there; the stale-view and database-level tests cover what the lock would otherwise guard); the web pages in a browser (typecheck and build only).
- **For Ian**:
  - Reopening a closed month stays owner-only (standing rules), not "the same permission as closing" as the brief said. Confirm.
  - Ticks need `reports:edit` (the Accountant role has it); closing needs `reports:approve` (the owner by default). There was a permission for locking, so `journals:approve` was not needed.
  - Closing the current month is possible only on its last day and only by the owner (the existing lock's rules).
  - A draft is issued as checked in the editor: the person may change the client, date, lines or terms before issuing. The schedule itself is not edited from the draft; to change a schedule, end it and make a new one (editing a schedule is not built).
- **Still to do**: editing a schedule; emailing the issued invoice automatically (sending stays a person's action, as now); linking the petty cash, payroll and bank reconciliation steps to their modules once they merge; the command bar does not yet list the two new pages.

## 2026-12-15 · One security round over the eight new modules: fixes

One round of fixes on branch `axyon/release-fixes` (from `398352b`), after Fable's two independent reviews of the eight new modules: reviewer B (people, sign-in and who may do what: High 1, Medium 3, Low 11) and reviewer A (the money modules: Medium 1, Low 14). Migrations 0016 and 0018 are corrected in place: no migration after 0011 has been applied outside tests.

- **H1, migrations 0016 and 0018 gave existing companies no roles or grants.** The migration runner's owner is an ordinary role held to the policies by FORCE, so both backfills read no company and wrote nothing. Both now lift FORCE for exactly the tables they read and write (0016: `companies`, `roles`, `role_permissions`; 0018: `roles`, `role_permissions`) inside the migration's transaction and put it back before the block ends, as 0010 and 0015 do. 0018 now grants to system roles only (`r.is_system`) and has its own `begin`/`commit`. A company's own role called "HR" or "Employee" is kept and gets no system one.
  - New test `upgrade-backfill.test.ts`: main's migrations (0001 to 0011) applied by the real runner as an ordinary owner (no superuser, no BYPASSRLS); two companies made as main made them; every later migration applied by the runner as that owner. Each company ends with exactly `SYSTEM_ROLES`, role by role and grant by grant (a company's own "HR" role kept); accounts 1035 and 6330 are added; every table with row-level security is FORCED again and the owner again sees no rows. It failed on `398352b` (no hr, payroll or projects grants; no HR or Employee role).
  - The 0016 test in `hr-payroll.test.ts` no longer hides behind a column check that was always false: it runs 0016 as the ordinary owner over two existing companies.
  - **0015, 0017 and 0019 checked the same way, by the same test**: 0015 (petty cash and claims grants, account 6330) and 0017 (crm grants and the Sales role) already lifted FORCE and land correctly; 0019 has no backfill. 0012 (account 1035) lands too.
- **M1, "nobody sets their own pay" now holds in the database.**
  - Only the company owner links or unlinks an employee's sign-in (API, and the `employees` link trigger, which now also covers unlinking). The link is what "your own" means, so nobody else can step out of their own record, change it and step back in. HR no longer sees the link control or the list of accounts; the page says to ask the owner.
  - Database triggers, using the request's own user: `employee_pay` (insert or update: basic pay, allowances, deductions, relief) and `pay_run_items` (insert, update or delete: bonus, overtime, deductions, advances) refuse a change to an employee linked to the person signed in, unless that person is the company owner (`app_is_company_owner()`). `leave_requests` refuses approving or declining leave of an employee linked to the person signed in, unless the owner. The API refuses the same paths with a plain 403 (`addPayRunItem` and `removePayRunItem` now check whose line it is), and a person's own record no longer offers "Change pay".
  - Tests: as HR linked to their own record, unlinking and relinking are refused (API and SQL); a bonus on their own line is refused (API and SQL); taking off a deduction on their own line is refused (API and SQL); raising their own pay or dropping their deductions straight in SQL is refused; approving their own leave in SQL is refused. The owner can do each of them. HR still sets everyone else's pay.
- **M2, approval covers exactly what the owner reviewed.** A pay run now carries `version`, a SHA-256 of every line's figures and working, the one-off items, the period, pay date, rule pack and totals. The page sends it with Approve; inside the existing company lock, with the run row locked, the API works it out again and refuses with 409 `RUN_CHANGED` ("This pay run changed since you opened it. Check it again, then approve.") on any difference, and 400 `INVALID_VERSION` without one. The page then reloads the run. Tests: HR adds an item after the owner opened the run, and a recalculation after a pay change: both refuse the earlier version, with the run still a draft and no journal; the fresh version approves.
- **M3, starters and leavers.** The note that told people to take days off with a one-off deduction (after tax, owed on to 2010) is gone. Basic pay and every fixed allowance are now pro-rated before tax by **calendar days paid over days in the month**: from the later of the 1st and the start date to the earlier of the month's end and the last day of employment (the day they left, or a fixed-term contract's end), both counted, to the cent, half up (`daysPaidInMonth`, `proRate` in the rule pack file). PAYE, NSSF, SHIF, the housing levy and the employer's amounts follow the pay actually earned. The run notes say "Part of the month (started on …): basic pay and allowances are for 16 of 30 days, before tax"; the run's table and the payslip show the days paid. One-off items and recurring deductions are not pro-rated; personal relief and NITA stay whole for a part month.
  - Tests: unit tests for the day count (the 1st and the last day are whole months; one day; February 28 and 29; start and leave in one month; no day worked) and the rounding. In a run for November 2026: a starter on the 15th lands exactly on the NSSF lower limit (9,000) and another exactly on the top of the 10% band (taxable 24,000); a leaver on the 10th lands exactly on the NSSF upper limit (108,000) and another exactly on the top of the 25% band (taxable 32,333); a fixed-term contract ending on the 20th; every line equals `calculatePay` on the pay for the days worked; the journal's salaries equal what was earned and nothing goes to 2010; the payslip shows the days.
- **Lows fixed now (one-line changes)**:
  - People L1: the returns limit is counted inside the company context, after sign-in and membership, keyed on the person and the company: a caller who isn't signed in gets 401 and adds no limiter key.
  - People L4: only `payroll:approve` may update a payslip line (`released`), in the policy.
  - People L6: `GET /projects/options` lists colleagues only for people with a `projects` permission; anyone else gets only themselves.
- **Money review**:
  - M1: the month-end checklist no longer counts reversed payments, for unpaid invoices or for missing withholding certificates. Test: an invoice paid less 5% withheld, then reversed, shows on month-end as unpaid for its full amount, equal to Money owed by age, with no certificate asked for.
  - Opening balances (L1): bringing them in, and reversing them, are now **owner-only**, in the service (`assertCanImport`), and the import page's `can` says so. Test: a partner holding the Owner role (every permission, but not the company owner) is refused the preview, the confirm and the reverse, and can still bring in the rest.
  - L2 (next number 999,999): a next number above 99,999 is refused in the preview ("Check for a typing mistake: numbers only move forward and can't be taken back"), and the number reader now reads seven digits, so a year that reaches 999,999 (through an imported invoice numbered that high) carries on to 1,000,000 instead of handing out the same number twice and failing. Tests for both.
  - L5 (petty cash brought in as an opening balance is in no box): the preview marks the 1030 line "In the books only: not in any petty cash box" and adds a note: boxes start empty and refuse vouchers, and won't add up to 1030; to use the boxes, add the amount to the bank (1010) in the opening balances, then move it into a box with a top-up. Test.
  - L12 (the owner's full "unlock books" refused by the database): a lock is moved back, never removed, as proposed on 4 Dec. `POST /books/unlock` with no date now answers 400 `DATE_REQUIRED` in plain words ("Choose the date to reopen the books back to … to reopen everything, choose a date before your first entry") instead of failing in the database as "Your role does not allow this". No delete right was added. The test that recorded the old behaviour now checks this.
- **For Ian**:
  - Only the owner links or unlinks someone's sign-in to their employee record. HR prepares everything else but asks the owner to link accounts. (The other choice: HR may link anyone except their own record; weaker, because the rule then rests on HR's own record having been linked.)
  - Part-month pay is by calendar days (the brief's choice); personal relief and NITA are not pro-rated. For the accountant reviewing the pack to confirm.
  - Opening balances are now the owner's alone (as told on 10 Dec).
  - Removing a period lock altogether stays impossible by design. If it is ever wanted: grant delete on `period_locks` with an owner-only trigger.
- **Tests**: 721 before; 737 after (16 new: the upgrade test; own pay straight in the database and own one-off items (2); the approval version; part-month pay; 5 day-count and rounding unit tests; month-end with a reversed payment; the undated reopen; owner-only opening balances; the petty cash note; two for numbering. Existing tests now also check the owner-only link, own leave in the database and the returns limit before sign-in). Typecheck, the full suite and the web build were run through the shared lock, and gitleaks over `398352b..HEAD`.
- **Not verified here**:
  - The upgrade was run on PGlite with the real migration runner, not on PostgreSQL 17 with a copy of real data.
  - The pages (employee sign-in card, run page approve, payslip days) were type-checked and built, not looked at in a browser.
  - The part-month method and amounts have not been reviewed by an accountant (the pack stays draft-unreviewed).
- **Still to do**:
  - People review, not fixed in this round:
    - The "own pay" rule rests on the link: an HR officer's own record that the owner never linked is not known to be theirs. Link every staff member who has a sign-in. Payslip lines are written by whoever recalculates, from the protected pay and items; the database can't check their sums, so the owner's approval (now tied to the version) is the control for them, and for a made-up employee added by HR.
    - L2: someone with only `projects:view` can work out hourly rates from `timeValue` and hours; blank them or show only the share of budget used.
    - L3: separation of duties keys on who created a run only; record `last_changed_by` and compare that too.
    - L5: no way to undo a wrongly recorded payroll payment; "other deductions" (2010) have no payment kind.
    - L7: CRM shows a linked client's name and code, and a deal's quote number, with `crm:view` alone.
    - L8: the pipeline writes its six default stages on first read, even for a Viewer.
    - L9: leave limits count by the calendar year of the start date; sick leave's half-pay week is not reflected in pay.
    - L10: task and time `user_id` / `assignee_id` reference `users`, not membership of the company (the API checks membership).
    - L11: menu gaps: My tasks and Timesheet have no rail entry without `projects:view`; People, Payroll, Petty cash and Claims are not in the command bar.
    - I1 and I2: ID, bank and M-Pesa numbers are not column-encrypted (before a second tenant); no retention, erasure or copy-of-my-data page.
  - Money review, not fixed in this round:
    - L2 (rest): an imported invoice may still carry a number up to 999,999, which moves the year's numbering that far (it now carries on correctly past it).
    - L3: an imported invoice whose VAT is a few cents off 16% never matches a payment less withholding.
    - L4: a wrongly imported invoice has no clean undo (only a credit note).
    - L5 (rest): an opening movement into a named petty cash box.
    - L6: the daily cap on receipt photos counts only unattached photos and is per session; count every upload per person.
    - L7: petty cash and claims permissions, the approval limit and "never your own claim or count" are in the API only, not in the database.
    - L8: top-ups need no second person; "enough cash" is checked at today's balance, not the voucher's date; `updateBox` takes no company lock.
    - L9: the draft id in the invoice editor goes into the request path unencoded; accept only a UUID and disable Issue when the draft did not load.
    - L10: "Repeat this invoice" is offered on a time bill; a time bill that fails to load still lets an ordinary invoice be issued.
    - L11: month-end ticks survive a reopen, and closing a later month locks an earlier one whose checklist wasn't done.
    - L13: a held online payment is closed by a hand-recorded payment on the reference alone (behind the online-payments switch; fix with H1 of 10 Dec).
    - L14: a reference is unique per way of paying only.
    - Reopening books is owner-only in the API alone (no database trigger on `period_locks`), as recorded on 4 Dec.

## 2026-12-15 · Sample data for the new modules (development only)

`npm run dev:seed` fills the eight new modules with realistic, invented data, and can top up an existing company by name. Development only: nothing here runs on a server. No migration. Branch `axyon/seed-new-modules`.

- **The seed runs again.** It stopped because online payments are off by default: saving the demo Paystack keys was refused. It now reads `AXYON_ONLINE_PAYMENTS` as `dev.ts` does (on unless it says `off`); while off, the demo keys are not saved and the rest still runs.
- **Where it lives.** The seed's work moved from `seed.ts` to `packages/api/src/sample/` (`company.ts`: the sample company, its quotes and suppliers; `modules.ts`: the eight modules; `recent.ts`: recent activity; `kit.ts`: shared helpers), so a test can call it. `seed.ts` only opens the local database and prints the result.
- **Which company.** By default the sample company, "RADD (sample data)", as before: made if missing, otherwise topped up. With `AXYON_SEED_COMPANY` set to a company's exact legal name (Ian's "RADD ltd"), that company is only topped up, never created; a name that isn't there, or that more than one company has (without `--email`), stops with a plain message and changes nothing. In that mode the sample company's own quote and supplier top-ups don't run (they name the sample's clients); recent activity and the eight modules do. A named company may hold a private deployment's only company; the sample company still can't be added there.
- **Each top-up runs only while its data is missing**, so running the seed again adds nothing: people when there are no employees; pipeline when there are no leads or deals; projects, petty cash, claims, repeating invoices and month-end when the company has none; Money in when no payment has been reversed; recent activity when no invoice is dated in the last seven days (today included). In a new sample company recent activity never runs: its own invoices are already current.
- **Real services only, as the owner.** Every record goes through the same service functions as the API, in the company's row-level security context, with their permissions, posting, numbering and checks. Where a rule needs a second person, sample staff do it: Njeri Kamau (HR) prepares payroll and decides leave, Wanjiku Mwangi (Accountant) keeps the petty cash and starts the month-end close, Kevin Ochieng and Mercy Chebet (Employee) request their own leave, log their own time and claim expenses. They join the company the ordinary way, invited by the owner with a role and accepted for their account, which has no password, is never signed in, and whose invitation link never leaves the process.
- **What the company shows**, dated from the seed's today (Kenyan time):
  - People: eight staff across the five divisions, the owner as Managing Director linked to their own sign-in (payslips in My record), a starter part-way through this month, a leaver last month, a fixed-term contract; salaries KES 48,000 to 380,000 with allowances and a HELB deduction; KRA PINs, NSSF and SHIF numbers. Leave: three past leaves approved, one person away this week, two requests waiting. Pay runs: the two months before this one prepared by HR, approved by the owner, and paid in full (net pay on the pay date, statutory amounts on the 9th or today if sooner); this month's a draft with a bonus, overtime and an advance taken back.
  - Pipeline: fourteen leads in every status (two disqualified with reasons) from every source; twelve deals on every stage, KES 380,000 to 4.5 million, open ones closing over the next four months; two won (one lead made a client, with a quote started from the deal), two lost with reasons; follow-ups done, three due today, two overdue.
  - Projects: five for existing clients (time and materials, fixed price, not billable; active, planned, done), tasks with checklists and comments (two due today and two late for the owner), four weeks of time, and the first two weeks of the time-and-materials project's time on a draft invoice.
  - Petty cash: an Office box kept by the accountant with a KES 20,000 float, a month of vouchers (one over the limit approved by the owner, one waiting), a top-up back to the float, and a count KES 150 short, booked. Claims: paid, approved, waiting and turned down.
  - Money in: up to five payments over the last two weeks on invoices that aren't overdue, with references and numbered receipts; the first typed wrongly, reversed with a reason and recorded again.
  - Repeating invoices: monthly, with this month's draft ready to check; quarterly, from next month. Last month's close: four steps ticked, one skipped with a reason, two open; not closed.
  - Recent activity (named company, or an older sample company): nine invoices over three weeks (three paid, two overdue, two due soon, two this week), two quotes sent and one accepted from the client's link, four bills (two paid), and a credit note.
- **Locked months and payroll.** The sample's books are locked two months back, so the earlier payroll month can't be posted as it stands. The seed reopens the books to the start of that month (owner, with a reason), posts and pays the runs, and locks them again to the same day. Both are in the audit log. A month with no payroll rule pack (the pack ends on 31 January 2027) is skipped, never worked out with the wrong figures.
- **Salaries counted once.** The sample's older months booked salaries by hand, in one journal with the running costs ("Salaries and running costs, <month>", KES 320,000 to 6000). Before a pay run posts such a month, inside the same reopen and relock, the seed reverses that journal with a reversing entry linked to it (`reversal_of`), on its own date, "Replaced by the pay run" (audited as `journal.reversed`), and posts its other running costs again through the ordinary journal path ("Running costs, <month> (salaries now from the pay run)"). Only the seed's own journals are touched, by their memo, never one a person posted; months without a posted pay run keep theirs.
- **Tests**: one new file, `api/test/sample-data.test.ts`, two tests: the sample company, and a named company made as the seed made it on 8 December and renamed. Each seeds, checks every module (that October's and November's payroll costs are the pay run's posting alone, with the old salary journal reversed and its other running costs kept; and, for the named company, recent activity, and that an unknown name stops without changing anything), then seeds again and checks that no table of the company, no user and no company changed. The test sets one clock for the app and the database together (PGlite reads the same `Date`), so what the database judges by its own clock, like a quote's expiry, agrees with the seed. Also tried by hand, not kept: today on the 1st, a Saturday, 30 November, 31 December, 3 January and 20 February 2027.
- **For Ian**:
  - Reopening and relocking the books for the sample payroll, as above. The other choice was to post only last month's payroll.
  - Expense claims have no draft state in Axyon (a claim is submitted when saved), so the sample shows submitted, approved, paid and turned down.
  - With `AXYON_SEED_COMPANY` set, the sample's own quotes and suppliers aren't added (recent activity brings quotes and bills instead, and finds suppliers by KRA PIN or name before adding one).
- **Not verified here**: run against Ian's own local database (not available here; the test builds a company the way the 8 December seed did); the pages looked at in a browser.
- **Still to do**: nothing for the seed itself. The CRM entry of 10 Dec listed "Sample data in `npm run dev:seed`"; it is done.
- **Independent check of this change** (`8b65839`: Critical 0, High 1, Medium 2, Low 1), fixed before merge:
  - High: reopening the locked books for the sample payroll had no `finally`, so a failure part-way would leave them unlocked, and a rerun skips that step. The relock now always runs.
  - Medium: the old salary journals were matched on a memo prefix; now only the seed's exact memo ("Salaries and running costs, October 2026") is reversed.
  - Medium: sample staff and leads had realistic KRA PINs, phone numbers, ID and bank account numbers that could belong to real people. They are now plainly made up (PINs like A000000001Z, phones +254 700 000 001 upwards, IDs 0000xxxx, accounts 0000 0000 xxxx).
  - Low (left): a wrong `AXYON_SEED_COMPANY` still creates the development folder and applies pending migrations before it stops. Harmless in development.

## 2026-12-17 · Visuals, part V1: Roll Call, Pay Stack, Pace and Load

Fable's round-2 visuals spec (`visuals_round2.md`), Part V1, with the shared kit both parts use. No migration. Branch `axyon/visuals-v1`.

- **Shared kit (first commit, `83c96be`, pushed for Part V2)**: `lib/viz/time.ts` (UTC day maths, `dayScale`, `weekRows`, `bandTicks`), `components/viz/DayBand.tsx` (weekends, ticks, Today line, day hit columns; also `TodayLine` to draw over marks), `lib/viz/stack.ts` (`stackBlocks`: gaps, a minimum, pooling the smallest past `max`, when too thin, or to fit the room), `lib/viz/format.ts` (`compactKes`, and salesKit's helpers passed on), `lib/viz/pick.ts` (`usePickFilter`), `components/viz/CountTo.tsx`, and shared classes appended to `app/viz.css`. Added later, without changing any of those signatures: `lib/viz/entrance.ts` (`useEntrance`: entrance on the first load only, then only for marks added in the same view; a new range cross-fades), `keyOf`/`parseKey` in `pick.ts`, and an optional `step` on `CountTo` (money counts in whole shillings and lands on the exact cents; a timer lands it even when a hidden tab runs no frames).
- **Roll Call** (`/people`, and `/people/leave` in leave mode): six weeks from this Monday, one row per person by division, approved leave solid, waiting leave dashed, pins for a start or a fixed-term contract's end, a count of people away (approved) on days with two or more. Earlier and Later move four weeks. Picks: employee, division, day and week on People; leave, employee and week on Leave. No pay data passes through it.
- **Pay Stack** (`/people/payroll`, only with `payroll:view`): a column per run, oldest left, latest 12: to staff, taken from pay, employer adds; draft runs faint inside a dashed outline. Pick `run:<id>`. The page no longer asks for pay runs without `payroll:view`.
- **Pace** (top of `/projects`): plan, share of budget used, over budget in red, a red tail to Today when past its end and still open; planned dashed, on hold outlined, done green, cancelled counted not drawn, no dates last. **Load** (under the table): open project tasks by person, late first. Picks: project, over budget, with late tasks, person.
- **API**: `GET /people/leave` takes `from` and `to` (both or neither, at most 190 days; `hr:view` as before). Each run in `GET /payroll/runs` carries `parts` from its stored totals (`payroll:view` as before). New `GET /time/by-person?from&to` (`projects:view`, at most 92 days, under `time_read`).
- **Tables**: People, Leave and Payroll now sort by column, like every other table; each filters by the visual's pick before sorting, and its rows light the marks.
- **For Ian**:
  - The Leave table keeps every request (one waiting for March must still be decidable), so only the visual asks for the six weeks. Its total line says so: "6 requests in these six weeks, of 7 · 2 waiting".
  - "Away" means approved leave everywhere (the count lane, "away this week"); waiting leave is drawn dashed and named as waiting.
  - Past 14 rows the extra row reads "+ 61 more, 16 with leave", as some hidden people may have no leave.
  - Pay Stack's labels describe the newest column, headed by its month ("December, draft"); the total line stays on the latest approved run, or the run picked.
  - Pace's total line reads "6 projects, 4 under way" when some drawn projects are planned or done.
- **Tests**: 739 before; after, 17 kit tests and 25 layout tests (web), 10 API tests (each addition with its refusals: role, signed out, another company, bad input; an `hr:view`-only role sees leave and people with no pay figure and is refused pay runs), and 3 on the sample company (every run's parts make its gross with nothing left over; each total line equals its table).
- **Not verified**: the pages in the running app. The four visuals were checked in headless Chrome from a throwaway bundle with made-up data (wide, 390 wide, dark, picked, one run, reduced motion), not with the API. Screen readers were not tried.
- **Still to do**: nothing planned for V1.

## 2026-12-17 · Visuals round 2, part V2: Pipeline and the cash modules

Built from Fable's spec (`visuals_round2.md`, Part V2) for Ian's UI review of 17 Dec, on branch `axyon/visuals-v2`, migration `0022_deal_stage_since.sql` (the spec's "0020": 0020 and 0021 are taken by other parts of this round). It uses the shared kit built by part V1 (`lib/viz/time.ts`, `stack.ts`, `format.ts`, `pick.ts`, `DayBand`, `CountTo`, the round-2 classes in `viz.css`), merged from `axyon/visuals-v1` at `83c96be`, and V1's `lib/viz/entrance.ts`, copied byte for byte from `6f41efe` so the two branches merge cleanly. No new dependency; no edit to `globals.css` or to an existing visual.

- **Pipeline: Horizon** replaces the close-month bars. Open deals in nine equal columns: past its date, this month and the next five, later, no date. One block per deal, as tall as its value on one scale (the tallest column 180 px, at least 8, 28 with three deals or fewer so each carries a name), the stage nearest to winning at the bottom; the solid part is value × the stage's chance, so a column's ink is its weighted forecast. Past its date is red; a deal 30 days or more in one stage with no follow-up to do is "gone cold" and has an amber left edge. More than 12 in a column, or too thin to see: the smallest are pooled into a hollow "+N more". Above each column its weighted total "of" its value; the total line is the server's open totals (true when the list is cut); aside, "1 past its date" and "2 gone cold" pick those deals.
  - **One pick for Horizon, the board and the table** (`useLinked`, `?pick=`): a deal, a month (`past`, `later`, `none` or `YYYY-MM`), a stage (each open stage's name on the board is now a button), or gone cold. The board's column totals then come from what is shown. Hovering a card or a row lights its block, and the reverse.
  - **Board**: a 6 px bar under each stage's name (its value against the largest stage's, the solid part weighted; Won green, Lost muted), and on each open card "41 days here" (amber once gone cold) and "No next step" when no follow-up is due.
  - **API** (`GET /crm/pipeline`, and every deal the deal page reads): `stageSince`, `daysInStage` (Kenyan days) and `nextDue` (the earliest follow-up not done), and `stuckDays: 30`. A move restarts the clock only when the stage changes (not an edit, not lost again with a new reason). Same permission (`crm:view`) and row-level security as before.
  - **Migration 0022**: `crm_deals.stage_since`, not null, default `now()`, `update` granted to `axyon_app` on that column only. Existing deals are backfilled from the audit trail (the last move, win or loss; else when the deal was made). The runner's owner is held to the policies by FORCE, so the backfill lifts FORCE from `crm_deals` alone, inside the transaction, and puts it back before the block ends; the audit trail is read company by company under its own policy (`app.company_id`), never with FORCE lifted. The company list is read with `row_security` off, so a read still held to a policy fails instead of returning nothing, and `set not null` would stop the migration if a deal were missed.
- **Petty cash: Float Line.** The selected box's cash over the last 60 days (from its first movement if later): a stepped line of the balance after each movement over a flat area, under the dashed float, with zero as the baseline. Money out is a solid dot, a top-up a ring, a void muted, a count that found a difference amber, a count that matched a tick on the baseline. Vouchers waiting for approval hang off Today as a dashed amber drop to what the box would hold. The readout says what went out in 28 days and offers Top up. Picks: a movement or a day; they filter the running balance and the vouchers behind those movements. `StepLine` draws the line once, then only a new step.
- **Claims (approvers only): Waiting Line.** Claims sent and approved-not-paid, by days since sent (at least three weeks shown): two lanes, To approve and To pay; each claim as wide as its total (8 to 64 px), its right end at its age, red from 14 days (`CLAIM_SLOW_DAYS`). Overlapping claims stack up to three rows a lane, then "+N more". Its data is the existing `GET /claims?scope=waiting`, which already refuses anyone without `claims:approve`; nothing is drawn if it fails. Picks (a claim, a lane) switch the table to the waiting list and filter it; the readout's Decide or Pay opens the claim.
- **Money in: Arrivals.** The same 30 days as the lead sentence, one column per day; each payment a block as tall as its amount, stacked, M-Pesa solid, bank at 55%, Wise and Paystack hollow (one hue, three steps, named in the aside with their figures, which also pick). Reversed payments are not drawn and the total line says so. **API**: `GET /payments` adds `arrivals: { from, to, byDay: [{ date, channel, amount, count }] }`, in SQL over every payment (same window and permission as `last30`). When the list of payments is cut and misses some of the 30 days, Arrivals draws one block per day and way of paying from `byDay` instead, and says so. Picks: a payment, a day, a week, a way of paying (its payments in the 30 days).
- **Month-end: the close rail.** Eight equal segments under the lead, in step order: green done, grey skipped, an empty outline open, all green once closed; "5 done · 1 skipped · 2 open" beside it. One Tab stop with the arrow keys; a segment brings its step into view and focuses it.
- **Repeating invoices**: the lead now says what the running schedules bill a month (monthly × 1, quarterly ÷ 3, yearly ÷ 12) and which comes next; the explanation of drafts stays under it.
- **Common to all four visuals**: hover lights the table row and the reverse; a click picks, with the chip over the table, `?pick=` kept over a reload and a pick that matches nothing dropped; Esc clears. With a pick, the total line shows what the table under it shows, counting from the old figure to the new. An SVG with a one-sentence label and a hidden list of the marks as buttons (one Tab stop, arrows, Enter picks, focus lights). Under 720 px: Horizon and Arrivals become rows (months; weeks, newest first), the Float Line is 160 high with 28 px hit circles, the Waiting Line keeps its strip with 44 px lanes and no labels. Motion only on the first load and for what changed (a deal's fill and place, a new step, a claim moving lane or fading when paid, a new payment); reduced motion shows the final state.
- **Sample data** (development only): four open deals backdated in their stage (52, 41, 34 and 12 days; two with no next step, so gone cold) and one open deal's expected close moved to 6 days ago. Sample claims are now dated the day after their expenses, and the approved claim still to pay was sent 16 days ago (its expense moved to 17 days back).
- **Tests**: 739 on main before this round; 791 after (35 new here, and V1's 17 kit tests merged in). `api/test/visuals-v2.test.ts` (deal age in Kenyan days, the next step, the clock restarting only on a stage change, refused without `crm:view`, another company's deals unreachable and untouchable by the app role; arrivals adding up day by day and method by method to `last30`, reversed and older payments left out, counted over every payment when the list is cut, refused without `payments:view`, another company's payments not counted; the waiting list for approvers only); `api/test/upgrade-deal-stage-since.test.ts` (0022 applied by the real runner as an ordinary owner over two companies' moved, won, lost and unmoved deals, with a made-up row in the other company's audit trail: each deal gets its own last move, FORCE is back, the owner again sees no rows; it fails if the backfill doesn't read per company); `api/test/sample-visual-totals.test.ts` (on the sample company, each visual's total line equals the server's total or the table's footer); `web/test/viz-v2.test.ts` (each pure layout: totals equal the input, pooling, empty, one item, 500 items). The page wiring was also checked in headless Chromium against a local dev server with the sample data, at 1280 and 390 px (and Pipeline and Petty cash in dark mode): no page errors; picks, reload, Esc, a bad pick dropped, keyboard picks, the claims scope switch and the rail's focus all worked.
- **Not verified here**: a screen reader; Safari and Firefox (only Chromium was run); reduced motion was checked in CSS only; 0022 on PostgreSQL 17 with a copy of real data (PGlite with the real runner only).
- **For Ian**:
  - Gone cold is 30 days in one stage with no follow-up to do (`STUCK_DAYS`, the spec's figure); a claim waiting 14 days or more is red.
  - On the narrow screen Horizon and Arrivals show every column or week, empty ones as a dash, rather than only those with money.
  - Each open stage's name on the board now picks that stage (the spec lists the stage pick without saying where it is made).
- **Still to do**:
  - `CountTo` (V1's kit) renders a `<span>`, which SVG text can't hold: Horizon's column figures use a small SVG twin built on its `countAt`. A kit version that takes the element would remove the twin (for Theo).
  - The board's own column figures don't count when a deal moves (Horizon's do).

## 2026-12-17 · UI round 2: the rail, surfaces over the page background, and motion

Ian's review of 17 Dec ("the stages button doesn't have a background, so it looks interrupted by the dots"; "use animations, transitions, effects wherever we can"; the rail's lower icons should move like the top ones, the Axyon mark should stay still, keep its colour on hover, and say a little about Axyon when clicked). Branch `axyon/ui-polish`, web only, no migration, no new dependency.

- **The rail.** Search, Appearance, Settings and your account now grow like the main menu, with their name under the icon (Search, Appearance, Settings, Account). That group grows upwards from its bottom edge; the Axyon mark under it is not part of it and never grows. The Dock maths moved to `lib/dock.ts` (one rule for both groups). On a short screen the icons grow less, and below about 40px to spare not at all (the side tooltips stay), so nothing is pushed off the bottom: before, the main menu could already push the foot off a 760px-tall window.
- **About Axyon.** The mark keeps its grey at rest and colour on hover and focus; it is now a button. Clicking it (or Enter or Space) opens a small note beside the rail: the Axyon logo, "One platform. Complete operational control.", "Built by RADD in Nairobi", the version (from `packages/web/package.json`, set at build time in `next.config.ts`; 0.1.0 today), and two links: radd.co.ke (new tab) and Keyboard shortcuts (Settings). It keeps the keyboard inside it, closes on Escape (focus back to the mark), on a click outside, on a second click, or when a link is followed, and rises in over 180ms (none with reduced motion). The account menu still ends "Axyon by RADD".
- **Surfaces over the page background** (`app/surfaces.css`, loaded after the other styles). The page background can be plain, dots or a photo at up to 60%, and it stays behind the top of the window while you scroll, so anything can end up over it. Every control that sits straight on the page now has a surface of its own: ghost buttons (the Pipeline's Stages button), segmented switches, tab bars, chips, tags, keys, quiet boxes, notes and alerts, the pipeline's columns, the settings menu, the repeat box, client cards and read-only fields. Frosted (the existing raised surface at 84% with the background blurred) where the browser can blur, opaque where it can't. The same controls stay quiet on cards, tables, dialogs and menus, as before: controls read `--ctl-*` properties, which every surface resets. Coloured notes now sit on a solid base (the dark theme's tints were see-through). Words straight on the dots or a photo (titles, the sentence under them, group names) get a soft halo in the page colour, invisible on a plain background. Checked in Chromium against a deliberately busy, high-contrast picture at 60%, light and dark, and the dots: Pipeline (board and table), Invoices, Quotes, My tasks, Projects, Bills, Clients, People, Reports, Home, Keyboard shortcuts, Leads, Timesheet, Profit and loss, Month-end close, Company look, Record a bill, New invoice and Pipeline stages; phone width for the Pipeline.
- **Motion that explains change** (`app/motion.css`, `lib/motion.ts`), with the existing tokens; UI motion at 240ms or less, charts unchanged:
  - Lists: rows that move slide (as before), new rows fade and rise 4px, and rows that leave a filter or search now fade out where they were while the rest close up (`useFlip`, which `useRowMotion` now uses, so every sortable table has it). Positions are kept relative to the list, so scrolling between two changes no longer makes every row slide.
  - Pipeline board: a card moved by its buttons, the keyboard or the server's answer slides to its new stage; one dropped with the mouse settles where it landed. The column it would land in lights up with a dashed slot (drag or keyboard), and the dragged card dims. Stage totals and the sentence's totals count to their new figures.
  - My tasks: a tick shows at once and the task slides to "Done this week" (or back), crossed out from left to right; the server's answer then replaces it, or puts it back. A task's checklist ticks and status show at once too, and the status chip lands. Ticking a CRM follow-up shows at once and crosses it out.
  - Tab bars that are pages (Sales, Spend, People, Projects): the chosen tab slides to the new one inside the existing page transition (a named view transition per tab bar).
  - Dialogs and sheets rise and fade in, their backdrop fades; menus and pickers open from where they were asked for; notices and alerts arrive instead of popping in.
  - Count-ups (`CountUp`): only where a figure changes in place, never on first show, 240ms, whole cents; screen readers get only the final figure.
  - Loading: pages show an outline of the page (`PageSkeleton`, `CardSkeleton`, the board's columns) instead of "Loading…", and a table still loading draws outline rows under its headings (CSS, from `aria-busy`). Outlines appear only after 150ms, so a quick load shows nothing; their bars pulse slowly, the one repeating motion besides the spinner, as a loading sign.
  - Nothing animates with reduced motion, and nothing waits for an animation: rows that leave are pictures that can't be clicked, and every change is on screen at once.
- **Small fixes on the way**:
  - Pipeline: "Stages" now reads "Edit stages"; the month filter uses the same "Showing: … ✕" chip as the other pages; columns are 190px at least (was 220), so all six stages fit a 1440px screen without scrolling sideways.
  - Empty lists say what to do: "Nothing matches" offers a way back (Show every invoice, quote, lead or client; Show bills to pay), and empty Clients, Bills and Projects offer their main action (New client, Record a bill, New project). The Projects page's note about budgets shows only when there are projects.
  - Home: an error shows as an error note (it was grey text); the account icon's tooltip shows your name.
- **Tests**: `packages/web/test/ui-polish.test.ts`, 18: the Dock (resting centres for both groups, the falloff, the nearest icon, names, growing less on a short screen); the mark rendered on its own (a button, never a Dock icon, labelled, closed and open, the line, who built it, the version, both links); the note's keys (Escape closes, Tab and Shift+Tab wrap); count-up steps; rows that left; My tasks regrouping; the surfaces stylesheet (loaded last, every page-level control has a fill and a blur, quiet on surfaces, opaque without blur). 739 before, 757 after.
- **Checked in a browser, not in CI** (headless Chromium, a development server, and the API answered inside the browser from invented data, so no sign-in or database): 25 rail checks (the foot grows and shows names, the mark keeps its size and place and turns to colour, Enter and Space open the note, focus moves in and Tab wraps, Escape closes and focus returns, a click outside and a second click close it, Up and Down move between icons, and with reduced motion nothing grows and the note doesn't animate); and the motion above, with and without reduced motion. The web tests have no DOM, so these can't run in CI without adding a test browser or a DOM library.
- **Not verified here**: Safari and Firefox (Chromium only); the frosted look on a real company photo; a screen reader with the About note; the tab bar slide in browsers without named view transitions (they simply keep today's page fade).
- **For Ian**:
  - The words on a photo get a halo rather than a band behind the page title. A band (a frosted strip across the top of each page) would be calmer on very busy photos but changes the page layout; say if you want it.
  - The Dock now grows less on windows under about 800px tall and switches off under about 765px when every menu item shows (the tooltips remain), so the mark is never pushed off. Shorter windows were already tight before this change.
  - Loading outlines pulse gently. The design rules say nothing repeats except the spinner; this treats the outline as a loading sign like the spinner.
  - A DOM test library (happy-dom) would let the rail checks above run in CI. Not added: it is a new dependency.
- **Still to do**: a sliding highlight inside the segmented switches (today the chosen option's surface fades across); motion for the remaining detail pages' own lists (a project's tasks, a pay run's lines) when they change in place; a band or halo choice for titles, per Ian.

## 2026-12-17 · Connected modules, and the access matrix

Ian, 17 Dec 2026 (UI round 2): "The modules should work seamlessly where they have correlated information ... checking also on access control, on whose viewer roles are what, and making sure that everything is in tip-top shape." Branch `axyon/connect-and-access`, migration `0021_connections.sql`.

### What was built

- **Client page**: short lists, each with a link to the full list filtered to that client: open deals and won deals (Pipeline), quotes, projects, invoices, payments received (Money in), repeating invoices, and calls and follow-ups. One request (`GET /clients/:id/connections`) sends each part only to someone whose role may see that module, and leaves the part out (not empty) otherwise. The full sortable invoice table on the client page is replaced by the short list and a link to Invoices filtered to the client. "Owes you" and "Invoiced to date" show only with `invoices:view` (others saw zeros).
- **Lists filtered to one client** (`?client=<id>`): Invoices (asked of the server, so the 500 limit never hides one), Quotes, Money in, Repeating, Projects, Pipeline. A chip says "Only <client>" with a way back to everyone. Only the id comes from the address; the name comes from the page's own rows. The filter applies before the page's visual, so the visual and the table always agree.
- **Won deal to project**: "Start a project" on a won deal opens the project form filled with the deal's title, client, value (as the budget) and division (`POST /crm/deals/:id/project`). The client is always the deal's, whatever is sent; the budget and division can be changed in the form. One project per deal. The link is `projects.deal_id` (0021): written in the same insert as the project, no update right on it, a composite foreign key keeps it in the company. The deal shows its project (to people who may see projects; row-level security hides it from the rest), and the project shows its deal (to people with `crm:view`). Needs `projects:create` and `crm:view` (Owner and Accountant by default).
- **Project page**: the client (a link with `clients:view`), the deal it came from, its invoices (from its time, and the invoice its deal's quote became) and payments on them (each with its permission), and its time: invoiced, on a draft, billable not billed, not billable. Invoice numbers in the time table link only with `invoices:view`.
- **Employee page**: through the person's linked sign-in, their open tasks and time this month (with `projects:view`), recent claims (with `claims:view` or `claims:approve`), and their Axyon sign-in's role, with a link to Settings › People (with `users:view`). HR, by default, sees none of these: they are other modules.
- **Home's Needs attention** now draws on every module: online payments to check, overdue invoices, supplier bills due, your late tasks and follow-ups, a pay run waiting for approval near its pay date, claims waiting, petty cash waiting, leave waiting, journals waiting, invoices due soon, accepted quotes to invoice, repeating drafts, claims to pay, VAT and withholding certificates. Never your own to decide (claims, leave, journals, petty cash), except the owner's where the rules allow. One item per kind; red first, then a fixed order (`ATTENTION_ORDER` in `home.ts`). Wording follows one pattern ("Two of your follow-ups are late", "Two supplier bills are overdue"). Two items (online payments to check, bills due) reached only people with `reports:view`; they now reach anyone with `payments:view` or `bills:view`. "Issue your first invoice" shows only to people who can.
- **Command bar** searches clients, invoices, quotes, deals, leads, projects, tasks, people (with `hr:view`), bills and suppliers. A list is fetched only when the person may open it (`SEARCH_SOURCES` in `lib/access.ts`); tasks are everyone's own unless they see projects. New pages to go to: People, Leave, Payroll, My record, Petty cash, Claims, Repeating invoices, Month-end close; new: New employee, New claim. Each offered exactly when its page opens.
- **Back links**: every detail page has one. It goes to the record you came from when you came from one ("← Pwani Hotels" on an invoice opened from that client) and to its own list otherwise. Kept in memory in the tab only (`lib/trail.ts`), never in storage, and dropped when the session ends.
- **Rail**: from `lib/access.ts`. Each item goes to the first page under it the person may open: an Employee's People is "My record", an Accountant's is Payroll; a petty-cash-only role gets Spend; everyone has "My tasks" (labelled Projects for people who see projects). The Sales and Spend tabs show only the pages the person may open.
- **Settings › People**: each role in plain English ("What each role can do"), made from the role's own grants, so a company's own role is described too. Choosing a role when inviting, or changing someone's role, shows "What <role> can do" first; a role change now waits for "Change role". `ROLE_SUMMARY` holds one line per standard role. Grants that nothing checks yet (`RESERVED_GRANTS`: invoices, bills and reports export; claims create and edit) are left out of the words.

### The access matrix

Every route family, page and action, by role. "—": refused by the API (403) and not shown in the web. "Own": the person's own records only, whatever their role. Partner: holds the Owner role but is not the company's owner. A company's own role gets exactly its grants, through the same checks (`assertCan` in the API, `app_can()` in the database). `packages/api/test/access-matrix.test.ts` checks every cell against the running API (one read and one write at least per module: 165 requests for each person), every page and rail item against the request it makes, and every command-bar search against the API, for all eight people (the six standard roles, a partner, and a company's own role).

| Area (pages · API) | Owner | Accountant | Viewer | HR | Employee | Sales |
|---|---|---|---|---|---|---|
| Home, own access, company details, look, letterhead, online-payment status (read) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Sales: quotes, invoices, credit notes, repeating, services, sharing · `/invoices` `/quotes` `/credit-notes` `/recurring-*` `/catalogue` `/documents` | All | View, make, credit, pause | View | — | — | — |
| Money in · `/payments` `/receipts` `/payments/review` | All | View, record | View | — | — | — |
| Clients · `/clients` | All | View, add, change | View | — | — | View, add |
| Client's connections · `/clients/:id/connections` | All parts | All parts | All parts | — | — | Deals, activity |
| Spend: bills, suppliers · `/bills` `/suppliers` | All, pay | View, record, change | View | — | — | — |
| Petty cash · `/petty-cash` | All, set limit | View, write, change, approve (not own) | View | — | — | — |
| Claims · `/claims` | Own; everyone's; decide (own too); pay | Own; everyone's; decide (not own); pay | Own; everyone's | Own | Own | Own |
| People: records, leave · `/people/employees` `/people/leave` | All; link sign-ins (owner alone) | — | — | View, add, change, decide leave (not own) | Own record (once linked) | Own record (once linked) |
| Payroll · `/payroll/runs` | All: approve, pay, return files | View | — | View, prepare, set pay (not own) | Own payslips | Own payslips |
| Employee's connections · `/people/employees/:id/connections` | All parts | — | — | Linked or not | — | — |
| Pipeline · `/crm/*` | All, stages | View | View | — | — | View, add, move, convert |
| Won deal to quote · `/crm/deals/:id/quote` | ✓ | — | — | — | — | — |
| Won deal to project · `/crm/deals/:id/project` | ✓ | ✓ | — | — | — | — |
| Projects · `/projects` `/projects/:id/connections` | All | View, add | View | — | — | — |
| Tasks and time · `/tasks` `/time` `/timesheet` | All, anyone's | All seen; add; own time | All seen; own | Own | Own | Own |
| Billing time · `/projects/:id/time-bills` `/time-bills` | ✓ | ✓ | — | — | — | — |
| Reports, month-end · `/reports/*` `/month-end/*` | All; close; reopen (owner alone) | View, tick | View | — | — | — |
| Books lock · `/books/lock` `/books/unlock` | Lock; reopen (owner alone) | — | — | — | — | — |
| Journals · `/journals` | All, approve (not own) | View, post (over KES 250,000 or a control account waits) | — | — | — | — |
| Company settings, bring in data · `/settings/company` (write) `/imports` | ✓ (opening balances owner alone) | — | — | — | — | — |
| Brand, letterhead, background, online payments (write) | Owner alone (or brand manager for brand) | — | — | — | — | — |
| Team · `/team` `/members` | All | — | — | — | — | — |

A partner (Owner role, not the company's owner) has every Owner cell except those marked "owner alone": brand and online-payment details, reopening books or a month, opening balances, linking sign-ins, and deciding their own claim.

### Mismatches found and fixed

1. A partner reopening a month got 400 ("say why") before the 403 for not being the owner: the owner check now comes first (`reopenMonth`).
2. Claims: the page showed Approve and Turn down on a partner's own claim (it took `claims:admin` to mean "the owner"); the API refused. Each claim now carries `canDecide` from the API.
3. Leave: HR saw Approve and Decline on their own request, on the leave list and their own employee page; the API refused. Each request now carries `canDecide`, and the employee page's link follows it.
4. Settings › People's role hints were wrong: "Sales: clients, quotes and invoices" (Sales makes neither), an "Admin" role that doesn't exist, nothing for HR or Employee. Replaced with descriptions made from each role's grants.
5. Home showed "Issue your first invoice" to people who can't make invoices, and gave online payments to check and supplier bills due only to people with `reports:view`.
6. The deal page linked to the client and the quote for people who can't open them (Sales and the quote: a 403). The project page linked invoices for people without `invoices:view`. Each is now a link only with the permission, the name either way.
7. The client page showed "Owes you KES 0" to roles that can't see invoices.
8. Rail and tabs: "My tasks" and "Timesheet" had no rail item without `projects:view` (review L11); a role with petty cash but not bills had no way to Spend; the Sales and Spend tabs assumed the permissions the rail used to require.
9. Command bar: People, Leave, Payroll, My record, Petty cash, Claims, Repeating invoices and Month-end were not offered (review L11, and the recurring entry of 10 Dec). Its memo of permissions covered 12 of them, so commands for the newer modules could go stale.
10. A grant scoped to "own", "team" or "division" (`role_permissions.scope`) counted as a grant over everything, in the API and in the database, though nothing enforces scopes. Such a grant now counts for nothing (fail closed): `loadActor` and `app_can()` (0021) read `scope = 'all'` only. No standard role changes: all their grants are `all`.

### For Ian

- Sales can't start a project from a won deal (no `projects:create`). Recommended: keep; give Sales `projects:create` if they set up delivery.
- One project per deal, as one quote per deal. Recommended: keep.
- A deal that started a project can still be moved out of Won (a deal with a quote can't). Recommended: keep; the project shows the deal's current stage.
- CRM shows a linked client's name and code, and that a quote was started, to `crm:view` alone (review L7). Names stay; links now need the permission. Recommended: keep.
- The project's client name shows to `projects:view` without `clients:view`. Recommended: keep (it is the project's own fact).
- The Accountant holds grants nothing checks (invoices, bills and reports export; claims create and edit). Recommended: leave them until exports are built; the words leave them out.
- The employee page shows tasks, time and claims only to roles with those modules; HR, by default, sees only that a sign-in is linked. Recommended: keep (claims and project time are not HR's).
- Viewers see everyone's claims (10 Dec, still open).

### Tests

739 before (main, `0c03e64`). New: `api/test/access-matrix.test.ts` (6: grants per role and fail-closed scope, every route by role, every page and rail item by role, rail labels, self-service scopes, command-bar searches by role), `api/test/connections.test.ts` (6: won deal to project with every refusal and the database's own checks, a project's money and time by role, a client's connections by role, an employee's by role, Home's attention from every module by role, ordering and de-duplication), `web/test/access.test.ts` (8: role words for every grant, Sales, HR and Accountant, rail and searches, the trail, the client filter). Every existing test still passes.

### Not verified here

- The pages were type-checked and built, not looked at in a browser (no dev server on this shared machine): the client page's cards, the role panel and dialog, the filtered lists, the back links.
- The matrix runs on PGlite with the real migrations, not PostgreSQL 17.

### Still to do

- Choosing a project on any invoice (today a project's invoices are those from its time and from its deal's quote).
- A role editor in Settings, now that roles can be described from their grants; record scopes ("own deals only") before any scope other than `all` is used.
- `masked_fields` (0001) is still unused.
- The pipeline writes its default stages on first read (review L8); the command bar now reads the pipeline for anyone with `crm:view`.

## 2026-12-17 · Files on tasks, comments, projects and the pipeline

Ian, 17 Dec 2026: "On the tasks, we should have an option to add media to the comments so that if there's communication maybe from a client, a screenshot, or a document that needs to be added to the project task, it should be there and discoverable. Also on the notes, there should be an option to add media as well." Built on branch `axyon/attachments`, migration `0020_attachments.sql`.

- **One shared feature.** A file hangs on exactly one record: a project, a task (directly, or through one of its comments), a lead or a deal (directly, or through one of its calls, meetings, notes or follow-ups). Those are the places in the new modules that hold conversation or notes. HR records are left out on purpose (see Still to do).
- **What can be added**: pictures (PNG, JPEG; WebP and HEIC are redrawn as JPEG in the browser first), PDF, Word, Excel and PowerPoint (`.docx/.xlsx/.pptx` and the older `.doc/.xls/.ppt`), CSV and plain text, and emails (`.eml`, Outlook `.msg`). Up to 10 MB a file and 5 files on one comment or note.
- **What a file is comes from its bytes**, never from its name or the browser's type (which isn't even sent). PNG is walked chunk by chunk and must end exactly at IEND; JPEG must start and end as a JPEG; PDF must start with `%PDF-` and have nothing but blank space after its last `%%EOF`; Office files are read from their ZIP directory (no unpacking) or, for the older ones and `.msg`, from their stream names; text must have no binary bytes and must not start with markup; an email must start with mail headers. The name only has to agree with the kind found ("a .png that is really HTML" is refused), and the stored name gets the extension of what the file really is. Refused, each with a plain reason: anything else (SVG, HTML, XML, scripts, programs, GIF), files with macros (`.docm`, `vbaProject.bin`, `_VBA_PROJECT`), password-protected Office files (they can't be checked), pictures with markup or a second file hidden in them, HEIC the browser couldn't redraw.
- **Pictures are redrawn in the browser**, as receipts and backgrounds already are: at most 4,000 pixels on the longest side, PNG kept as PNG (screenshots stay sharp), photos as JPEG. Only plain pixels reach the server, without the photo's location or anything hidden. HEIC opens in Safari; elsewhere the person is told how to export a JPEG.
- **Names** are cleaned: no path, no control or direction-changing characters (so "fdp.exe" can't read as "exe.pdf"), no characters Windows refuses, at most 200 characters.
- **Storage**: `bytea` in the database, as the logo and receipts are, with the bytes in their own table (`attachment_blobs`) so no list ever reads them. Each company has 2 GB for files: what is shown, drafts, and files removed in the last 30 days (so adding and removing can't fill the database). A SHA-256 of each file is kept.
- **Limits**: the size is checked from the request's declared length before the body is read (and again on decoding); 30 uploads and 300 file reads a minute per signed-in session (the existing limiter); at most 20 files waiting in unposted comments or notes per person; a sixth file on one comment or note is refused by the API and by a database trigger.
- **Downloads**: `GET …/attachments/:id/file`. Served as the type its bytes were found to be, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: private, no-store`, and a safe `Content-Disposition` name (ASCII plus the full name encoded). `attachment` always, except pictures and PDFs asked for inline (`?inline=1`) for Axyon's own viewer. Ids are random, the address carries the company, and row-level security answers "not found" for anything outside it. (The API's usual policy header no longer overwrites a stricter one a route sets; only this route sets one.)
- **Who may do what** (changes who may do what, for Ian): whoever can see a record can see its files; whoever can comment on it or edit it can add files. A task: anyone who sees it (projects:view, or its assignee or creator: the self-service scope holds, so an Employee sees and adds files only on their own tasks). A project's own files: projects:view to see, projects:edit to add. A lead or deal: crm:view to see, crm:create (the right to add a note) to add. Removing: the person who added the file, or someone who edits the record (projects:edit, the task's creator as for editing tasks, crm:edit). A file waiting for a comment or note (a draft) is seen only by the person who added it, and is posted with the comment or note in the same transaction, only by them and only onto that same record. Enforced in the API and again in the database: both tables FORCE row-level security, grants to `axyon_app` only (select and insert; update of five columns of `attachments`: posting a draft and removing; no delete at all, and the bytes never change). A trigger refuses un-removing, moving a file, posting someone else's draft, and removing in someone else's name.
- **Removing is soft**: the file disappears for everyone (lists, search, the viewer and the download), the row stays with who removed it and when, and its bytes can no longer be read by the app.
- **Audit trail**: every upload (`attachment.uploaded`: name, kind, size, SHA-256, where), every removal (`attachment.removed`), and every opening of a document (`attachment.downloaded`). A picture shown as a thumbnail or in the viewer is not recorded; downloading it is.
- **A comment can now be files only** (a pasted screenshot needs no words): `task_comments.body` may be empty; the API still refuses a comment with neither words nor files.
- **Web**:
  - Task pages: files show in the comment thread, pictures as thumbnails that open in a viewer (left and right arrows, Esc, focus returns), other files as chips (PDFs open in the viewer, the rest download). The comment box takes files by drag and drop, by pasting a screenshot (text pasted with a picture stays text), or by "Add files"; each file shows its progress, a reason if it can't be added, and can be taken out before posting. Files added and not yet posted come back after a reload.
  - Project, task, deal and lead pages: a "Files" section listing every file on the record and what hangs under it (a project's tasks and their comments; a deal's notes; a lead's notes and its deals), with name, type icon, size, who added it, when, and where it came from (a link to the task, the comment or the note). Sorts by any column, filters by type, takes files dropped onto it, and removes with a confirmation.
  - Calls, meetings and notes on leads and deals take files the same way, and show them.
  - The command bar finds files by name (from two letters, on the server, only those the person can see) and opens the page each hangs on.
  - The viewer draws PDFs itself with pdf.js (already used for letterheads), the first 20 pages, never through a browser plug-in, so the download response can keep its sandbox.
  - Motion only where the brief allows it: the drop highlight and the progress bar, both off under reduced motion.
- **Sample data** (`npm run dev:seed`): a screenshot on a comment of "Driver app sign-in with an M-Pesa number", a PDF proposal on a note of the "Water telemetry dashboards" deal, and a vehicle list (CSV) on the "Fleet tracking integration" project. All three are drawn or written by the seed, never real documents. Added once, while the company has no files.
- **Tests**: `api/test/attachments.test.ts` (20): each kind accepted from its bytes; spoofing (a `.png` that is HTML, SVG with script under four names, polyglots: a page after a PNG, script in a JPEG comment, an SVG handler in a PNG text chunk, a ZIP after a PNG, a page before and after a PDF); macros, passwords, WebP and HEIC not redrawn, programs; names; the comment flow and draft privacy; five files and the database's own limit; over 10 MB (decoded, and declared before the body is read); another company (API and database); no permission (API and database); an Employee's own tasks only (API, search and database); download headers; the audit rows; soft removal (hidden, kept, no way back, no delete grant); CRM notes and lists; search; the per-session limit; the company's space, including the 30-day rule; grants and FORCE. `web/test/attachments.test.ts` (3). The sample-data test checks the three sample files.
- **Not verified here**: looked at in headless Chrome against a seeded local server (task thread, viewer with a picture and a PDF, project and deal Files, the command bar, dark mode), with drag, drop and paste tried by synthetic events, not a real mouse or clipboard; HEIC in Safari; whether the web server's own headers reach a proxied file download unchanged (the API sets them; the web app's rewrite should pass them through); two uploads at once on a real PostgreSQL (an advisory lock per company guards the space check; PGlite runs one at a time).
- **For Ian**:
  - 2 GB of files per company, and files removed in the last 30 days still count. Say if a different allowance suits RADD.
  - A project's own files need projects:edit, so the Accountant (view and create) adds files on the project's tasks, not on the project itself. Files on leads and deals need crm:create, so the Accountant and Viewer see them but don't add them.
  - Showing a picture is not recorded in the audit trail; opening a document and downloading anything are.
  - Password-protected Office files and files with macros are refused.
- **Still to do**:
  - HR records (contracts, IDs, certificates) need their own privacy design before they take files: who sees an employee's documents, and whether the employee does.
  - Purging the bytes of files removed more than 30 days ago (they stay in the database today, no longer readable by the app), and clearing drafts nobody posted.
  - No virus scan: files are refused by kind and never opened on the server, and every one but a picture or PDF shown in Axyon's viewer downloads. PDFs with their own scripts are accepted (the viewer never runs them; a desktop reader might).
  - Files on other records (bills, invoices, clients, suppliers); showing a company's space used in Settings; smaller thumbnails made on upload (today a thumbnail is the whole picture, at most 4,000 pixels).

## 2026-12-17 · UI round 2: one security round, fixes

One round of fixes on branch `axyon/release2-fixes` (from `bdf3261`), after Fable's independent review of UI round 2 (`0c03e64..bdf3261`: Medium 3, Low 9, Info 7). One new migration, 0023 (next free number; Theo renumbers at merge if needed).

- **M1, one member could fill the company's space for files and lock everyone out for 30 days.**
  - **A share per person**: each person may add at most **250 MB of files in any 24 hours**, counted like the company's space (posted, waiting, removed and freed files all count), inside the same per-company lock as the space check. Removing files gives nothing back that day. New definer function `attachment_bytes_added_since()` returns the caller's own total only. Refusal: 422 `FILE_SHARE_USED` ("You've added 250 MB of files in the last 24 hours, the most one person can add in a day. Try again tomorrow."). It holds everyone, the owner included. So one person now needs at least eight days to fill 2 GB, and the owner sees who did it.
  - **The owner sees who holds the space** (`GET /attachments/space`): per person, the bytes in files shown, waiting for a comment or note, removed but still counted, and added today; the space used; and what freeing would give back. Settings › Company details shows it as "Space for files" to the owner only.
  - **The owner frees the space** (`POST /attachments/space/free`, behind a confirm): removed files of any age, and files added for a comment or note that wasn't posted within a day (L4), stop counting. Their bytes are **deleted from the database** (L1, on the owner's word). Each file's row stays, with who added and removed it, and new columns `space_freed_at` and `space_freed_by`. A waiting file is removed in the owner's name. One `attachment.space_freed` row goes in the audit trail, with the counts and bytes; nothing is written when there was nothing to free.
  - Only the person who registered the company may do either. A partner with the Owner role may not. The API checks it, and so does the database: `attachment_space_by_person()` and `free_attachment_space()` refuse anyone else with 42501. They reach past row-level security only through three new policies for the migration owner (update on `attachments`; read and delete on `attachment_blobs`), switched on by a setting the app role can't use. The app role still has no update on the new columns and no delete on the bytes.
  - `FILE_SPACE_FULL` now says to remove files and ask the owner to free the space.
- **M2, a crafted picture held the server, and the upload limit was per session.**
  - **The markup check is linear and stops early** (`hasMarkup` in `filetype.ts`). It is one pass of fixed patterns, read a megabyte at a time with a 512-byte overlap. After `<svg`, `<img` or `<body` it looks at no more than the next 256 characters, up to the tag's end. A picture with more than 16 such tags is refused: random bytes give one in about 800 photos of 10 MB. `<!doctype` followed by any space is now refused, not only `<!doctype html`. On this machine, the review's crafted 10 MB picture (`<img ` over and over) is refused in **about 0.3 ms** (it was 1,021 ms). The same holds as a bare JPEG. Long attributes with no `>` take about 1 ms. An ordinary 10 MB photo, and the costliest input tried (every byte `<`), take 12 to 20 ms, which is what an ordinary photo cost before. No input costs much more than an ordinary photo now.
  - **Upload limits are per person, per company and per session.** An upload counts against the session (30 a minute) and the person in this company (30 a minute, every session of theirs together). Membership is then checked in `onRequest`, before the 14 MB body is read: anyone outside the company gets 404 without their body being parsed. Only after that does it count against the whole company (120 a minute, more than four people at their own limit). So nobody outside the company can use up its minute, and no one member can either.
  - **File reads** (L9) count per person in the company as well as per session (300 a minute). **Receipt photos** count per person in the company as well as per session. Their per-session count was the 15 Dec money review's L6; the daily cap counting only unattached photos remains.
- **M3, the access matrix now proves it covers every route.** `buildApp` records every route it registers (`registeredRoutes(app)`, an `onRoute` hook). A new matrix test sends each row of `ROUTES` and records which registered route it reached. It fails when any `/v1/companies/:companyId/…` route has no row and no named exemption with a reason, when a row reaches no route, or when an exemption is stale or also covered. It found 36 company routes with no row. All now have rows with expectations per role, and none needed an exemption (200 routes, 209 rows):
  - all five attachment routes, by parent: a task's for whoever sees it; a project's with `projects:view` (adding with `projects:edit`); a lead's or deal's with `crm:view` (adding with `crm:create`); search, opening and removing are everyone's, and 404 when not theirs;
  - `GET /time/by-person` (`projects:view`);
  - the routes the review named: `GET`/`PUT /tasks/:id`, task comments, `PUT`/`DELETE /time/:id`, `GET /claims/:id`, `/people/me/*`, receipt photos, the logo, letterhead and background uploads, M-Pesa settings, `PUT /crm/stages/:id`, lead duplicates, recurring resume and end, and removing a pay-run item;
  - also `GET /logo`, `GET /background`, letterhead pages, the import template and confirm, `GET /quotes/next-number`, `GET /recurring-drafts/:id`, `POST /documents/…/shared` and `DELETE /settings/background`;
  - the two new space routes (owner).
  - Uploading to a project, lead or deal now refuses someone without the right to add **before** looking the record up. That makes it a clean 403 in the matrix; before, it was 404 or 403 depending on whether the record existed.
- **Lows fixed in this round**:
  - L2: an Office file with Excel macro sheets (`xl/macrosheets/`), ActiveX controls (`activeX/`) or embedded programs (`embeddings/*.bin`) is refused by name. Embedded workbooks and pictures are still accepted. **Still not checked**: Excel 4 macros in a legacy `.xls`, legacy `.doc`/`.xls` protected with RC4 (no `EncryptedPackage` stream), and PDFs with `/JavaScript` or `/Launch`. All are harmless in Axyon's viewer; the risk is the downloaded copy.
  - L3: the database posts a draft only onto a comment or note its poster wrote (`guard_attachment_update`, re-created in 0023).
  - L6: pictures are refused over 4,096 pixels a side (they were refused only over 10,000). The browser redraws at 4,000 at most.
  - L7: new `upgrade-file-space.test.ts` applies every earlier migration as an ordinary owner (no superuser, no BYPASSRLS) over files in two companies. 0020's count comes out right (1,230 of 1,234 bytes; the 31-day-old removal is left out). The app role can't use the setting. Then 0023 is applied, and showing, counting and freeing work through their own policies for the owner of one company only. Removing the blob policy makes this test fail (checked).
  - L9: see M2.
- **For Ian**:
  - The share is 250 MB per person per day, the review's figure. It holds the owner too. Raise it if bulk uploads ever need it.
  - The whole company may add 120 files a minute.
  - Freeing space also clears files someone added to a comment box more than a day ago and never posted. If they come back to that comment, they add the file again.
  - Only the person who registered the company sees who uses the space and frees it, not a partner holding the Owner role.
- **Tests**: 890 before; 901 after (11 new). New: in `attachments.test.ts`, the markup check (the crafted body in a PNG and a JPEG, every `<`, long attributes and random bytes, each under 100 ms; what is still caught and what isn't; the tag cap; patterns across the megabyte join), pictures over 4,096, Office active content, uploads per person across two sessions and per company, no body read from outsiders and the company's minute, file reads per person, an Employee's 250 MB day on a task of their own, the owner's view and freeing (and every refusal), and drafts only on your own comment or note. Also the matrix coverage test and `upgrade-file-space.test.ts`. The space test now dates its filler files in the autumn, since the day's share counts files added in the last 24 hours.
- **Not verified here**:
  - The "Space for files" card was type-checked and built, not looked at in a browser.
  - Everything ran on PGlite (the upgrade test as an ordinary owner), not PostgreSQL 17. Timings are from this machine.
  - Two uploads by one person at once on a real PostgreSQL: the per-company advisory lock serialises them, as for the company's space.
- **Still to do**:
  - L1 (rest): bytes of removed files are purged only when the owner frees the space; no scheduled purge yet.
  - L4 (rest): drafts nobody posted are cleared only when the owner frees the space; no expiry after a day on their own, and the owner still can't see or remove one draft.
  - L5: the server keeps EXIF location and PNG text when a client skips the browser's redraw. Strip them on the server, or refuse pictures that carry them.
  - L8: a Viewer (`invoices:view`) sees no time-made invoices on a project page, because `time_bills` needs `invoices:create` under row-level security. This hides too much; nothing leaks.
  - L2 (rest): see above.
  - I2: check in a browser that the web server passes the API's own CSP, `nosniff` and `Content-Disposition` on `/v1/*` file downloads.
  - I3: cap the PDF viewer's canvas height for pages with an extreme aspect ratio.
  - I4: a JPEG+ZIP polyglot is stored (harmless: fixed type, `nosniff`, sandbox). Walk every JPEG segment if wanted.
  - I5: CSV files download as sent. Neutralise formula cells (`=`, `+`, `-`, `@`) or warn before opening.
  - I6: removing every file of a files-only comment leaves an empty comment. Hide it, or show "files removed".
  - I7: project connections send the client's id, name and code without `clients:view`. Send the name only.

## 2026-12-17 · Roles set to common practice, edited by the owner

Ian, 17 Dec 2026 (Approvals AP-013): "align with what is considered as best industry practices for such softwares… figure out how each role should be aligned to what views and restrict it to that. This can be edited by the owner of the system, the super administrator."

- **What the defaults rest on**:
  - **Least privilege**: each role gets only what its job needs. Sources: NIST SP 800-53 AC-6; ISO 27001:2022 A.5.15, A.5.18 and A.8.3; CIS Controls v8 6.8; SOC 2 CC6.3.
  - **Separation of duties**: whoever records something doesn't approve or pay it. Sources: NIST AC-5; ISO A.5.3; SOC 2 CC6.3; usual accounts-payable and payroll controls.
  - **Privileged access stays with the owner**: roles, people and settings (ISO A.8.2).
  - **Minimisation for people's data**: Kenya Data Protection Act 2019, and the Data Protection (General) Regulations 2021.
  - **Role shapes**: as the common products split them.
    - Xero: Sales, Purchases, Viewer and Payroll admin.
    - QuickBooks Online: accounts receivable and accounts payable managers, reports-only, and custom roles.
    - Odoo: Billing, Bookkeeper, Accountant and Read-only.
    - BambooHR: Payroll admin (non-approver), and finance seeing workforce totals rather than salaries.
- **The standard roles** (`SYSTEM_ROLES`; "Sees / Works / Decides" on the Roles page):
  - **Owner**: everything, always. Can't be changed, by the app or the database.
  - **Accountant**: has the books, meaning sales, clients, money in, spend, petty cash, claims (approves and pays), journals, reports and month-end ticks. Sees projects, to bill time.
    - No longer has: payroll (see), pipeline (see) and starting projects.
    - Not given: paying bills, reversing money in, approving journals, closing or locking a month, people and pay, team and settings.
  - **Billing** (new): quotes and invoices, adding clients, seeing money in, billing a project's time.
    - Not given: crediting invoices or recording money in. Those stay with the Accountant, so one person can't take a payment and write the invoice off.
  - **Purchases** (new): records bills and adds suppliers. Not given: paying.
  - **HR**: people records and leave, and preparing payroll. Approving pay stays with the owner. Unchanged.
  - **Project manager** (new): projects, tasks and everyone's time; sees clients and the pipeline, to start a project from a won deal. No money.
  - **Sales**: leads, deals, follow-ups and adding clients. Unchanged. Sales still can't start projects; delivery does.
  - **Viewer**: reads the books (sales, clients, money in, spend, petty cash, claims, journals, reports), for an auditor or adviser.
    - No longer sees: pipeline and projects.
    - Now sees: journals.
  - **Employee**: nothing beyond their own record, payslips, leave, tasks, time and claims. Unchanged.
- **Settings › Roles** (`/settings/roles`; `services/roles.ts`; `routes/roles.ts`). For the person who registered the company only, not a partner holding the Owner role.
  - **Who can do what**: a grid of areas against roles, marking each as sees, works or decides. Then one row per role, with what it is, who holds it and how many duties to watch.
  - **Editing**: tick boxes worded as actions. Ticking any action in an area also ticks "see" for it; unticking "see" clears the area. The API refuses an action without "see". Only grants Axyon checks are offered (`EDITABLE_GRANTS`). `admin` appears only for the petty cash limit and the pipeline's stages.
  - **Grants nothing checks yet** (`RESERVED_GRANTS`) are kept as they were when the owner edits a role.
  - **Duties a role joins** show as boxes are ticked (`DUTY_CONFLICTS`):
    - **Guarded**: Axyon refuses the second step on the same record.
    - **Watch**: nothing stops it record by record.
    - **Privileged**: team and settings.
    - The default Accountant shows one of each kind except Privileged: vouchers are Guarded; crediting invoices while recording money in is Watch.
  - **Standard roles** keep their names and stay. "Reset to recommended" puts the defaults back.
  - **The owner's own roles**: they start empty or from another role (not Owner), and can be renamed. A role can be deleted only if nobody ever held it or was invited with it. Otherwise it stays on their record, and unticking everything does the same job.
  - **Audit**: every change records what was added and removed (`role.created`, `role.changed`, `role.renamed`, `role.reset`, `role.deleted`). Changes apply on the holder's next request.
- **Access review** (ISO A.5.18, SOC 2 CC6.3, CIS 6.8):
  - "Mark as reviewed" records `roles.reviewed` with each role and its holder count, after the owner confirms.
  - Home asks the owner to review every 90 days, once the company has a second member.
- **The database too** (migration 0024):
  - The triggers `roles_owner_only` and `role_permissions_owner_only` refuse anyone but the company's owner adding, changing or removing a role or a grant through the app.
  - They refuse everyone changing the Owner role or its grants, adding a standard role, renaming one, deleting one, or naming a role "Owner".
  - Migrations, and the provisioner creating a company, pass.
  - The app gets `delete` on both tables.
- **Separation of duties on bills** (new): whoever recorded a bill can't record paying it, unless they are the owner, as with journals and vouchers. The bill page says so instead of offering the button.
- **Approval limits, co-signed** (Ian, 17 Dec 2026, AP-014: "the 250,000 is okay if it doesn't touch bank… any other tenant can adjust this… only be changed by maybe the CFO or the accountant, and the change should be noted and co-signed"). `services/limits.ts`, Settings › Approval limits.
  - **The journal limit**:
    - starts at KES 250,000;
    - control accounts always need a second person, whatever the amount;
    - each company can change the amount.
  - **A change is two people's work**:
    - someone with the new `controls:edit` (the Accountant and the owner by default) proposes an amount with a reason;
    - someone else with `controls:approve` (the owner by default) co-signs or declines it;
    - the proposer may withdraw it;
    - one change waits at a time.
  - **Nobody co-signs their own.** Where the company's owner is the only person who can co-sign, the owner's change applies at once. It is recorded as made by one signer, and the Changes table shows it.
  - **Notices and audit**:
    - Home tells co-signers a change is waiting (`limit_change_waiting`);
    - every step is in the audit log (`limit.change_proposed`, `applied`, `declined`, `withdrawn`);
    - the new journal page and the journals list use the company's own limit.
  - **The database too** (0024, `guard_limit_change` and `guard_approval_limit`):
    - a limit is written only in the same transaction as a co-signed change, by the person who co-signed it;
    - a change is proposed only by someone allowed, as themselves;
    - it is decided once, by someone else allowed to co-sign, and never rewritten;
    - a one-signer change only by the owner when nobody else can co-sign.
  - **Range**: KES 0 (every journal waits) to KES 100 million.
- **Axyon's dots by default** (Ian, AP-014):
  - A company that hasn't chosen a background gets Axyon's dots, in Axyon's blue (#2D4BD8, the logo's colour).
  - Company look adds "Dot colour": Axyon blue (default) or the company's primary colour.
  - Companies with a saved look keep their choice of background. If they use dots, the dots turn Axyon blue until they pick their own colour.
  - Words on photos keep the soft glow (Ian: "I think we can keep the soft glow").
- **Space for files**:
  - The owner sets each person's daily share, from 10 MB up to the company's 2 GB; it is 250 MB when unset (Settings › Company details › Space for files).
  - Stored in `file_space_policy` with row-level security: everyone reads it, only the owner writes it. Changes are audited.
  - The company's 2 GB stays fixed: it is what hosting costs.
- **Migration 0024**:
  - Adds Billing, Purchases and Project manager to every company. A company's own role with the same name is kept, and no standard one is made.
  - Sets every standard role but Owner to exactly the defaults (`upgrade-backfill.test.ts` checks this against `SYSTEM_ROLES`).
  - Forward-safe: code from before 0024 never deletes roles or grants.
  - Rollback: revert the code. Leaving 0024 applied is harmless, because the old code only reads the roles.
- **For Ian**:
  - The Accountant no longer sees payroll or the pipeline. Give "See pay runs and salaries" back on the Roles page if your accountant files PAYE returns. "Download the PAYE, SHIF and NSSF files" is the export.
  - Partners holding the Owner role can't change roles; only the person who registered the company can.
  - Custom roles can't be named after a standard one.
- **Tests**: 901 before; see the pull request for after. New: `roles.test.ts`, covering:
  - the defaults, and owner-only access to the Roles page;
  - a change applying at once, and its audit;
  - refused grants and names;
  - reserved grants being kept;
  - custom roles, and deleting one with or without history;
  - the database guard, called directly as the app's role;
  - the review reminder;
  - the duty pairs;
  - the bill rule;
  - the daily share;
  - approval limits: proposing, withdrawing, declining and co-signing, journals following the new limit, the one-signer case, and the database guard.
  - Also: the access matrix covers the three new roles and the eleven new routes, and checks that `roles:edit` reaches the company's owner alone.
- **Not verified here**:
  - The Roles page was type-checked, built and opened on localhost, not tested with a screen reader.
  - Everything ran on PGlite, not PostgreSQL 17.
- **Still to do**:
  - Scoped grants ("own", "team") are still not enforced, and count for nothing.
  - The petty cash approval limit still changes with one person (the owner). Put it through the same co-signing.
  - Approval amounts per role (`approval_limit_minor`) are still unused.

- **Security review** (Fable, one round, `168d179`): Critical 0, High 1, Medium 1, Low 9, Info 8. Fixed in this pull request:
  - **H1**: 0024 created a temporary table, but production gives the migration owner no TEMP right (`deploy/postgres/bootstrap.sql`), so it would have stopped there. It now uses an array of `role:module:action` strings.
  - **M1**: the database now guards who holds a role (`memberships_guard`).
    - The app can no longer add a membership; joining runs as the provisioner.
    - An update changes only a role or a removal, never the owner's membership or one's own.
    - It needs `users:edit` or `users:delete`, and stays within the actor's reach.
    - The Owner role is given or taken by the company's owner alone.
  - **L1**: a stale limit change can now be declined.
  - **L2**: role names are plain Latin letters, digits and simple punctuation after NFKC, so no look-alikes or invisible characters. They can't be a standard role's name, and they are unique whatever the case (`roles_name_folded`).
  - **L3**: AI agents don't count as co-signers.
  - **L4**: someone's open invitations are revoked when they are removed or their role changes.
  - **L5**: the database refuses a bill payment by whoever recorded the bill (`bill_payments_duties`), the owner excepted, and pins the payment to the person recording it.
  - **L6**: the provisioner may add roles only to a company with nobody in it yet.
  - **L7**: invitations, role changes and removals take the company lock.
  - **L9**: a limit change's id is pinned too, and `file_space_policy.updated_by` must be the person writing.
- **Left as is** (review L8 and I1 to I8):
  - Bodyless state changes rely on SameSite=Strict and unguessable ids, as elsewhere.
  - The database guards read `app.user_id`. They stop application bugs, not someone with free SQL as `axyon_app`.
  - The owner can take `controls:approve` from everyone else and then change a limit alone. Every step is audited, and the owner is exempt from the journal limit anyway (I2).
  - Reserved grants come alive when exports are enforced; decide then (I5).
  - A delegated people manager can't give the standard Accountant role, because of its reserved grants. This fails closed (I8).

## 2026-12-17 · Library updates, to common practice

Ian, 17 Dec 2026 (AP-014): "For the libraries, updates to what's best according to industry best practices and standards." One pull request instead of eight from Dependabot.

- **Taken**:
  - **Small updates**: Next.js 16.4.6 → 16.5.0, lucide-react 1.81 → 1.88, the Inter font 5.3.0 → 5.3.1, Vitest 5.1.1 → 5.1.2.
  - **GitHub's own build tools**: actions/checkout v4 → v7.0.1 and actions/setup-node v4 → v7.2.0, still pinned to full commit hashes.
  - **Node.js 22 → 26**, in the images, in CI and in @types/node.
    - Node 26 became Active LTS on 28 October 2026, with support to April 2029.
    - Node 22 is in maintenance until April 2027.
    - Common practice is to run production on Active LTS.
    - The Mac copy already runs Node 26.
- **Held, with a rule in `.github/dependabot.yml`**:
  - **PostgreSQL 17 → 19 (Dependabot pull request 12).**
    - 19.0 came out on 19 November 2026. Common practice is to wait for the first minor releases, and to move a major by plan, with a tested dump and restore.
    - 19 also drops MD5 passwords and RADIUS.
    - 17 is supported to November 2029.
    - Plan the move with the hosting choice.
  - **PGlite 0.3.7 → 0.6.1 (in Dependabot's development group, pull request 9).**
    - 0.6.1 embeds PostgreSQL 19.0, so the tests would no longer run the same major as production.
    - Move it with production.
  - **TypeScript 5.9 → 7.0 (also in 9).** The native compiler is a separate, tested move.
- **Still to do**: plan the PostgreSQL move (17 → 18 or 19) with hosting; then lift the two holds.

## 2026-12-17 · Payroll rules from official sources, and Company look polish

Ian, 17 Dec 2026 (Approvals AP-015): build everything waiting; Axyon's payroll follows official sources until a CPA reviews it. On Company look: the save button "should be at the bottom so that after you've done reviewing everything, it can be easily seen that you're saving", and the dots "should also be customizable". Branch `axyon/payroll-rules`, migration `0025_payroll_rules.sql`. The research is `payroll_rules_2026-12.md` (17 Dec 2026, 13 gaps, D1 to D13).

### Payroll: what changed

The rule pack is now **`KE-PAYROLL-2026.03`** (`packages/ledger/src/rules/kenya-payroll.ts`), still `draft-unreviewed`. It replaces 2026.02 for the same months (February 2026 to January 2027): the law and the rates are the same; what changed is how Axyon handles the special cases. An approved run keeps the figures and the pack id it was approved with. A draft worked out again moves to 2026.03.

- **D2, non-residents.** A person's pay says whether they are resident in Kenya for tax (default: resident). Only residents get personal relief and insurance relief.
- **D1, a second job.** A person's pay says whether this is their main job or a second one (default: main). A second job gets no personal relief and is taxed at **35% of all taxable pay**. This is marked in the pack as "per KRA P10 template, accountant to confirm": the rate is what KRA's own P10 workbook applies to a "Secondary Employee", not a figure read in the Income Tax Act. The pay form and the pay run's notes say so, and the payslip shows the one rate. A person saved before with "no personal relief here" (which meant a second job) becomes a second job in the migration, so their PAYE goes up from the banded amount to 35%.
- **D5, disability.** A person's pay holds KRA's exemption certificate: its number and the day it runs out. With a valid certificate the first **KES 150,000** of the month's taxable pay is not taxed, taken off after the other deductions, as KRA's workbook does. The amount is confirmed from two official sources (below). A certificate counts for a month only if it is valid to the month's last day; one that has run out gives no exemption, and the pay run says so by name.
- **D6, post-retirement medical fund and mortgage interest.** Optional monthly amounts, deducted before tax up to **KES 15,000** and **KES 30,000**. They only lower the tax; Axyon does not take them from pay. A note field says which documents were seen; the employer keeps the documents.
- **D10, contracted-out NSSF Tier II.** A company setting on the Payroll page ("Where NSSF Tier II goes"). When on, each pay run owes Tier II (the employee's and the employer's) to the company's pension scheme on its own line (new account 2127, new payment kind), and NSSF's return file shows Tier I only. The setting changes where statutory money is sent, so **only the company's owner changes it**, in the API and in the database; everyone who sees payroll sees it. A change reaches a draft run when it is worked out again, and changes what the approver signs.
- **D3, the housing levy's due date.** The ninth working day of the following month, counting neither weekends nor Kenyan public holidays (14 Jan 2027 for December; 11 Feb for January). The pay run's "What this run owes", Home's calendar (the levy now has its own mark, with what is still owed on it) and the Payroll page all use it. PAYE, SHIF, NSSF and NITA stay on the 9th.
- **Public holidays** (`packages/ledger/src/rules/kenya-holidays.ts`): 2026 and 2027, each day with its basis (named in the Act, gazetted, or the Monday after a holiday on a Sunday). **Only certain days are counted.** The 2027 Idd days and the 2027 election day are listed as pending and not counted until gazetted: counting fewer holidays can only make a due date earlier, never later. For a year the list doesn't cover, Home shows the levy on the 9th (always early enough) and a pay run is refused anyway (no rule pack).
- **D11, rounding.** The housing levy return's total is rounded **up** to whole shillings; nobody's own amount changes. The run owes the rounded total, the journal posts it, and the employer bears the difference (under one shilling, to the employer's housing levy expense). A new "Housing levy" file follows sheet M of KRA's workbook and ends on the rounded total.
- **The P10 file** now carries each person's residential status, type of employee, disability (with the certificate number and the exemption), post-retirement medical fund and mortgage interest. Still marked "to verify".

### Sources (each checked 17 Dec 2026)

- KRA, *Step by Step Guide for the Simplified PAYE Return*. https://www.kra.go.ke/images/publications/STEP-BY-STEP-GUIDE-FOR-THE-SIMPLIFIED-PAYE-RETURN.pdf Read in full by the builder: personal relief "for the resident primary employees"; PRMF "up to Kshs. 15,000 per month"; mortgage interest "up to a maximum of Kshs. 30,000"; the fields of the return's employee sheet.
- KRA, *P10 return template* v26.0.9 (Excel workbook). https://www.kra.go.ke/images/publications/P10_Return_XLSM-26.0.9-Updated.xlsm Read by the builder: the macro `getTotalTaxPayble` (secondary employee, 35% from July 2023); sheet C (disability exemption 150,000, taken off after the other deductions); sheet M (housing levy total = ROUNDUP).
- KRA public notice, 11 Mar 2024, *Income Tax Exemption for Persons with Disability*. https://www.kra.go.ke/news-center/public-notices/2095-income-tax-exemption-for-persons-with-disability Read by the builder: the first KES 1,800,000 a year (150,000 a month); employers "should effect the tax exemption in the payroll".
- KRA public notice, 19 Dec 2024, *Amendments to PAYE Computation Pursuant to the Tax Laws (Amendment) Act, 2024*; KRA public notice, 6 Oct 2025, *Guidance on Employer Obligations in Applying Income Tax Deductions, Reliefs and Exemptions*; KRA public notice, 21 Mar 2024, *Collection of Affordable Housing Levy* (ninth working day); NSSF, *Notice to Employers: Year 4 (2026)*; *NSSF Act No. 45 of 2013*, s.21 (contracting out). Read for the research of 17 Dec, not again by the builder. Links are in the rule pack's source list.
- Public holidays: *Public Holidays Act* (Cap. 110), Kenya Law, version of 26 Apr 2024, https://new.kenyalaw.org/akn/ke/act/1912/21/eng@2024-04-26 (**not read**: the site answered without a page); WageIndicator Kenya, *Annual leave and holidays*, https://wageindicator.org/en-ke/work-in-kenya/labour-law/annual-leave-and-holidays (the days, the Sunday rule); Business Radar Kenya, *Kenya public holidays 2026 and 2027* (the dates; Gazette Notices 3955 of 18 Mar 2026 and 7653 of 25 May 2026, as it reports them); The Standard, 25 May 2026 (Idd-ul-Adha on 27 May) and March 2026 (Idd-ul-Fitr on 20 March); Citizen Digital, April 2024 (Mazingira Day). Links are in `kenya-holidays.ts`.

### Company look

- **Save.** "Save look" moved from the top right to a bar at the end of the form, with "Undo changes" beside it and what saving said in the same bar. While there are unsaved changes the bar stays at the bottom of the window (frosted; no motion with reduced motion). It is shown only to the owner or the brand manager.
- **Dots.** Dot size (small, medium, large) and dot spacing (tight, normal, airy), beside the dot colour, shown at once in the live preview. Stored in `company_branding` (`pattern_dot_size`, `pattern_spacing`, each with a check; defaults medium and normal are the look of 0024) and fed to the CSS through variables. Owner or brand manager only, like the rest of the look: the API, and the existing database trigger.

### Security

- No new module and no change to any role. One new route pair, `GET/PUT /payroll/settings`: read with `payroll:view`, written by the company's owner alone (403 before the body is read), both in `inCompany`, both in the access matrix.
- `payroll_settings`: row-level security enabled and forced; every member of the company reads, only the owner writes and only as themself; no delete; granted to `axyon_app` only.
- A disability certificate is health data. It lives on `employee_pay`, which only `payroll:view` and the employee themself can read (0016). The audit log says that someone's tax details changed, never what to.
- Nothing the client sends reaches CSS: size and spacing are one of three words, checked in the API and the database, and mapped to figures in the web.

### Migration 0025

New columns with defaults on `employee_pay` and `company_branding`; a wider check on `payroll_payments.kind`; the `payroll_settings` table; account 2127 for every company; column grants. Forward-safe: code from before it never writes or reads the new columns. `personal_relief` is kept in step for that older code. Rollback: revert the code and leave 0025 applied.

### Tests

918 before. New: `ledger/test/kenya-payroll-rules.test.ts` (each rule, the journal, the holidays, the dates around them), `api/test/payroll-rules.test.ts` (a person's tax details and every refusal; the settings by role, other company and the database as `axyon_app`; one pay run that uses every rule through to the journal, what it owes, the P10, NSSF and housing levy files and Home; the look; 0025 applied by an ordinary owner over existing pay), `web/test/payroll-rules.test.ts`. The count after is in the pull request.

### For Ian

- **A second job now pays 35% flat.** Anyone you had marked "not their main job" moves from banded tax without relief to 35% of taxable pay. An accountant should confirm the rule.
- **Insurance relief for a second job** is still given to residents (the brief names residence only). No screen collects insurance premiums yet, so nothing changes in practice.
- **A certificate that runs out mid-month gives no exemption that month.** The stricter reading; the pay run names the person so the renewed certificate can be recorded first.
- **Only the owner sets where NSSF Tier II goes.** Say if the Accountant or HR should too.
- **Unconfirmed holidays are not counted**, so a levy date may show a day early in March, May and August 2027 until the gazette notices are added. Paying on the day shown is never late.
- **The rounding of the housing levy** (under a shilling a month) is the company's cost, not taken from anyone's pay.

### Not verified

- The Public Holidays Act's own text, and the Kenya Gazette notices for 2026 (news and summaries only).
- Whether the mortgage limit of KES 30,000 is a month's (the guide doesn't say; the notice of 19 Dec 2024 and the research read it so).
- Where the simplified P10 sheet puts the exemption certificate number and the exemption amount (the older workbook's sheet C has them); the newer simplified workbook was not found.
- When contracted-out Tier II is due to the scheme (shown as "as your scheme's rules say"), and what NSSF's return should show for it.
- Whether a due date on a weekend moves (9 Jan 2027 is a Saturday). Axyon shows the 9th.
- The pages were type-checked and built, not opened in a browser (no dev server on the shared machine): the save bar, the dot controls, the pay form's tax section, the settings card.
- Everything ran on PGlite, not PostgreSQL 17.

### Still to do

Not fixed in this part, with the research's confidence and the question for the accountant:

- **D4, pension limit** (medium). PwC lists 30% of pensionable income beside KES 30,000; KRA's guide gives only KES 30,000. *Does Income Tax Act s.22A still carry a 30% limit, and should Axyon apply the lower of the two?*
- **D7, non-cash benefits, meals, per diem** (high). Not handled. *Which benefits do our clients give, and are the KES 5,000 rules (benefits taxed in full above it; meals exempt up to it) and KES 10,000 a day for per diem applied as KRA's guide describes?*
- **D8, gratuity** (high). Not handled. *How should the two exemptions (a contract of three years or more with gratuity up to 31% of emoluments; KES 360,000 a year into a registered scheme) be applied month by month?*
- **D9, NSSF base** (medium). The Act's "wages" leaves out fluctuating emoluments; Axyon uses all gross pay, overtime and bonus included. *Should NSSF be worked out on fixed pay only?*
- **D12, HELB becoming TEFA** (medium, news). No due date or liability type. *What is HELB's deadline today, and when does the Tertiary Education, Placement and Funding Act 2026 start?*
- **D13, minimum wage** (medium, news). Not checked against LN 108 of 2026. *Which wage order and area apply to each client, so Axyon can warn?*

Also:

- An accountant's review of the whole pack, the second-job rule first. The pack's `openQuestions` lists what to ask, including whether non-residents and second jobs still deduct pension before tax (KRA's older workbook allows it only to resident primary employees).
- Add the 2027 Idd days and election day when gazetted, and 2028's holidays with the next rule pack. NSSF Year 5 (from 1 Feb 2027) needs a new pack: February is refused until then.
- Leave still counts public holidays as working days (`leaveDays`); the list now exists to fix it.
- A screen for insurance premiums and other pension contributions (the rule pack already handles both).
- The look page drops unsaved changes when a logo or picture is uploaded (as before this change).

## 2026-12-17 · eTIMS connector (KRA OSCU), ready for each company's details

Ian, 17 Dec 2026 (Approvals AP-015): "get the eTIMS connector and everything so that when I'm ready, I just put in the information and continue." Branch `axyon/etims`, migration 0026. Built against a mock OSCU server only: **no call was made to any KRA address, from a test or from the build session.**

- **What it is.** Axyon talks to KRA's eTIMS through the Online Sales Control Unit (OSCU), system to system. Each company connects its own device. It is **Off by default**; nothing changes for a company until its owner turns it on.
- **Settings › eTIMS (KRA)**, for the person who registered the company only (not a partner holding the Owner role), like online payments:
  - Mode: Off, Sandbox or Production. A mode can be turned on only once its device is set up with the PIN, branch and serial number saved.
  - KRA PIN, branch ID (00 is the head office) and device serial number.
  - **Initialise device** asks KRA for the device's communication key. KRA gives it once; after that it answers "already initialised". So the owner can also **type in a key** from an earlier initialisation, with the control unit (SCU) ID.
  - **Test connection** makes one small lookup with the saved key and says what KRA answered.
  - KRA's addresses are editable, but only to https addresses on `kra.go.ke` (checked in the API, again in the database, and again before each call). Redirects are refused. So the key can go nowhere else.
- **The communication key**: sealed with SecretBox (AES-256-GCM, bound to the company and the mode) before it reaches the database; never sent to a browser, never in the audit log; opened only at the moment of a call. The database column takes sealed values only, and only the owner can write it.
- **KRA's codes on what a company sells.**
  - Each service in the services list can carry KRA's item classification, product type (service by default), packaging unit, quantity unit, tax type and country of origin, and gets a KRA item code (origin, type, units, then seven digits, as OSCU 4.19 says).
  - One shape for stock items later: `KraItemCodes`, `cleanKraItemCodes` and `nextKraItemCode` in `services/etims.ts`, and the same seven columns (`etims_item_class`, `etims_item_type`, `etims_pkg_unit`, `etims_qty_unit`, `etims_tax_type`, `etims_origin`, `etims_item_code`). The seven digits come from one counter per company (`etims_item_seq`), whatever kind of item.
  - KRA's code lists and item classifications are fetched and kept per company, with **Fetch from KRA**. Until then the lists printed in KRA's specification are used, and a classification code is typed by hand.
  - Invoice lines don't point at a service, so a line is matched to a service by its name. A line that matches none goes under the company's **default KRA item** (set by the owner). With no default, the invoice waits, saying which line needs codes.
- **Issuing.** While eTIMS is on, issuing an invoice or a credit note queues one row in `etims_submissions` in the same transaction as the document. If the row can't be written, the document isn't issued.
  - **One sale, one submission**: unique in the database. The sender claims a row for two minutes, calls KRA outside any transaction, then records the answer. Two senders never take the same row, and a submission KRA accepted is never sent again or changed.
  - **What KRA returns** is stored and shown on the invoice, on the client's link and on the PDF printed from either: receipt number, internal data, receipt signature, date and time, the SCU ID, and a QR code to KRA's receipt page.
  - **Failures stay queued**, with the reason in plain words. Trouble on KRA's side (no answer, a server error, an unreadable answer) is tried again after 1, 5, 15 and 60 minutes, then 6 and 24 hours. Anything a person must fix (a refused detail, missing codes, a missing rate) waits for them.
  - **Home** shows the owner and the Accountant how many documents haven't reached KRA, and how many went today. Sales › eTIMS lists them all.
  - **Send now** and **Retry** need `invoices:create`. Anyone who sees an invoice sees its eTIMS details.
  - **Credit notes** go through eTIMS only when their invoice did, in the same mode (KRA: a credit note is raised in the solution that issued the invoice). KRA's reason code is then required, and the credit note waits until the sale has reached KRA.
  - **Other currencies**: KRA takes Kenya shillings. An invoice in another currency is reported at the rate recorded on it, entered by a person as their own or as the Central Bank's for the day. Axyon never works a rate out; without one the invoice waits. Axyon issues only in KES today, so this is ready for when it doesn't.
  - **Sandbox and Production are kept apart**: each has its own key, its own numbers and its own address. A document queued in one mode is never sent in the other.
- **The sender for the background worker**: `runEtimsSender(deps)` sends what is due for every company; `sendEtimsQueue(deps, companyId)` for one. Nothing starts it from here: the worker (G2-02) registers it.
- **Manual mode stays.** Nothing existed for sales (only supplier bills carried an eTIMS number). Now an invoice or credit note can carry the number KRA's portal gave it, printed on the document, while eTIMS is off or for a document that didn't go through the connection.
- **Choices where KRA's documents are unclear**, all in one place in `services/etims-oscu.ts`:
  - **Addresses.** The specification gives `…/etims-api/` after the host; the Step-by-Step Guide leaves it out. The specification's is the default.
  - **Where the PIN, branch and key travel.** The specification lists them as request fields but leaves the key out of its samples, and has an error "There is no Header information". Axyon sends all three as headers, and the PIN and branch in the body too.
  - **The QR code's address** is not in KRA's published OSCU documents. The default is the receipt page integrators use (`…/common/link/etims/receipt/indexEtimsReceiptData?Data=` then PIN, branch and signature). It is editable.
  - **Amounts include VAT**, as in KRA's sample: a line's taxable amount is its total with VAT. Quantity and unit price are sent only when they multiply back to the line exactly; otherwise one unit at the line's total.
  - **Tax types**: standard B, reduced E, zero-rated C, exempt A; D (non-VAT) for every line when the company isn't VAT-registered. A VAT charge by a company that isn't registered is refused, not sent.
  - **Fixed values**: sale type N (normal), payment type 02 (credit), status 02 (approved), for sales and credit notes alike.
  - **People are not named to KRA**: the registration fields say "Axyon".
  - **Lists are fetched whole** each time, not only what changed since the last fetch.
- **Sources** (all read 17 Dec 2026):
  - KRA, "Online Sales Control Unit (OSCU) Requirements & Communication Protocols", version 2.0, April 2023: https://www.kra.go.ke/images/publications/OSCU_Specification_Document_v2.0.pdf (initialisation 3.3.1, code lists 3.3.2, items 3.3.3, sales 3.3.6, codes 4.1 to 4.19).
  - KRA, "eTIMS OSCU and VSCU Step-by-Step Guide", version 1.1, April 2023: https://www.kra.go.ke/images/publications/OSCU_VSCU_Step-by-Step_Guide-on-how-to-sign-up.pdf
  - KRA, "System to System Integration": https://www.kra.go.ke/business/etims-electronic-tax-invoice-management-system/learn-about-etims/etims-system-to-system-integration
  - The research note of 17 Dec 2026 (H-024 section 2) for the law: Tax Procedures Act s.23A, VAT Act ss.16 and 42, and KRA's guidance on foreign currency.
- **The database too** (migration 0026): every new table has row-level security enabled and forced, with the company policy.
  - Settings and devices: written by the company's owner alone; never deleted.
  - Submissions: queued only in the mode eTIMS is in, by the person issuing, with the right to; a credit note only with its sale; no delete; a sent row never changes, and can't be marked sent without what KRA returned.
  - The number from the portal and the rate: only by someone who issues (or credits) invoices, in their own name, and not once KRA has the document.
  - KRA's lists: refreshed by the owner or someone with `invoices:edit`.
  - `etims_companies_due()` gives the worker company ids only.
- **Rollback**: turn eTIMS off in the settings (nothing more is sent), or revert the code. Migration 0026 can stay applied: older code reads none of it, and `public_document` only returns one more key.
- **For Ian**:
  - To go live you need KRA's approval for OSCU on RADD's PIN, the device serial number, and RADD's VAT status on Company details. Then: save the details, Initialise device, Test connection, Fetch from KRA, add KRA codes to the services, try Sandbox, then turn on Production.
  - **Certification**: KRA certifies a system before it may issue in production, and a system issuing for other companies needs third-party certification (research note). The connector doesn't change that.
  - Billing can press Send now (they issue invoices), but only the owner and the Accountant see the count on Home.
  - Sandbox invoices are marked "test, not a tax invoice" on the document.
- **Not verified here**:
  - **Nothing was run against KRA's sandbox.** Every request and answer follows the published specification and a mock written from it. The first sandbox run may show differences, above all in the choices listed above.
  - The QR code's address, and whether KRA's page opens for it.
  - How KRA answers a second try of a sale it already has. Axyon treats "overlapped data" (994) and 921 as "check the portal", and never sends a second sale.
  - The pages were type-checked and built, not opened in a browser. Everything ran on PGlite, not PostgreSQL 17.
- **Still to do**:
  - A sandbox run with RADD's details, then KRA's certification.
  - The background worker calling `runEtimsSender` (G2-02 registers it).
  - When KRA has a sale but Axyon lost the answer, the receipt details can't be fetched (the published specification has no lookup for sales): the owner checks the portal. Decide then how to record them.
  - The catch-all item uses item numbers 9999901 to 9999905, kept aside from the counter.
  - Stock items (W1-D) take the same KRA fields; stock movements and purchases to KRA (OSCU 3.3.7 and 3.3.8) are not built.
  - The buyer's mobile number is not sent (clients' phones aren't on the invoice).
  - A link from an invoice line to its service, instead of matching by name.
  - Invoices in other currencies: only the rate and the reporting are built.

## 2026-12-22 · Gate 2 foundation: arrivals, money accounts and the background worker

Ian, 17 Dec 2026 (Approvals AP-015): "Build everything that is in waiting." Parts G2-01 and G2-02 of Fable's Gate 2 design (10 Dec 2026, sections 2, 9 and 11.2), with corrections C1, C3, C4, C5 and C7 of the waves 2 and 3 design (section 1.3). Branch `axyon/gate2-foundation`, migration `0027_arrivals.sql`. The 10 Dec design was written against `71439a3`; it was checked against `6aec9fc` and adapted where Gate 1's Money in had already moved (below).

- **Arrivals** (`services/arrivals.ts`). Money now has its own record, apart from what it paid.
  - One arrival for each real payment. Receipts (one per invoice paid) and client credits hang under it.
  - Every identifier known for a payment is kept on the arrival, cleaned to capitals and digits, and is unique per company within a scope:
    - `mpesa`: an M-Pesa code, whoever reported it;
    - `paystack`: our `AXP…` reference and Paystack's own id;
    - `wise`;
    - `bank:<money account>`: a bank reference, within the one bank account.
  - So the same M-Pesa code typed by hand and brought by a prompt is one payment (finding F2), and one transfer that pays two invoices is one arrival with two receipts (F3). "FT 123-456" and "ft123456" are now the same reference.
  - Each arrival keeps its evidence (a person typed it, rank 4; the provider confirmed it to Axyon, rank 1), its allocations (one per invoice or credit, with the journal entry), and its own timeline.
  - **Money never vanishes.** A hand-typed payment can still be reversed (Gate 1's reversal): its part is marked reversed, the arrival shrinks, and when nothing is left it is reversed and its references are free again. Money a provider reported can't be reversed away, in the API or the database.
  - `recordReceipt` and `settle()` write through arrivals. Nothing changes in what they post.
- **Where the design was adapted to today's code**:
  - Gate 1 already added Wise (1035), one-time keys, receipt numbers, reversals and "the same transfer paid this invoice too". The migration keeps all of it.
  - `app_can()` already exists (0015, 0021), so no new permission helper was made.
  - Received keeps one row per invoice paid, each now carrying its arrival ("One payment of KES 728,000 for 2 invoices"). One row per arrival waits for the arrival's own page (G2-07).
  - A second invoice paid by the same transfer must carry the same date as the first: one transfer arrives on one day.
  - A reference needs at least three letters or digits once cleaned.
- **Money accounts** (`services/money-accounts.ts`, `GET/POST/PUT /money-accounts`).
  - Every company has four: Bank (1010), M-Pesa (1020), Paystack (1025) and Wise (1035).
  - The owner can add another bank account or M-Pesa till. Axyon gives it the next free ledger account beside the first (1011 to 1019 without 1015, 1021 to 1024); the request never names one. Paystack and Wise are one each.
  - Only the last four digits of an account number are kept, and the audit log records only that they were given.
  - An account is archived, never removed, and not while it holds money or is the only one of its kind.
  - Owner alone (the person who registered the company, not a partner), in the API and by a database trigger (`guard_money_account`, like `assert_payment_owner`). Anyone with `payments:view` or `banking:view` can see them.
  - No page yet: Settings › Money accounts comes with statement import (G2-10).
- **The `banking` permission** (C3). Owner: everything. Accountant: view, create, edit. Viewer: view. Nobody else, and nobody but the Owner approves.
  - Only "see the money accounts" is checked today, so only that is offered in the role editor. Create and edit are kept as reserved grants until statements are built.
  - No duty pair is listed yet; "imports statements and marks them checked" belongs with reconciliation (G2-14).
- **The background worker, the one scheduler** (`worker.ts`, `jobs.ts`; C4).
  - Runs inside the API process, looking every 30 seconds for jobs that are due. It took over repeating invoice drafts: `startRecurringScheduler` is gone.
  - **One way to register a job**: a name, an interval, a "what is due" question and a handler run once for each company with something due.
  - **One runner.** A job is claimed in the database with one UPDATE and a lease. If the process dies, the lease runs out and another takes it.
  - **Least privilege.** Claiming, finishing and "what is due" run as a new database role, `axyon_worker`, which can read no table and may call only four narrow functions that answer with ids. The handler works as `axyon_app`, one company at a time, with no person set.
  - The handler is given `inCompany` rather than one open transaction, because the sweep asks a payment provider between steps and a transaction must never wait on the network.
  - **Retries.** A failed run is tried again after 30 seconds, then 1, 2, 4 minutes, never later than the job's own interval. A company or item that fails is picked up by the next run and never stops the others.
  - **An audit of each run** in `worker_runs`. Errors are kept by kind only (name and code), never the message.
  - `AXYON_WORKER=off` switches it off. It is on when unset, and off under tests. Anything else stops start-up.
  - Which companies have a repeating invoice due (`recurring_due_companies`) is now the worker role's question; the app role lost it.
- **The sweep of open payments** (`payments.sweep`, every 5 minutes).
  - A Paystack payment still open after 10 minutes is confirmed with Paystack and recorded; a day old and never paid, it expires. If Paystack can't be reached it stays open and is asked again.
  - An M-Pesa prompt whose callback was lost is confirmed with Safaricom after 2 minutes; past its window with no answer it expires; if M-Pesa had said "paid" and it can't be confirmed, a person checks.
  - At most 100 payments a run and 20 for any one company, least recently looked at first, a week back at most.
  - What it changes goes in the company's audit log (`payment.swept`).
  - **It does nothing while online payments are off on the deployment**, so Gate 1's setting still means no provider is ever called.
- **The database too** (0027).
  - Every new table has row-level security, forced, and composite keys so a row can't point into another company.
  - A person records money only by hand, in their own name, with `payments:create`. With no person set, only money a provider confirmed is recorded; a statement line can only wait for a person.
  - A confirmed arrival's parts must add up to it when the transaction commits.
  - An arrival's money, account and origin never change. References are released once and allocations reversed once, by someone with `payments:edit`.
  - TRUNCATE is refused on the new tables and on `payment_events`.
  - New accounts for every company: 2030 "Money received, not yet identified" and 4590 "Other income". 2025 and 2030 are now control accounts.
  - `client_credits` accepts Wise (C5), may have no invoice, and names its client from now on.
  - **Journal sources (C1).** The list is set to exactly the one the three wave 1 migrations agree on: today's, plus `other_receipt`, `bank_charge`, `refund`, `credit_applied`, `stock`, `asset`, `depreciation`. The ledger's `SourceType` matches. Nothing on main was outside it.
- **Existing payments.** The migration gives every receipt and credit its arrival, and stops if any is left without one or any doesn't add up. It posts nothing. Reversed payments become reversed arrivals. Two separate payments whose references only look alike are kept apart, the first holding the reference.
- **Races on real PostgreSQL (C7).** A new CI job, `races`, runs only the files named `*.race.test.ts`, one after another, on the PostgreSQL 17 image production pins. Two so far: the same reference recorded at the same moment (one arrival) with sequence numbers staying unique, and several processes claiming one job (one runs). Each file makes and drops its own scratch database. They skip themselves on the embedded database.
- **Deployment.** `deploy/postgres/bootstrap.sql` now makes `axyon_worker`. On a database made before 0027, an administrator runs it again first; otherwise the migration stops and says so. The start-up checks, `restore.sh`, `docker-compose.yml` and `docs/DEPLOY.md` know the fifth role and `AXYON_WORKER`.
- **For Ian**:
  - The sweep stays off while online payments are off. Recommended: keep.
  - Adding or changing a money account is the owner's alone, like online payment details. Recommended: keep.
  - One transfer paying two invoices must be recorded with one date. Recommended: keep.
  - The Accountant and Viewer now see the money accounts (name and last four digits).
  - With `AXYON_WORKER=off` on every API process, no repeating invoice drafts are made. Leave it on (the default) on at least one.
- **For the accountant** (through Ian): where 2030 and 4590 sit in the statements; they are draft, like the rest of the chart.
- **Tests**: 918 before, 956 after (951 pass, 4 race tests skip without a real PostgreSQL, 1 fails on main too: see Still to do). New: `arrivals.test.ts` (16), `worker.test.ts` (16), `upgrade-arrivals.test.ts` (2), and four race tests in `arrivals.race.test.ts` and `worker.race.test.ts`.
- **Not verified here**:
  - Everything but the race tests ran on PGlite. The race tests passed here on a scratch PostgreSQL 16; CI's job uses 17 and had not run when this was written.
  - No provider was called. Paystack and Safaricom are fakes in the tests.
  - The one line added to Money in was type-checked and built, not looked at in a browser.
  - Whether a Paystack M-Pesa payment's record carries the M-Pesa code (design P8).
- **Still to do**:
  - G2-03 onward: test payments kept out of the books (F1), the live switch, the inbox, statements, reconciliation, Wise.
  - Settings › Money accounts, and choosing the account on the payment sheet (the API takes `moneyAccountId` already).
  - Register the eTIMS sender (pull request 47) and the depreciation run with the worker, each with its own "what is due" function; show "last ran" to the owner (G2-03's checklist).
  - A payment recorded under its checkout id can still be typed in by hand before Safaricom's code arrives. It is now written to the audit log (`payment.possible_duplicate`) but not stopped.
  - The CI service image is pinned by hand to the one `deploy/docker-compose.yml` uses; move both together.
  - 0027 also re-states the checks on `document_events.kind` and `doc_type`: a later migration that changes them keeps this one's values.
  - One test on main has failed since 21 Dec 2026, apart from this change: `sales-sharing-team.test.ts` accepts a quote that expires on 20 Dec, and the database's accept function reads the real date. It needs one fix on main.

## 2026-12-22 · Products and stock, with purchase orders

Brief W1-D. Ian, 17 Dec 2026: "organizations that have inventory. How can we go about that? … this has to be a one-stop business management suite." Migration 0028.

- **A switch, off by default.** Settings › Company details: "We sell or hold goods".
  - While it is off, nobody in the company holds the `inventory` or `purchasing` rights, so every stock route answers 403 and no page, tab, role area or limit about goods is shown. A services firm sees no change.
  - Switching on makes one location, "Main store", and asks for the valuation method.
- **One catalogue.** A catalogue item is now a service, a stocked item or a non-stocked item.
  - Stocked items have a SKU, unit, sale and purchase price, VAT, income, inventory and cost accounts, a reorder level and quantity, and optional batch, expiry and serial tracking.
  - The KRA classification fields live on the same table and come from pull request 47 (`etims_item_class` and the rest, the `KraItemCodes` shape). This branch adds no second set.
  - An item's kind and tracking can't change once it has moved.
- **Locations.** Stock is held per item per location: a store, a shop, a vehicle, a site. A location with stock in it can't be closed.
- **Movements never change.** Every received, sold, transferred, adjusted, counted or returned quantity is one row; the role can read and insert, nothing else.
  - Quantities are whole thousandths, so 2.5 kg is exact. Values are cents.
  - Stock below zero is refused by the API and by a database trigger, unless the company allows it (off by default; owner only).
  - A deferred database check proves, at commit, that the value held per item equals the sum of its movements.
- **Valuation.** Weighted average by default, or first in first out; chosen per company and fixed at the first movement. Last in first out is not offered: IFRS for SMEs does not permit it.
  - With batches, the earliest expiry goes first.
  - The engine is pure code in `packages/ledger/src/stock.ts`, with no database in it.
- **Postings, all through `postEntry`, source `stock`.**
  - Goods received: Dr 1200 Inventory, Cr 2005 Goods received not invoiced.
  - Supplier's bill against an order: Dr 2005, Dr VAT, Cr Payables. The bill clears what the receipt put there.
  - Sale: Dr 5050 Cost of goods sold, Cr 1200, at the cost the method gives, when the invoice is issued. A credit note brings goods back at the cost they left at.
  - Count differences and write-offs: 5060 Stock adjustments and losses.
  - Opening stock: Dr 1200, Cr 3400 Opening balance equity. Owner only.
  - Locked periods are refused, also for moves that post nothing (a transfer).
  - New accounts 2005, 4050 Revenue: sale of goods, 5050 and 5060 are in the chart and added to existing companies.
- **Purchase orders.** Draft → approved → sent → part received or received → billed. Cancelled with a reason.
  - The person who raised an order can't approve it, in the API and in the database. The owner is excepted, as for journals.
  - Goods are received against an approved order, by the Storekeeper, who sees quantities and no prices. Receiving more than was ordered is refused.
  - **Three-way match.** A bill raised from an order is compared with the order and the receipts, line by line. Three flags: the price differs, more billed than received, more billed than ordered. Any flag holds the bill: it can't be paid until someone with `purchasing:approve`, other than the person who entered it, approves it with a note. The hold is in the API and in a database trigger on payments.
  - No tolerance: one cent or one unit of difference raises the flag.
  - A price difference, and VAT that can't be claimed, go to the item's cost account, not back into stock value.
- **Counts.** Start a count for a location, enter what is there, hand it in, approve it.
  - Differences post only on approval, at cost on the day.
  - Over the `stock_adjustment` limit (KES 10,000 unless the company sets another), someone other than the counter must approve, in the API and in the database. The owner is excepted. The limit is tested on the total value of differences, up or down, at hand-in.
- **Approval limits** now accept three keys: `journal`, `stock_adjustment`, `asset_capitalisation`. A company sees only the limits it uses.
- **Permissions.** `inventory` (view, create, edit, approve) and `purchasing` (view, create, approve).
  - New standard role **Storekeeper**: receives, counts, moves. No approvals, no prices.
  - Purchases raises orders and sees stock. Accountant views both. Viewer sees stock. The owner approves.
  - Money (cost, value, prices) is shown to people who can edit or approve stock, see reports or see purchase orders. Others get quantities.
  - Three duty pairs: approving your own orders (stopped), approving your own counts (watched; the limit decides), ordering and receiving (watched).
- **One visual.** The Stock page shows days of stock left per item, from the last 90 days' sales, linked to the table below. Items at or under their reorder level are marked. No tiles, no pie.
- **Home** shows orders to approve, bills that don't match their order, and counts waiting.
- **Journal source types.** The constraint and `SourceType` are set to the list agreed for migrations 0027, 0028 and 0029, so whichever lands last drops nothing. All 13 values on main are in it.

**Sources**
- IFRS Foundation, "IFRS for SMEs Accounting Standard, Educational Module 13: Inventories" (2026), https://www.ifrs.org/content/dam/ifrs/supporting-implementation/smes/2026-modules/module-13.pdf, checked 17 Dec 2026. Paragraph 13.18 (first in first out or weighted average; last in first out not permitted), 13.6 (cost of purchase includes taxes that can't be recovered), 13.20 (carrying amount expensed when sold), 13.19 (impairment).
- Separation of duties between raising, approving and receiving follows the roles decision of 17 Dec 2026 above (NIST SP 800-53 AC-5, ISO/IEC 27001 A.5.3).

**Tests.** 918 before. Added: 9 on the valuation engine, 23 on the API and database (each posting, both methods, approvals in both layers, the three-way match, stock below zero, another company, permissions), 6 on the web helpers; 31 routes and 8 pages in the access matrix; the upgrade backfill.

**Not verified**
- The pages were not opened in a browser. They typecheck and build.
- The tests run on PGlite, not PostgreSQL 17. The deferred constraint triggers are standard, but have only run there.
- No accountant has reviewed the postings.
- One older test fails on main since 21 Dec 2026, and so here: `sales-sharing-team.test.ts`, "lets the client accept once". Its quote is valid to 20 Dec 2026 and the database function reads the real clock. Nothing in this branch touches it. It needs its own small fix.

**For Ian**
- Price differences and unclaimable VAT on a bill go to cost of sales, not into stock value. That is the simpler of two accepted treatments; the standard counts unrecoverable tax as cost of purchase. Your accountant should confirm.
- No tolerance on the match, and no receiving above the order. Both are strict on purpose; say if a small tolerance is wanted.
- The Storekeeper role is created for every company, but shows only where goods are switched on.
- Purchase orders exist only for companies that hold goods. There is no amount limit on orders yet.

**For Theo (merging with 0027 and 0029)**
- `SourceType`, `ACCOUNTS`, `LIMIT_KEYS` and `limitsInUse`, `MODULES`, the access matrix and `lib/access.ts` each need both branches' lines.
- `catalogue_items_id_company` is made with `if not exists`.
- Once pull request 47 is in, put its `KraItemCodes` fields on the item form.

**Still to do**
- KRA classification on the item form (after 47).
- Choosing serial numbers on an invoice line, and the location per invoice, in the invoice form. The API takes both.
- Capitalising price differences into stock value.
- A purchase order document to send (PDF).
- Reorder suggestions that raise a draft order.
- Landed costs, more than one unit per item, assemblies, write-downs to net realisable value.
- The profit and loss label "Cost of delivering services" should read well for goods companies.
- Sample data for a goods company.

## 2026-12-17 · Fixed assets, equipment and vehicles

Ian, 17 Dec 2026 (AP-015): Axyon is to be a one-stop suite, so company equipment and vehicles belong in it; "5,000 and below is small items". Wave 1, brief W1-E. Migration 0029.

- **What it is**:
  - **The register.** Categories carry the depreciation method, a life or a rate, and their accounts. An asset has a tag (AST-0001 onward, or your own), a printable label with a code to scan, serial, location, condition, warranty and insurance dates, and who holds it.
  - **An asset starts from a bill line** ("Make this an asset"), so its cost in the register is its cost in the books. If the bill booked the line elsewhere, the cost is moved to the asset account, dated the bill. A line already booked to an asset account waits on the Assets page until it is registered. One line can become several assets of the same kind.
  - **From before Axyon**: the owner alone adds an asset with its depreciation to date. One opening entry against 3400, or nothing posted if the opening balances already hold it.
  - **The limit** is a co-signed approval limit, `asset_capitalisation`, KES 5,000 to start. More than the limit is an asset; the rest is a small item. The API and the database both hold it.
- **Depreciation**:
  - By whole months: a full month in the month of purchase, none in the month of disposal.
  - Straight line: what is left to charge over the months left. Reducing balance: the book value times the rate, over 12. A change of residual value applies from the next run, never backwards.
  - One run a month, in order, one journal dated the month's last day. **A month is run only once it has ended**, so nothing is posted to a date still to come.
  - Running a month twice changes nothing. An asset added late is caught up in the next run. A locked period refuses the run.
  - Only the latest run can be undone, by reversal, with a reason.
  - The worker can call `runDepreciation(sql, deps, actor, { month })`; scheduling it is still to do.
- **Starting lives** (straight line; the company can change them): computers 3 years, vehicles 4, furniture, machinery and office equipment 8. New accounts 1540 and 1545 for machinery.
- **Disposal** (sale or write-off): asked for with `assets:edit`, approved with `assets:approve` by someone other than the requester, the company's owner excepted. Depreciation is caught up to the month before; then cost and accumulated depreciation come out and the gain (4520) or loss (7020) is posted. VAT on a sale only if chosen. A disposal dated in a month already run waits until that run is undone.
- **Small items**: a list with no depreciation, held to the limit. Handed out and taken back like assets.
- **Custody**: one holder at a time, with the date and condition out and back; the history is kept. An employee sees what they hold on their own record. HR sees custody on an employee's record, not the register.
- **Leavers**: nobody is marked as left while they hold equipment. Only the company's owner can go ahead anyway, with a reason, which is kept.
- **Vehicles**: registration, logbook, inspection and service dates, service by mileage, odometer. A fuel log, optionally tied to one's own expense claim or a petty cash voucher. Trips by odometer, tied to a project and billable at the vehicle's rate a kilometre.
- **Home** reminds of insurance, inspection, service and warranty within 30 days (or overdue), and a service within 1,000 km; and tells an approver of disposals waiting.
- **Tax view**: book depreciation beside the capital allowances of the Income Tax Act's Second Schedule, by year. Rule pack `KE-CAPITAL-ALLOWANCES-2026.07`, marked **draft-unreviewed**, with its sources and open questions on the page. Axyon takes no tax position.
- **Who**: a new area, `assets`. Accountant: view, create, edit. Viewer: view. Owner: everything, and approves disposals. HR and employees: none of the register.
- **Why this way**:
  - **Names only.** Someone who keeps assets must choose an employee, but has no right to employee records. A names-only table (`employee_names`), kept by a trigger, gives them the name and nothing else.
  - **The database holds the rules too**: the limit, one charge per asset per month, runs in order, "nobody approves their own disposal", the leaver check, and an employee reading only their own custody rows.
  - **Ledger sources.** Three wave 1 migrations rewrite the list of ledger sources, and the last applied would drop the others' values. 0029 sets it to the one list all three agree on (waves 2 and 3 design, 1.3, C1), and uses only `asset` and `depreciation` itself. Main had no value outside that list.
- **Sources read for the tax pack** (17 Dec 2026): KRA's consolidated Income Tax Act as at 1 July 2026 (Second Schedule, paragraphs 1 to 3; section 15(2)(g)); KRA, "Investment Allowance on Capital Expenditure"; EY on the Finance Act 2025; PwC Kenya on the Finance Act 2026.
- **Still to do**:
  - An accountant reviews the tax pack and its five open questions (first-year apportionment, the accounting year, classes, small items, disposals).
  - Schedule the monthly run on the worker.
  - Put billable mileage onto invoices; a picker for the claim or voucher behind a fuel entry.
  - Moving an asset between categories, changing a cost, revaluation and impairment.
  - An asset bought without a bill; correcting a fuel or trip entry; sample data; attachments on assets.
  - Not yet run against PostgreSQL 17 (tests use PGlite), and the pages have not been opened in a browser.

## 2026-12-22 · Wave 1 joined

The five parts of wave 1 (pull requests 46, 47, 51, 48 and 50; migrations 0025 to 0029) are on one branch, `axyon/wave1`, merged in migration order with nothing rebased. This section records what was changed to make them work together. Each part's own section above still stands, except where this one says otherwise.

### What was changed while joining

- **Shared files take both sides.** `app.ts`, `permissions.ts`, `roles.ts`, `limits.ts`, `home.ts`, `invoicing.ts`, `clients.ts`, the chart's account names, the ledger's source types, `lib/access.ts`, `lib/api.ts`, Home, the rail's icons, the access matrix and this file.
  - Issuing an invoice queues it for eTIMS and takes its goods out of stock in the one transaction. A credit note carries KRA's reason and the goods coming back.
  - Settings › Approval limits: the stock part and the assets part each rewrote the page to list every limit. The assets part's page is kept (it shows every change that is waiting) and gained the stock limit's words.
  - A company always sees the journal limit and the asset limit, and the stock limit once it holds goods. (The stock part hid the asset limit until 0029 was in.)
- **The rate on a foreign-currency invoice is `fx_rate`** (design 1.3, C2). 0026's columns `etims_rate`, `etims_rate_source`, `etims_rate_date` and `etims_rate_by` are renamed in place to `fx_rate`, `fx_rate_source`, `fx_rate_date` and `fx_rate_by`, with their check (`invoices_fx_rate_complete`), guard (`guard_fx_rate`) and trigger (`invoices_fx_rate_guard`). The route that records it is still `PUT /invoices/:id/etims-rate`: wave 2 gives the rate its own home.
- **One scheduler** (C4). The worker runs four jobs and nothing else in the API starts a timer:
  - `recurring.drafts` and `payments.sweep`, as the Gate 2 part left them.
  - `etims.send`, every minute: each company with a document due sends its queue. The question "which companies have something due" (`etims_companies_due`, 0026) moves from the app role to `axyon_worker`, in 0027, the way repeating invoices' question did. The app role, which serves signed-in people, can no longer ask it.
  - `assets.depreciation`, four times a day: **it posts nothing.** A depreciation run is a journal, and the database lets only a person who may run depreciation make one (`guard_depreciation_run`), so an unattended run is neither possible nor wanted. The job asks which companies have a month ready (`depreciation_due_companies`, new in 0029: the company and the month, nothing else, for `axyon_worker` alone) and notes each such month once in the company's audit log, with no person named.
  - **Home says "Depreciation for <month> is ready to run"** to whoever may run it (`assets:edit`), with a link to the run. Home works this out from the books themselves, by the same rule as the worker's question, so the reminder is right even while the worker is off.
  - `axyon_worker` may now call six functions: claim, finish, and one question for each job. (Seven since the review: see M3 under Review and fixes.)
- **Kenya's public holidays** (C6): the ledger exports `kenyaPublicHolidays(year)`. It refuses a year it has no list for.
- **Goods carry KRA's codes.** Stock items are rows of the one catalogue, so they use 0026's seven columns as they are.
  - `POST` and `PUT /stock/items` take `kra` (the `KraItemCodes` shape) or `null`, from someone with `inventory:edit`. The codes are checked and the item code given by the eTIMS part's own code (`writeItemKraCodes`, shared with the services list). Goods are finished products unless said otherwise.
  - The item form has a "KRA codes, for eTIMS" section with the eTIMS part's picker. It shows for people who can read KRA's lists (`invoices:view`, as the eTIMS part set it); for anyone else the codes are left as they are.
  - A line that names its catalogue item goes to KRA under that item's codes, found by its id and not its name. A credit note's line follows the invoice line it credits.
  - **Goods with no codes are never sent as "other services".** The document waits and says which item needs codes, even when the owner has set a default KRA item.
- **Reach.** The command bar gained Stock and its four pages, Purchase orders, Tax view of assets, Approval limits, New item, New purchase order and New asset, each offered exactly when its page opens. The eTIMS queue is reached from Home, an invoice's eTIMS card, Settings › eTIMS and the command bar; it has no tab under Sales, because most companies have eTIMS off.
- **Deploying.** `docs/DEPLOY.md`, Updating: the first update that brings 0027 makes `axyon_worker` first by running `bootstrap.sql` again. The command given keeps the passwords out of that run, because the bundled Postgres container still holds the passwords it was first started with, and running the file as it stands would set the two logins back to them.
- **Sample data** (`npm run dev:seed`): a second bank account and M-Pesa till; eight assets across five categories, five in someone's hands; a vehicle with fuel and trips; three small items; depreciation for the two months before this one. A services firm gets no goods. `AXYON_SEED_GOODS=1` switches goods on and adds two more locations, ten items with KRA codes, a purchase order received and billed and one part received, three sales and a count handed in. All of it works with online payments off.
- **Tests that depended on the day they ran.** The eTIMS test expected the queue's day to be 17 Dec 2026; a queued row is stamped by the database's own clock, so it now expects the real day. The full access matrix (every route for every role) outgrew the default 30 seconds and has its own limit.
- **Library updates**, Dependabot's small ones: the Node image 26.15.0 (tag and digest), Next 16.5.1, Fastify 5.12.9, lucide-react 1.91.0, Inter 5.3.2, TypeScript 5.9.3. PGlite stays at 0.3.7 (held by plan).

### What more than one migration touches, and which holds the final version

| What | Touched by | Final version | Note |
| --- | --- | --- | --- |
| `journal_entries_source_type_check` | 0005, 0013, 0015, 0027, 0028, 0029 | 0029 | The three wave 1 migrations set the same 20 values, and `SourceType` in the ledger has the same 20 |
| `approval_limits_key_check`, `approval_limit_changes_key_check` | 0024, 0028, 0029 | 0029 | Both set `journal`, `stock_adjustment`, `asset_capitalisation` |
| `public_document()` | 0005, 0012, 0026 | 0026 | No later wave 1 migration re-creates it |
| `document_events_doc_type_check`, `document_events_kind_check` | 0005, 0012, 0027 | 0027 | 0026, 0028 and 0029 add no kind of document event |
| `receipts_channel_check`, `client_credits_channel_check` | 0002, 0006, 0012, 0027 | 0027 | Wise credits (C5) |
| `receipts_reference`, `client_credits_reference` (indexes) | 0002, 0006, 0012, 0027 | 0027 | References are now unique on the arrival |
| `recurring_due_companies()` (who may call it) | 0019, 0027 | 0027 | Moved from `axyon_app` to `axyon_worker` |
| `etims_companies_due()` (who may call it) | 0026, 0027 | 0027 | Moved from `axyon_app` to `axyon_worker`, at joining |
| `payroll_payments_kind_check` | 0016, 0025 | 0025 | |
| `catalogue_items` (columns and column grants) | 0004, 0026, 0028 | each adds its own | 0026 the KRA columns, 0028 the goods columns; neither touches the other's |
| Standard roles' grants (`role_permissions`) | 0024, 0027, 0028, 0029 | each adds its own | Every backfill only inserts what is missing. None deletes |

`guard_limit_change`, `guard_approval_limit`, `app_can` and `app_company_id` are not re-created by any wave 1 migration. No wave 1 migration uses a temporary table.

`upgrade-backfill.test.ts` now also takes a database at 0024, with two companies, through 0025 to 0029 one at a time: after each step nothing held before is gone, what was added is in that migration's own areas, and the end is exactly `SYSTEM_ROLES` (an owner's own edit to a standard role, and their own role called "Storekeeper", are left as they were).

### Review and fixes

One security review of the joined branch at 369a877 (22 Dec 2026): no Critical, 2 High, 4 Medium, 9 Low. It found no way to read or write another company's records. One fix round followed (22 and 23 Dec), a commit for each finding, each with a test that fails without it (`review-pr52-fixes.test.ts`, and `sample-data.test.ts` for L8). Where a part's own section above says otherwise, this is what holds.

- **H1, purchase orders.** An approver could rewrite a colleague's draft and approve it. An order now keeps everyone who has changed what it says (`changers`, added to by the database from the signed-in person, never by the writer, never shortened). Neither the raiser nor anyone on that list approves it. The registered owner keeps their exemption.
- **H2, stock counts and adjustments.** An approver could fill in and hand in a colleague's empty draft, then approve it. A count now keeps everyone who changed it and who handed it in. Above the stock limit none of them (starter, anyone who changed it, hander-in) approves it. Under the limit nothing changes; the owner keeps their exemption.
- **M1, the catalogue.** Stock routes answer "not found" for a service, and the services list's routes do the same for goods. KRA codes on goods need `inventory:edit`, on services `invoices:edit`. No route turns a service into goods. The database says the same, and Sales › Services lists services only.
- **M2, the worker.** Jobs run on their own, so a slow provider holds up no other job, and a job never overlaps itself. Every run has a time budget (eTIMS: 40 seconds; otherwise half the lease), shared evenly between the companies with something due, and leaves the rest due. When KRA gives no answer at all, that company's pass ends for that run; nothing else is put off (see N2 below).
- **M3, the eTIMS outbox.** Only the sender marks a submission sent, through one database function that `axyon_worker` alone may call (`etims_record_sent`); it writes the audit entry in the same step. SQL run as the app's role can change only the sender's bookkeeping, needs `invoices:create` for it, and can hold a row for five minutes at most. `axyon_worker` may now call seven functions, not six. This holds against SQL run as the app's role only: see L9 under Still to do.
- **M4, stock half.** At commit the database checks that a transfer's movements add up to zero for each item, and that a movement names a goods received note, invoice, credit note or approved count that exists in the same company.
- **L1.** Adding an asset category, standard or not, needs `assets:edit`, as oneself. The standard ones are made when someone with `assets:edit` first opens the register, not by a Viewer.
- **L2.** The database refuses a depreciation run for a month that hasn't ended in Kenya's time.
- **L3.** Only the registered owner lets stock go below zero, in the API and the database. The goods switch and the valuation method stay with `settings:edit`.
- **L4.** The eTIMS Sandbox and Production addresses must be on different hosts, and neither on the other's published host.
- **L5.** A goods received note stores batch, expiry and serial numbers only as stock checked and kept them.
- **L6.** The owner's exemption for approving the match of a bill they recorded is removed: this file never listed it. One way out was then approved (N4 below).
- **L8.** The seed refuses `NODE_ENV=production`, and opens locked books only for a company it made itself: one whose creation record carries the seed's mark. A real company named in `AXYON_SEED_COMPANY` is topped up with what fits in its open months; the rest is left out and said.

**Second review, of the fix commits (23 Dec 2026).** Verdict: merge after N1 and N2. M1, M2, M3 and L1 to L6 were closed; H1, H2, the stock half of M4 and L8 partly. A follow-up round closed what it named:
- **N1 (the open part of H1 and H2).** Only the last changer was kept, so somebody else's later save cleared the person who had rewritten a draft. Everyone who changed it is now kept, as above, and the approval screens name them ("changed by A and B").
- **N2 (opened by the M2 fix).** One document KRA kept answering "try again" to held a company's whole queue, and "Send now" put every document off by a day. A failure is now its own document's: it keeps its own next try and the pass goes on. Only when KRA gives no answer at all does the pass end, for that run only. A document that never gets an answer goes after the others. "Send now" tries every queued document once and lengthens nobody's wait: only the worker's own tries set the back-off.
- **N3.** Companies take turns: each gets an even share of a run, longest-waiting first.
- **N6.** A claim is cut to five minutes by the database's clock instead of being refused when the API's clock runs ahead. Recording what KRA accepted refuses nothing: who may send is checked before sending.
- **N4, the owner's dead end after L6.** Ian approved the way out on 23 Dec 2026 (approval AP-020; first cited here, and still in a comment in `0028_stock.sql`, as AP-019, which is a different approval: merged migrations are not edited, so read that comment as AP-020): the registered owner may approve the match of a bill they recorded themselves only while no other active person holds `purchasing:approve`, with a note, recorded and shown as approved by one signer. Where another approver exists the owner is refused like anyone.
- **L8.** As above: the name was not enough, so the seed now goes by who made the company.
- The second review's own checks ran on PostgreSQL 16.16 set up like production. The follow-up's tests ran the same way once, and on PGlite.

Not fixed in this round, by decision (each is under Still to do):
- **M4, ledger half.** A guard on `journal_entries` by source. Older than wave 1; the next security change.
- **L7.** Database rules that trust what the writer declares.
- **L9.** One login holds every database role. A deployment matter, and a go-live requirement.
- **M4, stock half, what is left.** A movement must name a document that exists, but need not agree with its quantities.
- **N5.** Migrations 0026 to 0029 were edited in place.

Done differently from the review's suggestion:
- **L1.** The review suggested making the standard categories in the migration and at company creation. That needs a new right for the provisioner's role. One policy and one condition close the same hole.
- **L4.** No fixed list of hosts. KRA's addresses have never been called from here, and a wrong list would lock a company out.
- **M3.** The review suggested checks inside the app role's guard. A person who may issue invoices could still have invented a receipt, so marking sent was taken away from the app role altogether.

### For Ian

- **A bill you record yourself that differs from its order needs a second approver (L6), unless you are the only person who could approve it (AP-020, approved 23 Dec 2026).** Then you approve it alone, with a note, and it is kept as approved by one signer. Once anyone else may approve orders, that person must.
- **Someone who only sees assets no longer creates the standard categories (L1).** If a Viewer opens the register before anyone who keeps it, they see an empty list until the Accountant or you open it once.
- Depreciation is never posted by itself. Axyon reminds whoever may run it, on Home, once a month has ended.
- An invoice with goods on it waits for eTIMS until the goods have KRA codes. Nothing is guessed for them.
- With the worker switched off on every API process, documents reach eTIMS only when someone presses Send now.

### Not verified

- **Nothing was opened in a browser.** The pages typecheck and build. The item form's KRA section, the Approval limits page as merged, and Home's new reminder have not been looked at.
- **PostgreSQL 17 runs only the race tests** (in CI). Everything else, the five migrations in order included, ran on PGlite.
- **No call was made to KRA**, Paystack or Safaricom. KRA is a function in the joined test.
- **The `bootstrap.sql` command in DEPLOY.md was not run** against a real container. It is written from reading the file and the compose set-up.
- **Money from selling an asset** goes to the bank or M-Pesa account by journal (source `asset`), with no receipt and so no arrival. 0027's guards cover receipts and client credits, and are not broken by it, but that money is not yet in Money in's record of what arrived.
- The security design of the joined branch was reviewed once, and the fix commits a second time (Review and fixes, above). The follow-up to the second review (N1 to N6, AP-020, L8) has not been reviewed.
- Whether the real KRA ever answers one document "try again" every time, or times out on one, is not known: KRA has never been called. N2's handling is tested against a made-up KRA.
- The review ran on PostgreSQL 16. The fixes ran on PGlite, and once on a scratch PostgreSQL 16 set up like production (schema owned by a role that is not a superuser, the API on its own login). PostgreSQL 17 runs only the race tests, in CI.
- M2 was found by reading and is tested on a test clock with a made-up KRA. No real slow provider was used.

### Still to do

Collected from the five parts, without repeats. What this joining did is left out (the worker's jobs, KRA codes on the item form, sample data).

- **Reviews**: an accountant's review of the payroll pack (the second-job rule first, then D4, D7, D8, D9, D12 and D13 above), of the capital allowances pack and its five open questions, and of the stock postings (price differences and unclaimable VAT go to cost of sales).
- **eTIMS**: a sandbox run with RADD's details, then KRA's certification. Recording receipt details when KRA has a sale and Axyon lost the answer. Stock movements and purchases to KRA (OSCU 3.3.7 and 3.3.8). A link from every invoice line to its service, instead of matching by name. Issuing in other currencies (only the rate and the reporting are built; part FX-2 gives the rate its own route).
- **Gate 2**: G2-03 onward (test payments kept out of the books, the live switch, the inbox, statements, reconciliation, Wise). Settings › Money accounts, and choosing the account on the payment sheet. "Last ran" for each job, shown to the owner. A payment typed in by hand before Safaricom's code arrives is audited, not stopped. An arrival for money from an asset's sale.
- **Stock**: choosing serial numbers and the location on an invoice line in the form (the API takes both). Capitalising price differences into stock value. A purchase order to send as a PDF. Reorder suggestions that raise a draft order. Landed costs, more than one unit per item, assemblies, write-downs. The profit and loss label "Cost of delivering services" for goods companies. A way for people who edit stock but don't see invoices to pick KRA codes.
- **Assets**: billable mileage onto invoices; a picker for the claim or voucher behind a fuel entry. Moving an asset between categories, changing a cost, revaluation and impairment. An asset bought without a bill; correcting a fuel or trip entry; attachments on assets.
- **Payroll and the look**: 2027's Idd days and election day when gazetted, 2028's holidays, and a new pack for NSSF Year 5 (from 1 Feb 2027; February is refused until then). Leave still counts public holidays as working days: `kenyaPublicHolidays` now exists to fix it. A screen for insurance premiums and other pension contributions. The look page drops unsaved changes when a picture is uploaded.
- **Security, from the two reviews of pull request 52**:
  - **Go-live requirement: separate database logins for the worker and for the app (L9).** Until the worker and the app have separate database logins, the app login can become the worker role, so M3's protection holds only against SQL run as the app role. Proven by the second review: in a Viewer's transaction, `SET LOCAL ROLE axyon_worker`, clear the person, call `etims_record_sent`: accepted. Separate logins are a go-live requirement.
  - **Next security change after wave 1: a guard on `journal_entries` by source (M4, ledger half).** Proof, on PostgreSQL 16 as the app's role: an Employee with no grants inserted a balanced journal (Dr 5060, Cr 1200) with source `stock`, then `asset`, then `depreciation`, and each committed with no movement, asset or run behind it. Journals have had no permission guard since 0001; the guard should map each `source_type` to the grant that may post it.
  - Database rules that trust what the writer declares (L7): a count's value per line, a bill's `match_status` on insert, a capitalised line's cost, and the writers of `etims_item_seq` and `etims_registered_items`. Each needs direct SQL and a right the person already holds.
  - A stock movement must agree with its document's quantities (M4, stock half, what is left; the same class as L7). Today the document must exist, and a count be approved, but by SQL Billing wrote `sold` -5 against a real invoice with no goods on it, the Storekeeper `received` +500 against a goods received note for 10, and an approver `adjusted` -30 against a count approved earlier. Tie the movement to a document written in the same transaction, within its lines.
  - Migrations 0026 to 0029 were edited in place by both fix rounds (N5). A development or preview database that ran them before must be rebuilt: it refuses to migrate ("has changed since it was applied"). Production has none of them. After the merge, changes go in new migrations.
  - A person who may issue invoices can still put a queued eTIMS document off by SQL (`next_attempt_at`); "Send now" by anyone with the same right undoes it.
  - Approving a purchase order or a count names the version the approver saw. Today a draft changed between reading and approving is approved as changed; the last changer is on record and can't be the approver.
  - A process killed while the seed has the books open leaves them open (L8). Development only; the unlock is in the audit log.
- **Running it**: PostgreSQL 17 for the whole suite, not only the races. A browser pass over every new page. The CI database image is pinned by hand to the one `deploy/docker-compose.yml` uses: move both together. Theo closes Dependabot's pull requests 40 to 45 once this is merged (41 only in part: PGlite is held).

## 2026-12-23 · W2-01 messages out and notices

Section 2.4 of the waves 2 and 3 design. Branch `axyon/w2-mail-pre`, migration `0031_messages_out.sql`. Decision W2-D1 stands on Theo's recommendation: mail goes out through the company's own mail server.

### Plan

**Tables** (each with row-level security forced and `company_id`, except the two lists of kinds)

| Table | What it holds | Who reads and writes (app role) |
| --- | --- | --- |
| `mail_settings` | mode, host, port, username, sealed password, sender, reply-to, `verified_at`, a version | The company's owner alone, by policy and guard. No SELECT on `password_sealed`, no write to `verified_at` or the version |
| `message_kinds` | the closed list of kinds, whether a kind carries a token, and the permission a person needs to queue it | Read only. A later part sets its own kind's permission in its migration; until then only the owner or system work may queue it |
| `outbound_messages` | the outbox | Insert; update of `status` alone. Read by the owner and by whoever queued it, never the body or the token. No delete, no truncate |
| `notice_kinds` | the closed list of notices, and whether a person's action may raise it | Read only |
| `notices` | what a member is told on Home | Insert for an active member of the company; read and mark read only one's own (`user_id = app_user_id()`) |

**Guards**
- `guard_mail_settings`: owner only, never removed. A changed host or username needs the password typed again, so a saved password can't be pointed at another server. Any change to the connection clears `verified_at`.
- `guard_outbound_message`: stamps who and when; a person needs the kind's permission; the app role may move a message draft to queued, held or failed to queued, queued to held, and any unsent one to cancelled. Nothing while it is being sent. Queueing asks `mail_admit` (mode, 500 in a day, 10 to an address in an hour, counted under the company's lock) and becomes `held` when refused. The token is wiped the moment a message is not queued.
- `guard_notice`: active member, allowed kind, `read_at` set once.
- After triggers: turning mail off holds what is queued; a message held by a limit, or failed for good, tells the owner once.

**Functions for `axyon_worker` alone**: `mail_companies_due` (ids), `mail_claim` (one message and what is needed to send it, held five minutes by the database's clock), `mail_record_sent` (never refused for a late claim), `mail_record_failed` (only by the holder of the claim; 1, 5, 30, 120 minutes, then failed).

**Sending**: `Deps.mail.send`, a fake in tests; the real one resolves the host, refuses unless every address is public, connects to the address it checked, and insists on TLS with a valid certificate for the host's name. A fixed deadline for each message.

**Routes** (all under `/v1/companies/:companyId`)

| Route | Who |
| --- | --- |
| `GET`, `PUT /settings/email`; `POST /settings/email/test` | the company's owner |
| `GET /settings/email/messages`; `POST …/:messageId/send`, `…/:messageId/cancel` | the company's owner |
| `POST /notices/:noticeId/read` | the member it belongs to |

Home (`GET /home`) carries `forYou`. No new module.

### Sending a message

For every part that emails someone. Inside your own transaction, after your own `assertCan`:

```ts
const m = await queueMessage(sql, deps, {
  kind: 'signing_request', to: { address, name },
  related: { type: 'envelope', id },
  params: { document: 'Services agreement', sender: 'Ann' },
  path: '/sign/', secret: token,        // the link becomes <Axyon's address>/sign/<token>
});
```

- **It answers `queued`, `held` or `draft`.** `held` is not an error: email is off, or a limit is reached. The screen offers "Copy link" either way.
- **It takes the company's lock** (`lockCompany`'s own), and if your transaction is undone, the message is too.
- **The words live in `mail/layouts.ts`**, one layout for each kind. Change a kind's words there; never build a body elsewhere. What people typed goes in through `params`, as text. `path` is written in code, never taken from a request.
- **`secret` is the token itself.** It is sealed to the message, put in the text only as the message is sent, and wiped once it is sent, held, cancelled or failed. Keep only the token's hash in your own table. A message that had a token is never sent again: make a new token and a new message.
- **It ends.** Each kind has a life (`message_kinds.life`; the table is under "Review and fixes"), and past it the message is never sent. Give `sendBefore` when your token ends sooner. A token should live at least as long as its message can wait.
- **To whom.** The database checks that the address is one plain address, not that the company knows it. If your kind goes to a known contact, add that check in your own migration, as a trigger of your own on `outbound_messages`.
- **Permission.** A person may queue a kind only with the permission in its `message_kinds` row, which every kind but yours leaves empty (owner and system work only). Set yours in your own migration: `update message_kinds set person_module = 'invoices', person_action = 'create' where kind = 'statement';`. A new kind is a new row there and a new layout.
- `related` is for finding the message later. The database can't check that the record exists, so check it yourself.
- `draft: true` keeps it for a person to send; they send it by setting `status` to `queued`.

### Telling a member something

```ts
await notify(sql, { userId, kind: 'mail_failed', subject: { type: 'ticket', id }, params: { number: 'T-0012' } });
```

- It shows under "For you" on that member's Home until they open it or press Done.
- `params` holds ids and numbers only; the database refuses anything else. A name or a title never goes in.
- A new kind is a row in `notice_kinds` (`from_people` true if a person's own action raises it), a line in `NOTICE_KINDS`, and its words in `packages/web/lib/notices.ts`.
- Nobody but the member can read it back, the caller included: don't add `returning`.

### What was decided

- **The library is nodemailer 10.6.7**, exact version. Its connection and message builder only (`lib/smtp-connection`, `lib/mail-composer`).
  - Maintained (releases this week), no dependencies, no install scripts, its own types, published from its own repository with npm provenance. Licence MIT-0. Checked on npm on 23 Dec 2026.
  - **Not the newest on purpose.** 11.0.0 to 11.1.0 came out yesterday, within hours of each other. 10.6.7 is ten days old and npm's advisory list has nothing against it. The fixes since then are in parsing address lists and in fetching web content, and neither is used: addresses are checked by our own strict rule and passed as one plain value.
  - Writing SMTP by hand was the alternative. TLS upgrade, sign-in and message encoding are where such code goes wrong.
- **The mail server a company types in.** A public name only, ports 465 and 587, checked when saved and at every send. If any address it resolves to is private, loopback, link-local, metadata or otherwise special, nothing connects. The connection goes to the address that was checked, by number, so a DNS answer that changes in between changes nothing. The certificate is checked against the name, TLS 1.2 or later. On 587 nothing is said before TLS. 30 seconds in all for one message.
- **A saved password stays with its server.** Changing the host or username asks for the password again, in the API and the database. Otherwise whoever got into the owner's session could point the saved password at a server of their own.
- **Trying a message belongs to `axyon_worker` alone**: claiming, recording it sent, and recording a failure. The app role can't read a body, a sealed token or the sealed password.
- **Whose fault a failure is.** The message's own: it waits, the others go on. No answer at all, or a refusal before any message was named (the sign-in, the certificate): the company's run ends and the company waits; see "Review and fixes".
- **Turning email off holds what is queued**, and turning it on sends nothing old by itself. The owner can send a held or failed message from the log, unless it had a token.

**Different from section 2.4**
- A sixth state, `cancelled`, and a tenth kind, `mail_test`. The brief asks for cancelling and for a test message, and 2.4 has neither.
- `queueMessage` takes `deps` as well, for the sealing key and Axyon's own address.
- The kinds are two small tables and not check constraints, so that parts built side by side don't rewrite one list, and each can set its own kind's permission.
- The owner also gets a notice when a message fails for good.
- The day's limit counts the last 24 hours, not the calendar day.
- A test can be sent while email is off, so the owner can try the settings first.

**Tests**: 1,171 on wave 1's head, 1,211 with this part. New: `messages-out.test.ts` (29, most refusals also as the app role with plain SQL), `mail-sender.test.ts` (7, on the wire), `messages-out.race.test.ts` (2, on PostgreSQL) and the web app's `notices.test.ts` (2).

### Review and fixes

One independent security review of pull request 55 at `884ea9e` (23 Dec 2026): no Critical, no High, 3 Medium, 7 Low. It found no way into the network, no way across companies, and no exposed password or token. Each finding below has its own commit and a test. Where the text above says otherwise, this holds.

- **M1, silent servers.** Two companies whose servers never answered kept every other company waiting.
  - After no answer the company waits 1, 5, then 30 minutes (`mail_settings.paused_until`). The wait grows only when different messages go unanswered, so one odd message holds the others back a minute at most. An answer of any kind, a test that works or a changed connection ends it.
  - Companies go in the order the worker last turned to them, whatever their backlog.
  - A server is waited for as long as the company's share of the run, 15 to 30 seconds, until it lets Axyon sign in. A message on its way gets the full 30 seconds, because giving up then could send it twice.
- **M2, no end.** A sign-in link 30 days old was sent. Every message now has a `send_before`, set as it joins the queue and judged by the database's clock. Past it the message is failed as `EXPIRED` and its token wiped.

| Kind | Life | Why |
| --- | --- | --- |
| `mail_test` | 10 minutes | Someone is waiting at the screen |
| `portal_sign_in` | 15 minutes | The same; later it reads like phishing |
| `portal_invite`, `signing_request`, `signing_reminder` | 4 hours | A link that opens something: long enough for all five tries (2 hours 36 minutes), and little more |
| `ticket_received`, `ticket_rating` | 24 hours | News of the moment |
| `signing_done`, `ticket_reply`, `statement` | 48 hours | Still true and still wanted two days later, over a weekend's outage |

  - The two limits are counted again as messages are sent, by what was handed to the mail server. One over them stays queued until there is room or its time is up.
  - **What this does after a restore.** Anything older than its life never goes, whoever forgets `AXYON_WORKER=off`. **What it doesn't do:** a backup younger than a message's life still brings that message back, sent or cancelled since. From last night's backup that can be a ticket reply or a statement up to two days old, once more. So the rule in `docs/DEPLOY.md` stays.
- **M3, slow names.** Six slow names held up every other lookup in the API for 30 seconds. Mail servers are now asked for through `dns.promises.Resolver`, apart from the shared pool, every A and AAAA answer, cancelled at five seconds. The reviewer's own measurement went from 29.8 seconds to 4 ms. Saving and testing are limited to ten a minute for a person, over all companies; only the owner gets past the first check, so that is the company's limit too. A database connection that can't be had in ten seconds is now an error.
- **L1.** One answer for a mail server whose name leads inside and one that doesn't exist.
- **L3.** The database also refuses a text that isn't plain, a bare carriage return included. It still can't judge what a text says or whether the company knows the address: see Still to do.
- **L4.** The limits refuse to be counted in any transaction but read committed.
- **L5.** Only the outbox's own guard may ask `mail_admit`.
- **L6.** A refused sign-in or certificate is kept against the company, which waits as in M1. No message spends a try. The owner is told on Home (`mail_trouble`), and Settings › Email says what is wrong. This replaces the rule that each due message was recorded against that answer.
- **L7.** The worker waits two seconds for a locked row. A message that went but couldn't be recorded is remembered by the process, and recorded, not sent, when it is claimed again.

Done differently from the review's suggestion:
- M1's wait doesn't grow for one message that alone gets no answer (wave 1's N2).
- L3 suggested that the guard require an address the company holds. That is left to each kind's own part: signers and people who write in aren't contacts yet, and the table of contacts comes with W2-00.
- Mail servers named only in a machine's hosts file are no longer found. None should be.

### For Ian

- **W2-D1**: email goes through the company's own mail server until RADD Mail has its connector. Built that way. Recommended: keep.
- To switch it on for RADD: Settings › Email, with the mail server's name, port 465, the mailbox and its password. Type the password yourself; nobody else needs it.
- Every message ends with "Sent with Axyon" under the company's name. Recommended: keep for now; a company may want it off later.

### Not verified

- **No real mail server was used.** The sender was tested against a small SMTP listener inside the test, with a certificate made for the run. Whether RADD's own server accepts it is known only once the owner presses "Send a test message to myself".
- Nothing was opened in a browser. The pages typecheck and build.
- The race tests ran here on a scratch PostgreSQL 16; CI uses 17. The rest ran on PGlite, with the migrations applied by an ordinary role as in production.
- Whether production's network lets the API reach ports 465 and 587.

### Still to do

- The words of the portal, signing, ticket and statement messages are a first version: each part checks its own.
- **A message can go twice** if Axyon stops between the mail server's answer and recording it, or can't record it for five minutes and another process takes it. Every try carries the same Message-ID, but most mailboxes show both.
- **After restoring a backup**, messages queued at the time of the backup and still within their life would go out again. `docs/DEPLOY.md` now says to start restored data with `AXYON_WORKER=off`, in a drill and for real. Nothing enforces it.
- How long the outbox keeps addresses and texts (Data Protection Act, 2019): no clean-up yet.
- A refusal that will never change (an address that doesn't exist, reply 550) is still tried five times, as 2.4 says.
- Bounces that come back by email are not seen. Email in, SMS and HTML are out of scope (2.4).
- **L9 of wave 1, seen from here** (review L2): until each database role has its own login, SQL running as a member could take the worker's role, read a waiting message's address and text (the token and the password stay sealed), and record it sent without sending it. Close it before email is on for a real company.
- **An address the company knows** (review L3): the owner's SQL, or system work, can queue any text to any address from the company's own address. Each part whose kind goes to a known contact adds its check.
- `related` has no check in the database that the record exists: each part adds its own.

## 2026-12-23 · W2-00 shared ground

The first part of wave 2 (design, section 2.3). Migration 0030. Every other wave 2 part starts from it. Built on `axyon/w2-ground-pre`, from wave 1's head, before wave 1 merged.

### The plan (written before the code)

**Tables**
- `client_contacts` (new): company, client (composite key), name (1 to 120), email (lower case, optional), phone, job title, `is_primary`, `gets` (a set from `quotes`, `invoices`, `statements`, `tickets`), `archived_at`, `created_by`, times. One live primary for each client. No email twice among a client's live contacts.
- `attachments` gains `client_id`, `invoice_id`, `quote_id`, `bill_id`, `supplier_id` (composite keys), `ticket_id` and `ticket_message_id` (columns only: SD-1 adds the keys with its tables) and `in_library`. A file hangs on exactly one of the eleven records, or is in the library.
- `journal_entries_source_type_check`: wave 1's 20 values and `fx_revaluation`; `SourceType` the same.
- The approval limit keys are **not** touched here: branch `axyon/controls-pre` owns them.

**Guards and grants**
- `client_contacts`: row-level security enabled and forced, `company_isolation`; `axyon_app` may select, insert, and update only the columns that change. No delete, and `TRUNCATE` refused.
- `guard_client_contact`: adding needs `clients:create`, as oneself; changing needs `clients:edit`; whose record it is never changes; an archived contact never changes; making someone the main contact, or choosing what they get, needs `clients:edit`, except for the contact the mirror writes for a client created in the same transaction.
- `keep_primary_contact`: choosing a new main contact steps the old one down in the same statement; the main contact can't be archived while the client has other people.
- **The mirror is in the database, both ways**: `clients.contact_name`, `email` and `phone` follow the main contact, and editing them on the client changes the main contact. So the client form, an import, a converted lead and the seed all keep working, and none can drift.
- `attachment_parent_visible`, `_addable`, `_editable` take every parent; the three policies use them. The old four-parent versions go. `guard_attachment_update` is re-created once: as before, and the record a file is on never changes.

| File on | See | Add | Remove |
| --- | --- | --- | --- |
| Client | `clients:view` | `clients:edit` | whoever added it, or `clients:edit` |
| Invoice, quote | `invoices:view` | `invoices:create` | whoever added it, or `invoices:edit` |
| Bill, supplier | `bills:view` | `bills:create` | whoever added it, or `bills:edit` |
| Ticket, ticket message | nobody until SD-1 | nobody until SD-1 | nobody until SD-1 |
| Library | `documents:view` | `documents:create` | `documents:edit`: nobody holds these until DOC-1 |

**Routes** (under `/v1/companies/:companyId`)

| Route | `assertCan` |
| --- | --- |
| `GET /clients/:clientId/contacts` | `clients:view` |
| `POST /clients/:clientId/contacts` | `clients:create` (and `clients:edit` to make them the main contact or choose what they get) |
| `PUT /clients/:clientId/contacts/:contactId` | `clients:edit` |
| `POST /clients/:clientId/contacts/:contactId/primary` | `clients:edit` |
| `POST /clients/:clientId/contacts/:contactId/archive` | `clients:edit` |
| `GET`, `POST /attachments` with `on` = client, invoice, quote, bill, supplier | as the table above |

**Backfill**: one main contact for each client with a contact name or an email, FORCE on `clients` lifted inside the transaction as 0024 does, no temporary table. With an email and no name, the contact carries the client's own name and the client's `contact_name` stays empty, so nothing printed changes. A check stops the migration if any such client ends without its main contact.

### What was built

- **People at a client.** The "People" card on the client page: name, job title, email, phone, what they get, and which one is the main contact. Add, change, make main contact, archive. Each change is in the audit log.
- **Files** on the client, invoice, quote, bill and supplier pages, with the same card as projects and deals. The command bar finds them and opens the record. The three limits (10 MB a file, 250 MB a person a day, 2 GB a company) count them like any other file.
- **Journal source types**: 21 values in the check and in `SourceType`. Nothing posts `fx_revaluation`.
- **Sample data**: two or three people at each of the sample company's twelve clients, added once.

### Decided while building

- **The mirror is a pair of database triggers, not code in the API.** Four places write clients today (the form, the import, a converted lead, the seed). One rule in the database covers them all, and any part that comes later.
- **What the main contact gets, to start**: quotes, invoices and statements, which is what the client's one contact is sent today. Support requests are left off. Anyone added starts with nothing ticked. Nothing reads `gets` yet.
- **A client with only a phone number gets no contact**, as the design says. Their first person takes that number unless given another, so it is not lost.
- **The main contact is archived last.** While the client has others, someone else is chosen first. When the only person is archived, the client's contact name, email and phone go empty with them; the page says so before it happens.
- **Archived is final.** Someone who comes back is added again, and the old row stays as the record.
- **Someone who may add clients but not edit them** (Billing, Sales) can add people, who get nothing until someone who edits clients says so. They can't choose the main contact or what anyone gets, because both decide where a client's papers go. The contact that comes with a client they create is its main contact.
- **A client's email can't be set to one that another of its people already has**: Axyon says who has it, and to make them the main contact.
- **`PUT /clients/:id` now holds the client's row while it reads and writes it**, so saving the form can't write over a main contact chosen at the same moment.
- **A file on a client, invoice, quote, bill or supplier is posted at once.** Drafts stay for comments and notes; the check on the table now names the three records that take them.
- **The guard on files also refuses moving a file to another record**, though no role may write those columns today. SD-1 and DOC-1 will add grants near them.

### Review and fixes

One independent security review at dab322d (23 Dec 2026): no Critical, no High, 1 Medium, 8 Low; "merge after M1". A commit for each fix (M1 and L1 share one), each with a test that failed before it (`w2-ground-review.test.ts`, `upgrade-w2-ground.test.ts`, the web's `contacts.test.ts`). Migration 0030 was changed in place, before any merge.

- **M1, what people get.** Someone who adds clients but can't edit them could add any address to an existing client and tick everything. The API and the database now refuse any `gets` from them. The audit log keeps the email and phone of a person added, and of both people when the main contact changes.
- **L1, the "new client" exception** is now only the mirror's own row, for a client created in the same transaction.
- **L3, emails.** The database takes one plain address, in lower case, by the rule the API uses. That rule (`EMAIL`) is stricter than it was: commas, semicolons, quotes and angle brackets are refused everywhere it is used (clients, their people, imports, leads, employees, invitations). An older client email that is not one plain address stays on the client, its contact starts without one, and the migration says how many. `npm run migrate` now prints a migration's warnings.
- **L5, a client with no readable name** gets a main contact called "Main contact", and the migration says how many.
- **L6, clearing clears.** Clearing the contact's name on the client archives that person as they were. An email left behind stays the client's, under the client's own name, and gets what it got before. With name and email both cleared, nobody is the main contact, and the client's other people stay.
- **L7, an old form.** The client form sends only what was changed, and what it was opened with. If the main contact has changed since, a change to the contact, email or phone is refused, and the message says to open the client again. A caller that doesn't say what it read is taken at its word, as before.
- **L2, L4 and L8** change no behaviour: see For Ian and Still to do.

### Different from the design, section 2.3

- The approval limit keys, their defaults, page and tests are left to `axyon/controls-pre` (decided 23 Dec).
- The race-test CI job (C7) already exists. This part adds one file to it, `contacts.race.test.ts`.

### Tests

New: `w2-ground.test.ts` (people and files, by role, in the API and by direct SQL as the app role, and across companies), `upgrade-w2-ground.test.ts` (the backfill and its count check on a database at 0029, as an ordinary owner), `contacts.race.test.ts` (real PostgreSQL only). Extended: `upgrade-backfill.test.ts` (0030 changes no grant and no limit key), the access matrix (every new route and every new kind of file), `sample-data.test.ts`, the web's attachments test. In `attachments.test.ts`, the example of a record that takes no files was an invoice, which now does; it is a receipt now.

The full suite runs in CI on the pull request's head, with the race tests on PostgreSQL 17 there. The fix check of the review's fixes found one regression (N1: clearing the email of a main contact who goes by the client's own name answered 404, and by direct SQL archived that person). It is fixed: the "clearing clears" branch of `mirror_client_to_contact` runs only for a change made on the client itself, and `w2-ground-review.test.ts` holds the case.

### For Ian

- **Billing and Sales can add people to a client, but not choose the main contact or what anyone is sent.** Only someone who may edit clients can (you and the Accountant to start with), because the main contact's email is where invoices go.
- **Anyone who sees an invoice, bill or client sees the files on it.** The Accountant and the Viewer see all three. The Project manager and Sales also see and download every client's files, and so does Billing, with those on invoices and quotes. Purchases sees those on bills and suppliers. Something only you should see does not belong there.

### Not verified

- Nothing was opened in a browser. The pages typecheck and build.
- PostgreSQL 17 has not run this. On a scratch PostgreSQL 16, migration 0030 ran over 300 clients as an ordinary owner with no TEMP right, and the race tests passed. Everything else ran on PGlite.

### Still to do

- **The `clients` table has no permission guard in the database** (found by the review, older than this part). By direct SQL as the app role, a Viewer or an Employee can rename a client, change its payment terms and withholding flags, and add a client: proven. The API refuses all of it. It is taken up as its own security change: an audit that every table the app role can write has a permission guard, with a test that lists the tables.
- **L2: `client_contacts` can be read in the database by every member of the company**, like `clients` today. The API asks for `clients:view`. Both tables should be settled together, in that same change.
- **L4: the library is closed only because nobody holds a `documents` grant yet.** The grants table takes any area's name, so the owner could give one by direct SQL (the API refuses it). DOC-1 must close it properly when it adds the area.
- **FX-4**, the part that first posts `fx_revaluation`, registers its rule with the ledger guard being built on `axyon/controls-pre` (its heading here will be "Adding a journal source type").
- **SD-1** adds the foreign keys for `ticket_id` and `ticket_message_id`, their lines in the three `attachment_parent_*` functions (which say no until then), and decides how a file waits as a draft on a ticket.
- **DOC-1** adds the `documents` area, the library's pages, `library` to the API's list of what a file can be on, and re-creates `guard_attachment_update` next.
- Bringing in more than one contact for each client from a file; one place to see every file under a client (its invoices' and quotes' files are on their own pages).

## 2026-12-23 · G2-10 statement import

Part G2-10 of the Gate 2 design (10 Dec 2026, sections 5.1 to 5.5 and 9), as corrected by the waves 2 and 3 design (section 3.3). Migration `0044a_statements.sql`. Nothing here posts to the books or matches anything. The design reserved 0036; it became 0044a on 24 Dec because the help desk (0044) merged first and the runner refuses a file that sorts before one already applied. From here on, migration numbers follow the order of merging.

Built first on `axyon/gate2-statements-pre` and carried commit by commit to `axyon/gate2-statements-2` (from W2-00's head 54920e5), and from there to `axyon/gate2-statements` once W2-00 was on main, where it was checked against the design again and put right: the rows are now kept, a file is read before the company's lock, a closed page says so at once, and the pages were looked at on a phone and a desktop.

### The plan (written before the code)

**Tables** (each: row-level security enabled and forced, `company_isolation`, composite keys, no delete, `TRUNCATE` refused)
- `statement_profiles`: how one money account's file is read. A version for each save, never changed: the headings (the signature), the mapping, who saved it.
- `statement_imports`: one file brought in: account, profile version, file name, size and hash (as the browser says), hash of the rows (the server's), counts, dates, opening and closing balance, who and when, and, if withdrawn, who, when and why.
- `statement_lines`: one line at the bank: account, the import that first brought it, its place, date, value date, time, signed cents, balance, description, reference, the bank's own id, fingerprint, occurrence, state (`open`, `matched`, `set_aside`, `withdrawn`).
- `statement_line_seen`: a line met again in a later import, and its place there.
- `statement_import_rows`: the rows an import was read from, those left out included (design 9.1 and D5), cleaned as a line's text is. Phone numbers keep three digits, and account numbers four. No page or route shows them.

**Guards** (all as the app role; whoever did it and when are stamped by the database)
- Reading any of the five tables needs `statements:view`, by a row policy beside the company's own.
- A profile needs `banking:edit`. An import and its lines need `banking:create`. Both need `statements:view` as well. Withdrawing needs `banking:edit` and a reason.
- An import is written as `loading`, filled, then made `live`. At that step the database checks the counts, that the rows are kept, that every balance follows from the one before, that the file joins what the account already holds, and that no overlap disagrees. After it, nothing can be added. A `loading` import can't be committed.
- The database works out each line's fingerprint. Unique while live: account, fingerprint, occurrence; and account, rows hash. The company lock is taken by the database too, so two imports at once queue.
- A line never changes. Its only move is `open` to `withdrawn`, when no live import holds it any more.
- Hook for G2-12 and G2-14: `statement_import_held(import)` says why an import can't be withdrawn. It knows matched lines now; the checked period is added there.

**Grants**: `axyon_app` may select and insert on the five tables, update an import's status, counts and withdrawal columns, and a line's state. Nobody else.
`banking:create` and `banking:edit` leave the reserved list and appear in the role editor. Their defaults do not change: Accountant view, create and edit; Viewer view; approve the Owner's alone. `statements:view` is new (AP-025, under "Decided while building").

**Routes** (under `/v1/companies/:companyId`)

| Route | `assertCan` |
| --- | --- |
| `GET /statements` | `statements:view` |
| `GET /statements/:importId` | `statements:view` |
| `GET /money-accounts/:accountId/statement-profile` | `statements:view` |
| `PUT /money-accounts/:accountId/statement-profile` | `banking:edit` and `statements:view` |
| `POST /money-accounts/:accountId/statements/preview` | `banking:create` and `statements:view` |
| `POST /money-accounts/:accountId/statements` | `banking:create` and `statements:view` |
| `POST /statements/:importId/withdraw` | `banking:edit` and `statements:view` |

**The parser** (in the browser, in a Web Worker, no dependency): comma, semicolon or tab, guessed and changeable; quoted fields with line breaks and doubled quotes; all line endings; UTF-8 with or without its mark, else Windows-1252. Refused by content: PDF, Excel, anything binary. Limits: 10 MB a file, 5,000 rows, 40 columns, 500 characters a cell, 20 seconds.
**The server** checks again as if there were no browser: 5,000 rows, 40 columns, 500 characters a cell, 2 MB a body on two routes, signed in before the body is read; 20 checks and 6 imports a minute, and 10 imports an hour, for each person in each company.

**Reading rows** is one pure module, `packages/ledger/src/statement.ts`, used by the server to decide and by the browser to show "Read as". Money goes from text to whole cents with no floating point. A row that can't be read stops the import and is named with its reason.

**CSV out** is one helper, `packages/ledger/src/csv-export.ts`. Every download moves to it, and a test fails if any other file builds CSV.

### What was built

- **Sales › Statements** (`/money-in/statements`): the dates each bank and M-Pesa account's statements cover, as one picture linked to the table, and every statement with what it opens and closes on. Reached from the Sales tabs and the command bar.
- **Import a statement**: choose the account and the CSV file, say once which column is which, see every line and every problem by row, then import. The file is read in the browser and never sent.
- **One statement**: what it adds up to, its lines in the bank's order, search, a CSV download, and withdrawing it with a reason.
- **One CSV helper.** The six report downloads, the payroll returns and the import templates all use it now (finding F6 closed). The payroll returns ask it for a plainer form (S-M2 below). For the rest it quotes all text and puts an apostrophe before anything a spreadsheet could run: `=`, `+`, `-`, `@` and their full-width forms, also after spaces or hidden characters, and a leading tab or line break.
- **Sample data**: two bank statements that overlap by a week and one from M-Pesa, made from the payments the sample company already holds, plus a few lines the books don't have.

### Decided while building

- **Who sees statement lines: the Owner and the Accountant, not the Viewer** (Ian, 24 Dec 2026, AP-025, item 1). A line can show a salary or who paid.
  - It is a grant of its own, `statements:view`, in an area of its own as petty cash and approval limits are. The Roles page calls it "See bank statement lines", and the owner can give it or take it away.
  - Every statement route, page and command, the Sales tab, and the row policy on the five tables ask for it. `banking:view` now means the money accounts by name and last four digits, which the Viewer keeps (AP-017).
  - Importing, mapping and withdrawing need it beside `banking:create` or `banking:edit`. The Roles page ticks it with them, and the API refuses a role that has one without it.
  - Migration 0044a gives it to the standard Owner and Accountant roles of every company, and takes nothing away. A role of the owner's own does not get it.
- **Who may do what.** Importing needs `banking:create`. Saying how a file is read needs `banking:edit`, the first time too (the design's table said `banking:create`). So a role with only "import" can use a saved layout but not set one. The Accountant has both.
- **A first statement may start anywhere. After that each must join.** With balances, a new statement shares lines with one already held, or starts exactly where one ends (or ends where one starts). If not, Axyon says which days are missing and imports nothing. Withdrawing one from the middle can leave a gap; the picture shows it.
- **Where two statements overlap, the shared lines must be one unbroken run where they join.** Anything else means the bank changed something or it is the wrong account, and is refused.
- **Without a balance column** Axyon says it can't check for missing lines. An account's statements all have balances, or none has. A line on the first or last day that looks like one already held is shown, and the person confirms they looked.
- **A line stays while any live statement shows it.** Withdrawing one of two overlapping statements takes only the lines the other doesn't show.
- **A failed payment on an M-Pesa statement** is left out by its status, and listed. So is every total and "balance brought forward". A row is left out for its words only if it also has no date or no amount, so a payment to "Total Energies" is never hidden.
- **Phone numbers** in details and payer names keep their last three digits. On M-Pesa the reference is treated the same way, because the payer types it. A bank's reference is kept whole.
- **Text is stored as the bank wrote it**, `=` and all, except that hidden, control and direction-changing characters are removed (design 5.4). So a leading tab is gone before the text is stored; the CSV helper guards against one all the same.

### Different from the design

- **The bank's own id is not unique by itself.** M-Pesa is commonly understood to list a payment and its charge under one receipt number. The unique key is the id with the amount, so the charge is not lost as a duplicate.
- **The rows are kept cleaned, not letter for letter.** 9.1 asks for the rows as received and also for phone numbers to be cut. So the kept rows can't be hashed again to the stored hash, which is of the rows as sent.
- **"Can't be withdrawn" covers matched and set-aside lines only.** 5.5 also names a line with an arrival, and a checked period. Neither exists yet: G2-12 and G2-14 add them to `statement_import_held()`.
- **Limits by the minute** (20 checks, 6 imports) as other imports have, beside the design's 10 imports an hour.
- **`statement_line_seen` also keeps the line's place**, so the database can check an overlapping statement's balances from start to end.
- **Lines are placed and checked inside the company's lock; the file is read before it** (R19). The largest file allowed took 2 to 5 seconds in all on a busy machine, measured before reading moved out.

### Review and fixes

One independent security review at 2404a66 (23 Dec 2026): no Critical, no High, 2 Medium, 7 Low; "merge after S-M1 and S-M2". A commit for each, each with a test that failed before it. Migration 0044a was changed in place, before any merge.

- **S-M1, the bank's id without balances.** Where a file has no balance column, nothing else catches a line the bank changed.
  - An id already held with another amount, on days the file covers, is now a problem named by its row, and the database refuses it too. The way out is to withdraw the earlier statement. Only when the file no longer shows the held line: a charge added under the id of a line that is still there goes in (the reviewer's follow-up).
  - On other days it goes in, with a note naming the row and the earlier line.
  - A line with a bank id on the file's first or last day that looks already held is shown for the person to confirm, as lines without an id are.
- **S-M2, the payroll returns.** The PAYE, SHIF, NSSF and housing levy files are main's bytes again: no byte-order mark, quotes only where a cell needs them. `csvText` has an `upload` option for it, which only `payrollReturn` uses. The guard against formulas is the helper's own, which also catches a sign after a space; main's caught only a first character.
- **S-L1.** An import has exactly one line in each place.
- **S-L2.** The database takes no mapping for Paystack or an archived account.
- **S-L3.** Account numbers are cut to four digits in every kept row, not only above the headings. Dates, amounts, the bank's reference and the transaction id stay whole.
- **S-L4.** Phone numbers with dots or brackets, in pairs, or with no 0 in front are cut too. A 10-digit number starting 01 stays when the text calls it a reference ("Ref 0100012345"). In M-Pesa's own reference column it is still cut, because there it is more likely a phone.
- **S-L5.** Characters that show nothing (the tag block, Hangul fillers, the blank Braille cell, variation selectors) leave the stored text, and count as spaces before a sign in a CSV.
- **S-L6.** Importing, checking, mapping and withdrawing need the grant to see statements as well (`statements:view` since AP-025), because their answers say what the account holds.
- **S-L7, further than the review asked.** Reading the five statement tables needs that grant in the database, not only in the API: a line can show a salary. Work done for a company with no person set (the worker, and links Axyon makes in G2-12) still reads that company's lines and no other's. A later part that reads lines for a person needs that person to hold `statements:view`. To keep the largest import as quick as before (under a second on a scratch PostgreSQL 16), lines are checked once for each statement that writes them, not once each.

### For Ian

- **A transaction id may appear twice at the bank.** The design makes it unique for each account. Axyon makes the id and the amount unique together, because M-Pesa is understood to show a payment and its charge under one receipt number. Recommended: keep, and check it on a real export.
- **Changing how a file is read needs `banking:edit`,** the first time too. The design's table gave it to anyone who imports. The Accountant has both.
- **A gap stops an import.** With balances, December can't go in before November is complete if October is already there. Recommended: keep. It is the design's rule.
- **A statement is what somebody imported, not proof from the bank.** A CSV can be edited before it is imported. Axyon checks that the balances follow and records who imported it.
- **PDF and Excel files are refused**, with what to do instead. Excel comes with G2-15.
- **Settings › Money accounts still has no page.** The design gave it to this part once and to wave 1 once. Until it is built, a second bank account can be added only through the API.

### Not verified

- **No real statement from RADD's bank, or any bank, has been seen.** These are assumptions: the headings Axyon recognises, day-first dates, separate debit and credit columns, and all of the M-Pesa layout (headings, money out with a minus, the "Completed" status, the charge sharing a receipt number, newest first). A person confirms the columns the first time, so a wrong guess is seen, not imported.
- **The pages were looked at outside the running app**: the real pages in a throwaway bundle, in headless Chrome, with answers the API gave for the sample company, at 1320 and 390 pixels wide and in dark mode. The step that reads the file in a worker was replaced there. The build was read instead: the worker is a file from Axyon's own address, which the content security policy allows. Choosing a file in the running app, dropping one, Safari and a screen reader have not been tried.
- **PostgreSQL 17 has not run this.** The race tests passed on a scratch PostgreSQL 16; everything else ran on PGlite.
- **Whether a bank lists lines of one day in the order of its balances.** If one doesn't, its file is refused with the row named.

### Still to do

- **G2-12**: matching, arrivals from lines, and their reasons in `statement_import_held()`. With it, the duty pair "imports statements and confirms payments from them" (design 3.2), which would describe nothing today.
- **G2-14**: the checked period in `statement_import_held()`, lines before the opening date, the duty pair "imports and marks checked", and `banking:approve` in the role editor.
- **G2-15**: Excel files, and each bank's own layout, once RADD sends a sample from its bank and its M-Pesa portal.
- **Settings › Money accounts**: no part owns the page.
- **When the page gate of `axyon/click-fixes-2` is merged**: give `statements` and `importStatement` their words there. `components/ClosedPage.tsx` can then go, except on one statement's page, which has no entry in the page map.
- A phone or account number written in an unusual way is kept as it is: joined to a word (JOHN0712345678), a digit at a time, or in another script's digits. Only the forms the tests list are cut.
- **The payroll return files** stay as they were on main until one of each kind has been taken by its real portal.

### Tests

New: `statements.test.ts` and `csv-export.test.ts` (API and database), `statements.race.test.ts` (5, on real PostgreSQL), `upgrade-statements.test.ts`, and `statement.test.ts` and `statements.test.ts` in the ledger and web packages. Counts are in the pull request.
## 2026-12-23 · Sign-in: Ink and Echo, layered

Ian chose the design for the pages before the app, "Ink and Echo" with the motion "Layered Ink", on 23 Dec 2026, and approved the built page on 24 Dec 2026 (AP-024). This builds it from the designer's final reference.

**What it covers.** Every page in the shared frame (`AuthFrame`): sign-in, the second step (authenticator, recovery code, new phone), set-up, sign-up and invitations. Only the frame, its styles and two class names changed. What the forms send, check, say and where they lead is as it was.

**Decided**
- **Fixed colours.** The frame sets every colour token itself, so no company's colours and neither the light nor the dark setting reach these pages. The redrawn mark is used here and nowhere else.
- **Motion says nothing.** The script hears pointer moves, focus, clicks, and the page being hidden or brought back. It hears no key or input event and sees no value, error or answer. Tests hold this.
- **A pause button** (AP-026, RADD-DIR-01): the motion goes on for as long as the page is open, and WCAG 2.2.2 asks for a way to stop it. A small button in the picture's bottom right corner, after the form in tab order, holds the whole still and plays it again. The choice is remembered in this browser (cookie `axyon_motion`, sent back so the page arrives still; it says nothing about the person).
- **Less motion** gets the approved still, and no button. A hidden tab pauses. Before any script loads, the page is whole and the form is there.
- **The security policy is unchanged.** There is no library and no outside request.
- Styles are in `app/auth.css` (layout, colours, still) and `app/auth-motion.css`. The old frame's rules left `globals.css`.

- **The lines light outwards from the mark** (Ian, 24 Dec 2026, 08:15): as in the first motion, "Calm", with its own values. When the X and the dot are done, the mark takes a breath of light and one band of light leaves it, ring after ring; then every five seconds. The light is under the ink, so it shows through each ring wherever the ring has drifted.

**Where the design did not say, the closest choice**
- The lamp that crosses under the mark is dimmed from 0.5 to 0.2, so the outward light leads.
- The outward light fades out before the card. In Calm it also reached the rings above and beside it; Ian asked for nothing beside the form.
- The X, the dot and the slash are a drawing of their own over the innermost sheet and move with it. Drawn in the sheet itself, as in the reference, the X made the browser paint that ink again on every frame, and on a phone part of it could arrive late: for a moment the light stood bare.
- One band of light at a time. If a field takes focus or Continue is pressed while an echo is at the mark, only the sheets give. Later than that, the old echo fades, the ripple goes out, and the next echo waits for it.
- In a big window the picture grows and the form keeps its size. The reference enlarges the whole page, which would work against a visitor who zooms in.
- Up to 900px wide (the reference says 760px) the page takes the phone layout, as before: the words and the card no longer fit side by side.
- In a window up to 800px tall, the words under the mark sit 12 to 20px higher, for a margin at the foot.
- Forms longer than sign-in: in windows up to 960px tall the card is tighter, and on sign-up the company name and KRA PIN share a line. At 1280 x 720 a message on sign-up, set-up or a new account makes the page scroll a little (40 to 70px), with the button still in view.
- The sheets and the card arrive once in a visit. The X of the mark draws itself on every page (Ian, 23 Dec 2026, 21:43), whatever led there, and again when the browser's Back button brings a kept page back. Where a long form on a phone puts the mark below the fold, the X waits until the mark is in view.

**Checked** in Chrome at 1440 x 900, 1280 x 720 and 390 x 844. Frames of the motion taken at the same moments as the reference match it.

**Not verified**: Safari, Firefox, a real phone, a screen reader, and power use on a real graphics card. On a machine with no graphics card, the moving page took about one whole processor core in Chrome (96%; the designer's reference 104% in the same run); still or hidden, about 1%.
## 2026-12-23 · The ledger guard, the Accountant's view of pay runs, and petty cash under the co-signed limit (AP-017)

Three controls Ian approved on 23 Dec 2026 (approval AP-017), in one migration, `0029a_ledger_guard.sql`. Built on wave 1's head before it merged (branch `axyon/controls-pre`), then moved onto main.

1. **The ledger guard.** The database now refuses a journal entry unless the thing it records stands behind it. This closes M4's ledger half from the security review of pull request 52, and what was left of its stock half.
2. **The Accountant sees pay runs again**, to read only.
3. **The petty cash limit is a co-signed approval limit**, like the journal, stock and asset limits.

### The migration's name: `0029a_ledger_guard.sql`

- **Why a letter.** The migration has to run after wave 1's last (`0029_assets.sql`) and before wave 2's first (`0030_…`), because wave 2's migrations register journal source types with the guard it creates. Wave 2 owns 0030 to 0053 and wave 3 0054 to 0066, and nothing that exists is renumbered. No four-digit number is left between 0029 and 0030.
- **What read migration names, and what was found** (every place was read):
  - `packages/db/src/index.ts` lists the files with `readdirSync().sort()`: by code unit, so `0029_assets.sql` < `0029a_ledger_guard.sql` < `0030_…` (`_` is 0x5F, `a` is 0x61). Safe as it was.
  - `packages/api/src/migrator.ts` (the production runner) was the one place that assumed four digits and an underscore: its name rule was `^\d{4}_[a-z0-9_]+\.sql$`, and "two files share a number" compared the first four characters. It would have refused the file. **Changed, as little as possible:** one optional lower-case letter after the digits; the number that must be unique is everything before the first underscore (`0029` and `0029a` are two numbers; two `0029a` files are refused); and the files are sorted by code unit instead of `localeCompare`, so the runner, `packages/db` and `planMigrations` (which already compares with `<`) can never disagree about order. For every name that existed before, the order is the same as it was: four digits decide it.
  - Applied migrations are tracked by **name** (primary key of `axyon_schema_migrations`, with the file's SHA-256), never by a number parsed out of the name. "Out of order" is `pending name < newest applied name`, by code unit: `0029a` is in order after `0029` and refused if a `0030` is already in, like any other late file.
  - `packages/api/src/dev-db.ts` tracks by name. The tests apply `migrations()` in order, or filter with `name <= '0027_arrivals.sql'`, `name >= '0023'` and the like: all by code unit, all still right.
  - `deploy/backup.sh` and `deploy/restore.sh` read `count(*)` and `max(name)` from `axyon_schema_migrations`. The count is what a restore is checked against. `max(name)` is printed as "newest migration" and compared with nothing. Under a linguistic database collation `max(name)` could print `0029_assets.sql` as the newest while `0029a` is the last one in (it cannot once any `0030` is applied). Nothing reads it, so it is left alone.
  - `docs/DEPLOY.md` describes the runner and names no pattern.
- **Not chosen.** A free four-digit number after wave 3 (0067) would apply after the migrations that depend on it. The unused 0014 sorts before migrations already applied, which the runner refuses. Changing the runner by one optional letter is the smaller thing.
- `deploy.test.ts` covers the rule: the lettered name sorts between, two files with the same lettered number are refused, looser names are refused, and a lettered file is refused once a later number is applied.

### 1. The ledger guard

**What was open.** Journals have had no permission rule in the database since 0001. As the app's own database role, by SQL, an Employee with no grants posted balanced entries with source `stock`, `asset` and `depreciation` and nothing behind them (proven on PostgreSQL 16 by the first review). The API never sends that; the database took it.

**What holds now.** A journal entry commits only when:
- the thing it says it records exists, in the same company;
- that thing is in the right state, and points back at this entry (so a document has one entry, never a second);
- the amounts agree, where that is cheap to check (see the table);
- the entry's control side is on the account that kind of posting always uses (receivables for an invoice, payables for a bill, petty cash for a voucher, the bank or M-Pesa for a payment's channel), so a document can't carry an entry of another shape for its amount;
- the entry touches no other control account (`journal_strays`). Money, receivables, payables and tax are what the journal rule keeps for a second person, so no other kind of entry reaches them except in its own way: an invoice never touches the bank, a depreciation run touches no control account at all;
- the person signed in holds the grant that thing needs, and is the person the entry and the document name.

Each source type has its rule in one function, `journal_rule_<source type>(journal_entries)`. A source type with no such function is refused.

**How it runs.**
- **At commit.** An entry is written before the document that points at it (the document's foreign key needs the entry first), so the check is deferred: constraint triggers `journal_entries_source_guard` and `journal_lines_source_guard`, both calling `check_journal_entry_source`. `SET CONSTRAINTS` can run them sooner, never skip them. Only the table's owner can disable them.
- **It hangs on the entry's lines, not only on the entry.** Found on taking the part over (23 Dec): a deferred check that is made to run early (`SET CONSTRAINTS ALL IMMEDIATE`) has run for good, and lines could still be written in the same transaction. An Accountant's journal of KES 10 passed the check and then grew by KES 500,000 against the bank (test first, then the fix). Now every line queues the check, and it runs in full for the entry's last line. Lines are written in order, each numbered after the last (`guard_journal_line_insert`), so the last line is the one written last, and whenever lines are added the check is still to come. The entry's own trigger only refuses an entry with fewer than two lines.
- **Who is exempt is settled when the row is written.** The trigger's `WHEN` clause is evaluated straight after the insert, as the role inserting. An entry and lines written by the schema's owner, by a superuser, or inside a `SECURITY DEFINER` function they own (a migration's backfill, a restore, a definer function added later) are not queued for the check. Such a function writes an entry and its lines together: lines it added to an entry the app's role wrote would not be checked. The app's role always is, with or without a person set. Nothing a session does afterwards changes what was queued: `SET ROLE` to the worker's or the provisioner's role, or `RESET ROLE`, before commit is refused too (checked on PostgreSQL 16 with production's role set-up).
- **With the rights of the person committing**, not the owner's: a rule sees what that person may see.
- **The worker and the provisioner.** Neither role may insert into the ledger at all. The worker's jobs post as the app's role with no person set. The one such posting is a payment a provider confirmed (`receipt`, below).
- **Lines.** A line is written in the same transaction as its entry and never afterwards (`journal_lines_with_entry`): an entry is stamped with the time of the transaction that writes it, whatever the writer sent, and a line's entry must carry that time.
- **UPDATE, DELETE, ON CONFLICT, TRUNCATE.** The app's role has never had UPDATE or DELETE on entries or lines, and `forbid_change` refuses both for every role. `ON CONFLICT DO UPDATE` needs the UPDATE right and is refused; `DO NOTHING` changes nothing. New: TRUNCATE is refused for every role by its own trigger, since it skips row triggers. All proven by test as the app's role.
- **An entry with no lines** never reached 0001's balance check, which fires on lines. The guard refuses it, in 0001's own words.
- **Period locks.** 0001 refuses an entry dated in a locked period, but any member could move the lock by SQL. `guard_period_lock`: locking forward needs `reports:approve`, in the locker's own name; moving a lock back is the registered owner's alone. This is the API's rule, now also in the database.
- **The period lock and a posting at the same moment.** 0001 reads the lock as the entry is written. By SQL, a transaction that had written its entry and then stayed open could commit after the books were locked over it. Now every posting holds its company's period shared until its transaction ends (an advisory lock, in `journal_entries_stamp`), and moving the lock takes it alone: locking waits for postings under way, and a posting that waited for a lock reads it again and is refused. Postings never wait for each other. Race-tested on PostgreSQL.
- **A document keeps its entry.** Where the app's role may write a document's link to its entry at all (a voucher is posted after it is written), the link goes from empty to an entry once and then stays (`guard_entry_link`, on ten tables). Otherwise a document could be pointed at a second, forged entry while the first stayed in the books.
- **Journals waiting for a second person.** `journal_requests` had only the API between a request and its approval: by SQL an approver could write a request in a colleague's name and approve it. `guard_journal_request`: a request is written pending by its preparer (`journals:create`), and decided once, now, by someone else with `journals:approve`.

**Every source type** (the 20 values of `journal_entries_source_type_check`):

| Source type | What it records | State it must be in | Grant | Amounts |
| --- | --- | --- | --- | --- |
| `invoice` | The invoice (`invoices`), not an imported one | Issued in this transaction, by the writer | `invoices:create` | Entry total = the invoice's gross. Dated the issue date |
| `credit_note` | The credit note, against its invoice | Issued now, by the writer | `invoices:edit` | Total = the note's gross |
| `receipt` | Money allocated from an arrival (`arrival_allocations` name the entry), with its receipt | Live allocations of this entry only; the receipt not reversed | A person: `payments:create`, their own receipt. No person: only a Paystack or M-Pesa arrival, confirmed, resting on a payment attempt for that invoice settled in this transaction | Every side: the money on the accounts it arrived in, the tax withheld on its two accounts, all of it off receivables and client credits |
| `bill` | The supplier bill | Recorded now, by the writer | `bills:create` | Total = the bill's gross. Dated the bill date |
| `bill_payment` | The payment of a bill | Recorded now, by the writer, against its bill | `bills:approve` | Every side: payables, the channel for the amount paid, withholding tax payable for the tax withheld |
| `payroll` | A pay run, or a payment of what an approved run owes | Run: approved now by the writer; prepared by someone else, or by the owner alone and marked so. Payment: recorded now by the writer | `payroll:approve` | Run: net pay in the entry = the run's net pay (the other totals are not compared). Payment: total = its amount |
| `journal` | A manual journal: posted by its preparer, or a request a second person approved, or a withholding certificate | Direct: by the owner, or below the co-signed journal limit and away from every control account. Request: approved now by someone other than its preparer. Certificate: recorded now by the writer | `journals:create`; `journals:approve`; `payments:create` | Request: the same lines, account for account and amount for amount. Certificate: its amount, which is the tax its receipt withheld, between the two withholding accounts only. Direct: the limit |
| `reversal` | The mirror image of one earlier entry of the same company | The entry it reverses is not a reversal and not already reversed (0001's unique index), and what records the reversal names both | By what is reversed: see below | Every line mirrored exactly |
| `opening` | The opening balances (`import_batches`), or an unpaid invoice brought forward | Brought in now, by the writer | Balances: the owner alone. Invoices: the owner or `settings:edit` | Invoice: total = its gross. **Balances: not checked**: the figures are the file's, kept nowhere else |
| `petty_cash` | A voucher paid, or a cash count's difference booked | Voucher: posted. Its writer alone at or under the co-signed petty cash limit (or the owner); above it, someone else. Count: booked by someone else; the owner's own by the owner | `pettycash:create`; `pettycash:approve` | Total = the voucher's amount, or the count's difference |
| `transfer` | A petty cash top-up | Recorded now, by the writer | `pettycash:create` | Total = its amount |
| `expense_claim` | An approved claim, paid | Paid now, by the writer | `claims:approve` | Total = the claim's total |
| `stock` | The value of goods moved (a goods received note, a sale, a return, a count, opening stock), or a bill's price differences against its order | Every movement of the document written now by the writer; one `stock` entry for it. A goods received note and an approved count point back at the entry. A bill: recorded now, from an order | The document's: `inventory:create`, `invoices:create`, `invoices:edit`, `inventory:approve`, the owner (opening stock), `bills:create` | What the entry adds to the stock accounts of the items moved = what the movements add to their value; every other line is on a cost account, goods received not invoiced or opening balance equity. **Price differences: not re-computed**, but held between goods received not invoiced and cost accounts, and to no more than the bill and the order's prices for what it bills, together |
| `asset` | A disposal, an asset brought in from earlier records, or a bill line moved to an asset account | Disposal: approved now by the writer. Brought in: by the owner. Bill line: registered now by the writer | `assets:approve`; the owner with `assets:create`; `assets:create` | Disposal: the cost off the asset's account, the sale price and VAT on the disposal's channel and on output VAT, a total of cost + VAT + the gain the disposal states, and every line on the category's accounts, gain or loss (**catch-up depreciation and the book value are the disposal's own figures, not re-computed**). Bill line: total = cost, from a cost or equipment account to an equipment account. Brought in: total = cost |
| `depreciation` | A month's run | Posted now, by the writer; dated the month's last day | `assets:edit` | Total = the run's total, charged to expense accounts against accumulated depreciation and nothing else (the charge per asset is not re-computed) |
| `settlement`, `other_receipt`, `bank_charge`, `refund`, `credit_applied` | Nothing posts these yet (wave 2) | | | No rule, so **refused** until the part that first posts one adds its rule |

**Reversals**, by what is reversed (`journal_reversal_rule_<source type>(reversal, original)`; a type with no such function is not reversed this way):
- `receipt`: `payments:edit`, recorded on the receipt, in the reverser's name.
- `petty_cash`: a voided voucher, `pettycash:edit`, recorded on the voucher. A booked count is not reversed.
- `depreciation`: an undone run, `assets:edit`, recorded on the run.
- `opening`: the opening balances, the owner alone, recorded on their batch.
- `journal`: the owner alone. No screen does this; the owner may post the same lines as a journal of their own, so it gives nobody anything new. The development seed uses it.

### Adding a journal source type

For any later migration (wave 2's first is `fx_revaluation`). **Do not re-create `check_journal_entry_source` or any `journal_rule_…` function that exists.**

1. Add the value to `journal_entries_source_type_check` (and to `SourceType` in the ledger).
2. Create **one function**, named exactly `journal_rule_<source type>`, taking the entry and returning nothing:
   `create function journal_rule_fx_revaluation(e journal_entries) returns void language plpgsql stable set search_path = public, pg_temp as $$ … $$;`
   - It raises to refuse: errcode `42501` when the person may not post it, `23514` when no document stands behind it. Returning means "allowed".
   - In it: find the document by its key (`journal_uuid(e.source_id)` turns the text into a uuid or null, and never raises), in `e.company_id`. Check that it points back at `e.id`, its state, who wrote it (`app_user_id()`), the grant (`app_can`), and the amount (`journal_total(e.id)` is the entry's debits).
   - Hold the entry to its document on its control side (`journal_side(e.id, array['1010'])` is what the entry adds to those accounts) and end with `journal_strays(e.id, array[…the control accounts this posting uses…])`: true means it touches another one, and is refused.
   - Keep it to indexed look-ups. Write it in PL/pgSQL, not SQL: a SQL function called from a trigger is planned again for every statement.
3. If such an entry may be reversed, also create `journal_reversal_rule_<source type>(e journal_entries, orig journal_entries)`. Without it, it can't be.
4. Only the schema's owner can do this: the guard counts a function as a rule only when the role that owns `journal_entries` owns it, and the app's role cannot create functions. That is the whole registration; there is no table to fill in.
5. Add the new type to `RULES` in `test/ledger-guard.test.ts`, and test its forgeries as that file does ("a later migration adds a source type" shows the pattern).

Until a type has its function, every entry of that type from the app's role is refused, with "nothing posts journal entries of type … yet".

**Switching on a reserved limit key** (`purchase_order`, `bank_charge_kept`, `fx_writeoff`): re-create `approval_limit_reserved_keys()` without the key (`create or replace function`, an immutable SQL function returning `text[]`), and take the key out of `RESERVED_LIMIT_KEYS` in `services/limits.ts`. Until then the database refuses a change to it, and the API neither shows nor co-signs one.

### Stock: a movement agrees with its document

What the second review left "partly closed" (same class as L7). 0028 checks that the document a movement names exists; a real id then stood in for a made-up one. New deferred trigger `stock_movements_with_document` (0028 is not edited; its own checks still run first, in their own words):
- **Goods received**: the note is written in this transaction by the same person, and the movements add up to the note's quantity for the item. Not its value: goods that fill a gap left by selling below zero go in at less than the note's value, by design.
- **Sold**: the invoice is issued in this transaction, and the movements add up to what its lines sell of the item.
- **Returned**: the credit note is issued in this transaction, and no more of the item has come back on the invoice's credit notes than it sold. (A credit note does not record how many came back, so "no more than was sold" is the most that can be held.)
- **Counted or adjusted**: the count is approved in this transaction by the same person, and the movements add up to its differences for the item. A count is approved once, so it is used once.

The reviewers' three (Billing `sold` -5 on an invoice with no goods, the Storekeeper `received` +500 on a note for 10, an approver `adjusted` -30 on a count approved earlier) are tests, and are refused.

### What the guard does not do

- **The person signed in is a setting of the session** (`app.user_id`), as for every rule in the database. SQL run as the app's role that sets it to another person's id is that person, to this guard as to all the others. And a provider's payment posts with no person set, checked against rows (the arrival, its evidence, the payment attempt) that the app's role can itself write. Both are closed by the go-live requirement already on the list: separate database logins (L9), after which the worker's postings can be tied to the worker's role.
- **Someone who holds the grant can still write the document by SQL.** The guard ties an entry to its document; it does not re-check everything the API checks about the document (L7: a count's value per line, a bill's lines, a voucher's VAT). A person with `invoices:create` can write an invoice row and its entry by SQL, as they can through the API, without the API's checks on the lines.
- **The other side of an entry is held away from control accounts, not to particular accounts**: which income accounts an invoice credits, which cost accounts a bill or a claim debits. Those are the document's own lines, and checking them is the rest of L7. (A payment, a top-up, a voucher, a certificate and a brought-forward invoice are held on every side.)
- **Amounts not checked**: opening balances; a bill's price differences against its order (bounded, not re-computed); a disposal's catch-up depreciation and book value; a depreciation run's charge per asset; a pay run's totals other than net pay.
- **The value of a stock movement is the writer's.** The guard holds a `stock` entry to its movements' value when it is checked. It does not re-compute what goods are worth, and movements whose value has no entry at all (or that are written after the entry's check was run early) are not caught here: quantities are held to the document (below), values are the rest of L7.
- **Advisory locks are shared by everyone on the app's role.** The period lock above, like the API's own company lock, can be taken by any SQL run as the app's role, for any company, for as long as its transaction stays open: postings would wait. That is a way to hold things up, not to change anything, and it was already so for the company lock.
- **The control account list is in two places**: `CONTROL_ACCOUNTS` in `services/reports.ts` and `journal_control_accounts()` in the database. A test compares them. Change both together.

### Speed

Measured on PostgreSQL 16.16 on the build machine, which was shared and loaded (load average 7 to 10 on 2 CPUs), so the absolute figures move a great deal between rounds and the difference is what to read.
- **The ledger writes of one invoice, as the guard stands now** (the entry, four lines and the invoice row, as the app's role; 1,000 postings in a transaction, five rounds each way, alternating): **0.4 to 1.2 ms a posting with the guard's four triggers switched off (median 0.7), 0.7 to 1.4 ms with them on (median 1.2; one round of 3.9 under load).** About half a millisecond a posting.
- **One invoice posting through the API** (`POST /invoices`, three lines; four runs of 300 on a database without 0029a and one with it; measured on the first version of the guard, before the check moved onto the lines): medians of 19 to 32 ms before and 22 to 38 ms after. The spread between runs was larger than the difference.
- Where the time goes, of the half millisecond: the rule itself at commit (about 0.3 ms: six to eight look-ups), and the two triggers on each line (two look-ups by primary key as it is written, one at commit).
- Two things made the first version cost 4 to 5 ms and were changed: `is_schema_admin()` reads the `pg_tables` view (0.4 ms a call), so the hot path asks `journal_writer_is_admin()`, which reads `pg_class` and `pg_roles` directly; and helpers called from triggers are PL/pgSQL, whose plans are kept for the session. Every look-up is by primary key or by an index this migration adds.
- Not measured on an idle machine or on PostgreSQL 17.

### 2. The Accountant sees pay runs again

- The standard Accountant has `payroll:view` again: pay runs, payslips and salaries. `SYSTEM_ROLES`, and an insert-only backfill for existing companies' standard Accountant role (an owner's own edits are left alone; nothing is removed).
- **No `hr`**: the Accountant reads pay runs and salaries, never people's records. In the database too: `employee_pay` yes, `employees` no (tested as the app's role).
- **Not the download of the PAYE, SHIF and NSSF files.** `payroll:export` was a separate grant before 0024 and was the owner's alone (0016's backfill gave the Accountant `payroll:view` and nothing else; "HR and Kenyan payroll" above says the same). So there was nothing to give back, and it is not added.
- The rail shows the Accountant "People", opening on Payroll, as it did before 17 Dec.
- The access matrix, `lib/access.ts` (the role's one-line summary) and the tests of the defaults are updated.

### 3. Petty cash under the co-signed limit rule

- **Before**: the amount above which a voucher needs someone else lived in `petty_cash_policy`, and anyone with `pettycash:admin` changed it alone (`PUT /petty-cash/policy`).
- **Now** it is approval limit `petty_cash`: proposed with `controls:edit`, co-signed with `controls:approve`, never by the proposer; the owner signs alone only when no other person could co-sign, and it is marked so. Same service, tables and triggers as the other limits (`services/limits.ts`, `guard_limit_change`, `guard_approval_limit`). It is on Settings › Approval limits; the petty cash page shows the limit and links there.
- **Each company's own amount is carried across** as it stood. A company that never set one keeps KES 5,000. `approval_limits` holds at most KES 100 million; `petty_cash_policy` allowed more, and a company that had set more gets KES 100 million.
- The old route is gone (404). The old table stays as the record, and the app's role can only read it.
- The ledger guard reads the same limit (`app_petty_cash_limit()`): a voucher above it is not posted by its writer, by SQL either.
- **The limit keys** are exactly `journal`, `stock_adjustment`, `asset_capitalisation`, `petty_cash`, `purchase_order`, `bank_charge_kept`, `fx_writeoff`, in both check constraints and in `LIMIT_KEYS`. This migration owns the two constraints from here on. The last three are reserved for wave 2 (`RESERVED_LIMIT_KEYS`): not on the page, not proposable through the API. Defaults: `bank_charge_kept` KES 500, `fx_writeoff` KES 5,000, `purchase_order` none yet. The part that switches one on takes it out of `RESERVED_LIMIT_KEYS`.
- By SQL, someone with `controls:edit` and a co-signer could set a reserved key's amount before it is in use. Two people would have signed it; it does nothing until the key is switched on.

### Tests

- `test/ledger-guard.test.ts` (20): every source type has a rule or is refused; the reviewer's M4 proof ported (an Employee, `stock`, `asset`, `depreciation`, with and without `SET CONSTRAINTS`); for each kind of entry the real path through the API, then forgeries by SQL as the app's role: no document, another company's, the wrong state, the right document and no grant, a second entry, lines added later, UPDATE, DELETE, ON CONFLICT, TRUNCATE, a role change before commit; the stock proofs; the period lock; registering a new source type, and a rule made by anyone but the owner not counting. Then the Accountant by role, and the petty cash limit by role, against the guards, and on upgrade.
- Also in that file: lines written after the check was run early, lines out of order, and for an invoice, a bill line made an asset, a disposal and a depreciation run, the right document with an entry of another shape (out of the bank, off payables, with lines left over).
- `test/ledger-guard.race.test.ts` (5, PostgreSQL only): two sessions posting for one voucher at the same moment post one entry; two reversals of one entry post one; the books are locked only once a posting under way has finished, with or without its check run early; a posting written while the books were being locked over its date is refused.
- `test/upgrade-backfill.test.ts`: a database at 0024 goes through 0025 to 0029a one at a time; 0029a adds `Accountant payroll:view` and nothing else, carries the petty cash amount, sets the keys.
- **Existing tests changed, and why.** None was weakened for the guard. `packages/db/test/schema.test.ts`: its Owner role had no grants at all, so its fixture now gives it `journals:create` and `reports:approve`, as every real Owner role has; no assertion changed. Changed because the rule changed (items 2 and 3): the Accountant's default in `hr-payroll`, `visuals-v1`, the web access test and the access matrix; the petty cash limit test (the one-person route is gone); the limits listed in `stock` and `roles`.
- Also run once on a scratch PostgreSQL 16 set up like production (an ordinary owner role, one login that switches roles): every migration applies as the owner; the Employee's forgeries are refused, also after `SET LOCAL ROLE` to the worker's or provisioner's role and after `RESET ROLE`; the owner's own journal posts; a definer function of the owner's posts.

### For Ian

- **Your accountant can see pay runs and salaries again, and nothing else about staff.** They still can't download the PAYE, SHIF and NSSF files: that was yours alone before as well. Say if you want it given.
- **The petty cash limit now takes two people to change**, in Settings › Approval limits, like the journal limit. On your own, with nobody else able to co-sign, you still change it alone, and it is marked so. Companies keep the amount they had.
- **Done under your rule of 17 Dec (AP-014, the journal limit is fine "if it doesn't touch bank"):** a bank or M-Pesa account you add later now counts as a control account, so a journal that touches it needs a second person whatever its size.
- **Should journals against payroll liabilities, stock and goods received not invoiced also always need a second person?** Today PAYE, NSSF, SHIF, housing levy and net pay owed (2120 to 2150), inventory (1200) and goods received not invoiced (2005) are not control accounts, so an Accountant posts a journal under KES 250,000 against them alone. The record has never called them control accounts, so nothing was changed.
- **"Everything in petty cash" (`pettycash:admin`) is still offered on the Roles page** though its one job, setting the limit, has moved. It should be retired; that touches roles that hold it, so it waits for your word.

### Not verified

- **PostgreSQL 17**, which production runs: CI's `races` job is the first run of this on 17. Locally the suite ran on PGlite, and the race file and the production-like check on PostgreSQL 16.16.
- **The production-like check** (an ordinary owner role, one login that switches roles) was run on the first version of the guard and not again after the check moved onto the lines. The exemption rests on the same `WHEN` clause as before.
- **Forgeries by SQL of a bill from an order, a stock document, a claim, a pay run and a payment** are not written out as tests for the "another shape" rule: their real paths pass with it (the whole suite), and the rule was read against the code that posts them. An invoice, a bill line made an asset, a disposal and a depreciation run are tested both ways.
- **Nothing was opened in a browser.** The two changed pages (Approval limits, petty cash) typecheck and build.
- **Speed on a quiet machine.** The figures above are from a loaded one.
- **Bulk import** (up to 5,000 brought-forward invoices in one transaction) passes its tests; its time with the guard was not measured.
- No independent review yet: this change is security-sensitive and gets one before merge.

### Still to do

- Separate database logins for the worker and the app (L9, already a go-live requirement): then tie the no-person `receipt` rule to the worker's role, and the person to something the app's role can't set.
- The rest of L7: rules on the documents themselves (a count's value per line, the value of a stock movement, a bill's `match_status` on insert, a capitalised line's cost, a disposal's and a run's own figures, the eTIMS sequence tables), and the amounts listed under "What the guard does not do".
- Payroll liabilities, inventory and goods received not invoiced as control accounts, if Ian says so (above).
- Retire `pettycash:admin` from the role editor (for Ian, above).
- Wave 2: a rule for each source type it starts posting (`settlement`, `other_receipt`, `bank_charge`, `refund`, `credit_applied`, `fx_revaluation`), and switching on its three limit keys.
- A credit note does not record the quantities returned; if it did, returns could be held to it exactly.

### The review of the ledger guard (24 Dec 2026)

An independent security review of pull request 59 at `a9d0d9c`: Critical 1, High 2, Medium 1, Low 8. None was a regression (on main the same people post anything at all), and the guard held against everyone without the grant. What was open: for three older documents the "second person" and the "right state" a rule checked were written by the forger in the same transaction. Each finding below is a permanent test, the reviewer's forgery by SQL as the app's role (`test/controls-review.test.ts`), written first and seen to fail.

- **C1, closed.** `expense_claims`, `petty_cash_vouchers` and `petty_cash_counts` (0015) had nothing but row-level security: an Accountant approved and paid their own claim, wrote a voucher above the limit "in the owner's name" and approved it, and booked a count "the owner made". Now each has a guard (`guard_expense_claim`, `guard_petty_cash_voucher`, `guard_petty_cash_count`): the writer is the person signed in, a record starts in its first state with nothing decided, and it is decided once, by the person signed in, who is someone else wherever the API asks for someone else (the owner approves their own claim and books their own count, as in the API). The voucher guard holds the limit too. The claim rule wants a decider other than the claimant.
- **H1, closed.** A voucher's "expense account" took any account. The guard wants an expense account in use; the rule wants it too (for vouchers written before), holds input VAT to the voucher's VAT, and ends with `journal_strays`. A cash count's entry also ends with it.
- **H2, closed.** A goods received note was held only to "an approved order still waiting". `guard_goods_receipt_within_order`: each line is a line of its order, for the order's item; received so far, this note included, is no more than ordered; its value is the quantity at the order's price. And goods go into stock for no more than the note's value for the item.
- **M1, closed.** `journal_entries_reversal_named`: only a `reversal` names the entry it reverses, so no other entry uses up an entry's one reversal. `NOT VALID`, so it holds for every entry from now on and an old row can't stop an upgrade.
- **L1, closed.** A reserved limit key can't be proposed or written by SQL (`approval_limit_reserved_keys`), and the API neither lists nor co-signs a change to one.
- **L2, closed.** By SQL too, the books are locked only through days that have passed in Kenya, and the current month only by the company's owner.
- **L3, closed.** Credit notes never add up to more than their invoice.
- **L4, part closed.** Money accounts added later are control accounts (For Ian, above). Payroll liabilities, 1200 and 2005 are for Ian.
- **L5, part closed.** The period key is 64 bits, so two companies no longer share one. Any SQL as the app's role can still hold it and delay postings (as it can the API's company lock).
- **L6, L7, L8: not changed.** See Still to do, below.

**The same fault, looked for in every document a rule trusts.** For each source type: the tables its rule reads, and what stops someone who holds the grant writing a false name or state into them.

| Source type | Tables the rule trusts | Who is named, and what holds it |
| --- | --- | --- |
| `invoice`, `opening` (invoice) | `invoices`, `import_batches` | Only the writer (`created_by` must be the person signed in). No second person |
| `credit_note` | `credit_notes`, `invoices` | Only the writer. The total credited is held to the invoice (L3) |
| `receipt` | `receipts`, `arrivals`, `arrival_allocations`, `money_accounts`, `payment_attempts` | The writer: `guard_receipt_insert` (0012), the arrival guards (0027). **With no person: rows the app's role can write itself (L8), closed by separate logins** |
| `bill` | `bills` | The writer. **Had the fault:** nothing held `created_by`, which 0024's "whoever recorded a bill doesn't pay it" reads. Closed: `guard_bill_recorded_by` |
| `bill_payment` | `bill_payments`, `bills` | Payer is not the recorder (0024), the match is approved (0028), and now the payment is the bill's total |
| `payroll` | `pay_runs`, `payroll_payments` | Preparer: 0016's insert policy and no right to change it. Approver: `pay_run_guard` and a table check (not the preparer unless the owner, marked). **Had a gap:** a payment against a run not yet approved. Closed in the rule |
| `journal` | `journal_requests`, `wht_certificates`, `receipts` | Preparer and decider: `guard_journal_request` (0029a). Certificate: only the writer |
| `reversal` | `receipts`, `petty_cash_vouchers`, `depreciation_runs`, `import_batches` | Reverser: `guard_receipt_reversal` (0012), the voucher guard (C1), `guard_depreciation_run` (0029), owner only for opening balances |
| `opening` (balances) | `import_batches` | The owner alone, as the writer |
| `petty_cash` | `petty_cash_vouchers`, `petty_cash_counts` | **Had the fault (C1).** Closed |
| `transfer` | `petty_cash_topups` | Only the writer |
| `expense_claim` | `expense_claims` | **Had the fault (C1).** Closed |
| `stock` | `stock_movements`, `goods_receipts`, `stock_counts`, `invoices`, `credit_notes`, `bills`, `purchase_orders` | Counter and approver: `guard_stock_count` (0028). Receiver: `guard_goods_receipt` (0028). **Had the fault for quantity and cost (H2).** Closed |
| `asset` | `asset_disposals`, `fixed_assets`, `capitalised_bill_lines`, `asset_categories` | Asker and approver: `guard_asset_disposal` (0029). Others: only the writer, by row policy |
| `depreciation` | `depreciation_runs` | Only the writer: `guard_depreciation_run` (0029) |

Nothing found needed a change to who may do what.

**Also in this round.**
- **0029a after 0030, 0031 and 0044.** `0030_w2_ground.sql`, `0031_messages_out.sql` and `0044_desk_tickets.sql` merged first, so a database can hold them without 0029a, and the runner refused any file numbered before the newest applied. It now lets this one file follow those three, by name (`MAY_FOLLOW` in `migrator.ts`): they touch nothing in common with it, and a test applies them in both orders on an ordinary owner role and compares constraints, triggers, functions and grants. After any other later migration 0029a is still refused, and so is any other late file.
- **The TEMP right.** Several protections in the database (the roles' grants read by `app_can`, the approval limits, the trigger-depth checks) rest on the app's roles not being able to create temporary tables, which only `deploy/postgres/bootstrap.sql` takes away. In production the API, and the worker inside it, now refuse to start while the login role or any role it switches to holds TEMP on the database, and say what to run (`temporaryTableProblems`). Tested on the embedded database (which can't revoke it, so the refusal) and on PostgreSQL (before and after the revoke).

**Still to do, from the review.**
- L6: two SQL sessions that each post and then each move the period lock deadlock (one is refused after the deadlock timeout). Not reachable through the API, which takes the company lock first.
- L7: between migrating and deploying, the previous API on this schema: `PUT /petty-cash/policy` fails, and a bulk import fails if its lines arrive out of order. Deploy the API straight after migrating; DELIVERY's rollback note says the same.
- L8 and L9: a payment with no person set rests on rows the app's role writes itself. Separate database logins for the worker and the app.
- L5's other half: the advisory locks are open to any SQL as the app's role.
- A payroll payment is held to an approved run and to its channel, not to what the run still owes.
- Not verified this round: PostgreSQL 17 beyond CI's `races` job; the forgeries the reviewer read and did not run (`asset`, `depreciation`, `bill_payment`, `payroll`, `opening`, `transfer` by a person who holds the grant) are now partly tests here (`bill_payment`, `payroll`), the rest as before.

**The fix check (24 Dec, head `2708327`).** All ten fixes held. One new Medium and three Lows, closed:
- **M2** (also on main before this part). A posting reads the period lock after taking the period key, but a `REPEATABLE READ` or `SERIALIZABLE` session reads its old snapshot: one begun before the books were locked posted into the locked month. Journal entries from anyone but the schema's owner are now refused unless the transaction is read committed (`guard_journal_entry_insert`, error 25001). The API posts at read committed everywhere (no service sets another level). The reviewer's proof is a race test. This also closes FL2 (the credit note bound read from an old snapshot).
- **FL1.** A claim, a voucher or a count is marked paid only with the entry that records it: of that kind, naming it, written in the same transaction (`journal_entry_is_for`).
- **FL3.** `docs/DEPLOY.md` lists the start-up refusal over the TEMP right, and what to run.
## 2026-12-23 · G2-11 the matching engine

A pure module in the ledger package that suggests what a bank statement line or a money arrival is, how sure that is, and why. It reads no database and no clock, posts nothing and changes nothing. Nothing calls it yet: G2-12 applies its suggestions. The specification is the Gate 2 design of 10 Dec, sections 5.6 and 5.7, with 3.3 and 3.5 of the waves 2 and 3 design.

### What goes in and what comes out

- `suggestForAll(lines, context)` answers a whole statement and notices lines that compete. It is the only call that can say Certain. `suggestMatches(line, context)` answers one line for a page, Strong at best. `createMatcher(context)` reads the candidates once for many calls. `memoryPattern(text)` is the form in which a payer or a charge is remembered.
- **In**: a `MatchLine` (signed whole cents, currency, date, the text fields, scoped references, M-Pesa's linked transaction) and a `MatchContext` (our accounts with hint words and short code, unmatched book entries, Paystack payouts, open invoices, open bills, lines on our other accounts, earlier money, lines already matched, memory, the bank-charge limit). The caller loads one company's rows only: the engine cannot tell companies apart.
- **Out**: a `MatchResult` with the suggestions, best first. Each has a level, a target, a closed list of reason codes with their values, and what would raise it a level. The result also says why invoices were not offered, and which bounds were reached.
- Code: `packages/ledger/src/matching.ts` and the folder `matching/` beside it.

### The rules and their levels

| Question, in this order | Level |
| --- | --- |
| 1. In the books: a reference we hold and the same amount | Certain, on the conditions below; otherwise Strong or Possible |
| 1. In the books: the only entry of that amount within the days allowed | Strong; several: Possible |
| 1. In the books: the reference fits and the amount does not | Possible |
| 2. A booked Paystack payout with this net, within five working days | Certain, on the conditions below; otherwise, or not booked yet: Strong |
| 2. A transfer: our account's words and the other half | Strong; one of the two: Likely; several: Possible |
| 3. A reversal: linked by its code | Strong; the word and one amount: Likely; several, or part: Possible |
| 4. Invoice number in full, an exact amount, and no other open invoice fits | Strong; another fits too, or another client of ours is named: Likely |
| 4. Exact amount for one invoice only, payer agrees or is not named | Likely; another payer: Possible |
| 4. Invoice number in full with part of the money, too much, or a small bank charge missing | Likely |
| 4. Several invoices of one client that add up; a name only; two invoices of one amount | Possible |
| 5. A charge with words booked before | Likely; over twice the largest before: Possible |
| 5. An open bill with the same amount and the supplier's name or number | Likely; the amount alone: Possible |

- **What makes a match Certain** is listed in full below, with a test that breaks every condition. Both ways point at an entry that already exists.
- An invoice, bill, transfer, charge or reversal is never Certain. Neither is a line asked about on its own.
- **Memory** lifts one suggestion by one level, never to Certain, and never decides between two invoices of one amount.
- **Money in KES** is explained by `matchPayment`, the rule behind `matchReceipt`, and nothing else. A test compares the two over 3,000 made-up amounts.
- **USD**: the caller passes the invoice's own foreign amounts. KES for a USD invoice is shown only when the text names the invoice, with no amount: the engine holds no rate.
- **Ties** are broken by level, kind, amount before name, nearness in days, date, then id. The order the caller used never matters.

### What makes a match Certain: every condition

**For both ways**
1. The line is answered as part of the whole statement (`suggestForAll`), and no other line wants the same entry.
2. The same amount to the cent, the same direction, currency and money account.
3. Exactly one movement in the books fits. An entry that another line has proved is that line's, and is not counted.
4. No list was longer than 5,000, so everything was compared.
5. No reversal word in the text, and the line's own reference has no matched line yet.

**A. By a reference.** 1 to 5, and:
1. The reference has at least 6 characters with a digit in it, and stands in the statement's reference column. **Found only in the narration, or in a field the payer fills in, it is Strong at most and a person confirms** (Ian, 24 Dec 2026, AP-025, item 4, which replaces that point of 5.6).
2. It has no invoice number and no phone number in it, alone or beside other words ("PAYMENT INV 0041", "0712345678 JANE").
3. It is held in the same scope. A bank's own reference is within the day window (bank 3 days, M-Pesa 1, Wise 2). No second reference of the line's columns belongs to another entry, even one that another line has proved.

**B. By the net of a Paystack payout.** 1 to 5, and:
1. The payout is booked, and gross less fee less deductions is the net. When its entries were passed in, they come to that net on this account.
2. No other payout with that net is within five working days, and no other entry of that amount is near.
3. The line is within five working days after the payout, or at most one day before it.
4. Nothing on the line is written like an invoice number or an M-Pesa code or a phone number, no client or taught payer is named, none of our other accounts is named, there is no refund word, and all the text was read.
5. If there is a payer, or something typed as the account, it says Paystack (or the owner's own words for that account).
6. Every word on the line is Paystack's (or the owner's words for that account), the bank's (EFT, CREDIT, TRANSFER), or the line's own reference.
7. No open invoice is for that amount, whether or not the line says Paystack. No line on another of our accounts shows the same money leaving.

The test "Certain: every near miss of every condition" builds a Certain line in four ways and a code in the narration in two, breaks each condition by itself, then two and three at a time (1,500 mixes for each way), and expects no Certain. A new way to Certain needs its row there.

### Bounds

- 1,000 characters are read of each text field, and a word standing at the cut is dropped. At most five neighbouring words are joined, except for an owner's hint words, which may be longer. No pattern is built from statement text.
- 5,000 candidates of each kind, the newest. Beyond that nothing rises above Possible.
- Sets: every set when a client has 12 open invoices or fewer. Beyond 12, only runs from the oldest (the oldest two, three, and so on), or the exact set the text names. For a line that names no client, at most 200,000 sets over all clients, those with the fewest invoices first.
- 10 suggestions for each line, 5 of them sets: the best of all that fit. `several_fit` carries the full count.
- Candidates are looked up by amount and by reference. Of thousands with one amount, only the ones the text names and the ten nearest in days are written out.
- Tests hold a 10,000-character line against 5,000 of everything to under 1 second, and 5,000 lines against 5,000 of everything to a budget of 30 seconds of processor time, with different amounts and with ONE amount throughout. Measured on the shared build machine: 1 to 7 seconds for one amount, by its load (about five minutes before). It still holds the Node thread for that long, so G2-12 should run it in the worker.

### Where the design was silent, or this is stricter

- **Bank references need the day window to be Certain.** 5.6 asks for no window. Banks repeat a standing order's reference each month.
- **A code found only in a field the payer fills in is Strong at most.** Otherwise a payer could type somebody else's code and have Axyon link it.
- **M-Pesa's 12-character form is Likely at most** when our number is longer than 12, because the lost characters are the ones that tell invoices apart. `INV-2026-0041` fits whole, so it counts in full.
- **An invoice number or a phone number is never proof**, even in the statement's reference column. 5.6 says "bank reference". People type both, and both come back with the next payment.
- **Any reference found only in the narration is Strong at most** (AP-025, item 4). 5.6 made a code there Certain.
- **A payout whose line holds any word that is not Paystack's or the bank's is Strong.** 5.7 says a known net is Certain. A payout worded in a way nobody has seen yet will be one click until the owner adds the bank's words to the Paystack account's hint words.
- **A named client who is not the invoice's holds number and amount at Likely.** 5.7 allows Strong. A payer Axyon does not know changes nothing.
- **A number that looks like ours and is not open** (a slip, or a paid invoice) holds invoices found by amount alone at Possible.
- **Every invoice of a set named in the text** makes the set Likely. 5.7 puts sets at Possible and does not mention this case.
- **Bills** are offered from amount, name and number. 5.6 offers none; the brief for this part asks for them.
- **Own-money words and a named client: both are offered.** 5.6 offers no invoice once step 2 fires. When the text also names a client, an open invoice or a payer Axyon was taught, the engine offers the transfer or payout and the invoice, all at Possible, so nothing is preselected and no money is counted twice without a person choosing. Hiding the invoice would leave "our own money" as the only answer for a client who pays through Wise or Paystack. For Theo: to follow 5.6 to the letter, drop the `namesCustomer` test in `matching.ts`.
- **USD rounding is one cent.** `matchReceipt` allows 100 minor units, which is KES 1 but a whole dollar.
- **Too much money for a named invoice**, the levels of transfers and reversals, and money that came before the invoice (Likely at most) are not in 5.7. The more careful level was taken.

### Deliberately not attempted

- Converting currencies, or guessing an exchange rate.
- Sets across clients, sets that mix full and less tax, and sets with a bank charge missing.
- Guessing which words mean a bank charge, before a person has booked one.
- Finding a phone number in the text. The caller passes the last three digits if it has them.
- Pairing two halves of a transfer whose amounts differ, or whose currencies differ.

### For Ian

- **What a person will see.** Beside each bank line, what Axyon thinks it is and why, in words: "Same amount, INV-2026-0041 is in the text, 2 days after the due date". Two or more possible answers are shown as choices with none picked.
- **Why it never acts by itself.** The engine only suggests. In G2-12 the one thing done without a person is linking a bank line to a payment that is already in your books, which moves no money and can be undone with a click. Recording a payment always waits for a person.
- **When Axyon thinks money is your own** (a Paystack payout, M-Pesa to the bank), it does not offer invoices, so the same money is not counted as income twice. If the line also names one of your clients, both answers are shown and neither is picked. A client whose bank text says only "Wise" or "Paystack" will look like that until a person chooses "Something else".

### Not verified

- **No real statement from RADD's bank or M-Pesa portal has been seen.** These are assumptions: how M-Pesa words paybill, till, reversal, charge and business-to-bank lines; that a charge carries its payment's code; that an M-Pesa code is ten letters and digits starting with a letter; the wording of EFT, RTGS, PesaLink, cheque and returned-cheque lines; that banks cut long names; the reversal words. Every sample in the tests is made up.
- The day windows are the design's, not measured. How often Strong is right is not known.
- Public holidays are known for 2026 and 2027 only. In other years only weekends are skipped.

### Review and fixes

The independent review of 88ea3cd found High 2, Medium 3, Low 9. Each has its commit and tests; the tests that prove a fault fail on 88ea3cd.

- **H1** a payout stayed Certain on a line that said something else: list B above.
- **H2** a reference in free text was Certain with nothing else checked: list A above. The same hole in the reference column (a typed invoice or phone number) is closed too.
- **M1** a reference held with another amount hid the right entry and the invoice: the amount is now tried as well, and only the line's own reference withholds invoices.
- **M2** a payment and its charge share a code: only entries of the line's own amount compete.
- **M3** repeated amounts: looked up, counted, and only the nearest few written out. Checked against the slow version over 24,000 made-up lines: the same answers.
- **L1** another client named: Likely. **L2** invoices beside own money: recorded above, not changed. **L3** the newest 5,000 are kept.
- **L4** a line asked about on its own is never Certain, so a caller that forgets the rest of the statement cannot link a repeat. The review asked for a note only.
- **L5** a line that cannot be read gets no suggestion and a `problem`; the others are answered. A bad candidate still throws, because leaving it out could make another look like the only one.
- **L6** a letter of another alphabet stays in its word. **L7** sets are all ranked, then cut. **L8** long hint words match. **L9** the missing tests.
- Found while looking for more of the same, and fixed: two references of one line held by two entries; a code in the narration whose line was already matched; a payout whose entries in the books come to another amount; refund words.

The fix check of 9fc9c29 found five more, each fixed with its input as a test and added to the near-miss test:

- **N1** a code in the narration stayed Certain beside a payer, a supplier or a second invoice the engine had never heard of. It knows only clients who owe something, so it now asks the other way round: is any word left unexplained?
- **N2** an invoice or phone number in the reference column with other words around it.
- **N3** a second reference was forgotten once another line had proved its entry.
- **N4** a person or a bill number after the word Paystack.
- **N5** ranking the sets of many clients with equal fees, for 201 amounts: 18.6 seconds before and 1.4 after, on the same machine. Which of several equally good sets is shown can differ from before; the levels and counts do not.

**Decided: AP-025, item 4 (Ian, 24 Dec 2026).** A payment code found only in the narration is never Certain. It is Strong at most, and a person confirms. This replaces that point of 5.6, and closes the copied M-Pesa code.

- The rule of N1 (every word explained) no longer decided anything for references, since it only ever held Certain back, so it is gone from there. What still separates Strong from Possible is kept: another client or another open invoice named, a second line or entry, a code whose line was already matched.
- **Payouts, read the same way.** A payout's proof is Paystack's own figure, not the words, so it can still be Certain. Words can only take away from it, so the rule that every word must be explained stays there. One place let them add: a line saying Paystack stayed Certain although an open invoice was for the same amount. A payer can type that word, so such a line is now Strong.
- An M-Pesa code that the bank prints in its own reference column counts as a column reference only when it is passed with the scope `mpesa`. G2-12 must do that.
- What it costs: one click for a bank line that carries a code only in its text, and for a payout with a batch number that is not in the reference column. G2-12 could win the second back by mapping that number to `references`.

### Still to do

- G2-12: call `suggestForAll` with every line of the account still waiting, not only the new file's; show `problem`; put only columns the bank or provider writes in `references`, and a column the payer fills in `accountText`.
- G2-12: apply the suggestions, and turn the reason codes into words on the page. It must pass one group for all entries of one arrival, only what is still unmatched, and memory patterns made by `memoryPattern`.
- FX-3 must decide on USD rounding. If it books with `matchReceipt` as it stands, up to one dollar short counts as paid in full there and as a part payment here.
- Check every assumed wording against RADD's samples in G2-15, and add each real shape (names and numbers replaced) to the tests.
- The "What arrived?" field on Money in still has its own small search (`packages/web/lib/moneyIn.ts`). The design wants it on this engine.
## 2026-12-23 · SD-1 help desk tickets

The first part of the Help desk (design, section 4). Migration 0044. On screen the module is "Help desk" and a ticket is a "request". Built first on `axyon/desk-tickets-pre`, then carried to `axyon/desk-tickets-2`, on W2-00 as reviewed (54920e5), checked there line by line against section 4, and moved to `axyon/desk-tickets` on main (755bb21) once W2-00 had merged. The click-through knows the new pages. What that check changed is under "The check against section 4".

### The plan (written before the code)

**Tables** (each with `company_id`, row-level security forced, composite keys, no `DELETE`, `TRUNCATE` refused)

| Table | What the app role may do |
| --- | --- |
| `desk_counters` | Nothing directly: the last number of each year, moved up by the trigger that numbers a request |
| `tickets` | Read in scope. Insert the columns a person fills in. Update subject, priority, status, assignee, group, category, client, contact, `merged_into` |
| `ticket_messages` | Read in scope. Insert `reply` and `note`. Update `removed_at` and `removed_by`, once |
| `ticket_events` | Read in scope. Rows come from triggers alone |

The columns SD-2, SD-4 and the portal will fill (due times, breach flags, `paused_minutes`, `escalation_level`, `plan_id`, `project_id`, `created_by_portal_user`) are made now with **no grant**: nobody can set them by any path.

**Scope, in the policy**: `desk:view`, or assigned to me, or raised by me. Messages, events and files ask the request, so they follow it.

**Guards** (each also stops direct SQL)
- `guard_ticket`: raising needs `desk:create`, as oneself, source `staff`; changing needs `desk:edit`; so does choosing an assignee, who must be an active person of the company. Naming a client needs `clients:view`. The client and contact must not be archived; the contact is the client's (composite key).
- `keep_ticket`, for every writer: the number, the database's own times, the fixed table of status moves, and nothing changed once closed. 30 requests an hour for each member.
- `guard_ticket_message`: `desk:create`, or the assignee; the author is the current person; kinds `client` and `system` refused; a closed request takes none. Removing needs `desk:edit`; the text is never changed.
- `record_ticket_events` writes the events; `guard_ticket_event` refuses a row that no trigger wrote.
- A first `reply` moves `new` to `open` and stamps `first_responded_at`, by trigger.

**Status moves**: new → open, waiting, resolved, closed · open → waiting, resolved, closed · waiting → open, resolved, closed · resolved → open, closed · closed is final.

**Files**: the foreign keys on `attachments`, and the ticket lines in the three `attachment_parent_*` functions, whose bodies W2-00 left for this part. No policy and no other function is re-created.

| File on | See | Add | Remove |
| --- | --- | --- | --- |
| Request | whoever sees it | `desk:create` or the assignee, until closed | whoever added it, or `desk:edit` |
| Message | whoever sees the request, unless removed | its author, until closed; five each | whoever added it, or `desk:edit` |

Once the request is closed, only `desk:edit` removes a file.

**Grants**: Support agent (new) `desk:view`, `create`, `edit`, `clients:view`; Project manager `desk:view`; Owner all. Insert-only backfill.

**Routes** (under `/v1/companies/:companyId/desk`)

| Route | Check |
| --- | --- |
| `GET /requests`, `GET /requests/:id`, `GET /mine` | member; the policy decides which |
| `POST /requests` | `desk:create` (`desk:edit` with an assignee, `clients:view` with a client) |
| `PUT /requests/:id`, `POST /requests/:id/status`, `/assign`, `/merge` | `desk:edit` |
| `POST /requests/:id/messages` | `desk:create`, or the assignee |
| `POST /requests/:id/messages/:messageId/remove` | `desk:edit` |
| `GET /people` (who can be assigned) | `desk:edit` |
| `GET`, `POST /attachments` with `on` = ticket, ticket_message | as the table above |

### What was built

- **Requests**: raise, assign, change, move along, merge and close them, with a number (TKT-2026-0001) for each company and year.
- **The conversation**: replies to the client and staff notes, kept apart by a tinted ground and the words "Staff only". A removed message keeps its place, author and time, and loses its words and files.
- **What has happened**: every move, assignment, edit, merge and removal, written by the database.
- **Files** on a request and on each message, in the same card, viewer and command-bar search as everywhere else, under the same three limits.
- **Pages**: Help desk (the list, with the clock line), a request, and New request. In the rail and the command bar for those who may open them. Someone without `desk:view` who has a request of their own sees "My requests".
- **The `desk` area** in Settings › Roles, and the Support agent role in every company.
- **Sample data**: twelve requests from the twelve sample clients, from two hours to a month old, in every status, added once.

### Decided while building

- **The database gives the number, not the API.** The trigger that saves a request takes it, so no statement can choose, skip or repeat one, and a request that fails gives its number back. The API also takes the company's lock, as the design says. The year is Nairobi's.
- **All times are the database's.** Nobody can backdate a request or a reply, which the targets (SD-2) will be measured against.
- **Closed is final.** Nothing is written, added or changed after it, except that `desk:edit` can still remove a message or a file. Resolved can be reopened. The page says so before closing.
- **What was asked never changes.** The subject can be corrected, and the old one stays in the history. The description can't be edited at all.
- **Whoever a request is assigned to can answer it**, write notes and add files, whatever their role. Changing its status, assignee or details needs `desk:edit`. Whoever only raised one reads it.
- **An assignee sees the client's and contact's names.** The contact's job title, email and phone need `clients:view`.
- **A reply or a note must be chosen**; the API has no default, because a note sent as a reply can't be taken back.
- **Merging closes one request and points it to the other.** Messages are not moved, so nothing one person wrote turns up in another's thread. Both must be the same client's.
- **Files on a message are added after it is saved**, by its author. No drafts, so `guard_attachment_update` did not need to change.
- **A file on the request itself is for staff.** The portal (PT-2, PT-3) must show only files on `reply` and `client` messages.
- **The clock line shows time since opened**: solid once answered, hollow until then. No red until there are targets to miss.
- **The list answers 403** to someone with neither `desk:view` nor a request of their own. A single request that isn't theirs is always 404.

### The check against section 4

- **A bug, fixed.** If a request was moved along before anyone had replied, its first reply was refused when it came from an assignee without `desk:edit` (an Employee): the database took timing that first reply for a change of their own. It is allowed now, and nothing else is. Tested from each status, and with plain SQL.
- **All five `desk` grants are offered to roles**, and the duty pair `publish-own-articles` (watch) is in, as 4.3 says. The first build had left out `approve`, `admin` and the pair.
- **The Support agent's words are 4.3's own**: "Answers clients' requests and keeps the help articles. No money."
- **A page opened by address by someone who may not use it says so, and shows nothing else.** New request used to show them its form, and the list its filters.
- **The first build didn't typecheck**, though its notes said so: Settings › Roles had no name for the help desk. It has one now.
- **The pages were looked at**, which they had not been. Put right: cramped table rows, labels touching on the clock line on a phone, a client named twice when its contact has no name of their own, an unstyled Details box, no title on a refused request, and a total that didn't say why it differed from the sentence above it.
- A merge into a request the reader can't see now says "another request".

### Email and notices (added once W2-01 was on main)

- **Two emails**, through `queueMessage` alone: `ticket_received` when a request that names a contact is raised, and `ticket_reply` with each reply. To the contact's own address; none if they have no usable one or are archived. A reply is saved whether or not its email can go, and the page says which.
- **Writing it is the permission.** `message_kinds` still names no grant for either kind. `guard_outbound_message` (re-created here from 0031, one condition added) lets a person queue the email of the request or reply they have written in the same transaction, so an assignee without `desk:create` can, and can send nothing else.
- **The database works out the message** (`desk_mail_for`) and takes only that: address, name, subject, text, related record, once. This holds for the owner and system work too (`guard_desk_mail`). The words are therefore in two places, `mail/layouts.ts` and 0044, and `desk-mail.test.ts` fails if they differ.
- **A staff note has no email to queue**: `desk_mail_for` reads kind `reply` alone.
- **Removing a reply calls off its email** if it hasn't gone (`cancel_removed_reply_mail`, which runs with its owner's rights and reads no message). The owner can't resend it.
- **Files don't go with a reply.** Axyon sends plain text only.
- **A notice**, `request_assigned`, to whoever is given a request, with its number alone and never to oneself. The database takes it only in the transaction that gives them the request.
- W2-01's own tests used `ticket_received` as their stand-in kind; they use `statement` now.

### Review and fixes

One independent security review of `7907378` (23 Dec 2026): Critical 0, High 0, Medium 0, Low 8, "merge as is". Fixed in `0044` itself, each with a test:

- **L2.** The counter of requests is readable only with `desk:create` or `desk:view`.
- **L3 and L5.** The app role can't name the id of a request or a message; the database gives it. So no insert can use up a number, or tell whether an id exists in another company.
- **L4.** The one change allowed without `desk:edit` is allowed only until the first reply is timed. After that not even `updated_at` moves.
- **L6.** A removed message's words leave `ticket_messages` for `ticket_removed_words`, which no role of the app can read. They are kept as the record of what was removed. A closed request keeps its files, but for `desk:edit`.
- **L7.** Characters that turn text round or hide in it are taken out by the API and refused by the database. The joiners that emoji and some scripts need stay. Typed text on the help desk's pages keeps its direction to itself.
- **L8.** 20 replies and notes a minute for each person in a company, in the same limiter as uploads and reports.
- **L1** (a right to make temporary tables, which `bootstrap.sql` takes away and nothing checks) is about the whole base, not this part. Theo has it as a change of its own; it is not in this one.

### Different from the design, section 4

- `ticket_events` also has the kinds `raised`, `edited` (with the field) and `message_removed`: the brief asks for every edit to be recorded.
- `paused_minutes` is not counted yet. The status events hold the exact times, so SD-2 can work it out for older requests too.
- `project_id` is on the table but nobody can set it until SD-4 uses it.

### Tests

New: `desk.test.ts` (23: every move allowed and refused, each refusal also as the app role with plain SQL, another company, the Employee's scope, notes searched for in every table and every other answer), `desk.race.test.ts` (5, real PostgreSQL only), the web's `desk.test.ts` (7). Extended: the access matrix, `upgrade-backfill.test.ts` (0044 adds exactly its own grants), `roles.test.ts` (the five `desk` grants and their duty pair), `sample-data.test.ts`, the web's access and attachments tests. In `w2-ground.test.ts`, tickets are no longer an example of a record that takes no files. The access matrix's set-up has 60 seconds instead of 10.

Counts: 1,286 passed and 16 skipped, with W2-01 in. The skipped are the race tests: all 16 passed on PostgreSQL 16 with UTF-8. `desk-mail.test.ts` (9) is new, and runs as an ordinary database owner. Typecheck, build and gitleaks pass.

### For Ian

- **Two grants ahead of their use.** The role editor offers "Publish help articles to clients" and "Set working hours, reply targets and support plans", and the Support agent "keeps the help articles". Section 4 sets these words and grants now, and SD-2 and SD-3 build what they are for. The code's own older rule is to offer only grants already in use. I followed section 4. Until then `approve` does nothing, and `admin`, as in every area, includes the four others.
- **Which status may follow which.** Section 4 asks for a fixed table and doesn't give it. The one built is under "Status moves" above.
- **An event for every edit.** Section 4 lists the kinds of event without edits; the brief asks for them, so there are three more kinds (above).

- **W2-D8, a Support agent role**: built, as recommended. It sees clients and their people, and no money.
- **A closed request can't be reopened.** Resolve is the step to use while the client may still answer. Say if you want closing to be undoable.
- **Who asked is emailed whatever they are ticked to get.** Someone named on a request is told it was received and gets each reply, even if "Requests" isn't ticked for them on the client's page. That tick is still read by nothing. Say if it should decide.
- **The emails invite no answer.** Axyon can't read incoming mail, so what a client writes back goes to the company's reply address, not to the request.

### Not verified

- The pages were opened in Chrome only, at 1440 and 390 wide, from a production build with sample data: the list, New request and a request, as the Owner (dark mode too), Support agent, Project manager, Employee and HR. Not in Safari or Firefox, or on a real phone. No file was added and no message sent by hand in the browser; the tests do both through the API.
- PostgreSQL 17 has not run this. The race tests passed on a scratch PostgreSQL 16; the rest ran on PGlite.

### Still to do

- **The page gate** on `axyon/click-fixes-2`. When both are on main, `REFUSED` in `lib/access.ts` needs words for `helpDesk` and `newRequest` (its test says so). The list belongs in `SPEAKS_FOR_ITSELF`: it asks the API each time, so a request assigned since the app was opened still shows. The check in New request can then go.
- **Home's news** (`services/events.ts`, same branch) lists events by area and grant. The help desk writes nothing to `activity_events`, and a test holds it to that. A part that starts to must register `desk` there with `desk:view`.
- **PT-1**, when clients can open their requests: `ticket_received` and `ticket_reply` then carry a link, so `desk_mail_for` and the layouts change together; and the assignee is told when the client writes.
- **SD-2**: working hours, targets, plans, escalation, Home items, red on the clock line, closing resolved requests by themselves. **SD-3**: canned replies and articles. **SD-4**: time, ratings, the monthly report.
- **PT-1 and PT-3**: the foreign keys for the two portal-user columns, the portal's own policies, the function that writes `client` messages, and what such a message does to a waiting or resolved request. The test that lists every function reading `ticket_messages` must be changed on purpose when that function comes.
- A client's requests on the client's own page.

## 2026-12-23 · Click-through fixes

The browser test of 23 Dec 2026 (pull request 58, `docs/reviews/click-through-2026-12-23.md` there) opened every page as every role and found 5 things broken, 4 access findings and 57 addresses where something looked wrong. This part fixes them. No new feature, no migration, no new dependency, and no change to who may do what beyond closing the four access findings.

### Access

- **Home's news goes by permission (Access 1, a security fix).** `GET /home` sent everybody the latest events with everything recorded about them: an asset's cost, a month's depreciation, and it would have sent a disposal's price and gain. Now `services/events.ts` holds two lists of what is allowed: which module's `view` grant each kind of event needs (by the part of its code before the dot), and the few details of each the page draws. An event whose kind is not listed goes to nobody, so a new module's events cannot leak by being forgotten. The filter is in the query, so hidden events no longer push a person's own out of the last eight either.
- **Payment news now needs `payments:view`.** It went by `invoices:view`. Every standard role that has one has the other, so only a role a company made itself can notice.
- **The same fault was on an invoice's timeline.** Someone with invoices but not Money in was refused the list of receipts, yet the timeline sent each payment's amount, reference and receipt. Payment lines now need `payments:view`, and each line carries only what the page draws. The other histories (an asset's, stock movements, a client's page, arrivals, limits, roles) were checked and already ask for the right grant.
- **A page you may not open says so at once, alone (Access 2 and 3).** One gate around every page (`components/PageGate.tsx`, words in `lib/access.ts`) shows the page's name and one sentence, instead of an empty list or a form filled in for nothing. The API refuses exactly as before; the page only says it sooner.
- **Goods switched off is given as the reason.** The API and the page both say the company holds no goods, not that the person's role lacks something. Any member may already read that setting.
- **Journals shows New journal only to those who may post one (Access 4).**

- **Pages that came in while this was built** follow the same rules: the help desk, Settings › Email, and the People and Files cards. The help desk's New request had a refusal of its own; the shared gate says the same words now. No help desk or email event reaches Recent, because neither has been given a place in the list.

### Broken

- **Report totals** were drawn as small boxes with the figures cut off, because the rows shared a class name (`key`) with the keyboard-shortcut key. The rows are now `grand`, and a test keeps `key` for keyboard keys. On a phone the two amount columns are narrower, so account names are readable.
- **Print pages** shrink to the window on a phone. Printed or saved as PDF, the paper is always real size.
- **Recording a payment** says "Nothing was recorded" only after an attempt that was stopped.
- **Money in** no longer shows loading rows for ever when it is refused or fails; the drawer in Trial balance had the same fault.
- **`npm run dev:seed`** no longer stops for a named company with no clients: leads and deals wait until there are some.

### Looks

- **Fixed once, in what the pages share**: tab strips and filter switches scroll inside themselves; "KES" is joined to its figure by a space that never breaks (a test finds any that isn't); tables on a phone keep each column as wide as its words and scroll inside their card; buttons beside a title go to a second line; the company's logo stays whole.
- **Home**: words for every event code (a test fails when a code has none); chart words are left out where they would touch, and the tax dates become a list on a phone; dots find free space, and show a figure only where it can be read; a long Needs attention list has the other widgets beside it.
- **Cash ahead** says what it leaves out: pay and payroll taxes, VAT, overdue invoices and new sales. The estimate itself is unchanged.
- **The client's copy of a document** has the company's colours before the company first saves its look. **A fully paid invoice no longer prints "How to pay"**, on the link, on screen or on paper.
- An unknown address has a page of its own, with a way back.
- **Pages the first run had only measured** were looked at by eye: about 60, at both widths, and the changed ones in dark mode. That found and fixed a cramped New journal, Repeating invoices, Withholding certificates, Cash flow balances and purchase order lines on a phone, the pay run's names squeezed to a word a line, a VAT summary with its last column out of view, and "3 piece" in the stock list.
- **The new People card on a client** used the class name of the card Settings › People is drawn on. It has its own now, and a test keeps shared card classes in one file.

### Left as it is

- **"VAT payable" among the assets on the Balance sheet** (Looks wrong 7). Account 1160, input VAT, has that line name in the chart of accounts. It is an accounting question, so the chart was not touched. **For the accountant**: should 1160 be shown as "VAT receivable" (or netted against 2100) on the Balance sheet?

### For Ian

- A paid invoice, printed again, no longer carries your payment instructions. Say if you want them kept on paper.
- The pay run's table shows plain figures, with "in Kenyan shillings" under it, so all its columns fit.

### Not verified

- **A real phone, Safari and Firefox.** The phone width is Chrome at 390 by 844.
- **Paper.** Print pages were looked at on screen, in Chrome. Nothing was printed, and no PDF was saved.
- **Payment lines hidden from a company's own role** (invoices without Money in) are tested through the API, not clicked.
- **Dark mode** by eye only on the pages whose colours changed. The rest were measured.
- The independent review of Access 1.

### Still to do

- **The development server stops answering after about 7,400 requests.** Its memory grows by roughly a quarter of a megabyte a request, and at about 2.2 GB every request gets a 500 until it is restarted. `main` at 0f83575 does exactly the same, so this part did not cause it. It was measured only on the development database, which runs inside the API's own process. **Not known: whether the API grows the same way on PostgreSQL.** Check that before going live.
- **A full click-through now passes that number.** The last roles of a long run then report hundreds of false findings. Until the cause is fixed, the harness should restart the API part-way.

## 2026-12-24 · Memory: the development database, the request limits and the containers

The API failed after about 7,400 requests in development. The question was whether production would too. It would not. Branch `axyon/memory`, no migration.

### What was found

- **The leak was PGlite 0.3.7, the development and test database, alone.** It never emptied one of PostgreSQL's working areas (`MessageContext`), so every statement stayed in memory. It happens with no Axyon code at all.
- **The API does not leak.** 32,000 requests over 155 addresses, with writes and the background worker, on PostgreSQL 16: 27.3 MB of JavaScript memory at request 1,000 and at 32,000; 140 MB in all, then 151. One database connection used without a break settled at 50 MB.

### PGlite 0.3.7 → 0.3.16

- **Why it was held, and what answers it.** The one reason recorded (17 Dec 2026) is that the tests must run the same PostgreSQL major as production, 17, and 0.6.1 embeds 19. 0.3.16 embeds 17.5, as 0.3.7 did. The hold on 0.4 and later stays, in `.github/dependabot.yml`.
- **0.3.16 does not leak**: 209 MB for the database at the first request and at the 32,000th.
- **The package**: development only, so not in the production images. No install script and no dependencies. The lock file's SHA-512 is the registry's and the downloaded file's.
- **A folder made by 0.3.7 opens with its data intact.** A sample company, 123 tables and 2,911 rows: a hash of every table was the same. After 0.3.16 had written to it, 0.3.7 opened it again, all tables the same, and could write.
- **Back up the folder first all the same**: stop `dev:api`, then copy `.axyon-dev` whole. It holds the key as well as the data, so keep the copy as private as the original. Going back was tried once, on sample data, after a clean stop.

### A ceiling on the request limits (`security/rate-limiter.ts`)

- **100,000 keys for each limiter**, about 20 MB, or 38 when every key is a long link name. Before, the number grew with the traffic of the last minute: a million keys took 193 MB.
- **When it is full, a new key takes the place of the oldest one still under its limit.** A key at its limit is never pushed out before its minute is over, so a flood can't free an address that is held back. Only if all 100,000 are at their limit is a new one refused.
- **The trade.** In a flood of more than 100,000 new keys a minute, a visitor still under their limit may start again at one, so an attacker with that many addresses gets some requests more. The other choice was to refuse every new key once full, as sign-in does. That suits passwords, but here it would let the flood shut out every client opening an invoice.
- **The other end of it.** A million requests in one minute, from some 1,700 addresses, could put every place at its limit; every new link is then refused until the minute is over. That is beyond what this server can take in any case (review, L1).
- **Addresses, public links and signed-in people are now counted apart.** A first version kept addresses and links together, and a test showed one address pushing out its own count by naming many links. Nothing done without signing in can now touch the counts of people who have.
- **The address is counted before the link**, so one that is over its limit adds nothing more to remember. An address is therefore also charged for requests refused because the link itself is over its limit.
- **Sign-in's own counts** already stopped at 200,000. One was added after the review (below).

### Memory in production (docs/DEPLOY.md, "Memory", with the sums)

- **A ceiling for every container**: postgres 1,024 MB, api 896, web 512, edge 192, migrate 256. The containers don't use swap.
- **Database connections: 20 → 10**, now a setting, `AXYON_DB_CONNECTIONS` (2 to 50, anything else stops the API). Twenty at 50 MB would have been 1 GB for connections alone.
- **Password checks run two at a time, not four.** Each takes 128 MB. On two processors 16 checks took as long either way and peaked at 297 MB, not 552. How strong the check is has not changed.
- **2 GB of swap is now part of setting up the server**, for building images while Axyon runs. It is encrypted (below).
- **The web server's cache folder went from 256 MB to 32.** It is held in memory, and no page uses it.

### The security review of `2529817`, and what was done

24 Dec 2026: Critical 0, High 0, Medium 3, Low 4. All on this branch, each with a test unless it says otherwise.

**M2, sign-in could be kept shut by one address for a while, or by some 63 for good.** Older than this branch.

- **One address may have two password checks running or waiting**, an IPv6 /56 counting as one address.
- **Eight places in all, not 32**: four for each password thread. Eight at full strength took 2.9 to 3.5 seconds here with five other jobs on two processors, and 1.7 seconds of each processor's own time; the reviewer measured 2.3. Past that the answer is "busy", as before.
- **Password checks have threads of their own** (`security/password-pool.ts`, Node's `worker_threads`, no new package). Behind a full queue, eight name lookups were back in 14 ms and eight file reads in 34; the first check took 750. Before, they waited 2,188. Eight checks peaked at 340 MB on two threads, from 58, and 85 were left after. `UV_THREADPOOL_SIZE` is gone from the compose file. `AXYON_PASSWORD_THREADS` sets the number, 1 to 8, two unless set.
- **Two of the eight places are kept** for signed-in people and for networks someone was fully signed in from in the last 30 days.
- **They are kept for the network, not for the network and the account.** The brief preferred the account, if that told nobody who has one. It would: many people share an address (an office, a phone company's customers). With the queue full, one of them could type an email and learn from "wrong password" instead of "busy" that it has an account, used from there. By network alone the email makes no difference. What a full queue does show is that somebody on one's own network uses this Axyon.
- **An IPv6 /56 has 200 wrong passwords in 15 minutes**, besides the 50 for each /64 in it. Without this, three home connections with 256 /64s each could hold the open places for good. It is 200 and not 50 because a phone company may give each phone in a /56 a /64 of its own.
- **Refusals are the same with and without an account**, in words and work: "busy" is said before anything is looked up, and a wrong password costs one hash of the same strength either way. Before, the first unknown email after each start cost two.
- **What is left.** A flood from enough networks (three at any moment, and about 64 IPv4 addresses or 16 IPv6 homes to keep it up) can still keep out someone who signs in from a network not seen lately. The networks are kept in memory, so a restart forgets them until a signed-in person's next visit. Two strangers' checks at a time can also hold back others on their own network.

**M1, a full limiter cost each new key some 150 times the work.** The order is now a chain of its own, never a walk over the `Map`. A new key costs 0.9 µs below the ceiling and 1.5 at it; over 200,000 more, 1.1.

**M3, swap could hold secrets in the clear.** The runbook now makes encrypted swap, with a random key at each start (`deploy/systemd/axyon-swap.service`), before any secret is on the server. It says why, gives the checks to run, the check that containers are kept out of it, and what to do in an incident and when the server is given up. A unit file of our own, not `/etc/crypttab`: the order of the steps is then plain to read, and the file is only opened once the disk can be written to.

**The Lows.** L1: recorded above. L2: `/tmp`, the web cache and `/dev/shm` are in the sums and made smaller, and PostgreSQL no longer splits a query between processes, whose memory was in no sum. L3: the API works the sums through at every start, from its own ceiling and the database's, and logs a `MEMORY WARNING`. L4: the runbook watches the restart count (by reading only).

### Tests

New: `rate-limiter.test.ts` (11), `deploy-memory.test.ts` (11, which hold the guide's sums to the compose file), `sign-in-queue.test.ts` (10, the reviewer's 32 tries among them), and two more in `server-startup.test.ts`. 34 more tests than `main`; the totals are in the pull request. The skipped are the race tests, which need a real PostgreSQL (they have run since: below). Typecheck, build and gitleaks pass.

Changed on purpose: three tests sent more than two password checks at once from one address, or asked for a place without saying for whom. `vitest.config.ts` gives a file's set-up 60 seconds, not 10, because running every migration takes that long on a busy machine.

### The check of `6503564`, and what was done

25 Dec 2026: the findings above closed; three new Lows. Each is closed here, with a test (`sign-in-queue.test.ts`).

- **N1, work that can't be sent to a password thread** fails that one request, and the thread is free for the next. The log gets a plain sentence, not the reason, which can quote what was sent.
- **N2, a time limit: ten seconds**, the wait in the queue included (a full queue takes two to four). Past it the person gets the ordinary "busy", the same for an email with an account and one without, and the try isn't counted. The log says what happened. The stuck thread is stopped, and its replacement opens once it has gone, not before: Node can't interrupt a hash already under way (tried: it ended when the hash did), and it holds its 128 MB until then. Two at once would break the memory sums.
- **N3, the kept places can't be earned by signing up.** On an open deployment, only someone in a company that has been here **seven days** makes a network familiar, or uses a kept place to change a password. "A company that already existed when they signed in" was the first idea. It leaks nothing, but it fails: whoever makes a company can sign out and in again, and it then existed. Where sign-up is closed (Gate 1) everyone in the company counts from the first day, as nobody can make one. It is asked only of someone past both steps, so it tells a visitor nothing about any account.
- **What N3 leaves.** Someone patient can sign up, wait a week, and then make several networks familiar with one account. A limit on networks for each person belongs with moving them to the database ("Still to do"), before sign-up opens.
- **The runbook has "Sign-in is being flooded"**: how to see it, blocking a network at the edge or the firewall, what a protection service would add and cost, and that a restart forgets the familiar networks. The commands that read the log were tried on a line the API wrote; the Caddy and ufw ones were not run (neither is on this machine).
- **Two race tests** (`contacts`, `desk`) called `signUp()` without the visitor's address and failed. Fixed; all race tests pass on PostgreSQL 16.
- **`tenancy.test.ts` closes each database as its test ends** (from `axyon/trial-all`, `0b66fe6`): 2.2 GB at most, not 4.

### Not verified

- **PostgreSQL 17 and Node 26.** The measurements ran on PostgreSQL 16 and Node 22.
- **The ceilings on a real server.** There was no Docker here, only a check that the compose file reads as meant. The figures for the system, Caddy, the health check and autovacuum are estimates.
- **The encrypted swap.** The unit file was checked with `systemd-analyze verify` only: this machine's kernel has no dm-crypt. The runbook's checks, and the restart, are the real test.
- **`max_parallel_workers_per_gather` and the containers' own swap limit**, for want of Docker.
- CI has not run on this branch.

### Still to do

- **Keep the sign-in counts, and the networks signed in from, in the database** (L4), so that a restart doesn't forget them. Before a second company or open sign-up, and with a limit on how many networks one person can make familiar.
- **For Ian: what is left of M2** (above), as a risk to accept in writing for Gate 1. The runbook step the reviewer asked for first is there.
- **The sign-in page could try again by itself** after "busy". Today the person presses the button again.
- At first deployment, run step 2's swap checks, before and after a restart of the server.
- At first deployment, run the checks under "Memory" in `docs/DEPLOY.md` during a build and again after a week, and correct the sums.
- The click-through's advice to restart the API part-way (`axyon/click-fixes-2`) is no longer needed once both are on `main`.
## 2026-12-24 · SD-2 targets and support plans

The second part of the Help desk (design, section 4). Migration 0045. Decisions W2-D9 (a client who owes late still gets help, with a word to staff) and W2-D10 (the starting targets and hours) are Ian's, approved as recommended (AP-026). The first commit fixes the five Lows from the fix check of SD-1.

### What was built

- **Working hours, targets and support plans**, in Settings › Help desk, for `desk:admin`. A plan ties a client to a repeating invoice and a project, with hours included and, if wanted, targets of its own. One active plan for each client; ended, never deleted.
- **The clock.** Each request has a time its first reply is due and a time it is due to be resolved, in working time: no nights, closed days or Kenyan public holidays. Waiting for the client doesn't count toward resolving.
- **The worker's watch** (`desk.watch`, every five minutes): tells the assignee at 75% of a target, marks a miss and tells the people with `desk:edit`, says when a request has lain unassigned for 30 working minutes, and closes what has stayed resolved. Each once.
- **On screen**: the clock line now runs from opened to due, past due in red and no other colour. The list has a Target column and opens with the most urgent first. The request says "First reply due in 2 working hours", its plan, and whether the client has an invoice more than 30 days late. Home lists requests past their target.
- **Sample data**: one plan, and the dozen requests stand on both sides of their targets.

### Decided while building

- **The database keeps the clock.** The design puts it in `services/desk-clock.ts`. That module is there, pure and table-tested, and the screens use it. But a due time written by the API could be written by any SQL the API's role runs, so `time_ticket` (a trigger) works out due times, stops and misses itself, and no role has a grant on those columns. The two clocks are held together by a test: 15 named cases and 400 picked at random.
- **The holidays are a table** (`kenya_holidays`), the ledger's list copied, and a test compares them. When the ledger's list gains a day or a year, a migration adds it here too, or the test fails. A year without a list has no holidays, which can only make a due time earlier.
- **A promise is kept as it was made.** New targets or plans count for requests raised, or given another priority or client, from then on. New hours count only for requests raised from then on: a request keeps the hours it was raised under.
- **A change of priority or client counts from when the request was raised**, not from the change. So a request made urgent late may be past its target at once. This is what other help desks do. Lowering a priority does give more time; it is in the request's history, and SD-4's report should count it.
- **A miss stays a miss**, whatever the request becomes afterwards.
- **The clock also stands still while a request is resolved**, so one reopened after three days isn't late for those days.
- **Each target is warned about once.** The design has one escalation level for both. A request warned about its first reply would then never be warned about being resolved, so each target has its own mark, and the level (1 warned, 2 missed) is the higher of the two.
- **With nobody assigned, the 75% warning goes to the people with `desk:edit`.**
- **The late-invoice word** goes to people with `desk:view`, on requests a plan covers. It never says which invoice or how much.
- **An email still waiting follows its contact** (F1): to a new address, or nowhere if they are archived or the request now names someone else.
- **200 replies and notes an hour for each person** in the database (F4), over the API's 20 a minute, on every request together.
- **Whoever wrote a reply can stop its email** while it waits (F5), on the request's page.

### Review and fixes

One independent security review of `5d3d363` (24 Dec 2026): Critical 0, High 0, Medium 2, Low 6, "merge as is". Fixed in `0045` itself, each with a test:

- **M1.** Time stood still is kept exactly, so moving a request to waiting and back many times gains only the time that really went by.
- **M2.** Every miss is told once, whoever marked it: the worker, or a change that came first. One on a request closed since is told too.
- **L1.** A change of priority or client first marks what was already missed.
- **L2.** A request keeps the working hours it was raised under.
- **L3.** Waiting email whose contact changes address joins the new address's ten an hour. What is over is held.
- **L4.** The 200 an hour counts messages on requests the writer no longer sees. The count is one function that answers with a number.
- **L5.** Settings › Help desk says up to which year the holidays are known, and warns from October of that year.
- **L6, in part.** A miss is told only to people who can open the request, and the worker's index holds only the requests it may need. Left as they are: any member can read the company's hours and targets by SQL (the clock runs as whoever changes a request), and being given a request again is said again.

### Different from the design, section 4

- **The starting targets are not rows.** No row means the starting value (`desk_promise`), so a company that never opens the page has them, and there is nothing to add for new companies.
- More columns on `tickets` than listed: what was promised, when 75% is reached, since when it stands still, and what has been said.
- `rating_on` is on `desk_settings`, off, with nothing on screen until SD-4.

### Tests

New: `desk-clock.test.ts` (19), `desk-targets.test.ts` (22, as an ordinary database owner; every refusal also by plain SQL), `upgrade-desk-targets.test.ts` (1, 0045 over a help desk in use). Added to: `desk-mail.test.ts` (4), `desk.test.ts` (1), `desk.race.test.ts` (1: eight workers at once, six plans at once), the access matrix, `sample-data.test.ts`, the web's `desk.test.ts`.

The count before and after is in pull request 70, from CI, which ran the full suite. All 17 race tests also passed here, on PostgreSQL 16 with UTF-8.

### For Ian

- **A late change of priority can be late at once** (above). The other choice is to count from the change.
- **Reopening after "resolved" doesn't count the days between.** The design says only that waiting for the client doesn't count.
- **The Support agent can't set hours, targets or plans.** Only the Owner can, until you give a role that right.
- **2027's Idd days and the election day are not counted** until they are gazetted and added, as with the housing levy.

### Not verified

- Chrome only, at 1440 and 390 wide. PostgreSQL 17 runs only the race tests, in CI.

### Still to do

- **The holiday list for 2028** (the ledger's, and `kenya_holidays` with it), before October 2027.
- **SD-3** (articles) and **SD-4** (time, ratings, the monthly report: hours used against `hours_included`, and `rating_on`).
- **Pull request 62** (Home's news and the page gate): the help desk still writes nothing to `activity_events`, so there is no event to allow there. Its `REFUSED` list needs words for `helpDesk`, `newRequest` and `settingsDesk`.
- **PT-3**: what a client's own message does to a request that waits for them, and its clock.
## 2026-12-24 · G2-04 Paystack fees, payouts and settlements

Gate 2 design, sections 6.5, 7.2 (P5, P7) and 7.4, with the corrections in section 3.3 of the waves 2 and 3 design. Branch `axyon/gate2-settlements`, migration `0046_settlements.sql` (0033 in the design; numbers now follow merge order). **Online payments stay off.** While `AXYON_ONLINE_PAYMENTS` is off the hourly job does nothing, and Paystack has never been called: everything was built and tested against a fake.

### What was built

- **Payouts book themselves.** Every hour the worker (`payments.payouts`) asks Paystack which payouts it has made to each company with live keys. Each is one entry, source `settlement`, through the ledger's own `paystackSettlementEntry`: Dr the account Paystack pays into, Dr 6320 the fees, Cr 1025 what the clients paid.
- **Never a guess.** A payout is booked only when every payment in it is one Axyon holds, confirmed, for the same amount, in no other payout, and every figure agrees to the cent: each payment's amount and fee add up to Paystack's totals, and the totals to each other. Otherwise it waits (`held`) with one of ten reasons and is looked at again every hour, so it books itself once the reason has gone. `pending` and `failed` payouts post nothing. A payout dated in a locked period is booked today, as an online payment is.
- **By hand** (Money in › Paystack payouts › Record a payout), for when Paystack can't be asked. The person gives Paystack's number for the payout and types what arrived; Axyon proposes the payments that come to it. The fees are Paystack's own, kept from when each payment was confirmed, never typed. **Nothing is booked until a second person approves it**, and it stays marked "Not seen at Paystack yet" until Paystack reports the same payout. See "The decision that was reversed".
- **What people see.** A page, Paystack payouts: what Paystack holds and when it usually lands, payments with it for more than five working days, one linked picture (paid in above the line, paid out below), and both tables. One line on Money in. Paystack's fee and the payout on each payment's own page. Home: `settlement_held`, `payment_disputed`, `payouts_to_approve` and `payout_unseen`.
- **Disputes** are a notice and post nothing. A signed `charge.dispute.*` event is only a hint: the dispute is read again from Paystack, and the hourly job lists them too, so a lost message is caught. No name, email or card is kept.
- **Settings › Online payments › Paystack pays out to**: the owner's choice of bank or M-Pesa account. Until it is made, payouts wait.

### The decision that was reversed: one person recording a payout

This part first let the Accountant record a payout by hand with no second person, on the ground that "the payments, amounts and fees can't be made up; only the day and which of your own accounts are the person's word". The security review of `1980fb1` showed that this was wrong twice:

- **The fee could be made up (H1).** It was read from `payment_attempts.detail`, which anyone in the company could rewrite by SQL. A fee of KES 17.40 was turned into KES 500, and the payout booked with it.
- **Nothing ever checked the person's word (H2).** A payout that never came, or went to another account, silenced the only warning that money was missing. Paystack wasn't asked about it again, and one that Paystack did report was matched on its figures alone, wrong account included.

So it is reversed, on Theo's instruction of 24 Dec 2026:

- **A second person approves it** (`banking:approve`, the Owner by default). Whoever recorded it can't. Nothing about it can be changed after it is recorded, by anyone, so nobody else has had a hand in it: to change one, take it back and record it again. The registered owner approves their own only while no other active person could, with a note, and it is marked so. That is the rule for a bill that doesn't match its order (AP-020).
- **Paystack's own word is needed after that.** It is matched only when the number, the amount (what clients paid, the fees, what arrived), the day, the account the owner chose and the payments are all the same. If any one differs, both sides are shown and it waits for a person. Someone who didn't record it may say "it's the same payout" when only the number, the day or the account differs. When the sum or the payments differ, or Paystack says it failed, that is refused.
- **Paystack is asked from the oldest payout it hasn't shown**, for 90 days. While Paystack is connected, one it hasn't shown after five working days from its date goes to the owner's Home. One that Paystack reports with something different is not called missing: it is under "to look at".
- **If Paystack reports the payments before anyone has approved**, Axyon books Paystack's own payout, and the one recorded by hand is closed.
## 2026-12-24 · DOC-1 document store

Part 1 of Documents and signing (waves 2 and 3 design, section 5). Migration 0050. Folders, versions, how long files are kept, legal holds, "opened by", the company library, and one page with every file a person can see. **No PDF or Office file is ever opened on the server**: files are told apart by their outer bytes, as before, and shown by the viewer in the browser.

### Who may do what

| Action | Needs |
| --- | --- |
| See payouts, disputes and the line on Money in | `payments:view` |
| Record a payout by hand, and take back one's own | `payouts:create` and `payments:view` (Owner and Accountant) |
| Approve or turn down one | `banking:approve` and `payments:view` (Owner), never whoever recorded it, but for the registered owner when nobody else could |
| Say "it's the same payout", or close one that will never be booked, with a note | The same, never whoever recorded the payout it is compared with |
| Say one Paystack never showed was looked into | The company's owner |
| Choose where Paystack pays out | The company's owner |
| Book what Paystack reported | System work only, with no person set |

Recording has an action of its own, `payouts:create` (the review of the joins, M1; AP-026, least privilege). It was first `banking:edit`, which since pull request 61 also says how a bank's file is read and brings sight of bank statement lines (AP-025): a role made only to record payouts would have seen salaries. The Roles page calls it "Record a Paystack payout by hand", under Paystack payouts, and ticks `payments:view` with it. `banking:approve` is now checked, so the role editor offers it; only the Owner role holds it until an owner gives it to another.

**Who starts with it.** Owner (every action of every area) and Accountant. In an existing company 0046 gives it to every role that held `banking:edit` with `payments:view`, which is who could do this work, and to nobody else; it takes nothing away. So the Accountant can do exactly what it could, and a role of a company's own that records payouts gains nothing else.

### What the database holds (each tested by SQL as the app's role)

- **What Paystack said about a payment** (its amount, its fee, its id) is in `paystack_figures`: written once, with no person set, in the transaction that confirms the payment. No UPDATE, DELETE or TRUNCATE. The fee in every payout, by hand or not, must be that one.
- **An online payment that succeeded stays as it was**, for Axyon too. A person changes an attempt only to deal with one held for review, and can't start one. (The inbox, G2-05, brings a guard of its own with the same rule for people; both can stand.)
- A person writes a payout only by hand, in their own name, whole, and waiting. It is booked only by someone else with the grant, in one transaction with its payments and its entry (prepared by one, approved by the other). What Paystack said is written only with no person set. A booked or matched payout never changes, but for Paystack's own word for its state. No DELETE; TRUNCATE refused.
- **Days and accounts.** By hand: not ahead of today, not before its newest payment, into a bank or M-Pesa account in use, checked when it is recorded and again when it is approved. From Paystack: the same days, and only the account the owner chose.
- `matched` is refused unless the number, the figures, the day and the account are the same as those of the payout recorded by hand.
- What a person decides about a payout is in `payout_decisions`: once, with a note, never changed. Paystack's own row stays as Paystack gave it, and one a person closed is never booked after that.
- At commit, a booked payout's payments add up to its gross and its fees, and its entry has exactly the three sides above. One that isn't booked holds no payments.
- A payment is in one payout, for good (primary key on the arrival). It must be this company's, confirmed, in the Paystack account, for its own amount.
- Once paid out, a payment can't be reversed, shrink or grow (`arrivals_settled`, error `P0046`, shown as `PAID_OUT`). The row is held while it goes into a payout, so the two can't cross.
- Reading needs a payments or banking grant, in the database as well.
- `axyon_worker` may call one function more, `due_settlement_syncs`: company ids only.

**The ledger guard.** `journal_rule_settlement` is here, and `settlement` has moved from `NOT_YET` to `RULES` in `ledger-guard.test.ts`. The entry must be for a payout booked in this transaction, by the person approving it, with exactly its three sides, on its day, prepared by whoever recorded it. There is no reversal rule, so a payout can't be reversed.

### Checked with Paystack's documentation (24 Dec 2026, through a page reader; stored copies of 22 and 23 Dec)

- List Settlements and List Settlement Transactions, https://paystack.com/docs/api/settlement/ : `status` is `pending`, `success` or `failed`; `subaccount=none` gives the main account's own; `from` must be within three years; lists come in pages, with `meta.pageCount`.
- **The design had one field the wrong way round.** Paystack defines none of the figures, but in all five sample settlements read `total_processed - total_fees = total_amount`. So `total_processed` is what clients paid and `total_amount` is already less fees. Axyon books only when that holds, and `effective_amount = total_amount - deductions`.
- Disputes, https://paystack.com/docs/api/dispute/ : statuses `awaiting-merchant-feedback`, `awaiting-bank-feedback`, `pending`, `resolved`; `dueAt`.
- Manage Disputes, https://paystack.com/docs/payments/manage-disputes/ : 16 hours to answer, then Paystack accepts the dispute for the business and refunds the client from its Paystack balance. That is why Home carries it in red, which the design did not ask for.
- Webhooks, https://paystack.com/docs/payments/webhooks/ : three dispute events, and none for a settlement, so payouts are polled.

### Review and fixes

One independent security review of `1980fb1` (24 Dec 2026): Critical 0, High 2, Medium 2, Low 7, "do not merge yet". Each proof is now a test the other way round, in `settlements-review.test.ts` unless another file is named.

- **H1 and H2**: above.
- **M1** (days and accounts held only by the API): above, under what the database holds.
- **M2**: main is merged in, and `ledger-guard.test.ts` takes a real payout and forged ones through the guard.
- **L1.** The same signed dispute message sent again asks Paystack once in five minutes at most, and not at all once it is resolved. A dispute that moves on in between is caught by its own message or by the hourly list.
- **L2.** The run's time is looked at before every page.
- **L3.** A booked payout is read again for two weeks. If Paystack changes its word, it shows under "Needs a look".
- **L4.** A payout Paystack dates before one of its own payments is in the books today. Paystack's date is kept beside it.
- **L5.** A payout that can never be booked can be closed, with a note.
- **L6.** Who gains what is written above.
- **L7** (the cash flow report): still to do, below.

This new head needs a review of its own.

### Tests

1,625 on main (this branch's count less its own), 1,673 with this part: 1,646 passed and 27 skipped in the full run of `ef5591e`, after which only words in this file changed. The 27 skipped are the race tests, and all 27 passed on a scratch PostgreSQL 16. Typecheck, the build and gitleaks passed. New: `settlements.test.ts` (16), `settlements-review.test.ts` (16), `settlements.race.test.ts` (4), the web's `payouts.test.ts` (11) and one more in `ledger-guard.test.ts`. GitHub Actions had no minutes left on 24 Dec, so all of it ran on the build machine. PostgreSQL 17 has not run this.

### Different from the design

- `settlement_charges` names the arrival, and the online attempt behind it, instead of a `settlement_id` on `payment_attempts`. A payment typed in by hand on Paystack has no attempt and is paid out like any other, and G2-05's guard will refuse a person's change to an attempt.
- Four small tables more: `payment_disputes` (a stored event can't be updated with what Paystack answers), `settlement_syncs` (whose turn it is), `paystack_figures` and `payout_decisions` (from the review).
- The payout account is chosen here, because payouts can't be booked without it. **G2-03 uses `payment_settings.paystack_payout_account` and does not add its own.**

### For Ian

- **A payout recorded by hand now needs a second person.** This reverses what this part first recommended. By default the Accountant records and the owner approves; you can give the approval to someone else in Settings › Roles.
- **The number and the day must be Paystack's**, as its Payouts page shows them. Someone who types the bank's own reference instead gets a payout that waits for a person once Paystack reports it. Recommended: keep, because a number that agrees is what shows it is the same money.
- **A payout with a refund or a lost dispute taken off it waits.** Booking those comes with refunds (G2-08). Until then refund clients outside Paystack, or expect that payout to wait.
- **A disputed payment is red on Home**, because Paystack allows 16 hours. Recommended: keep.

For the accountant, through Ian: whether any of Paystack's fee carries VAT or excise RADD can use. All of it is an expense until then.

### Not verified

- Paystack was never called. The meaning of the settlement figures is read from its samples, not stated by Paystack; a wrong reading makes payouts wait, not post wrongly.
- That Kenyan payouts take two working days: the design's figure from Paystack's Kenya pricing page. On 24 Dec that address served the Nigerian page. It decides only the words "usually in your account by" and when a payment counts as late.
- How refunds and disputes appear in `deductions`, and whether a subaccount split changes the figures.
- The pages were looked at in Chrome only, at 1440 and 390 wide and in dark, with made-up data. On a phone the tabs above Money in run off the side, as on main; pull request 62 has that.

### Still to do

- **G2-08**: match a payout's `deductions` to refunds, and widen `provider_settlements_figures`, which allows none today.
- **Undoing a payout recorded by hand that never came.** A journal puts the books right today, and the owner marks it as looked into. Its payments still count as paid out.
- A payout recorded by hand that Paystack hasn't shown is asked for during 90 days. After that it stays on the owner's Home until they say it was looked into.
- Payments confirmed before this part have no figures in `paystack_figures`, so they can't be in a payout recorded by hand; Paystack's own report books them. Online payments have never been on, so there should be none.
- **G2-03**: charges Axyon did not start become arrivals; until then a payout that holds one waits. Showing "last ran" for this job in the go-live checklist.
- The cash flow report puts Paystack's fee under transfers between accounts, where `settlement` was filed before this part.
- L9 (one login for every database role) applies here too: what Paystack reported is known by there being no person set.
## 2026-12-24 · SD-3 saved replies and help articles

Part SD-3 of the Help desk (design, section 4). Branch `axyon/desk-knowledge`, migration `0049_desk_knowledge.sql`. On screen a canned reply is a "saved reply".

### What was built

- **Saved replies.** One's own, or shared with everyone who answers requests. Picked in the reply box on a request, changed as the writer likes, then sent. Never in a staff note.
- **Help articles**, for staff or for clients: write, save versions, publish, take down, archive, bring back. An article is read on its own page.
- **Pages**: Help desk › Help articles (with the picture, Reads), an article, New article, and Saved replies. Tabs join them to Requests. All are in the command bar.
- **Sample data**: seven articles and four saved replies, added once.

| Table | What the app role may do |
| --- | --- |
| `canned_replies` | Read one's own and the shared ones. Insert in one's own name. Update title, text, `shared` and `archived_at` |
| `kb_articles` | Read what is published with `desk:view`; drafts and archived ones with `desk:edit` or `desk:approve`. Update audience, status and the version shown |
| `kb_article_versions` | Read the published version, or every version with `desk:edit` or `desk:approve`. Insert. **No update and no delete** |
| `kb_article_reads` | Read. Written only by `count_article_read` |

| Route (under `/v1/companies/:companyId/desk`) | Check |
| --- | --- |
| `GET /canned`, `PUT /canned/:id`, `POST /canned/:id/archive` | `desk:create` or `desk:edit`; a shared one is changed with `desk:edit` |
| `POST /canned` | `desk:create`, and `desk:edit` to share it |
| `GET /requests/:id/canned/:id` (filled in) | `desk:create`, on a request one can see |
| `GET /articles`, `GET /articles/:id`, `POST /articles/:id/read` | `desk:view` |
| `POST /articles`, `POST /articles/:id/versions`, `PUT /articles/:id/audience` | `desk:edit` |
| `POST /articles/:id/publish` | for clients `desk:approve`, for staff `desk:edit` |
| `GET /articles/:id/versions/:id`, `POST /articles/:id/status` | `desk:edit` or `desk:approve` |

No role's grants change: 0044 gave the `desk` grants already.

### What was decided

- **The title and category belong to the version, not the article** (section 4.2 puts them on the article). Otherwise someone who may not publish to clients could change what clients read, by changing a title.
- **Publishing names the version that was read.** A newer version saved a moment later stays unpublished. The permission goes by the audience the person was shown; if that has changed, nothing is published.
- **Who an article is for changes only while it is a draft.** So a published staff article can't become a client one without someone publishing it to clients.
- **Whoever may write or publish may take an article down.** Taking wrong words away should be quick.
- **Two writers at once**: the second to save is told, and nothing is written over.
- **A shared reply stays shared.** Its writer can't take it from the others; someone with `desk:edit` can remove it.
- **An article's text is a small set of marks**: headings, lists, steps, bold, italic, code, and `https://` links. The web app turns them into React elements; HTML is shown as the characters typed. Every link shows the site it really opens after its words, as in "our site (radd.co.ke)", unless the words are exactly the address. **No pictures yet**: files hang on eleven kinds of record, and an article isn't one.
- **Three names are filled in, on the server**: `{{client.name}}`, `{{ticket.number}}`, `{{my.name}}`. Any other double curly brackets are refused by the API and the database. A name there is none of stays marked, and neither the reply box nor the API sends it.
- **Opens are counted by day, never by person.** The picture shows 13 weeks (91 days) where section 4.6 says 90 days, so that every bar is a whole week. The design's `opens` column is this table's sum.
- **Limits**, in the API and the database: 200 saved replies for each person (1,000 ever made, counting removed ones, which are kept), 60 versions an hour. In the API: 30 counted opens a minute.
- **The guards name their search path**, so a temporary table can't stand in for a real one (review of SD-1, L1).
- `textParts` (`lib/desk.ts`) finds the end of an address by counting back, not by a pattern that slowed sharply on a long run of dots.

### Tests

New: `desk-knowledge.test.ts` (24: each rule through the API and, as the app role, by plain SQL; another company; drafts looked for in every answer a reader gets) and the web's `article.test.ts` (9: the marks, HTML that stays text, links, fifty thousand awkward characters). Extended: the access matrix (every new route and page) and `sample-data.test.ts`. 1,566 passed before, 1,596 at the review and three more since, with 16 race tests skipped here as before (they need PostgreSQL). Typecheck, the full suite, the build and gitleaks ran on the build machine, because GitHub Actions had no minutes left on 24 Dec.

### Review and fixes

One independent review of `6f61afe` (24 Dec 2026): Critical 0, High 0, Medium 0, Low 4, "fit to merge". All four are fixed on the branch, 0049 included (not merged yet), each with a test:

- **Low 1.** A link's words could still name another site ("radd.co.ke.", "Sign in at https://radd.co.ke"). A rule that looked for addresses in the words was tried, and invisible characters got past it (fix check at `817e29b`), so the words are no longer judged at all: the real site always shows, in plain letters (`xn--…` for other alphabets).
- **Low 2.** The API refuses a reply with a name still to be filled in.
- **Low 3.** Removed saved replies count toward a limit of 1,000 made by one person.
- **Low 4.** An article and its versions are read in one statement, so a reader gets a whole answer while someone publishes. The test reproduces the fault on the old code.

### For Ian

- **One person can write an article for clients and publish it**, if their role has both grants. The design has this as a pair to watch, not one to stop, and both names are kept on every version. Recommended: keep while the team is small.
- **Clients can't read any article yet.** That needs their sign-in (PT-2). The article page says so.
- **An Employee who is given a request has no saved replies or articles**, because both follow the help desk's grants. Say if they should.

### Not verified

- The pages were opened in Chrome only, at 1440 and 390 wide, on sample data. Not in Safari, Firefox or on a real phone.
- PostgreSQL 17 has not run this. The tests ran on PGlite, with the migrations applied by an ordinary role as in production. Two people saving at the same moment is guarded by locks but has no race test.
- The fixes made after the review have not been reviewed.

### Still to do

- **PT-2**: clients read articles that are published and for clients, through the portal's own function, which must read the published version alone.
- A limit on how many articles a company keeps. Today only the 60 versions an hour hold them back.
- Pictures in articles, from Axyon's own files. Finding an article by the words inside it, and from the command bar's search. Putting a link to an article into a reply.
- A race test on PostgreSQL for version numbers and the two limits.
- Seen, older than this part: on a phone, a page with almost nothing on it stretches the top bar (`.shell` in `globals.css`).
| Files on a record: see, add, remove | That record's own permissions, as before |
| A new version, moving a file to a folder | Whoever first added the file (a version) or added it (a move), or someone who edits its record. A version also needs the right to add files there |
| Folders on a record | Make: whoever may add files there. Rename or remove when empty: whoever made it, or someone who edits the record |
| The library and the Files page | `documents:view` |
| Add to the library | `documents:create` |
| Remove from the library, and its folders | `documents:edit`, one's own files included |
| How long files are kept, what a file is kept as, holds | `documents:admin`, on files they can see |
| Who opened a file | Whoever edits the record it is on |

Starting grants, as 5.4 says: Owner all; Accountant, Billing, Sales, Project manager and Support agent `view` and `create`; Viewer `view`; the rest none. The duty pair `prepare-and-sign` is in (watch).

### How long files are kept

- **A file that is being kept can't be removed in the ordinary way, by anyone, the company's owner included**: its date is still to come, it is a contract with no end date yet, or it is on hold. The database refuses it too, and freeing space skips such files. The one exception is a file added by mistake, below.
- **A date once set only ever moves later.** Changing a rule moves no date: it is for files added or marked from then on.
- Files on invoices and bills are tax records from the moment they are added. Those already there are dated from the day they were added.
- A contract or staff file is kept with no date until someone says when it ends or they leave; then the years are counted from that day. **A day already past can free the file at once, so only the owner gives one, with a reason** that stays on record (`file_past_ends`) and shows in the file's details. No date can be endless.
- Every file already on an invoice or bill gets the starting 7 years when 0050 runs. One already removed gets no date, so its contents can still be deleted.
- A hold is on every version of a file, however it is set. A hold and lifting it each need a reason, kept in the audit log. A help desk message can't be removed while a file on it is kept.

| Kind | Starts at | Least allowed | From |
| --- | --- | --- | --- |
| Tax record | 7 years | 5 | The day added |
| Contract | 7 years | 1 | The day it ends |
| Signed document | 7 years | 1 | The day added |
| Staff file | 5 years | 5 | The day they leave |
| Everything else | none | none | The day added |

### A file added by mistake (AP-026, 24 Dec 2026)

Personal data put in by mistake must be removable. **This differs from the design**, whose 5.3 (and the DOC-1 brief) refuses removal under a retention date "for every role". It holds for every kind of kept file, one version at a time.

| When | Who | Refused |
| --- | --- | --- |
| Within 24 hours: "Take back" | Whoever added it, or the company's owner | On hold; or a client has it |
| At any time: "Take out" | The company's registered owner alone, with a reason, after confirming it is not a record the company must keep | On hold |

- **The contents are deleted from the live database at once.** They can stay in backups until those expire: the server keeps 14 daily and 8 weekly backups, about two months (`docs/DEPLOY.md`, Backups). A backup made by hand stays until ten newer ones are made, and a copy off the server for as long as that store keeps it. The database's write-ahead log holds them until it is recycled. The pages say so.
- What stays is a row in `file_erasures` that no role can write, change or clear: name, size, fingerprint (SHA-256), who added it, who took it out, when and why. It shows in the record's Files card and in the file's own details, and there is an entry in the audit log.
- **The owner may have the name removed too**, in the same step or later, for a file taken back as for one taken out. It is the one change the record allows, once, and it says who did it, when and why. Then the record says "Name removed". To make that true, the audit log no longer keeps file names at all, because it can't be changed: it names the file by its id, and the name is on the file. Entries written before 0050 still hold names; there is no live data yet.
- **A tax record must not go this way.** The confirming step says "Tax records must be kept for at least five years" and the owner ticks that the file was added by mistake and is no such record. Axyon can't check that it is true: the reason and the fingerprint are what an auditor has.
- **The 24 hours run on the database's clock** (`attachments.added_at`), which nobody can set.
- **"A client has it"** means it shows in their portal, or it is on a help desk message that isn't a staff note. Axyon sends files to clients in no other way today. PT-2 and DOC-3 must widen `attachment_sent()` when they add one.
- A version number is never used again.

### Sources, all checked 24 Dec 2026. For the accountant and an advocate to confirm

| Rule | Source | How it was read |
| --- | --- | --- |
| Documents required under a tax law are kept for five years from the end of the reporting period they relate to; longer for an amended assessment or a case already begun | [Tax Procedures Act, Cap. 469B, section 23(1)(c) and (3), as at 1 September 2026](https://www.kra.go.ke/images/publications/Tax-Procedures-Act--2026.pdf) | KRA's own copy, published by Kenya Law |
| A company preserves its accounting records for at least seven years from the date they were created | [Companies Act, 2015 (No. 17 of 2015), section 630(2)](https://www.kpda.or.ke/documents/Policies/The%20Companies%20Act%202015.pdf) | **The Gazette text as passed in 2015, on another body's site. Kenya Law's [current text](https://new.kenyalaw.org/akn/ke/act/2015/17/eng@2023-09-15) would not load, so later amendments are not checked** |
| An employer keeps an employee's written particulars for five years after employment ends | [Employment Act, Cap. 226, section 10(6)](https://www.asi.it/wp-content/uploads/2022/11/1_EmploymentAct.pdf) | **Kenya Law's 2012 revision, on another body's site. The [current text](https://new.kenyalaw.org/akn/ke/act/2007/11/eng@2024-04-26) would not load** |

Seven years from the day a file is added covers both the first and the second, as long as papers are added within a year or so of the period they belong to. No law was found or looked for behind the 7 years for contracts and signed documents: they are the design's figures.

To confirm: whether seven years suits every company (a sole trader has no Companies Act duty); whether contracts should wait on the time allowed for claims under the Limitation of Actions Act, whose text could not be opened; which papers on a staff file fall under section 10; and how keeping a file sits with someone's right under the Data Protection Act, 2019 to have personal data erased.

### What was decided while building

- **The database gives the version number, the date and the folder of a later version**, whatever the statement says. The versions of a file are removed together, or not at all.
- **Folders and versions are for files on the record itself**, not in a comment, a note or a help desk message.
- **A record holds up to 200 folders, and one person makes up to 200 in 24 hours.** Far more than anyone needs; it stops the table being filled.
- **A folder never moves**, so it can't end up inside itself. Files move freely. Only an empty folder can be removed.
- **Opened by** counts what the audit log already counted: opening a document and downloading anything. Looking at a picture is not counted. One row for each person, file and day; the database writes the day and the count.
- **`guard_attachment_update` is re-created here**, as the design plans. SD-1's own trigger for closed requests is untouched. Nobody else should re-create it from the 0044 text.
- **`portal_visible` is made now with no grant**: nobody can set it until PT-2. `file_opens.portal_user_id` waits for PT-1 in the same way.
- **W2-00's open point L4 is closed**: the `documents` area now exists, and what each grant opens is tested.
- The access matrix now moves its data to a fresh database part-way through. PGlite 0.3.7 never gives back the memory a statement used, and the longer table reached the limit. The move can go once `axyon/memory` (0.3.16) is in.

### Review and fixes

One independent security review at `ae2abd1` (24 Dec 2026): Critical 0, High 0, Medium 1, Low 5. All fixed in 0050 itself, each with a test:

- **M1.** The name of a file taken back could never be removed. The owner now can.
- **L1.** `take_back_file()` told anyone in the company which ids were files, and which were on hold. No such file, somebody else's and one on hold now answer the same.
- **L2.** An old end date freed an open contract at once, with no trace by SQL, and the database took endless dates. See "How long files are kept".
- **L3.** A hold set by SQL sat on one version. It now spreads to all, and none is taken out while any is held.
- **L4.** Folders had no limit. **L5.** "Gone for good, at once" said more than is true of backups.

### Tests

New: `document-store.test.ts` (29: each rule in the API and by plain SQL as the app role), `document-store.race.test.ts` (6, real PostgreSQL only), `upgrade-documents.test.ts` (1: files already there), the web's `documents.test.ts` (8). Extended: the access matrix, `upgrade-backfill.test.ts`, `sample-data.test.ts`, `attachments.test.ts`, the web's access and attachments tests. `w2-ground.test.ts` now expects files on invoices and bills to stay.

### For Ian

- **Only you can take out a wrong file after 24 hours**, not someone else who holds the Owner role. A record of it always stays. Leave names out of the reason: it can't be changed.
- **Only you can say what a file is kept as, and put files on hold**, to start with. You can give that to someone else in Settings › Roles.
- **Everyone with Documents sees the whole library**: the Accountant, Billing, Sales, Project manager, Support agent and Viewer. The page says to keep pay and personal papers out.
- **"Sign documents for the company" can be given to a role now and does nothing until part 3** (DOC-3).
- **The least allowed**: 5 years for tax records and staff files. A company can't choose less.

### Not verified

- **Two statutory periods were read only on other bodies' copies, not on an official site:**
  - Accounting records, 7 years: Companies Act, 2015, section 630(2), from the 2015 Gazette text on the Kenya Property Developers Association's site.
  - An employee's particulars, 5 years after they leave: Employment Act, section 10(6), from the 2012 revision on a copy hosted by asi.it.
  - Whether either has been amended since is not known. (The 5 years for tax records was read on KRA's own site.)
- PostgreSQL 17 has not run this. The tests ran on PGlite, the new ones with the migrations applied by an ordinary owner, as in production; the race tests on a scratch PostgreSQL 16.
- The pages were opened in Chrome only, at 1440 and 390 wide, with sample data: Files (dark too), Library, Keeping, a file's details, and the Files card on a client, invoice, quote, bill, project, task and deal, as the Owner; some as the Accountant, Viewer and Employee. Not in Safari or Firefox, or on a real phone. The full click-through was not run.

### Still to do

- The accountant's and the advocate's answers to the points under Sources.
- **When pull request 62 (the page gate) is in**: `REFUSED` in `lib/access.ts` needs words for `documents`, `library` and `keepingFiles`; its test says so.
- **PT-1** adds the key for `file_opens.portal_user_id`. **PT-2** gives a way to set `portal_visible`, and must show only the newest version unless it says otherwise. **DOC-3** marks what it seals as `signed`.
- Staff files have no home yet: HR records take no files (17 Dec 2026).
- Files over 1,000 on the Files page are found by name only. Moving many files at once. Removing a file from the Files page itself.
- **Restoring a backup brings back files taken out since it was made**, with their names. The restore steps should say to take them out again; `file_erasures` in the newer database is the list.
- A file removed in the ordinary way keeps its name in its row, which no page shows. Its contents go when the owner frees the space.
- When a file's date has passed, nothing happens by itself. A list of files that may now go would help with the Data Protection Act.
- Purging the bytes of files removed long ago is still the owner's button. No virus scan.
## 2026-12-24 · Settings › Money accounts

The page that the Gate 2 foundation (22 Dec) left for later: see, add, rename, archive and bring back the company's bank, M-Pesa, card and Wise accounts. Branch `axyon/money-accounts-page`, migration `0052_money_accounts_rules.sql`. No new route and no new permission: it uses `GET`, `POST` and `PUT /money-accounts` as they were. Pull requests 59 and 74 are merged into it (review, H1, below), so 74 goes to main first.

### What was built

- **The page**, under Settings › Money and in the command bar, for whoever may already see the accounts (`payments:view` or `banking:view`: Owner, Accountant, Billing and Viewer to start with). Only the company's owner gets buttons, as the API and `guard_money_account` hold.
- **Adding** a bank account or an M-Pesa till or paybill: what it is, a name, and the last four digits if wanted. Paystack and Wise are one each and are there from the start.
- **Each account says what it is used for**, because an added account is not yet offered where people record payments.

### What was decided

- **The standard accounts stay.** Bills, salaries, claims, petty cash top-ups, asset sales and online payments post to the standard Bank or M-Pesa account whatever else the company has. Before, Bank could be archived once a second bank account existed, and the next bill would have been paid out of an archived account. Now it is refused, with the reason; it can be renamed.
- **An account that something waiting would post to stays** until that is decided: a journal waiting for approval, or money waiting to be recorded. An account that holds money stayed already.
- **Bringing one back** is refused while another account in use has its name. Before, there would have been two of one name. An archived account keeps its name to itself while it is away.
- **Renaming an added account renames its line in the reports.** Before, the reports kept the name it was first given. The standard accounts' lines keep the chart's own names ("Bank, KES current").
- **No picture.** It is a short settings list like the other Settings pages. Balances are in Cash flow and at month-end, for people who may see reports.

### Review and fixes

One independent review of pull request 75 at `3dfc3b6` (24 Dec 2026): 1 High, 2 Medium, 4 Low. Nobody but the owner could change an account, and nothing crossed between companies.

- **H1, added accounts were not treated as cash or control accounts.** Older than this page, but the page puts such accounts in people's hands. Closed in two other pull requests, both merged into this one. 59: a journal touching an added account waits for a second person, in the API and the database. 74: the cash-basis profit and the overdrawn warning know every added account. The reviewer's three proofs are tests there.
- **M1, an archived account still took money.** Now nothing can be posted to it: no journal, no journal sent for approval, and no payment taken back out of it. The answer names the account to bring back first. The database holds it for every kind of entry.
- **M2, the archive rules were the API's alone.** `money_account_stays` in the database is now the one rule: the trigger enforces it, and the API asks it for the reason to show. By SQL the owner can't get round it.
- **An account can't be archived while something is being posted.** Changing a money account takes the company's lock alone, by SQL as in the API. Posting takes the same lock shared, so postings never wait for each other. It comes before the period lock of 0029a, always in that order, so the two can't block each other.
- **Paystack's payouts (pull request 73).** The account that payouts go to can't be archived. The rule looks for that setting each time it is asked. **Pull request 73 (0046) still merges first, or takes a number above 0052**: the runner refuses a file numbered below one a database already holds. So does any other open branch numbered below 0052.
- **Names two accounts share already.** The review proposed a unique index. It can't be made where a company has two of one name, and the upgrade would fail, so the rule is a trigger, under the same lock. Nothing is renamed: the upgrade says how many there are, they keep working, and the owner renames one. It also says how many archived accounts are standard ones or still hold money: those take nothing until they are brought back.
- **L1.** By SQL anyone in the company could rename a line of the chart. Now the owner alone can, and nothing but its name changes.
- **L2.** A name or hint word that looks like a whole account number is refused, in the API and the database: seven digits in a row, or nine with spaces, dots, dashes or strokes between. A till number of seven digits is refused too: its last four go in their own box.
- **L3.** The sentence on who sees the page is corrected above: Billing does too.
- **L4.** An account can't take the name of another line in the books.

The fix check of `f8a2bab` (24 Dec 2026) approved it on conditions, with one Medium and one Low opened by the fix:
- **N1**, the order of merging with 0046: said right above and in 0052's header.
- **N2.** The owner, by SQL, could make an account already archived, on any ledger account: receivables made a money account and shut stopped the next invoice. A new account now starts in use, and only on a ledger account of its own kind.

### For Ian

- **Billing sees the money accounts and their last four digits**, because it sees money in. Recommended: keep. They help to tell which account a client paid.
- **Payouts, bills and salaries stop if the standard account is archived**, so it can't be. A company that archived one before this gets the message above until its owner brings it back.

### Tests and not verified

- New: `money-accounts.test.ts` (14: the page's rules, each also by direct SQL as the app role, and an upgrade of a company that breaks them) and `money-accounts.race.test.ts` (3, real PostgreSQL only). The access matrix knows the page. With 59 and 74 merged in: 1,654 passed and 26 skipped, the race tests.
- At `f8a2bab`, merged with 59, 73 and 74 on a branch thrown away afterwards: all 30 race tests passed on PostgreSQL 16, and 0029a, 0046 and 0052 ended in the same triggers and functions in every order. Two tests of `ledger-guard.test.ts` fail when 59 and 73 meet, with or without this part: it lists `settlement` as a source nobody posts, and 73 posts it. Pull request 73 changes that list.
- The page was opened in Chrome at 1440 and 390 wide, from a production build with sample data, as the Owner (dark mode too), the Accountant and HR: adding, a name already taken, renaming, archiving, a refusal to archive, and bringing back. Not in Safari or Firefox, or on a real phone.

### Still to do

- **Pull request 62** (the page gate) needs words for `settingsMoneyAccounts` in `REFUSED`: "Money accounts", "see the money accounts". Its test says so.
- **Pull request 61** (statements): an archived account takes no statements, and says so. Nothing here changes that.
- Choosing the account when recording a payment, a bill's payment or salaries (the API takes it for client payments only).
- Hint words and the opening date, which the API takes: with matching (G2-12), which reads them.
- **Anyone in the company can still add a line to the chart by SQL** (`accounts` has had no guard on adding since 0001; the API lets the owner alone). It belongs with the audit of every table the app role can write.
- New journal still lists archived accounts; choosing one is refused, with the reason. Leave them out of the list.
## 2026-12-24 · Cash-basis profit knows every account that holds money

Reported by reading, not proven: the cash-basis profit and loss counts money only on fixed account codes, so a second bank account (1011 onward, added under money accounts) is missed. Branch `axyon/cash-basis`. No migration, no new permission.

### What was proven, by tests that failed first

- **True for entries posted straight to an added account**: a cost or income put through a journal, a refund, a supplier's refund, a bank charge, and the reversal of any of these. On the cash basis they were left out, in the totals and in margin by division. On the standard bank account the same entries counted.
- **Not true for invoices and bills.** They were right already, withholding tax and reversed payments included, because the cash basis counts them by how much of the document was settled (receivables and payables), not by where the money went. Tests now hold them to it.
- **The trial balance's warning** ("more paid out than came in") was missing for added accounts: the same list of codes, copied.

### What was decided

- **What counts as money**: the chart's six cash accounts (1010, 1015, 1020, 1025, 1030, 1035) and the ledger account behind every money account, archived ones included. One question, `cashAccounts()` in `services/money-accounts.ts`; no report keeps a list of its own. The ledger package reads no database, so `profitAndLoss` and `profitabilityBy` take the company's accounts as `cashAccounts`.
- **Accrual figures cannot move**: the accrual path never looks at the accounts. The tests compare it before and after.
- **New journal** (the page) had a third copy of the list, out of date: Wise, client credits and unidentified money were not marked as needing a second person, though the server did ask for one. It now shows what the server says.

### Checked, and right already

Home's cash today and cash ahead, Cash flow, the Reports page's glimpse, the balance sheet and month-end's bank step. They go by the account's line in the statements ("Cash and cash equivalents"), which every added account has. A test now holds all of them to one figure for a company with a second bank account.

### Which figures change

Only the cash-basis profit and loss, and a past month shown again on it can change; nothing in the books does. For a company like RADD: salaries and what is owed from them now count once paid, which lowers cash-basis profit by all of what was paid. So do entries posted straight to an added account (in the test's month, profit of KES 100,000 became KES 90,000). Income tax, opening balances, and gains and losses on assets sold no longer count. Accrual figures are the same to the cent.

### The cash-basis rule (AP-026), for the accountant to confirm

The first build traced refunds case by case, and an independent review of `6164500` (24 Dec 2026) found it wrong in 2 High and 2 Medium ways, with salaries missing on main already. It was replaced by one rule. In ten lines:

1. Income and costs count on the day money settles them, not on the day they are invoiced, billed or approved.
2. Paying part of an invoice, a bill or a pay run counts the same part of each of its income and cost lines, to the cent. No line ever counts twice.
3. VAT is left out. Tax a client keeps back, or that is kept back from a supplier, counts as paid.
4. A credit note moves nothing by itself. Payments cover what is still owed first; money given back then comes off the credited lines, on the day it goes back.
5. A supplier's credit and refund work the same way against the bill.
6. Salaries count as net pay, PAYE, NSSF, SHIF, the housing levy, NITA, HELB and pension payments are made, each for its part of the pay run. A salary advance counts when the pay run takes it back.
7. A client's overpayment, or a credit given to them, is theirs: not income until it is used on an invoice.
8. Petty cash, expense claims, bank charges and journals that move money count by their own income and cost lines. A part left owing in the same journal waits.
9. Opening balances, owners' money, loans, assets (and gains or losses on them), tax paid to KRA, VAT and moves between the company's own accounts are never income or cost. Nor are depreciation, bad debts and unpaid items.
10. Money that can't be traced to an income or a cost is shown under the result as what came in and what went out, never one less the other and never in a named category. Money paid for stock has a line of its own there.

**How it is worked out**: where everything stands at the end of a day, from the whole ledger. A period is its last day less the day before it began, so periods always add up. An entry and its reversal cancel from the day of the reversal. The working is in one file, `packages/ledger/src/cash-basis.ts`.

**What follows from it**
- Writing a credit note on a part-paid invoice can change which lines count as paid, with no money moving: what was paid now belongs to the lines that still stand (rule 4).
- When a credit note becomes the client's credit instead of being paid back, income falls that day (rule 7).
- Income tax (8000 on) no longer shows on the cash basis, however it was posted (rule 9). It did when paid straight from the bank.
- A cost a director pays from their own pocket never counts: paying them back is owners' money (rule 9).

### How it is shown (decided 24 Dec 2026, after the second review)

- **A company with goods never sees the word profit on the cash basis.** From the first day it has held, bought or sold stock, the figure is called "Cash result before the cost of goods". A notice above it says it is not a profit, gives the cost of goods sold in the period from the ordinary report, and opens that report. "Paid for stock" is a line of its own, outside the result.
- **Untraced money is two lines**, "Came in, not traced" and "Went out, not traced". Each opens the entries behind it (the first 200). A mistaken journal and the opposite one show on both. A reversal comes off the line its original was on.
- **When either is over 1% of the money that came in** in the period, a notice above the figure says so.
- The Excel file and the printed page say the same, the entries included.

### What the ledger doesn't hold, so it is kept out of the result

Nothing below is guessed. Each needs data that isn't there today:
- **A refund paid by journal**: a journal names no document. Gate 2's refund must post `documentId`.
- **A bill, an old supplier balance or an accrual paid by journal**, for the same reason.
- **Other deductions in a pay run** (a sacco, a court order): Axyon has no payment for them, so they are paid by journal, and that part of the salaries never counts.
- **Goods bought for stock**: nothing links a purchase to the goods sold. So the cash result has no cost of goods in it, and says so (above).
- **Prepayments**: nothing links the payment to the cost it becomes later.

### Tests and not verified

- **A property test** (`cash-basis-property.test.ts`): 300 made-up histories in every run, and 8,000 once by hand, mix every kind of entry above in any order: pay runs paid in several parts, credit notes with VAT on invoices that mix rates, assets, stock, prepayments, invoices brought forward and bad debts among them, with reversals of any. On any day no line counts below nothing or past the whole of it; each document, pay runs included, counts what was paid of it; and what is untraced or paid for stock is what the bare journal says. Periods add up. Once everything is settled, cash equals accrual to the cent, by account and by division, non-cash items and the cost of goods aside. With everything reversed, nothing is left.
- **The test was tested.** Each of these was put into the code on purpose, made it fail, and was taken out again: a whole pay run counted at its first payment; invoices brought forward counted as income; stock entries read as changes to an invoice; assets' gains and depreciation counted; a bad debt read as a credit; goods received or prepayments not known for what they are; money given back not taken off the credited lines. Two guards keep assets out, so both had to go before it failed.
- The histories keep to what Axyon allows: a credit note, or a reversal, is never dated before what it changes, and a bill isn't undone while its line is an asset.
- `cash-basis-rule.test.ts`: the review's hand-worked cases and one for each line of the rule. `cash-basis.test.ts`: the added accounts. `cash-accounts.test.ts`: the same through the API, reversals in the database included.
- With pull request 59 merged in, 1,640 passed and 23 skipped (the race tests, which need a real PostgreSQL). It ran on PGlite only.
- The profit and loss on the cash basis was opened in Chrome at 1440 and 390 wide, and as printed, from a production build with sample data: a services company and one with goods.
- Nobody has looked at RADD's own books for this. This version has not been reviewed.

### Still to do

- **Pull request 62** changes the same total lines on this page. When the second of the two merges, keep this one's words; its `grand`, `pl-dates` and phone widths are already here in `cash-result.css` and can go once 62 has them for every report.
- **Bills, salaries, claims, petty cash top-ups and asset sales always post to the standard bank or M-Pesa account.** Only money from clients can name another one. Until then, paying from a second account takes a journal between the two.
## 2026-12-24 · G2-05 the payments inbox, part 1

Part G2-05 of the Gate 2 design (10 Dec 2026, sections 2 to 4, 10 and 11.2), as corrected by the waves 2 and 3 design (3.2 and 3.3). Migration `0053_inbox.sql`. The plan was read by Fable before any code was written: no redesign, twelve musts, all built, each with a test that fails without it.

An online payment Axyon can't record by itself used to be a status on an attempt. It is now an **arrival waiting for a person**, with the amount the provider gave, and a person says what it was for.

### What a person can say

| Answer | What is posted | Needs |
| --- | --- | --- |
| One invoice, or several of one client | One entry for each invoice: Dr the account it arrived in, Dr 1145 and 1150 for tax the client kept, Cr 1100 | `payments:create` |
| The client's credit, whole or what is left over | Dr the account, Cr 2025 (source `other_receipt`) | `payments:create` |
| An invoice issued after the money came | Credit on the day it came, then Dr 2025, Cr 1100 on the invoice's date (source `credit_applied`) | `payments:create` |
| "Same payment": it is in the books already | Nothing. It is set aside and points at that payment | `payments:create` |
| Nothing to record: a test, or money the provider says never came | Nothing | `payments:create` and `banking:edit` |

- **What is confirmed is what was shown.** The plan carries a stamp. If an invoice, a credit note or the books' lock changed since, it is refused and shown again. Amounts, accounts and dates never come from the request. A decision sent twice is made once.
- **Nothing here posts without a person, and nothing here needs a second person** (3.2). Other money in, parking, bank charges, approval, undo and reopening are G2-06. The database refuses each of those moves until then.
- **Provider money never vanishes.** It can't be deleted or reversed, and it is set aside only for a reason that is true of it.

### The rules that are easy to miss

- **One reference is one payment.** A payment whose code is in the books can't be confirmed beside the one that holds it. If that one was typed wrongly, the owner reverses it, and its code passes to the waiting payment in the same transaction. It can't be typed in again in between.
- **"Same payment" with no shared code** needs the same account, amount and client, within 7 days, and a payment typed by hand that no provider has reported. One typed payment takes in one online payment, so two real payments of one amount are never folded into one.
- **The money belongs to the client whose invoice link was opened.** Another client is refused for now.
- **A payment M-Pesa never confirmed** is confirmed only by someone who says they found it in the account, and that is kept as their evidence.
- **Set aside as never paid, then confirmed**: when a late code comes, Axyon asks Safaricom again. If it was paid, it is listed again.
- **In another currency, or with no amount given**: it is listed without an amount. Recording by hand the shillings that reached the bank, with the payment's own reference, closes it.
- **One code is one payment, whatever way it is typed**: bank, M-Pesa, Wise or Paystack, in any case, with any spaces. The second is refused and the refusal names the first. Two bank accounts may still each have a reference that reads the same, unless a provider reported one of them.
- **Money a provider confirmed stays where it was put**, until undo comes (G2-06). By SQL too: its share can't be taken back, nor given to another client.
- **An invoice is never settled beyond its total.** What is over goes to credit, to the cent.
- **Tax on money that came before its invoice** is booked only when the whole payment went to invoices.

### In the database

Until now, SQL run as the app's own role could do these; each is refused, and tested as a forgery in `inbox-guards.test.ts`:
- write a client's credit, or a receipt, on an old journal entry, or for more than its share of the money;
- mark a credit as used without paying an invoice with it;
- rewrite what a provider said while closing a held payment;
- mark an invoice paid "from credit" with no credit, or with one shilling and the rest as made-up tax;
- post a receipt against client credits and leave the invoice's debt standing;
- set a waiting payment's client, release any payment's reference, mark any share as taken back, or close a held payment, with no right to.

`guard_arrival` and `guard_arrival_ref` (0027) are re-created with every rule they had. New: `client_credit_uses`; guards on client credits, their uses and payment attempts; checks at commit that tie an allocation, its receipt or credit, its entry and its invoice together. Who confirmed, who set aside and who made a credit are written by the database, because refunds (G2-08) will lean on them.

**Ledger sources.** `other_receipt` asks `arrival_posting_rule_<kind>` for the kind of use. G2-06 adds functions and re-creates none. `credit_applied` is complete for G2-08. Neither has a reversal rule, so neither can be reversed yet.

**The ceiling on tax**: income tax kept back is at most a fifth of the invoice before VAT, and VAT kept back at most its VAT. That is a ceiling in the database, not the rate: the rate is the rule pack's. For the accountant to confirm.

### Decided while building

- **One SQL function says what a held payment is worth** (`held_payment_facts`). The migration, the API and the retry use it, and the guard holds every waiting payment to it.
- **Retrying is a job of its own**, `payments.held`, every 5 minutes. The sweep belongs to another part, and asks providers; this asks nobody.
- **Suggestions only suggest.** The matching engine's Certain is shown as Strong and does nothing by itself. Nothing is chosen for the person when a payment typed by hand could be the same one, or when the plan explains the money another way.
- **The note on the Invoices page stays** until To confirm has its page (G2-07), on the new routes. It gained "Same payment" and "Keep as their credit", because its two old buttons no longer cover those.
- **Money in shows what was kept as credit**, as rows of its own and in its totals. Credit used on an invoice is not money received a second time.
- **Cash basis**: credit used on an invoice counts as income then. **Cash flow**: money kept as credit came "from clients".
- **Arrivals can be read, in the database, only by people who work with money** (and by system work): a row policy, the narrow half of the table audit.

### Different from the design

- One plan for several invoices: all in full, all less 5%, or filled in the order chosen. Two rates of tax are never mixed.
- "Set aside" for a duplicate needs no `banking:edit`: 3.2 lists "same payment" under `payments:create`.
- The engine isn't given entries already in the books. The list finds look-alike payments by the same rule the database holds.
- `payments:approve` and the four duty pairs are not offered yet: each comes with the part that makes its words true.

### Not until G2-06 (don't deploy one without the other)

- A typed payment above what was owed, once its rest is kept as credit, can't be taken back.
- Money M-Pesa never confirmed, once confirmed by a person, can't be taken back.
- Something set aside by mistake, or confirmed by its provider afterwards, can't be brought back.
- A payment whose code is on another provider payment of another amount waits for the owner, with no way out yet.

### For Ian

- **"Nothing to record" now needs the right to work with the bank as well** (`banking:edit`). You and the Accountant have it. A role of your own with only "Record payments" loses that button.
- **A client's payment can't be put against another client's invoice yet**, even when a parent company pays for its subsidiary through the link.
- Recommended for both: keep.

### For the accountant

- Tax kept back on money that came before its invoice is booked when the credit is used.
- **VAT on money received before an invoice.** The time of supply may be the day the money came. Axyon books no VAT until the invoice. This is not checked, and nothing here should be called compliant on that point until it is.
- The ceiling on tax, above.

### For the parts that follow

- **G2-03** writes the waiting arrival for a charge Axyon did not start: case `unknown_charge`, evidence by `event_id`, no attempt. The database already takes it. It should also remove `dismissReview` from `payments.ts`, which nothing calls now. A test-mode payment that can't be posted for another reason is still a waiting payment: finding F1 is G2-03's.
- **G2-08**: widen `client_credit_uses.kind`, and open `guard_client_credit_use` to credits made earlier. A credit that rests only on a payment typed by hand is the kind that can be made up: a refund should treat it more strictly than one a provider confirmed.
- **G2-06**: Safaricom's status query says that our prompt was paid, not how much. A late "paid" makes the amount in the callback count as confirmed. Compare it with a statement where there is one, before money is undone and decided again.
- **G2-12**: arrivals show to anyone with `payments:view`. Statement text must not be stored on them before a rule keeps it to `statements:view` (AP-025).

### The security review of `7f00992`, closed

Fable found one High, three Medium and four Low. Each proof is now a test, and each new rule was taken out in turn to see its test fail.

| Finding | Closed by |
| --- | --- |
| **H1** Provider money confirmed for one client could be moved to another's invoice by SQL | Its share is never taken back, and any share of it is its payer's (`check_allocation_reversed`, `check_allocation_posted`) |
| **M1** A waiting payment's code typed under "bank" was recorded as a second payment | `code_held_elsewhere`, asked when a payment is typed, when a reference is written, when a held payment arrives and as it is confirmed. A code that comes late and is typed already now names that payment |
| **M2** Money the provider confirmed could be closed as a test while it had no arrival | It gets its arrival first. With none, the reason is held to what the provider said |
| **M3** A credit could be marked used with nothing paid | A check at commit: a use names the receipt "from credit" and the entry that made it |
| **L1** Rewriting the provider's words | They can only be added to |
| **L2** The migration stopped on a company with no account in use for a provider | It goes on: the payment stays listed, and arrives once there is one |
| **L3** Late callbacks trusted too far | At most five codes for each payment, and five questions to Safaricom an hour. The amount: see G2-06 above |
| **L4** Half a rule that could never be true | Taken out. The other half is a second line behind `guard_arrival`, so no test fails without it |

Found by the builder and closed with them: **reversing the shillings typed for a payment in another currency hid that payment from every list.** It comes back, on Home too, until it is typed again.

What this changes for people: a payment in another currency has no "Nothing to record" once the provider confirmed it. It is closed by recording what reached the bank.

### Tests

New: `inbox.test.ts` (38), `inbox-guards.test.ts` (25, plain SQL as the app's role), `inbox.race.test.ts` (14, PostgreSQL only), `upgrade-inbox.test.ts` (3), `arrival-plan.test.ts` (3) and the web's `inbox.test.ts` (4). Each rule in the migration was also taken out in turn, to see its test fail. Changed because the rule changed: a person can't write a waiting arrival (`arrivals.test.ts`), dismissing takes a reason from the list (`money-in.test.ts`), the worker's functions, the ledger's two new sources and the access matrix.

Looked at in Chrome on a production build, at 1440 and 390 wide, and once in the dark: the note with seven kinds of waiting payment, each dialog, the payment sheet with more than is owed, Money in, an invoice paid from credit, Home, and the note as a Viewer. Four faults were found and fixed: a warning that stayed after the field was put right (every field of the payment sheet did this), lines in a dialog drawn as list rows, an amount split over two lines, and invoice numbers broken at the hyphen.

A trial merge with G2-10, G2-04 and the cash-basis fix (pull requests 61, 73 and 74) passed the settlement, inbox, guard and race tests, the payout race included.

### Not verified

- No provider was called. How often Safaricom's callback and its status query disagree is not known.
- Money confirmed in another currency that never reaches the bank stays on the list: there is no way to close it yet.
- One M-Pesa code typed as a reference of two different bank accounts, when no provider has reported it, is still two payments: Axyon can't tell it from two banks' own references.
- PostgreSQL 17 has not run this. The races ran on 16; everything else on PGlite.
- On a phone, the sales tabs are wider than the screen and table amounts break after KES. Both are on `main` already, and the click-through fixes (pull request 62) mend them.
- SQL run as the app's role with no person set still counts as system work, and an invoice's status has no guard. Both were known, and neither is this part's (separate logins, and the table audit).
## 2026-12-24 · Petty cash without "Everything", and more accounts a journal can't touch alone (AP-025, items 3 and 6)

Two decisions Ian took on 24 Dec 2026 (approval AP-025), in migration `0056_controls_2.sql`. Both were listed for him in "The ledger guard" (23 Dec) and its review.

### Item 6: payroll liabilities, stock and goods received not invoiced

- A manual journal that touches what payroll owes (2120 PAYE, 2125 NSSF, 2127 the pension scheme, 2130 SHIF, 2135 housing levy, 2140 NITA, 2145 HELB, 2150 net pay), stock (1200) or goods received not invoiced (2005) now always waits for a second person, whatever its size, like one that touches the bank. The company's owner still posts alone. This closes L4 of the review of pull request 59.
- In the API (`SECOND_PERSON_ACCOUNTS` in `services/reports.ts`; the account list marks them as needing a second person) and in the database (`journal_second_person_accounts()`, read by `journal_rule_journal`). A test compares the two lists.
- **Not added to `journal_control_accounts()`.** That list also keeps every other kind of entry away from control accounts, and stock and payroll post to these accounts every day. So they are a list of their own that only the manual journal's rule reads.
- **`journal_rule_journal` is re-created in 0056**, whole, with the one condition added. 0029a asks later migrations not to re-create a rule; this is the same part changing its own rule, and nothing else in it differs.
- **Not covered:** an inventory account a company adds beside 1200 for some of its items. Stock lets an item name its own inventory account, and only 1200 is on the list. Under Still to do.

### Item 3: "Everything in petty cash" is gone

- `pettycash:admin` did one thing, setting the voucher limit alone. Since 0029a that limit is co-signed, so the grant only stood for "every other petty cash action".
- It is no longer offered on Settings › Roles and can't be given through the API.
- **Roles that held it lose nothing.** 0056 gives each such role the four plain grants (see, write, change, approve) where it lacks them, then takes `admin` away. Nobody can do less or more than before. Tested on a database with three such roles.
- **The standard Owner role keeps it.** That role holds every action of every area, and "holds everything" is read from that; taking one row out would make every company's Owner role read as incomplete. It is not shown as a choice anywhere.
- The database refuses the grant for any other role from now on (`guard_petty_cash_admin_grant`).
- A role given "Everything" and nothing else used to approve vouchers; it now holds `pettycash:approve` and `pettycash:create` in plain sight, so the Roles page shows the "writes and approves vouchers" warning for it, as it always applied.

### Tests

`test/controls-2.test.ts` (4): the two lists agree; each of the ten accounts, by the Accountant, in the API (waits) and by SQL as the app's role (refused), with the owner's own journal and the owner's approval still working; the grant off the page and refused by the API; the upgrade.

### Not verified

- Nothing was opened in a browser (one line of wording removed from the Roles page's list).
- PostgreSQL itself: this part ran on the embedded database only. GitHub's CI had no minutes when it was pushed.

### Still to do

- Inventory accounts a company adds beside 1200 as accounts a journal can't touch alone.
## 2026-12-24 · The invitation guard

The first part of the table guards (the go-live audit: every table the app's role can write checks who the person is). Migration `0057_invite_guard.sql`. On its own and first, because it was the worst of them.

### What was open

`invitations` had only the company check. By SQL as the app's own role, an Employee wrote an invitation to the Owner role, to their own address, with a link they chose, opened the link and accepted it. They then held every grant in the company. Proven on the embedded database and on PostgreSQL 16 set up like production, and now a test. The API never allowed it.

### What holds now

- **Inviting** follows `services/team.ts`, rule for rule: by the person signed in, in their own name, with `users:create`; for a role whose every grant they hold; the Owner role by the company's owner alone; one plain address, not someone already here; open, for seven days at most, stamped by the database.
- **Calling off**: by whoever may invite, or, in the same transaction, by the person who has just changed the sender's role or taken them out. Once. An invitation called off or accepted never comes back.
- **Accepting** runs as `axyon_provisioner` with no person set, as before. It takes only an open invitation, for the account whose address it was sent to.
- **Joining**: `axyon_provisioner` was let through whatever it wrote to `memberships`. Now it adds only the person an invitation accepted in that transaction names, in its role, or a new company's owner as the first person in it.
- A test asks the API and the database about every role, for the owner, a partner on the Owner role and someone who may only invite, with goods off and on. The answers are the same.

### The neighbours

| Table | What was found |
| --- | --- |
| `memberships` | Any member could rewrite when another had joined. Closed: the app's role may write `role_id` and `status` only, and an update that changes neither needs `users:edit` or `users:delete`. `guard_membership` (0024) is re-created whole for this and for joining; what it asks of a person who changes a role is unchanged |
| `roles`, `role_permissions` | Closed since 0024: the company's owner alone, never the Owner role. Tested |
| `companies.owner_user_id` | The app's role can't write it, and 0004's guard refuses it. Tested. The company's other columns come with the table guards |
| `users`, `sessions`, `user_credentials` | The app's role can't write them, and can't read the last two. Tested |

### Decided while building

- **The deployment's allowed email domains are not in the guard.** They are a setting of the API, which the database doesn't hold. Someone who may invite could, by SQL, invite an address outside them; the join page still refuses it.
- **Changing a role by SQL does not count dormant stock grants.** While a company holds no goods, the API lets nobody but the owner give a role that has stock grants. The invitation guard says the same. `guard_membership` never has, and an existing test relies on it. Nobody gives more than they hold either way, so it was left.

### Tests

`test/invite-guard.test.ts` (12). No existing test was changed. The upgrade was also run once on a scratch PostgreSQL 16 (ordinary owner role, the API on its own login): the forgery is let in at 0044 and refused at 0057, and an invitation sent before the upgrade is accepted after it.

### Review and fixes

One independent security review of `9832f2c` (24 Dec 2026): no Critical, no High, 1 Medium, 3 Low, "may merge". Where the text above says otherwise, this holds.

- **M1, what came through the hole before.** An invitation forged before the upgrade still let its writer in. `0057` now calls off every open invitation its own rules would refuse, each with a line in the audit log that says why, and the migration's output says how many. One forged in someone else's name breaks no other rule, so it is known by its missing "team.invited" line. A real one called off by mistake is sent again. One longer than seven days is not accepted either.
- **L1.** A membership update that changes nothing writes nothing, so it no longer lets someone call off the invitations of a person they may not change. In the API, giving someone the role they already have now does nothing: before, it called off their invitations and recorded a change of role.
- **L2.** Inviting takes the company's lock and holds the sender's membership. Someone being removed can't leave an invitation behind, by SQL either.
- **L3.** An email address is compared without a dot at the end of its domain, on the open platform too: signing up, signing in, inviting and accepting. A new account is refused where only that dot tells it from another. Accounts already there are left alone and still sign in; where two differ by the dot, the one spelled as typed. The dot no longer gives a second count of wrong passwords.

Tests: `invite-guard.test.ts` (4 more), `upgrade-invite-guard.test.ts` (1), and `invite-guard.race.test.ts` (3, run on PostgreSQL 16). All fail on `9832f2c`.

### For Ian

Both are how Axyon works today. Nothing was changed.
- **A partner on the Owner role can't invite an Accountant or a Viewer while the company holds no goods**, because those roles carry stock grants that count for nobody until goods are switched on. You, the registered owner, can.
- **Only you can remove the person who is brand manager.** Anyone else allowed to remove people gets "Your role does not allow this", without the reason.

### Not verified

- PostgreSQL 17. GitHub's CI had no minutes.

### Still to do

- The rest of the table guards: the register as a test, then the other tables (`0058`).
- **Separate database logins (L9, already a go-live requirement).** SQL on the API's login can still set the person to anyone, or take the sign-in or joining role: with the joining role it could make an account for an address that has an open invitation, and accept it.
- Any member can read a company's invitations by SQL (addresses and roles, and the links' hashes, which open nothing). The API asks for `users:view`. Reads are the other half of this audit.

## 2026-12-24 · Table guards: every table the app can write checks who the person is

The go-live audit's second part, after the invitation guard (`0057`). Migration `0058_table_guards.sql`. It also closes M1 of the review of pull request 77, and the inventory accounts left open there. Nobody can do more or less in the app than before.

### What was open

Run without `0058`, the new test's probes got a row into, or changed one in, **31 tables**, as a person with no grants, by SQL as the app's own role. Among them the chart of accounts, clients, suppliers, the company's details, quotes, the pipeline, public links, sign-offs and online payments. The API refused all of it.

Three more had a guard that asked about some changes and let the rest through: `catalogue_items` (adding a service), `arrivals` and `purchase_orders`. They were counted as covered before; the probes found them. And the role that joins people could add a money account to a company that was already there.

### The register

`test/table-guards.register.ts` lists, for every role in the database, every table or view it can write, each command (with its columns), the trigger or row policy that covers it, the grants that cover names, whether rows are held to their policies, and a mark that changes with any of it. **It is read from the database, not claimed**: `test/table-guards.test.ts` works each line out from the catalogue and compares.

- It fails when a table or a grant is added, a column is opened, a guard is dropped, disabled or changed, or a policy that lets anyone through is put beside one that doesn't. Each is tested.
- Something with no cover needs a reason and who accepted it. There are 11, all but one of them sign-in and sign-up, which happen before anyone is known. The security review accepted each.
- **The probes**: as someone with no grants, against a real row in every table, adding (in one's own name and in the owner's), changing every column, removing, and `ON CONFLICT`. The refusal must be the guard's own, never a missing grant or a constraint.
- `test/table-guards-forgeries.test.ts` does the same for people who hold some grants.
- **Every function that runs with its owner's rights is listed** by name, with who may call it, its reason and its mark, whether or not it looks as if it writes. So are the functions the guards themselves ask, `app_can` first.
- No role holds the rights of another.

**It is about writing only.** Who may read is the other half of the audit.

### Adding a table, or changing a guard

1. Write the guard from the check the route makes. For a record whose only rule is a grant and a name, one line does it: `create trigger x_guard before insert or update on x for each row execute function guard_plain_record('clients', 'create', 'edit', 'created_by');`
2. Run `table-guards.test.ts`. It prints the lines to put in the register. Read each against its route first.
   Where only the mark (`#1a2b3c4d`) differs, a guard, a function it calls or a policy changed: read what.
3. If the sample company leaves the table empty, add a row to `ROWS`. If any member may write their own, say so in `MEMBERS`.
4. A new kind of news (`activity_events`): re-create `activity_event_allowed()`. A new way to settle an invoice other than a receipt: re-create `invoice_settled_minor()`.
5. A guard's function needs a name no other migration uses. `create or replace` puts a new body in place of the old one without a word; it happened once while building this, and a test caught it.

### What each open part needs

Each was merged onto this one and its own tests run. Whichever merges second adds these.

| Part | Its tests on top of this | To add to the register |
| --- | --- | --- |
| 0044a statements | pass | Five new tables. `statement_lines`, changing `state`, had no guard of its own: `statement_lines_by` (`banking:edit`) is it |
| 0045 desk targets | pass | `desk_settings`, `desk_targets`, `support_plans`; new lines for `notices`, `tickets`, `ticket_messages` |
| 0046 settlements | pass | Six new tables; new lines for the journal's two tables and `payment_attempts` |
| 0049 saved replies, articles | pass | `canned_replies`, `kb_articles`, `kb_article_versions` |
| 0050 documents | pass | `file_folders`, `file_opens`, `retention_rules`; a new line for `attachments` |
| 0052 money accounts | pass | A new line for `accounts`: its own guard and this one ask the same |
| 0053 inbox | all but 4 of 54 | `client_credit_uses`; new lines for `arrivals`, `arrival_allocations`, `client_credits`, `payment_attempts`. The 4 expect the inbox's own words and now get this guard's: still refused |
| 0059 currencies | pass | `company_currencies`, `fx_rates`; new lines for `money_accounts` (two roles) |

New tables the sample company leaves empty also need a row in `ROWS`. Since the review a line also carries a mark, so a part that changes a guard another table shares gets a new line for that table too: the test prints them all.

### Decided while building

- **A document names its own entry, written now.** The ledger guard holds an entry to its document; the other way round was open, so a bill could be "paid" by last month's rent. Now invoices, credit notes, bills, their payments, top-ups, certificates, receipts, imports and credits are held to theirs.
- **An invoice's state follows the books**: paid, part paid or credited only as its payments and credit notes add up.
- **A client's credit** is held to the arrival's own allocation, for its amount, and to its invoice's client. The ledger rule never looked at the credit.
- **The chart**: only the owner adds to it, and only an account that holds money, because that is the one route there is. Its name can follow the money account's (0052).
- **Hidden fields (`masked_fields`)**: nothing writes or reads them, so the app's role lost the right to. Whoever builds them gives it back with a guard.
- **The audit log** is stamped with the person signed in and the database's time. A draft that a repeating invoice makes as someone sets it up or resumes it now carries that person's name; it used to carry nobody's.
- **A sign-off** can't be added, changed or removed once the books are locked over its month.
- **An online payment** never begins as succeeded, and becomes so only with the money that arrived. The rows behind it can still be written with no person set, so this waits for separate logins to be complete.
- **M1**: an invoice, a credit note, a bill or a claim no longer reaches payroll liabilities, stock or goods received not invoiced. A bill from an order may still settle 2005. The four rules of 0029a and the journal's of 0056 are re-created whole, with that one condition added.
- **An inventory account beside 1200** counts like 1200, in the API and the database: any asset account on the Inventories line.

### Speed

On PostgreSQL 16, two runs each way. Bringing in 5,000 clients: about 220 ms before and 350 after. 5,000 unpaid invoices: 6.3 and 9.3 seconds before, 8.1 and 7.0 after. One invoice through the API: 13 ms before, 12 to 14 after. Only the clients differ by more than the runs do between themselves.

### Tests

`table-guards.test.ts` (8) and `table-guards-forgeries.test.ts` (19). At `32f953c`, before the review, all 17 forgeries' tests there were then failed without `0058`. No existing test was changed. On PostgreSQL 16 set up like production: the migration on a database with 10,000 records, and the 23 race tests.

### Review and fixes

One independent security review of `32f953c` (24 Dec 2026): no Critical, no High, 1 Medium, 3 Low, "may merge, after 78". It found nothing the API allows that now fails. Where the text above says otherwise, this holds.

- **M1, what the register did not notice.** Closed, and every change the reviewer tried is in the test:
  - a view over a table, with write rights (it writes with its owner's rights, past the guard);
  - a role that is new, or given the rights of another;
  - a function with its owner's rights that writes by `MERGE` or by text it runs;
  - a guard whose grants are swapped or whose limit is loosened, and `app_can` itself;
  - row-level security switched off or not forced, a policy opened, a trigger with `when (false)` or held to one column.
- **Beside it, by hand**: people who hold only the grant for adding, or only the one for changing, in each table with the plain rule.
- **L1.** News on Home is about something the company has, of the kind it tells of. The figures in it are still its writer's.
- **Sessions.** The role that signs people in can only end a session or note its last use. It could move one to another person.
- **L2 and L3** change no behaviour: see Still to do.

### For Ian

- **Nothing to decide.** Where the app had no way to write something, no rule was invented: the right was taken away (hidden fields, and changing an account's type, line or whether it is in use).

### Not verified

- PostgreSQL 17. GitHub's CI had no minutes.
- The open parts were merged by git alone, taking their side where both changed a line, and only their own new test files were run.

### Still to do

- **Reads.** Any member can read by SQL much that the API hides from them. The other half of this audit.
- **Separate database logins (L9, a go-live requirement).** Until then the person is a setting that SQL on the API's login can choose, and the work done with no person is open to it.
- **What was written before the upgrade stays** (L2): client links longer than 180 days, accounts added or renamed, sign-offs and audit lines in another's name. Before go-live, on any database that was in use before `0058`, list them for Ian to read. (Invitations are different: `0057` calls the forged ones off.)
- **With no person set, three things are still let in** (L3), until separate logins: a "paid" line on any invoice's timeline, an audit line in nobody's name, and, by the joining role, a "team.joined" line about any active member.
- A guard's line names its grants together, not command by command. The mark, the half-a-grant test and the probes stand in for that.
- What an audit line says is its writer's: any member can write one about anything, in their own name.
- A guard asks the grant and the name. It does not repeat every check the API makes on a record's contents (L7).
- The owner's removal of the brand manager, and the partner's invitations while goods are off: see "The invitation guard".
## 2026-12-24 · FX-1 Currency foundation

The first part of foreign currencies (waves 2 and 3 design, 3.5). Migration `0059_fx_foundation.sql`. It lets a company switch US dollars on, keep the day's exchange rates, hold dollars in accounts of their own, and post a journal in dollars. No invoice, payment or statement is in dollars yet. The plan was read by Fable before any code: 21 instructions, 7 of them musts, all followed. They win over the plan where the two differ.

**The rule nothing here breaks: every money column that exists stays KES cents.** A foreign amount is written beside it, on the journal line, and never in its place. FX-1 posts nothing by itself.

### What was built

| Thing | What it holds | Who |
| --- | --- | --- |
| `company_currencies` | A row switches USD on: "How to pay", the account that receives dollars, on or off | Read by members. Written by the company's registered owner alone |
| `fx_rates` | The day's rates, versioned. The highest version is the day's rate. A row never changes, for any role | As the table below |
| `money_accounts` | `currency` may be `USD`, for a bank or Wise account | The registered owner alone, whatever role writes |
| `journal_lines` | `fx_currency` and `fx_amount_minor`, both or neither, on the line's own side | With the entry, by the rules below |

**Who may do what with a rate**

| Action | Who |
| --- | --- |
| See rates | Whoever sees invoices, money in, the bank or journals |
| Enter today's first rate | `invoices:create` or `payments:create` |
| Correct a day's rate | The same, and the company's owner or someone with `journals:approve`. A note |
| Enter the first rate of an earlier day | As a correction: it moves the rate of up to five days after it |
| The first rate ever, one over 20% from anything it is compared with, or a past day's with no earlier day before it | The company's owner, typed twice when over 20% |
| Over 5% from the day's own first or current rate, or the nearest earlier or later day's | Typed twice |

- **`invoices:edit` does not correct a rate** (must 1). It is a sales right, the Accountant holds it with the rights to use the rate, and an owner giving it could not know that it re-rates the books. `journals:approve` is the right that already signs, as second person, journals that touch money. The test is in one place, `fx_may_correct_rate()`, and the API asks that function.
- Never an AI agent.
- **5% and 20% are one formula, in whole numbers, in the API and the database**: `|new − ref| × 100 > 5 × ref` is over 5% (and 20 the same). Exactly 5% is not over 5%. What it is compared with is `fx_rate_compared`, asked by both; see "Review and fixes".
- **A journal's dollars are at the day's rate**: the line's shillings are its dollars × the rate, within one cent. One way to another value, below.
- **Dollars already held may go in at a value of their own** (or on a day with no rate): posted straight away by the registered owner, with every other line on opening balance equity (3400) or one of the company's own KES money accounts, and a reason of at least ten characters. The reason is kept on the entry (`journal_entries.fx_value_reason`, which never changes) and shown on the Journals page and in an account's transactions; the audit row also holds the rate each line implies and the day's. A reason on any other journal is refused, so finding one always means this. FX-4's month-end list reads the same column.
- **Whoever entered any version of the rate a journal is judged by does not approve it.** The registered owner may only while no other active person could, with a note, and it is marked `rate_sole_signer`.
- `cbk` means the Central Bank's rate for the day as the person read it, as invoices use the word already. It is refused for a Saturday or Sunday: the bank publishes none. `fx_rate_for` answers with Friday's.

**`fx_rate_for(currency, date)`** gives the rate in force: the day's, or the newest from up to five days before, or no row. It names its company itself and answers nothing when none is set. It returns the row (id, date, version, rate), so a document can point at it.

**Rounding.** KES cents = foreign cents × rate, half away from zero, once for each line; a total is the sum of its rounded lines. The rate is read as text and held in millionths, multiplied in BigInt. `toKes` (ledger package) and `fx_to_kes` (database) agree over 100,000 pairs, up to the column's limit.

**Which line, and which entry, may carry dollars**
- A dollar account's line must, in that account's currency, archived or not. Receivables and payables may (FX-2 opens it). Nothing else does. The guard holds for every role and fails closed: a writer who can't see the company's money accounts is refused. **A later migration that writes journal lines as an ordinary schema owner lifts FORCE on `money_accounts` first, as 0024 does.**
- An entry may carry them when its source type has a `journal_fx_rule_<source type>` made by the schema's owner. Here: `journal` and `reversal`.
- `journal`: on the company's own live dollar accounts alone, never on 1100 or 2000; above zero; at the day's rate; one way only on each account; and where some dollars leave and some arrive, the same dollars, whatever else is in the entry. An approved request is posted with the dollars asked for.
- `reversal`: the exact mirror, dollars included. Also on an archived account by this guard, and with USD off.

**A dollar account has a ledger account of its own that never had a line**, so its dollars are whole from the first. A bank takes 1015, or the next free of 1011 to 1014 and 1016 to 1019. Wise takes 1036 to 1039. **1035 stays the KES Wise account**: payments post KES there, and an account keeps one currency for life, for every role.

**Doors closed until their part**: an arrival (FX-3) and a statement (G2-16) on a dollar account. Every route that takes a money account answers a dollar one in words, with 409.

**Reversals are made in one place.** `mirrorLines` in `services/books.ts` replaces the three copies (payments, petty cash and depreciation, opening balances). Only `books.ts` and `fx.ts` may name `fx_amount_minor`, and a test holds the code to that.

**"How to pay" is kept whole in the audit log**, before and after each change: it tells clients where to send money.

### Adding a source type that carries foreign amounts

For FX-2 to FX-4 and G2-17. **Never re-create `check_journal_entry_currency` or a `journal_fx_rule_…` that exists.** In your migration, beside 0029a's `journal_rule_<type>`, create one function: `create function journal_fx_rule_invoice(e journal_entries) returns void language plpgsql …`. It raises to refuse. Every entry of that type calls it, dollars or not, for its last line, at commit. Nothing else is to be registered. It must refuse dollars it does not expect, on 1100 and 2000 too.

What those parts owe this one:
- Read the rate with `fx_rate_for` inside the company lock, and hold it in the database: the document's row id is what `fx_rate_for` answers at that moment. Point the five-column key at `fx_rates (id, company_id, currency, rate_date, rate)`. Refuse when it answers nothing.
- **FX-2** closes two older holes: by SQL `invoices.currency` takes any three letters, and `fx_rate` can change after issue until KRA has it. It replaces `Number(rate)` in `services/etims.ts`.
- **FX-3** refuses to work out an average carrying rate, in words, when an account's dollars are nil and its shillings are not, or the two point opposite ways. A journal or a reversal can leave an account so; Settings › Currencies marks it now. It also widens 0029a's receipt rule and the arrival allocations itself (Theo, 24 Dec), and drops `arrivals_shillings_only`.
- **FX-4** is the only part to accept a foreign amount of 0 on a line. Its month-end step lists every rate version used in the month and who typed it: the 5% and 20% bands catch slips, and only that list catches intent.
- **G2-16** drops `statement_profiles_shillings_only`.

### Sources (read 24 Dec 2026 for the plan)

| Source | What it settles |
| --- | --- |
| Tax Procedures Act, Cap. 469B, s. 23, KRA's copy as at 1 Sep 2026: https://www.kra.go.ke/images/publications/Tax-Procedures-Act--2026.pdf | Books, returns and tax invoices in KES. It names no exchange rate |
| KRA, Electronic Tax Invoice, March and May 2022: https://www.kra.go.ke/images/publications/Implementation-of-ETI-Updated-Mrach-2022.pdf and https://www.kra.go.ke/images/publications/Updated-ETI-presentation-May-2022.pdf | Recommends the Central Bank's rate of the day. A presentation, not law |
| VAT Act, Cap. 476: https://www.kra.go.ke/images/publications/Value-Added-Tax-Act-2026.pdf | No rule found on converting a currency |
| Income Tax Act, Cap. 470, s. 4A: https://www.kra.go.ke/images/publications/Income-Tax-Act-2026.pdf | Gains and losses count when realised |
| IAS 21, paras 21 to 28: https://www.ifrs.org/content/dam/ifrs/publications/html-standards/english/2026/issued/ias21.html | The day's rate first; money items restated at each reporting date |
| Central Bank of Kenya: https://www.centralbank.go.ke/rates/forex-exchange-rates/ | Indicative daily rates. No feed for programs was seen |

**An accountant confirms before the first USD invoice (FX-2), not before FX-1:**
1. The Central Bank's mean rate as the rate of record, for VAT, income tax and the books alike.
2. The last published rate for a weekend or holiday, up to five days back.
3. Which day's rate VAT takes when the tax point comes before the invoice.
4. That a USD invoice with KES totals, VAT and the rate printed on it satisfies s. 23(2).
5. When a bank's or Wise's own rate may be used for money received.
6. That realised (4510, 7010) and unrealised (4515, 7015) differences are kept apart as s. 4A needs, and who tracks its 60-day and interest limits.
7. Tax withheld on a USD invoice, at the invoice's rate (W2-D4).
8. IFRS for SMEs or full IFRS.
9. Whether the average carrying rate is accepted for s. 4A, which measures each balance from the rate when it arose.
10. Money received before the invoice: the rate for revenue and for VAT on that part (IFRIC 22; VAT Act s. 12).
11. Whether KES VAT may be the rounded foreign VAT × rate when it differs by a cent from 16% of the KES value, and whether eTIMS accepts it.

### Tests

- `fx.test.ts` (24, through the API), `fx-guard.test.ts` (35, direct SQL as the app's role, a test for each must), `fx.race.test.ts` (8, PostgreSQL), `upgrade-fx.test.ts` (as an ordinary owner, over a company with shillings on 1015 and 1035), `fx-golden.test.ts`, the ledger's and the web's. No existing assertion was changed; the access matrix gained its rows.
- **Existing figures.** The sample company's twelve reports (trial balance, profit and loss on both bases, balance sheet, cash flow, aged debt, VAT, withholding, payments, every client, Home, month end) were written out by the code before this part (`19d708b`) and by this one: all 2,662 figures are the same, to the cent. Random references and ids, and the order of ties, were set aside. The permanent test holds the same reports equal, byte for byte, before and after USD is switched on.

### Review and fixes

One independent security review of `fd325ea` (24 Dec 2026): 1 High, 3 Low, "not yet". The seven musts and every KES figure held. Each finding has a test with the reviewer's own proof.

- **H1, a rate could be walked without limit.** A correction was compared only with other days' current rates, and those can be corrected too: two days took each other from 129 to 231.40 in twelve steps of 4.99%. A rate is now compared with:
  - the day's own first version and its current one (5% and 20%);
  - the nearest earlier and later day, by their current rate and by one that corrections don't move: their first version, or the last the owner entered (5% and 20%);
  - every day within 30 days either side, both ways (20%);
  - the nearest earlier and later day typed on the day itself, or by the owner (20%). Found while testing: days filled in late, over 30 days apart, could otherwise stand on each other. A past day with no such day before it is the owner's.
- **L1, dollars made with a line of one cent beside them.** The equal-dollars rule applied only when every line was in dollars. It now applies whenever dollars leave and arrive in one entry, to the owner as well. And a line's shillings are its dollars at the day's rate within one cent, in place of the 20% band.
- **L2, who corrects a rate and approves by it** (decided under AP-026): as above. Asked as the approval is written and again at commit, so a rate corrected after it in the same transaction counts.
- **L3, a rate with more than six decimals** was rounded by SQL. It is refused, for every role.

The fix check of `b038cc0` (25 Dec) cleared it, with two Low notes:
- **N1, closed.** The owner could post USD 1,000.00 at KES 1.00 to the dollar against revenue, with no reason and no mark. Narrowed as above, in the API and the database.
- **N2, open.** Under Still to do.

### For Ian

- **Q4, who may correct a day's rate.** Built as recommended under AP-026: you, or someone who may approve journals. The Accountant can't. If you want them to, the least that is safe is `reports:edit` and not the person who typed the current one. It changes one function.
- **Q3.** "Central Bank" on a rate means a person read it there. Axyon does not fetch rates.
- **Q5.** The first rate ever is yours: there is nothing to compare it with. Until a second day has a rate, correcting it is yours too.
- **If you enter the day's rate, someone else approves a journal that uses it.** With nobody else to, you approve it with a note and it is marked as approved by one signer. If your accountant enters the rates, this never comes up.
- **Only you post dollars at a value other than the day's rate**, only for dollars already held, and with a reason that everyone who sees the entry can read.
- **N2.** Whoever asks for a journal may be the one who typed the day's rate, up to 20% away and typed twice; the approver then sees the same rate on both sides. Recommended: the approval screen names who typed the rate, and when, if it is over 5% from the days around it.
- **Q7.** Don't hold dollars in the books over a month's end you report on until FX-4 is in. It is in the go-live checklist.
- **Q12.** The eleven questions above can go to the accountant now. They hold up FX-2.

### Not verified

- That a person really typed a rate twice: by SQL one can say so. It is kept on the row.
- PostgreSQL 17, which production runs. The race tests ran on a scratch PostgreSQL 16.
- The VAT Regulations 2017 and the electronic tax invoice regulations could not be opened.
- N1's change came after the fix check and has not been read by the reviewer.

### Still to do

- **When pull request 73 (Paystack's payouts, `0046`) lands**, whichever merges second adds one trigger, because payouts are in shillings: `create trigger payment_settings_shillings_only before insert or update of paystack_payout_account on payment_settings for each row execute function refuse_foreign_account('paystack_payout_account');` and leaves dollar accounts out of the choice on Settings › Online payments. Until then a payout to one would be held, not lost: the database refuses its entry.
- **When pull request 75 (Settings › Money accounts, `0052`) lands**: its list shows each account's currency and no "Rename" changes it. Its rule refuses every line on an archived account, a reversal's too: bring the account back, then reverse. Its "last of its kind" counts accounts of any currency, which is harmless while the standard ones stay.
- **The cash-basis report and the trial balance's credit note** still use a fixed list of cash accounts, so a dollar account on 1011 to 1019 or 1036 to 1039 is missed, as any second bank account is today. `axyon/cash-basis` replaces the list with the money accounts themselves; nothing was added to the list it removes.
- N2 of the fix check: the approval screen says who typed the day's rate when it is over 5% from the days around it.
- The dollars of each line on an account's transactions page. Today the balance is shown, and a request's lines.
- Sample data with a dollar account, with FX-2.
- SQL as the app's role can hold a company's locks or set another person's id (L9, a go-live requirement).
## 2026-12-24 · G2-04 Paystack fees, payouts and settlements

Gate 2 design, sections 6.5, 7.2 (P5, P7) and 7.4, with the corrections in section 3.3 of the waves 2 and 3 design. Branch `axyon/gate2-settlements`, migration `0046_settlements.sql` (0033 in the design; numbers now follow merge order). **Online payments stay off.** While `AXYON_ONLINE_PAYMENTS` is off the hourly job does nothing, and Paystack has never been called: everything was built and tested against a fake.

### What was built

- **Payouts book themselves.** Every hour the worker (`payments.payouts`) asks Paystack which payouts it has made to each company with live keys. Each is one entry, source `settlement`, through the ledger's own `paystackSettlementEntry`: Dr the account Paystack pays into, Dr 6320 the fees, Cr 1025 what the clients paid.
- **Never a guess.** A payout is booked only when every payment in it is one Axyon holds, confirmed, for the same amount, in no other payout, and every figure agrees to the cent: each payment's amount and fee add up to Paystack's totals, and the totals to each other. Otherwise it waits (`held`) with one of ten reasons and is looked at again every hour, so it books itself once the reason has gone. `pending` and `failed` payouts post nothing. A payout dated in a locked period is booked today, as an online payment is.
- **By hand** (Money in › Paystack payouts › Record a payout), for when Paystack can't be asked. The person gives Paystack's number for the payout and types what arrived; Axyon proposes the payments that come to it. The fees are Paystack's own, kept from when each payment was confirmed, never typed. **Nothing is booked until a second person approves it**, and it stays marked "Not seen at Paystack yet" until Paystack reports the same payout. See "The decision that was reversed".
- **What people see.** A page, Paystack payouts: what Paystack holds and when it usually lands, payments with it for more than five working days, one linked picture (paid in above the line, paid out below), and both tables. One line on Money in. Paystack's fee and the payout on each payment's own page. Home: `settlement_held`, `payment_disputed`, `payouts_to_approve` and `payout_unseen`.
- **Disputes** are a notice and post nothing. A signed `charge.dispute.*` event is only a hint: the dispute is read again from Paystack, and the hourly job lists them too, so a lost message is caught. No name, email or card is kept.
- **Settings › Online payments › Paystack pays out to**: the owner's choice of bank or M-Pesa account. Until it is made, payouts wait.

### The decision that was reversed: one person recording a payout

This part first let the Accountant record a payout by hand with no second person, on the ground that "the payments, amounts and fees can't be made up; only the day and which of your own accounts are the person's word". The security review of `1980fb1` showed that this was wrong twice:

- **The fee could be made up (H1).** It was read from `payment_attempts.detail`, which anyone in the company could rewrite by SQL. A fee of KES 17.40 was turned into KES 500, and the payout booked with it.
- **Nothing ever checked the person's word (H2).** A payout that never came, or went to another account, silenced the only warning that money was missing. Paystack wasn't asked about it again, and one that Paystack did report was matched on its figures alone, wrong account included.

So it is reversed, on Theo's instruction of 24 Dec 2026:

- **A second person approves it** (`banking:approve`, the Owner by default). Whoever recorded it can't. Nothing about it can be changed after it is recorded, by anyone, so nobody else has had a hand in it: to change one, take it back and record it again. The registered owner approves their own only while no other active person could, with a note, and it is marked so. That is the rule for a bill that doesn't match its order (AP-020).
- **Paystack's own word is needed after that.** It is matched only when the number, the amount (what clients paid, the fees, what arrived), the day, the account the owner chose and the payments are all the same. If any one differs, both sides are shown and it waits for a person. Someone who didn't record it may say "it's the same payout" when only the number, the day or the account differs. When the sum or the payments differ, or Paystack says it failed, that is refused.
- **Paystack is asked from the oldest payout it hasn't shown**, for 90 days. While Paystack is connected, one it hasn't shown after five working days from its date goes to the owner's Home. One that Paystack reports with something different is not called missing: it is under "to look at".
- **If Paystack reports the payments before anyone has approved**, Axyon books Paystack's own payout, and the one recorded by hand is closed.

### Who may do what

| Action | Needs |
| --- | --- |
| See payouts, disputes and the line on Money in | `payments:view` |
| Record a payout by hand, and take back one's own | `banking:edit` and `payments:view` (Owner and Accountant) |
| Approve or turn down one | `banking:approve` and `payments:view` (Owner), never whoever recorded it, but for the registered owner when nobody else could |
| Say "it's the same payout", or close one that will never be booked, with a note | The same, never whoever recorded the payout it is compared with |
| Say one Paystack never showed was looked into | The company's owner |
| Choose where Paystack pays out | The company's owner |
| Book what Paystack reported | System work only, with no person set |

`banking:edit` and `banking:approve` are now checked, so the role editor offers both, and `banking:edit` leaves `RESERVED_GRANTS`. **Who gains something:** any role that already held `banking:edit` (the Accountant, and any role of a company's own that was given it) may now record a payout, which posts nothing by itself. Only the Owner role holds `banking:approve` until an owner gives it to another. Pull request 61 does the same for `create` and `edit`: when both are in, the list is `view`, `create`, `edit`, and only the words need joining.

### What the database holds (each tested by SQL as the app's role)

- **What Paystack said about a payment** (its amount, its fee, its id) is in `paystack_figures`: written once, with no person set, in the transaction that confirms the payment. No UPDATE, DELETE or TRUNCATE. The fee in every payout, by hand or not, must be that one.
- **An online payment that succeeded stays as it was**, for Axyon too. A person changes an attempt only to deal with one held for review, and can't start one. (The inbox, G2-05, brings a guard of its own with the same rule for people; both can stand.)
- A person writes a payout only by hand, in their own name, whole, and waiting. It is booked only by someone else with the grant, in one transaction with its payments and its entry (prepared by one, approved by the other). What Paystack said is written only with no person set. A booked or matched payout never changes, but for Paystack's own word for its state. No DELETE; TRUNCATE refused.
- **Days and accounts.** By hand: not ahead of today, not before its newest payment, into a bank or M-Pesa account in use, checked when it is recorded and again when it is approved. From Paystack: the same days, and only the account the owner chose.
- `matched` is refused unless the number, the figures, the day and the account are the same as those of the payout recorded by hand.
- What a person decides about a payout is in `payout_decisions`: once, with a note, never changed. Paystack's own row stays as Paystack gave it, and one a person closed is never booked after that.
- At commit, a booked payout's payments add up to its gross and its fees, and its entry has exactly the three sides above. One that isn't booked holds no payments.
- A payment is in one payout, for good (primary key on the arrival). It must be this company's, confirmed, in the Paystack account, for its own amount.
- Once paid out, a payment can't be reversed, shrink or grow (`arrivals_settled`, error `P0046`, shown as `PAID_OUT`). The row is held while it goes into a payout, so the two can't cross.
- Reading needs a payments or banking grant, in the database as well.
- `axyon_worker` may call one function more, `due_settlement_syncs`: company ids only.

**The ledger guard.** `journal_rule_settlement` is here, and `settlement` has moved from `NOT_YET` to `RULES` in `ledger-guard.test.ts`. The entry must be for a payout booked in this transaction, by the person approving it, with exactly its three sides, on its day, prepared by whoever recorded it. There is no reversal rule, so a payout can't be reversed.

### Checked with Paystack's documentation (24 Dec 2026, through a page reader; stored copies of 22 and 23 Dec)

- List Settlements and List Settlement Transactions, https://paystack.com/docs/api/settlement/ : `status` is `pending`, `success` or `failed`; `subaccount=none` gives the main account's own; `from` must be within three years; lists come in pages, with `meta.pageCount`.
- **The design had one field the wrong way round.** Paystack defines none of the figures, but in all five sample settlements read `total_processed - total_fees = total_amount`. So `total_processed` is what clients paid and `total_amount` is already less fees. Axyon books only when that holds, and `effective_amount = total_amount - deductions`.
- Disputes, https://paystack.com/docs/api/dispute/ : statuses `awaiting-merchant-feedback`, `awaiting-bank-feedback`, `pending`, `resolved`; `dueAt`.
- Manage Disputes, https://paystack.com/docs/payments/manage-disputes/ : 16 hours to answer, then Paystack accepts the dispute for the business and refunds the client from its Paystack balance. That is why Home carries it in red, which the design did not ask for.
- Webhooks, https://paystack.com/docs/payments/webhooks/ : three dispute events, and none for a settlement, so payouts are polled.

### Review and fixes

One independent security review of `1980fb1` (24 Dec 2026): Critical 0, High 2, Medium 2, Low 7, "do not merge yet". Each proof is now a test the other way round, in `settlements-review.test.ts` unless another file is named.

- **H1 and H2**: above.
- **M1** (days and accounts held only by the API): above, under what the database holds.
- **M2**: main is merged in, and `ledger-guard.test.ts` takes a real payout and forged ones through the guard.
- **L1.** The same signed dispute message sent again asks Paystack once in five minutes at most, and not at all once it is resolved. A dispute that moves on in between is caught by its own message or by the hourly list.
- **L2.** The run's time is looked at before every page.
- **L3.** A booked payout is read again for two weeks. If Paystack changes its word, it shows under "Needs a look".
- **L4.** A payout Paystack dates before one of its own payments is in the books today. Paystack's date is kept beside it.
- **L5.** A payout that can never be booked can be closed, with a note.
- **L6.** Who gains what is written above.
- **L7** (the cash flow report): still to do, below.

This new head needs a review of its own.

### Tests

1,625 on main (this branch's count less its own), 1,673 with this part: 1,646 passed and 27 skipped in the full run of `ef5591e`, after which only words in this file changed. The 27 skipped are the race tests, and all 27 passed on a scratch PostgreSQL 16. Typecheck, the build and gitleaks passed. New: `settlements.test.ts` (16), `settlements-review.test.ts` (16), `settlements.race.test.ts` (4), the web's `payouts.test.ts` (11) and one more in `ledger-guard.test.ts`. GitHub Actions had no minutes left on 24 Dec, so all of it ran on the build machine. PostgreSQL 17 has not run this.

### Different from the design

- `settlement_charges` names the arrival, and the online attempt behind it, instead of a `settlement_id` on `payment_attempts`. A payment typed in by hand on Paystack has no attempt and is paid out like any other, and G2-05's guard will refuse a person's change to an attempt.
- Four small tables more: `payment_disputes` (a stored event can't be updated with what Paystack answers), `settlement_syncs` (whose turn it is), `paystack_figures` and `payout_decisions` (from the review).
- The payout account is chosen here, because payouts can't be booked without it. **G2-03 uses `payment_settings.paystack_payout_account` and does not add its own.**

### For Ian

- **A payout recorded by hand now needs a second person.** This reverses what this part first recommended. By default the Accountant records and the owner approves; you can give the approval to someone else in Settings › Roles.
- **The number and the day must be Paystack's**, as its Payouts page shows them. Someone who types the bank's own reference instead gets a payout that waits for a person once Paystack reports it. Recommended: keep, because a number that agrees is what shows it is the same money.
- **A payout with a refund or a lost dispute taken off it waits.** Booking those comes with refunds (G2-08). Until then refund clients outside Paystack, or expect that payout to wait.
- **A disputed payment is red on Home**, because Paystack allows 16 hours. Recommended: keep.

For the accountant, through Ian: whether any of Paystack's fee carries VAT or excise RADD can use. All of it is an expense until then.

### Not verified

- Paystack was never called. The meaning of the settlement figures is read from its samples, not stated by Paystack; a wrong reading makes payouts wait, not post wrongly.
- That Kenyan payouts take two working days: the design's figure from Paystack's Kenya pricing page. On 24 Dec that address served the Nigerian page. It decides only the words "usually in your account by" and when a payment counts as late.
- How refunds and disputes appear in `deductions`, and whether a subaccount split changes the figures.
- The pages were looked at in Chrome only, at 1440 and 390 wide and in dark, with made-up data. On a phone the tabs above Money in run off the side, as on main; pull request 62 has that.

### Still to do

- **G2-08**: match a payout's `deductions` to refunds, and widen `provider_settlements_figures`, which allows none today.
- **Undoing a payout recorded by hand that never came.** A journal puts the books right today, and the owner marks it as looked into. Its payments still count as paid out.
- A payout recorded by hand that Paystack hasn't shown is asked for during 90 days. After that it stays on the owner's Home until they say it was looked into.
- Payments confirmed before this part have no figures in `paystack_figures`, so they can't be in a payout recorded by hand; Paystack's own report books them. Online payments have never been on, so there should be none.
- **G2-03**: charges Axyon did not start become arrivals; until then a payout that holds one waits. Showing "last ran" for this job in the go-live checklist.
- The cash flow report puts Paystack's fee under transfers between accounts, where `settlement` was filed before this part.
- L9 (one login for every database role) applies here too: what Paystack reported is known by there being no person set.

## 2026-12-25 · G2-06 the payments inbox, part 2

Part G2-06 of the Gate 2 design, as corrected by the waves 2 and 3 design. Migration `0060_inbox_2.sql`. Fable read the plan before any code was written: ten musts and nine shoulds, all taken. Theo answered the plan's questions on 24 Dec 2026 under AP-026. The two last Lows of pull request 80's review are closed here too.

### What was built

- **Undo.** Any decision a person made about a payment can be taken back, whole, with a reason: every receipt, the tax with it, credit and its use, a bank's charge. Each reversing entry carries its original's own day. The payment then waits again; one typed by hand is reversed, as before.
- **Open again.** Something set aside comes back to the list. A test payment doesn't.
- **Park.** Money nobody knows yet goes to 2030, "money received, not yet identified", so the account agrees with the bank. It isn't income. Once somebody says what it was, that entry is reversed and the real one posted, both on the same day, so the bank moves once.
- **Other money in**, by reason; **a transfer** between the company's own accounts; and **a charge the bank kept**, with the invoice paid in full.
- **A second person**, where one is needed, approves exactly what was asked, or declines it with a reason. Whoever asked can withdraw it.
- **The same reference in two bank accounts** is a warning that names the first payment. The person says it is a different one, and their word is kept in the audit log. It is never a refusal: two banks do give two payments one reference.
- On screen: "Undo" on a payment's page, a note on Money in with what waits, what is parked and what was set aside, and "Not sure yet" on the Invoices page's note. G2-07 gives To confirm its own page and takes these in.

### Who decides

| What | Needs a second person |
| --- | --- |
| Interest, other income, a supplier's refund | At the journal limit or above |
| A director's money, a loan, share capital, a refund from KRA | Always |
| A transfer between own accounts | Always (as any journal that touches the bank, AP-014) |
| A charge the bank kept | Above the company's limit (KES 500 to start), or above 1% of the payment |
| An invoice, a client's credit, parking, undo, opening again | No |

- `payments:approve` is new for a role to have. Someone with it alone can approve. Approving your own is refused, for the owner too. "Records payments, and approves money in" is on the list of duties that don't go together.
- **What the registered owner does alone**: all of the above without a second person (AP-014: the owner posts directly); says that two provider reports of one reference with two amounts are one payment, with a reason (Q9); says that a payment which was in the books once never came (Fable, S2); and takes back what a second person approved for them.
- Undo needs `payments:edit`. Whoever asked can't take back alone what somebody else approved.
- **A charge is never more than a tenth** of what the invoice owed, whoever approves (Fable, S4). A shortfall that is exactly the tax a client may keep back is refused as a charge.

### What the database holds (each tested by SQL as the app's role)

- **`arrival_decisions`** is written once and never changed: who, when, why, and what was asked. A payment moves only with its decision, and a decision only with its move, both checked at commit. Axyon writes the plain ones itself, whichever code moves the payment. A one-time key stays spent after an undo.
- What is posted is what was asked, line for line, in the asker's name and the approver's. Whether a second person is needed is worked out again as it is posted.
- Money from a client's payment link is that client's: it is never other income, a transfer or short by a charge. Neither is money typed by hand.
- An undo leaves nothing behind, never passes a recorded withholding certificate, and never touches what Axyon recorded by itself: nobody decided that.
- Money that Paystack has paid out can't go back to waiting, because it has left the Paystack account. Its undo parks it.
- "Before the opening balances" needs opening balances that are in the books, and a payment from before their date.
- 0060 re-creates guards of 0012, 0027, 0029a, 0046, 0053 and 0058, each whole with its change named above it. In 0058, someone approving a charge may write that receipt's timeline and news, and nothing else.

### Locked months: refused

An undo of something recorded in a locked month is refused, for the owner too, until the books are reopened (approved correction A5). `undoDate` is the one place that says so. The recommended change is on Ian's list below.

### Decided while building

- The note on Money in, not the Invoices page as the plan said: a person who only approves may not see invoices.
- A fourth list, "Recorded without an invoice". Other money, transfers and credit have no receipt page, so without it nothing on screen would lead to their undo.
- Parked money that waits for a second person stays parked. Declined, it is still parked.
- After an undo the client's link shows the invoice as unpaid. The undo says so before it is done.
- `limits` lists the bank charge limit from now on; `purchase_order` and `fx_writeoff` stay reserved.
- The embedded test database is at 0.3.16, and tests start with a minute for setup, both taken as they are on `axyon/memory`: the older one ran out of memory on this many tables.

### For Ian

- **Undo in a locked month.** Refused today. Recommended: allow it for the owner alone, dated today, with the page saying "December is closed, so this is put right in January."
- **The ceiling of a tenth on a bank's charge.** Recommended: keep.
- **A client's payment put against another client's invoice** (a parent paying for a subsidiary): still refused, from part 1.
- **A payment Axyon recorded by itself** can't be undone here. The way out is a journal by the accountant.

### For the accountant

- Axyon books no VAT in other money in or in a supplier's refund. The screen says to ask you.
- A withholding certificate can't be taken back, so a payment with one can't be undone. The correction is a journal.
- A bank's charge goes to 6310, dated the day the money came.

### For the parts that follow

- **G2-03** writes the waiting payment for a charge Axyon did not start. This part already takes it as other money, parked or a client's.
- **G2-08** adds refunds to `check_allocation_reversed`, and finds credit used later: an undo refuses while any is used.
- **G2-12** makes the waiting payments from statement lines, with a `statement` reference and evidence of rank 2. It matches a transfer's outgoing line to the one entry, and treats an undo followed by a new decision as one movement of the account. Its statement may show the same reference in two bank accounts: `inAnotherBank` in `invoicing.ts` is the warning a person gets when typing one.
- **M-A** shows an open dispute in the undo's plan.
- **G2-07** replaces both notes.

### Tests

New: `inbox-undo.test.ts` (14), `inbox-other.test.ts` (16), `inbox-2-guards.test.ts` (29, plain SQL as the app's role), `inbox-2.race.test.ts` (6, PostgreSQL only; every race test passes on PostgreSQL 16) and `upgrade-inbox-2.test.ts` (2). One test was added to `inbox.test.ts` or `arrivals.test.ts` for each of the two last Lows of pull request 80.

Each new refusal in the migration was taken out in turn. 76 changes in all. Until the security review, 24 of them made no test fail, and this note said that each stood behind another rule. **That was wrong: it was read, not tried.** Six are the only thing that stops their forgery: other money goes to its reason's account; a transfer comes from the account asked; the ask is of the kind that is posted; a share's entry is its own; a receipt "from credit" is taken back on its own day; and money counts as reported only with its evidence. The review found the first five. Now 60 make a test fail. For 13 of the other 16 the forgery was tried with the rule gone, and another rule refused it. Three can't be reached today: the last branch of `guard_arrival`'s way back to waiting; the control accounts in `money_in_account` (none is an expense account); and the approver's part of `guard_activity_event` (someone who only approves can write no other receipt). **Whoever copies one of these functions whole runs `inbox-2-guards.test.ts`.** G2-08 opens credit used later, and brings the test for "that credit has been used".

**The security review of `d003742`** found nothing Critical or High, one Medium and three Low. All four are closed:

| Finding | Closed by |
| --- | --- |
| **Medium** Five rules that alone stop a forgery had no test | The note above, and a forgery for each |
| **L1** A parked payment could be marked undone and stay parked | An undo leaves a payment parked only as it is parked now (`check_decision_whole`) |
| **L2** One person as asker and approver: no test of the constraint | A test |
| **L3** Setting aside a payment that waits for approval: no test | A test |

Changed because the rule changed: the bank charge limit is in use (`ledger-guard`, `controls-review`, `roles`, `stock`), one reference in two bank accounts asks first (`arrivals`, `inbox`), and part 1's upgrade test reads its list on the newest migration. The payout tests' held payment now carries a reason part 1 accepts. The sample-data tests set the clock, and it now moves a millisecond between transactions: the database takes everything with one `now()` for one transaction (`ticking-db.ts`).

**Rolling back.** Part 1's API works on 0060: its own `inbox`, `arrivals` and `money-in` tests pass on it. Six of its 25 SQL forgeries are refused in other words than they expect.

Looked at in Chrome on a production build, at 1440 and 390 wide, and once in the dark: Home, Money in as the owner and as the Accountant, each dialog, the Invoices page, a payment before and after its undo, the payment sheet's warning, and Approval limits. Found and fixed: parking a client's online payment failed, because 0053's guard on attempts knew only "confirmed"; and the Sales tabs pushed every Sales page sideways at 390, on `main` too.

### Not verified

- PostgreSQL 17, which production runs. The races ran on 16.
- No real statement line or bank charge has been through it. Statement payments in the tests are written by hand, as G2-12 will write them.
- Whether KRA wants VAT on any of the "other money" reasons.

## 2026-12-25 · W3-00 The ground for wave 3: acting with limited rights

Waves 2 and 3 design, section 7.1; the plan was read by Fable before any code (nine musts, eight shoulds, all taken). Migration 0065. No screen, no route.

### What holds, in the database

- **A role for rules, `axyon_rules`, that starts with nothing.** In it every question a guard asks about a person's rights (`app_can`, the owner, the brand's keeper) is answered no, inside functions with their owner's rights too. So a rule by the owner has none of the owner's powers. `app_in_rules_role()` is the one place that decides it. It also holds for a session that logs in as the role, or holds its rights without switching: that is what will make separate logins (L9) safe to bring in.
- **`app_can()` can only lose an answer.** It has three conditions more, joined by "and": not in the rules role, the membership has not ended, and for an AI agent only `view`. A test asks it of 3,528 combinations against its old text, and another asks every person, area and action in two companies before and after the upgrade: nothing gained, nothing changed for anyone there.
- **`app_user_can()` was a second copy** that counted a grant over "own" records as one over all. The two guards on payments use it. It now asks `app_can()`. The API never counted such a grant.
- **A membership can end** (`expires_at`). Empty for everyone, and nobody can set it: not a role of the app, nor a function that runs with its owner's rights.
- **No AI agent joins a company yet.** "An agent may only view" does not stop what any member may write for themselves (a claim, a to-do). AG-1 gives agents a database role of their own, with reading and proposals only, and lifts this guard in the same migration.
- **Every audit line says what acted**, beside whose name it acted in: `via_kind` and `via_id`, stamped by the database over whatever the writer sent. (Not in the line's detail: quotes already use the word `via` there.)
- **`agent_proposal`**, KES 250,000, is a limit kept for AG-1: on no page, and proposed by nobody.

### Decided while building

- `memberships.is_agent` is a copy of `users.is_agent`, held to it by a foreign key that carries a change across. Looking it up in `users` made `app_can()` about 70% slower.
- **Four lists ask `app_can()` once and no longer once a row**: requests, tasks, projects, time. Their words are the same.
- **The role can be taken out again.** Following DEPLOY.md's own words for that (`drop role`) once made every question about anyone's rights an error, because `app_in_rules_role()` named a role that was gone. It now answers no, and a test takes the role out.
- Limits, notices and message kinds: wave 3's kinds are not added here. They have been rows since 0031, and each part adds its own.

| Timed on PostgreSQL 16 (medians of three runs, a busy two-processor machine) | Before | After |
| --- | --- | --- |
| One question to `app_can()` | 13 to 17 µs | 17 to 23 µs |
| 5,000 requests read by someone without `desk:view` | 45 to 66 ms | 5 to 8 ms |
| 5,000 clients added | 333 to 411 ms | 355 to 467 ms |

### The searches (must 3), on `8029df5` (0061 in it)

- **`app_user_can`** is asked by `guard_receipt_insert` and `guard_receipt_reversal`.
- **Readers of `memberships`** that look at its end: `app_can`, `app_is_member`, `app_is_brand_keeper`, `member_can`; in the API `loadActor` and the two in `auth.ts`. **Those that don't yet** are listed in `w3-ground.test.ts`, which fails when a new one comes.
- **"Not the owner" and "not allowed"**: the test reads every function there is. Each leads to a refusal, but for two that were read by hand (`app_role_within_reach`, `guard_ticket`), where "no" is the stricter answer too.

### Review and fixes

One independent security review (Fable, `a5a7c65`, 25 Dec 2026): Critical 0, High 0, Medium 1, Low 4. It found no way to make `app_can()` say yes where it said no. Fixed in 0065 itself, each with a test that failed before:

- **W-M1**: the copy of "is an agent" was carried across by a trigger, which did nothing, silently, when the schema's owner made the change in a migration. An agent would then have kept a person's rights. A key holds the two equal now.
- **W-L1**: the owner's own say (`app_is_company_owner()`) ended neither with their membership nor when it was taken away. It does now.
- **W-L2**: in the rules role, asking about the owner or the brand's keeper was an error where nothing could be read. It is a plain no.
- **W-L3**: two guards had no test that failed without them: an agent named in `member_can()`, and a session signed in as the rules role.
- **W-L4**: this entry said "answered no" too widely. In 0065 alone `app_can()` asked by the rules role itself is an error, since the role can read nothing yet; 0066 lets it read the two tables, and it is a no.

### Still to do

- **L9, separate database logins**, stays a go-live requirement. The API's one login can switch to any of its roles, so the rules role stops a mistake or a rule that goes too far, not someone who already runs SQL as that login.
- **AG-1**, when a migration makes someone an agent: as the schema's owner under row security, `update users` finds nobody and says nothing. Lift FORCE for it, and check the count.
- **TB-3** sets the first end dates. It settles each reader on the list first, stops the rules of someone whose membership runs out, and never gives the owner's membership an end.
- **AG-1**: a role for agents, then the guard on joining, then `agent_proposal` off the reserved list.
- When 0062 to 0064 are merged: the same searches again, and the reserved limit keys compared if 0064 changes them.

### Not verified

PostgreSQL 17 as a server (the embedded database is 17.5; the times are from 16).
## 2026-12-25 · SD-4 time on requests, ratings and the monthly service report

The fourth part of the Help desk (design, section 4). Migration 0061.

### What was built

- **Time on a request**, on its page. It is ordinary time in the request's project, so it is on the timesheet, in the project and in a time bill. The project is the support plan's, or one chosen on the request.
- **"How did we do?"** Ten minutes or less after a request is closed, the worker (`desk.ratings`) emails whoever asked one link. The page behind it takes a score from 1 to 5 and a comment, once. The answer shows on the request. Off until someone with `desk:admin` ticks it in Settings › Help desk.
- **Service reports**: a page for each month with the month band and a table, and a sheet for each client to print or save as a PDF. Issuing one (`desk:approve`) keeps it for good.
- **Sample data**: a second support plan, with a project; time on one request; two ratings; one report.

### Decided while building

- **Whose time.** One's own, by whoever may answer the request (`desk:create`, or the assignee). Somebody else's needs `projects:edit`. Also on a closed request, since work is often written down after. The entry stays with its request and project; to move it, delete it and log it again.
- **A Support agent can't see projects, and still logs time.** They are told the project's name and nothing else: never its budget or rates. They see their own hours; everyone's needs `projects:view`.
- **Choosing a project** on a request needs `desk:edit` and `projects:view`, and it must be an open project of the same client.
- **Nobody in the company can rate, or make a link.** The app's database role can't write `ticket_ratings` at all. Only the worker's role can keep a link's hash, and only the public page's function can take an answer. The token exists in the email, and sealed in the outbox until it goes. So there is no "Copy link" when email is off, unlike elsewhere: whoever could copy one could rate as the client. While email is off, nobody is asked.
- **One nothing for every dead link**: unknown, used and expired answer the same 404. Opening the page uses nothing up, so mail scanners do no harm. Ten tries a minute for a link; the limits of the other public pages.
- **The page shows the company's name and colour and the request's number.** Not the subject, the client or a name.
- **The link goes only to the address the contact had when the request was raised** (`ticket_askers`, written by a trigger alone), or when the client last wrote through their own sign-in (PT-3). If the contact or the address has changed since, nobody is asked, and the request says why. A waiting email is called off when the address changes, never re-addressed. Never to a mailbox of someone in the company, with or without a "+tag". The request, and staff beside the report, see the address asked, shortened, if they may see the contact.
- **Who else isn't asked**: about a merged request, a request closed over three days ago, a contact without an address, or anyone asked in the last day.
- **An ask that fails says so on the request**, by its code, and is tried again for three days.
- **Every request for a client is in every figure of their report**, so a miss never vanishes. One that staff raised with nobody at the client named is listed without its subject, as "Raised by our team", and the report says how many of those the figures hold.
- **The database works out every figure** (`desk_month`), for the list, the sheet and the report. Issuing sends only the client, the month and the mark (SHA-256) of the figures on the page; if they have moved, nothing is issued. The database writes the figures into the report itself, and no role can change or delete one.
- **A month is reported once it is over.** A correction (time logged late, say) is a new report beside the old one, never a change to it. The page says when the figures have moved since.
- **A target counts in the month it was settled**: met when the reply went or the request closed in time, missed when it was marked missed. So a miss is always in exactly one month, however late the request is closed.
- **Reopened requests and lowered priorities are counted in the report**, as the review of SD-2 asked, because both can win time.
- **What the client never gets**: messages, staff notes, who worked on what or for how long, notes about time, or what was written in a rating. **Hours appear as one total, and only where the plan includes hours.** Billable or not makes no difference to it.
- `guard_outbound_message` is untouched. `desk_mail_follow` is re-created from 0045 with two changes: a rating email is called off and not re-addressed, and a message called off or held gives up its token, which 0031's own check asks for.

### Review and fixes

One independent security review of `181ef56` (25 Dec 2026): Critical 0, High 0, Medium 1, Low 2. Fixed in `0061` itself, each with a test, as decided under AP-026: M1 (the link followed the contact's address), L1 (the report named requests staff raised about a client) and L2 (a failed ask was silent). The check of the fix found one Low more: L1's fix left the misses of unnamed requests out of the figures. They are in.

### Different from the design, section 4

- `service_reports` has a `version`. `ticket_ratings` has `expires_at`.
- `ticket_events` can name `project` as the detail an edit changed.

### Tests

New: `desk-reports.test.ts` (29, as an ordinary database owner; refusals also by plain SQL), the web's `service-reports.test.ts` (7). Added to: `desk.race.test.ts` (1: eight workers ask, eight answers to one link, six people issue), the access matrix, `sample-data.test.ts`, `worker.test.ts`. The race tests passed on PostgreSQL 16. The counts are in the pull request.

### For Ian

- **Hours on the client's report.** The total is shown only where a plan includes hours. Say if clients without such a plan should see one too.
- **Lowered priorities and reopenings are on the client's own copy.** It is the open choice; they could be for staff alone.
- **Only the Owner can issue a report** until you give a role `desk:approve`, which also publishes help articles to clients.
- **A Support agent can't log time where the client has no plan with a project.** Someone who sees projects chooses one first.
- **Axyon doesn't send the report.** The design has no email kind for it: save it as a PDF and send it, until the portal shows it.

### Not verified

- Chrome only, at 1440 and 390 wide. PostgreSQL 17 has not run this. No real email was sent: the mail server in the tests is a fake.

### Still to do

- **The register of table guards** (pull request 81): the lines for this part are in its pull request, tried against 81 with the register's own test.
- **Pull request 72** adds `DeskTabs.tsx` as well: keep both sets of tabs. **Pull request 62**: `REFUSED` needs words for `serviceReports`.
- **What is left of the review's M1.** Someone with `clients:create` or `clients:edit` could still put an outside address of their own on a contact before the request is raised. The shortened address stands beside every such rating. PT-3's rating, from the client's own sign-in, has no such gap.
- **PT-3** must check that whoever writes as the client is the request's contact, because their message renews the address asked.
- **PT-3**: rating from the portal (`via` is ready for it), and service reports there.

## 2026-12-25 · G2-12 part A: bank matching by hand

The first of five parts of matching (the plan's G2-12 and G2-13, as the review split them). Migration `statement_matches`. Until now a statement said what the bank saw and nothing answered it.

### What was built

- **A page for each account's lines**, under Statements: what is still to explain (a picture by day and its table), what waits to be confirmed, and what was matched by hand.
- **Matching**: choose what a line is, see what will happen, match. A match posts nothing. It can be ended, with a reason, and then the line is to explain again.
- **Money in that the books don't hold** becomes a payment under Payments to check, within a minute of the import. The worker's `statements.look` does it, and looks again every hour and after a match ends.
- **"It's none of these"**: somebody who sees the statement says that the money is not what the books hold already.
- **Withdrawing a statement** takes with it the payments its lines made, while nobody has decided them.
- **Sample data**: up to six older lines of money out are matched.

### The rules of a match, held in the database as well

- **Whole lines, and whole things.** A line, a payment or an entry has one match at a time. Both sides are the same to the cent. One side is a single thing: never several against several. Both go the same way. Everything is on one account.
- **A match across more than 31 days, or across the end of a locked month, says why.**
- **Making and ending one** takes `banking:edit` and `statements:view`. No AI agent does either. With no person, the database lets in one thing: a payment made from its line, whole. Axyon never ends a match.
- **What is matched stays.** An entry under a match isn't reversed, and a payment under one is neither reversed, made smaller, nor said never to have come. End the match first. An undo still works: the payment waits again, with its line.
- **Money is not recorded twice.** A payment from a statement is neither confirmed nor parked while the same account holds the same amount within 7 days, unmatched: an entry of its own, a payment typed, pasted or reported by a provider, or a Paystack payout on its way. It passes once somebody who sees the statement has said it is other money, and that is kept with their name.
- **Nor the other way round.** A payment typed for the same account and amount, within 7 days of one from a statement that waits or stands, is asked about: "Your statement already shows KES 2,320 on 7 Dec". It is recorded once whoever types it says it is a different payment, which is kept with their name (`arrivals.another_payment`).
- **No payment from before the opening balances**, whoever asks: they hold it already. When the balances are brought in after a statement, its older payments that still wait can only be taken off the list ("It came before your opening balances"). Money already parked is in the books, and is identified as before.
- **A payment from a statement holds no reference but its line's own**, so nobody can plant another payment's M-Pesa code on it.

### Decided while building

- **What people who only confirm payments see.** The amount, the day, the account and a reference. Never the bank's words or who paid (AP-025). A reference is kept only when the bank wrote it as one word of 6 to 30 letters and digits, with a digit in it, and it is no phone number.
- **A payment's own line is asked of `statement_match_moves` alone**, which everybody in the company may read: ids, and whether it still holds. The match and its lines need `statements:view`.
- **`STM` and 32 characters is Axyon's own reference** for a line, so that one line can't make two live payments. Nobody can type one, and it is never shown.
- **Names of bills, clients, suppliers and pay runs** are shown only to people who may open them. To others a line of pay is "A payroll payment".
- **Lines left for a person**: the same amount is in the books near that day; a payment holds the reference; the same amount left another of the company's accounts within 5 days; or the line is from before the opening balances.
- **Two payments with one M-Pesa code**: the second is not made. The page says that a payment with this reference is already here.
- **A payment let go** (its statement withdrawn, or its line matched to something else) lets its references go too, and is never opened again. If the money still has to be explained, its line makes a new one.
- **A payment decided once and undone since** takes the company's owner: to withdraw its statement, and to match its line to something else.
- **Reversing a payment the bank shows** is refused on its receipt, which offers the undo in its place.
- **People who only confirm or approve money in** may ask one thing about Paystack payouts: whether one of this amount is on its way to this account, and its day (`payout_on_its_way`). They read none.
- **"It is other money" stays said**, also when the payment is undone and waits again. Something typed later is asked about by itself.
- **An account whose lines can't be looked over** is tried again after 2, 4, 8 minutes and so on, up to an hour, behind the others.
- **Import and confirm** (`banking:create` with `payments:create`) is a pair to watch on the roles page. The Accountant holds both.

### Functions written again

Whole copies, each held to its original by a test that counts the lines that changed: `guard_arrival`, `record_arrival_decision`, `check_arrival_confirmed` (0060), `guard_arrival_ref`, `arrival_is_evidenced` (0053), `guard_arrival_evidence` (0027), `guard_statement_line`, `statement_import_held` (0044a), `guard_statement_lines_by` (0058), `assert_asked` (0060). Whoever re-creates one of them later starts from the text here.

### Tests

New: `matches.test.ts` (18), `matches-guards.test.ts` (29, by plain SQL as the app's role), `matches-privacy.test.ts` (3), `matches.race.test.ts` (5, on PostgreSQL 17), `upgrade-matches.test.ts` (2), the web's `matching.test.ts` (4). Each of 30 refusals was taken out once. The tests noticed 23 at the first go, and the other five after tests were added for them. The rules added after the review were taken out as well, and noticed. Two are second locks behind others that refuse first: a line that no statement shows any more, and a payment that keeps its line as it is set aside.

### Review and fixes

The independent review of `db4ff5f` (25 Dec 2026) found nothing Critical or High, three Medium and eight Low. All three Medium are closed, each with the review's proof as a test: M1 (a line from before the opening balances became a payment by SQL), M2 (the same money confirmed from a statement, then typed, stood twice) and M3 (any reference could be planted on a statement's payment). Of the Lows, L1, L2, L3, L5 and L8 are fixed, and L4, L6 and L7 are written down above.

The check of the fixes, at `1782774`, found two new Lows, both fixed: N1 (opening balances brought in after a statement did not stop its older payments) and N2 (the count of people who could approve ignored a membership's end).

### For Ian to confirm

Each is built as written, until you say otherwise.

- **Whole lines only.** One line for a bill of 9,000 and its fee of 30 can't be matched to the bill yet. It takes a journal, or part C.
- **The Accountant imports statements and confirms the payments from them.** Axyon shows it as a pair to watch, and doesn't stop it.
- **Other money in, from a statement that only the person recording it imported, takes a second person**, because a file can be made up (Theo, 25 Dec, on the review's advice). The owner is alone in it only while nobody else in the company could approve. This is stricter than G2-06's own rule, where the owner never waits. Money put against a client's invoice, or kept as their credit, takes no second person for this.
- **The owner alone** may withdraw a statement once one of its payments has been in the books.

### Not verified

- **No real bank or M-Pesa file has been through this.** Every rule about references is a guess until one has.
- The pages were looked at in Chrome at 1440 and 390 wide, light and dark, with the sample data. No real phone, and no other browser.

### Still to do

- **Part B**: what Axyon links by itself, with "Matched for you". Then C (charges, transfers, journals from a line), D (paying from a line) and E (money that came back).
- **When 0064 (refunds) is in**: evidence from a statement that somebody imported for their own payment must not lift "rests on typing". The importers' names are kept beside the evidence already (`arrival_evidence.imported_by`).
- **When G2-07 (To confirm) is in**: the link and the words "Payments to check" on the matching page change to it.
- **G2-14** re-creates `statement_day_checked`, which answers no until then. While it answers yes, matches on those days can't be made or ended.
- **A journal to the bank account for money a statement's payment already recorded** is not stopped. It shows as an entry with no line. For G2-14, which compares the balances.
- A top-up of petty cash is money out of the bank by one person (`pettycash:create`): a rule that a transfer takes two does not cover it.

### Before and after upgrading

- The new key on `journal_lines` reads the whole table once under a lock. The upgrade stops if a payment from a statement is there already with no line behind it; no released code makes one.
- Accounts that hold statements already are looked over by the worker in the first minutes. Expect their unexplained money in under Payments to check. **Match old statements before anybody confirms from them**: a deposit typed as two receipts is not recognised by its amount.
- **Going back**: revert the code and leave the migration. The old code then can't withdraw a statement whose lines are matched, or made payments (refused, nothing changed); it shows no words for payments set aside for the two new reasons; and typing a payment that a statement shows answers with a plain error, where the page now asks. Everything else works. Putting back the database's copy from before the upgrade loses what was entered since, so it is the last resort.
## 2026-12-25 · G2-08 client credit and refunds, the first half

The first half of part G2-08: a client's credit used on an invoice, and refunded by hand. Migration `0064_credit_refunds.sql`. Fable read the plan before any code was written: fifteen musts and seven shoulds for this half, all taken. Refunds through Paystack are the second half, with a later migration. Nothing here talks to Paystack.

### What was built

- **Use credit on an invoice.** "Use their credit" on the invoice's page: any amount up to what is owed and what is left, the oldest credit first. Dated today. No tax, and no receipt number, because no money came in: it was counted when the client paid it.
- **Take it back**, alone, with a reason. The invoice owes it again and the client has it again. Credit used in the same decision that made it still goes back only with that payment.
- **Refund by hand.** Somebody asks, somebody else approves, the money is sent from the company's own bank or phone, and somebody says so with the reference. Axyon never sends it. The entry is Dr 2025 clients' credit, Cr the account. It is neither income nor a cost.
- The credit is held from the moment a refund is asked for. Declined, withdrawn or taken back, it is free again.
- On screen: "Credit" on the client's page, "Refunds to clients" on Money in, and three lines on Home: to approve, to pay, and one you approved that was taken back.

### Who decides

| What | Who |
| --- | --- |
| Use credit; ask for a refund; say it is paid | `payments:create` |
| Approve or decline a refund | `payments:approve`, and never one's own |
| Withdraw one not yet paid | Whoever asked, or whoever approved |
| Take back credit used, or a paid refund | `payments:edit`, with a reason. A refund: not whoever said it was paid, but for the owner |

- **Nobody approves a refund of money they had a hand in**: whoever asked, made the credit, typed, confirmed or approved the payment, or decided anything about it. The database works that out from the records.
- **Credit that rests on somebody's typing** is the owner's to approve, since a typed payment can be made up. If the owner typed it or asked, a second person approves.
- **The owner alone.** The registered owner approves their own only while nobody else active could, as with payouts (0046), and says why. The database works it out, and marks it "alone". An AI agent counts for nobody. It stands on AP-026 (Theo's recommended answers are yes), and is on the list for Ian to confirm.
- If whoever approved it may not any more when it is paid, it goes back to be approved, and nothing is recorded. The same if the owner approved alone and somebody else could by then.
- One pair of duties, not two: "Says what money in was for, or asks for a refund, and approves it".

### What the database holds (each tested by SQL as the app's role)

- **`credit_left(credit)` is the one answer** to what is left: nothing unless the payment is confirmed and its share stands; else the amount, less what invoices took, less every refund not declined, withdrawn or taken back. A state nobody thought of holds the money. The guards, the services and the pages all ask it.
- The company's lock comes first, then the sum in a statement of its own, and again at commit, from the use and from the refund. Only in a read committed transaction.
- **`credit_use_requests`** keeps the one-time key, because one request can draw on several credits. A key sent again gives the first answer; with anything else in it, it is refused.
- **`refunds`** moves one step at a time. Who and when are the database's. The credit, client, amount, account and reason never change. **`refund_events`** is written by a trigger and by nobody else.
- Undoing a payment is refused while its credit is used later or held by a refund. The words name the invoice or the refund.
- 0064 re-creates four guards of 0060 and one of 0053, each whole with its change named above it. Run `inbox-2-guards.test.ts` after changing any.

### Money received is one figure

`RECEIVED` in `money-in.ts` is the one definition: each invoice's share of a payment, and money kept as credit, on the day it arrived. Credit used later is never in it. Home, Money in, the client's page, their connections and a project's all use it.

- **Home's month changes in two ways.** It counted credit when it was used and not when it arrived. And it counted the tax a client kept back, which isn't money received. The word there is now "Received".
- **Money given back is its own figure**, beside what was received and never taken off it. The cash flow, which follows the bank, shows the two together.
- Month end says when account 2025 and the credits themselves don't agree. Only a journal can cause that.

### Also fixed: a parked payment that Paystack pays out

A payout holding a parked payment waited for ever, because the payout looked only for confirmed ones. The money is in the Paystack account either way. It is now paid out as usual, and identified afterwards.

### For Ian

- **Q1. The owner alone.** As built: only while nobody else active could approve. A wider rule is yours to give.
- **Q4. Money through Paystack is not refunded by hand** until the second half is in. It can be used on an invoice. Until then a refund made on Paystack's own pages has to be put right by your accountant with a journal.

### Still to do

- **VAT on credit** held for a client, and on credit paid back. Axyon books none. An accountant has not confirmed that this is right.
- **Tax kept back on an invoice part paid from credit.** Credit used later carries no tax. If the client keeps back tax on such an invoice, the last payment has to carry it.
- **Axyon doesn't check where a refund by hand was sent.** It records the reference that was typed. Matching it to a statement line comes with G2-12, which should also refuse taking back a refund that is matched.
- **Whoever imported a statement** may approve a refund of money that only that statement shows. A payment doesn't yet say which statement line it came from. G2-12 adds that link, and then this rule.
- **The Paystack half** (Fable's instructions 23 to 28): disputes, never more than the payment, a payout's deductions, a rollback query, and what one person may do alone.

### Tests

New: `credits.test.ts` (12), `credit-guards.test.ts` (19, plain SQL as the app's role), `credit-figures.test.ts` (3: a credit that arrives in October, is used in November and part refunded in December, with every page's figure in each month), `credits.race.test.ts` (8, PostgreSQL only), `upgrade-credit.test.ts` (1), one in `inbox-undo.test.ts` for the parked payout, and `packages/web/test/credits.test.ts` (5). After every test in `credits.test.ts`, 2025 is compared with the credits, client by client.

Changed because the rule changed: `ledger-guard` (`refund` now has a rule), and `inbox-guards` (credit made earlier is refused for want of a request, no longer because it isn't built). The upgrade tests of 0053 and 0060 lend their older database what today's API asks of it.

**Looked at** in Chrome on a production build, at 1440 and 390, light and dark: the client, Money in, the invoice, credit used, Home and every dialog. Nothing scrolls sideways. Put right after it:

- **Credit used on an invoice was shown, and could be printed, as a receipt**: "Received KES 6,600. Thank you for your payment." No money had come in. The page and the paper now say "Credit used", and the paper says it is not a receipt.
- "Take it back" meant two things. For a refund it is now "Undo refund".
- "It's paid" is now "I've paid it", and the steps say plainly that Axyon doesn't send the money.
- "Send the money from Bank" is now "Pay the client from your Bank account". Words such as "a reversing entry" are gone from these dialogs.

**Every new rule in the migration was taken out in turn**: each refusal, each condition of the two ledger rules and of who may sign, each lock: 111 changes, and two pairs. The first round found three rules that nothing tested: that a credit counts for nothing once its payment is decided again; and that a use and its request carry the name of whoever is signed in. Each has its forgery now. One test failed at random in that round and had made 17 results worthless. It is fixed, and those were tried again.

33 changes still make no test fail:

- 30 stand behind another rule: the forgery was tried with the rule gone, and something else refused it. Most are conditions of the ledger's two rules, which say again what the tables' guards say, or where the entry's total and its sides catch the same thing. With both checks for "more than is left" gone at once, a test fails, for refunds and for uses.
- 3 are locks that a lock taken a moment earlier makes unneeded: on a use (its request took it), and on taking back a receipt or a share. Tried on PostgreSQL 17. The two that matter, on a refund and on a request, each make a race test fail.

Six more had no forgery. For five, a guard always stops them first, so the ledger's rule is now asked directly, with one fact changed under an honest entry. The sixth, a second person using credit as it is made, is asked of its own guard. Each fails without its condition.

### Not verified

- The words changed after the pages were looked at were read in tests, not seen again in a browser.
- No real refund has been paid and recorded.
## 2026-12-25 · Unconfirmed prices leave the sign-up page

A finding of the plan for plans and seats (F1 and F2), confirmed by its security reading (G1). No migration.

- **The sign-up page showed four prices "a month" that nobody had confirmed.** They came from project notes. They said nothing about VAT, or about paying by the year. Shown to the public, they would have been an offer.
- **Now**: the names Starter, Growth and Business, and "Prices aren't published yet." The list starts on Starter, not Growth.
- **No offer either**: "One month free" and "Start a one-month trial" left the sign-up and sign-in pages, and no promise about seeing prices before paying is made. They were RADD's word to a visitor, and nobody had confirmed them.
- **Enterprise can't be taken at sign-up**, on the page or through the API: it is agreed company by company. RADD's own company, made on the server, keeps it.
- A test fails when a price is written in the sign-up page, the frame around it or the sign-up code, or beside a plan's name anywhere in the web app.
- Nothing was ever charged: the plan's name is stored, and no code reads it.

**For Ian to confirm**, in writing, before anyone outside RADD can sign up: for each plan the yearly and the monthly amount, whether VAT is in it or on top, how many people it covers, the price for payroll, and the day it starts. Also whether a new company gets a free month, and whether the page may say "You'll see the prices before you're asked to pay"; both sentences wait for that. Part TB-1 then publishes them as data.

**Not verified here**: that no open server with the old page can be reached from outside (Theo checks). The page was not looked at in a browser.
## 2026-12-25 · No VAT for a company that isn't registered

A finding of the plan for plans and seats (F7), confirmed by its security reading (G2). Migration `0061a_vat_unregistered.sql`. Closed after Fable's review of 25 Dec (M1 to M6 and the cheap Lows).

### What was wrong

Every new line started at 16% VAT, and nothing compared it with "Registered for VAT" in Company details, which is off until someone ticks it. A company that never opened that page could charge its clients VAT, and its books showed VAT owed. Only the eTIMS sender objected, after the invoice was issued.

### What was built

- **Refused in the API**: an invoice, a quote or a repeating invoice with a line at 16% or 8%, while Company details say "not registered" (`VAT_NOT_REGISTERED`). Turning an older quote into an invoice goes the same way. Nothing is saved.
- **An asset sold** asks the same question, when the sale is asked for and again when it is approved. One asked for with VAT before the company left the register can only be declined.
- **Refused in the database** for SQL as the app's role: `guard_vat_registered` on `invoices`, `quotes`, `recurring_invoices`, `recurring_invoice_drafts`, `asset_disposals`, `bills` and `petty_cash_vouchers`, by the figures and by the lines.
- **Credit notes, for every company**: all the credit notes of an invoice together take back no more VAT than it charged (`guard_credit_note_vat`, which locks the invoice first). The API gives back at most what a line has left, so small parts rounded up no longer add up to a few cents too much.
- **The entry shows the VAT the document shows, for every company**: the ledger's rules for an invoice, a credit note and a bill are re-created whole with that one condition more. An invoice "without VAT" can't credit output VAT behind it.
- **VAT the company pays stays in the cost** (`billEntry`, `claimsVat`): on a bill, on a bill from a purchase order, and in petty cash, where none is entered beside the amount. A voucher waiting from before can only be turned down and written again. See item 4 below.
- **One answer to "what does a new line start with"**: `startingVat` in the ledger package. The document editor, services, goods, bills, purchase orders, a project's time and a won deal's quote all ask it. A test fails if one writes 16% for itself again.
- **The editor** offers no 16% or 8% to such a company, takes them off a copied invoice, an older draft or a service, and says why beside the total.
- **Home** tells whoever can change Company details, in red, when invoices, repeating invoices, waiting drafts, quotes or assets sold charge VAT and the details say "not registered". It counts what was made while the box was not ticked, so ticking and unticking it hides nothing, and it reads only changes by someone whose role may make them. An invoice brought in counts if it is dated since the company joined.
- **The Repeating page, and each schedule and draft on it, say that it waits and why**, and that the dates are kept: after registering, drafts are made for the months between too, with VAT, so each one is to be checked.
- **The client's paper says nothing of VAT** when the company wasn't registered on the day (the answer is kept on the document with the company's other details). Only a document that did charge VAT shows it. "Exempt" and "0%" are statements about the sale that nobody has confirmed.
- **The refusal is worded as Axyon's own rule**, and names no code. On the forms such a company's lines are called "No VAT".
- **`docs/DEPLOY.md`** says what the update does and has the query that lists the companies it touches. A test runs that query on a database from before, then upgrades it.
- **Company details**: ticking or unticking the box says what to check next, because services and repeating invoices keep the VAT they had.

### Decided while building

- **A credit note may still take back VAT its invoice charged.** The security reading asked for the refusal there too. Refused outright, an invoice that charged VAT by mistake could never be put right. The database holds it to what that invoice charged and has not yet had taken back (Theo, 25 Dec).
- **Invoices brought in from earlier records keep their VAT.** They were issued before Axyon, perhaps while the company was registered (Theo, 25 Dec).
- **A repeating invoice that charges VAT makes no draft** while the company isn't registered. It stays due, holds up no other, and carries on if the company registers again. Before, a draft would have waited that nobody could issue.
- **"Zero-rated" is let through**: it charges nothing. Whether such a company should use it is below.
- **Bills and purchase orders** start without VAT for such a company, but VAT on them isn't refused: a supplier may charge it. It goes into the cost. **This is the careful side until the accountant answers**: VAT claimed wrongly is owed back, and VAT left in the cost can be claimed later.
- **No row was changed.** What was issued stays as it is.

### For the accountant to confirm (nothing here is settled, and no tax source was checked)

1. That a company not registered for VAT may not show VAT on an invoice. It is the reason for the refusal.
2. **Which code its lines should carry.** Axyon has standard, reduced, zero and exempt, and none for "not registered". `exempt` is used, because it adds nothing. The VAT page then counts those sales as exempt. eTIMS already sends such a company's lines as KRA type D, whatever the code.
3. Whether "Zero-rated" should be closed to it.
4. **VAT it pays**: on a bill, a purchase order's bill or a petty cash receipt, such a company claims nothing now, and the VAT is part of the cost. Is that right, also for one that registers later and still holds the goods?
5. How to put right invoices that already charged VAT: credit and issue again, and what to do about VAT already collected.
6. An invoice dated before the day a company registered, or left the register. Axyon knows only "yes" or "no" today, not since when.
7. What such a company's paper should say about VAT, if anything. It says nothing now.
8. A sale of an asset by such a company: whether any VAT can fall due on it.
9. A credit note for an invoice that charged VAT, made after the company left the register: KRA's eTIMS is sent no VAT for such a company, so this credit note stays unsent and says so.

### What this rule does not cover

- **A journal typed by hand** to output VAT (2100) or input VAT (1160). It follows the journal rules: a second person where the company asks for one.
- **Invoices brought in from earlier records**: they keep their VAT, and post none.
- **Documents issued before**: nothing is changed or reprinted. Home names them.
- **Services and goods** that carry 16% keep that code. It is never added while the company isn't registered, and the services list says so.

### For Ian to confirm

- The refusal has no way round in the app: whoever is registered ticks the box first (`settings:edit`).
- **Is RADD Limited registered for VAT?** Asked for the 27th; no answer yet, so nothing is recorded here as one. Until its box is ticked, RADD's own Axyon refuses invoices with VAT.

### Tests

New: `vat-unregistered.test.ts` (22, with the migrations run by an ordinary owner), `upgrade-vat-unregistered.test.ts` (1), `vat-paper.test.ts` (4). About twenty-two test files made a company and charged VAT without saying it was registered; each now says so, through `vat-kit.ts`. No expectation was changed. The sample data follows the company's own answer too: it stopped half-way in a company that wasn't registered.

### Still to do

- **Every branch still open whose tests sign a company up and charge VAT** needs the same line after signing up: `await registerForVat(pg, signup.body.companyId)`.
- **Document templates, goods on invoice lines and credit (0062 to 0064)** were not in this base. Where they start a line or copy one, they should ask `startingVat`.
- **Home doesn't ask every owner once whether the company is registered.** It warns only one that charges VAT. A registered company that has charged none yet finds its lines at "No VAT", with the reason beside the total.
- A tab left open keeps the old answer until it is loaded again. The server refuses all the same.
- A date for registration (item 6), once the accountant has answered.
- The pages were not looked at in a browser.
## 2026-12-25 · Goods, mileage and assets: three gaps closed

Three things the wave 1 parts left under "Still to do" (stock, 22 Dec; assets, 17 Dec; "Wave 1 joined"). Migration `0063_stock_asset_gaps.sql`.

### 1. Goods on an invoice line

- **Where they leave from, and which ones.** Under a line that sells a stocked item, the invoice form shows the places it is kept and how many are there. For an item kept by serial number it lists the numbers there; as many are chosen as are sold, or "Take the oldest". The API takes `stockLocationId` and `serials` on each line. Left out, it does as before (the main location, the oldest there) and the invoice says which it took.
- **Kept on the invoice.** The place and the serial numbers are written on the line when it is issued, and never change.
- **Printed where the company wants them.** Settings › Company details › Goods and stock has two choices: serial numbers (on to start with) and the place (off to start with). They apply to invoices issued from then on. The words are fixed at issue, so an invoice already out keeps what it said. The client's link shows those words and nothing else: `public_lines()` lets one more field through, `detail`, never the ids or the numbers a company chose not to print.
- **A credit note brings the same ones back**, to the place they left, at what they went out at, and prints them. Where only part of a line comes back, the serial numbers have to be named: Axyon doesn't guess. An invoice from before this part has them from its stock movements.
- **A serial number can't be sold twice.** 0028 checked after each movement that a number is in one place at most. On PostgreSQL two sessions at the same moment each saw it in stock and both sold it. Now a movement of a serial number waits for any other of the same number (`guard_serial_movement`), and a transaction that reads an old picture is refused. Race-tested; the test fails without the lock.
- **The line and the stock movements agree, in the database, both ways** (`check_invoice_goods`): an invoice can't name a serial number or a place that nothing left from, and nothing leaves stock on an invoice that doesn't say so. What comes back is a serial number, batch and place that invoice sold and has not had back (`check_goods_back`). Before, a number sold to a second client could be "returned" on the first client's invoice.
- **Postings are unchanged**: Dr 5050, Cr 1200, and the mirror of it.

### 2. Mileage onto invoices

- The invoice form offers the client's billable trips not billed yet: one line for each vehicle, project and rate. The kilometres and the rate are the trips' own, whatever the request says; the words, VAT and revenue type can be changed.
- `invoice_trips` ties each trip to its line. **One live invoice line a trip** is a unique index. The database also holds that the trip is billable, on a project of the invoice's client, and that the line is the sum of its trips.
- **Freed when the line has been credited in full**, by one credit note or several, or when the whole invoice is. Part of a line credited frees nothing. The row stays, with the credit note that freed it.
- It takes `invoices:create` and `assets:view`. The Accountant and the Owner have both. **Billing does not see vehicles, so it is not offered trips**, and a request from Billing that names one is refused before anything is read. By SQL, Billing can read `invoice_trips` (a trip's id, kilometres and amount), which says no more than the invoice does; the trip itself stays closed to it.
- The asset's page says which invoice each trip is on; Vehicles says how much waits to be billed.
- Posted as part of the invoice's own entry (Time and materials, 4020, unless changed).

### 3. An asset without a bill

| How it came | Entry | Who |
| --- | --- | --- |
| Owned before Axyon | Dr cost, Cr accumulated depreciation, Cr 3400 Opening balance equity. As it was; the database now holds every side of it | The company's owner alone |
| Put in by the owners | Dr cost, Cr **3050 Capital introduced by the owners** (new account) at its worth that day | The owner alone, or asked for and approved |
| Paid for, with no bill | Dr cost, Cr the bank, M-Pesa or Wise account it was paid from | The owner alone, or asked for and approved |

- **The second person.** Both new kinds touch money or equity. As with journals and disposals, the company's registered owner records one alone; anyone else with `assets:create` asks, and someone else with `assets:approve` decides. A partner on the Owner role is not the registered owner, so theirs waits too. Nothing is posted or registered before that. A request can't be edited: it is withdrawn and asked for again, so nobody approves something other than what they read. Held in the database as well (`asset_additions`, `guard_asset_addition`, the ledger rule, `check_asset_addition`).
- **This is stricter than the journal rule in one place**: a small journal to 3050 needs no second person, and an asset put in by the owners always does.
- **Never into a locked month.** An asset bought in a closed month keeps its real date in the register, and goes into the books on a day still open. The next depreciation run catches up from the month it was bought.
- **Accumulated depreciation** is only for an asset from before Axyon. One put in by the owners comes in at its fair value that day, and one just paid for has none.
- **KES 5,000 and below** (the `asset_capitalisation` limit) is refused as an asset, here as everywhere, and sent to Small items.
- **3050 and not 3000.** Share capital changes only with an allotment of shares. So what the owners give for no shares has a line of its own on the balance sheet, "Capital introduced".
- `journal_rule_asset` (0029a) is re-created whole with one branch added and the opening asset's sides pinned. 0029a asks later parts not to re-create a rule; the source type `asset` is shared, so a new branch had to go inside it. No other open part re-creates it.
- New grant pair on the Roles page: asks to add an asset with no bill, and approves it. Axyon stops anyone approving their own.

### Tests

`stock-asset-gaps.test.ts` (24: each posting line by line, each refusal, permissions, another company, and forgeries by SQL as the app's role), `stock-asset-gaps.race.test.ts` (4, PostgreSQL 17), `upgrade-stock-asset-gaps.test.ts` (1), `goods.test.ts` in the web app (2); six routes in the access matrix. Two existing tests changed because the rule did: what an invoice says of its goods has more in it, and the New asset page no longer needs sight of bills (the bill's own way still does).

`upgrade-inbox.test.ts` and `upgrade-inbox-2.test.ts` issue an invoice with today's API on a database from before 0063. They are lent an empty `invoice_trips` for that one invoice, as the first already was 0059's columns. What they check is unchanged.

Every changed page was opened in a browser at 1440 and 390 wide, with the printed invoice and the client's link.

### The review of pull request 86, and what closed it

Fable read `6f71459`: one High, three Medium, six Low. Each one closed has a forged test, as the app's role.

- **H1. A credit note's lines could say anything.** They could name more on a line than it was charged, and so free trips that had not been credited. Now, in the database, each line names a line of its invoice, the lines add up to what the credit note credits, and no line has more back than it charged (`guard_credit_note_lines`). A credit note with no lines at all still stands, and credits no line.
- **M1. Approving an asset was refused to people who may only approve.** 0058 asked `assets:create` of whoever writes `asset.added`. `activity_event_allowed` is re-created whole, so that `assets:approve` will do as well.
- **M2. The asset registered could differ from the one approved.** Name, tag (where one was asked for), condition, serial number, location, warranty, insurance and notes are now compared too.
- **M3. The words printed under a line could differ from what was sold.** The place's name and the printed words must be the line's own, on invoices and credit notes (`goods_detail_agrees`).
- **L1.** An asset can't go into the books on a day still to come, by Kenya's date. **L2.** A refusal needs its reason, in the database as well. **L3.** The small-items limit is checked again at approval. **L4.** A line with trips asks for `assets:view` before anything is read.
- **L5 is left as it is**: Billing can read `invoice_trips` by SQL. Crediting an invoice reads that table with the person's own rights, so closing it would stop Billing crediting mileage, to hide what the invoice already says.
- **L6 is under Still to do.**

### For Ian

- **Serial numbers print on invoices unless you turn it off**; the place they left from doesn't unless you turn it on.
- **Billing can't bill mileage**, because it can't see vehicles. Say if it should.
- **You record an asset with no bill alone; everyone else needs approval**, for the owners' capital too, whatever the amount.

### For the accountant

- Assets put in by the owners go to 3050, not to share capital or the directors' current account (2400). If the company is to pay the owner back, it is a debt and belongs in 2400: that is a journal today.
- Fair value on the day as the cost of such an asset, and no depreciation before it came in.
- VAT on mileage charged to a client: the line starts at the standard rate, as part of the service.
- An asset paid for with no bill is booked at all that was paid. No input VAT is claimed, and whether its cost and capital allowances stand with KRA without an eTIMS invoice is for them to say. None of this was checked against a source.

### Not verified

- KRA: nothing about what goes to eTIMS changed.
- The commit that closed the review has not been reviewed itself. It is before merge (DELIVERY, section 5).

### Still to do

- **An asset paid straight from a bank or M-Pesa account has no payment record** (L6), only its journal entry. Statement matching has nothing to match that line to. For the bank matching parts (0068 and on).
- **Rollback needs one step.** The code from before this part doesn't write the place on a line, so it can't sell stocked goods while `stock_movements_with_lines` is there. See the pull request.
- An asset paid for out of a petty cash box: the box has its vouchers, and they book to expenses.
- An asset owed to a director (Cr 2400).
- Choosing the batch on an invoice line. The earliest to expire still goes first.
- A long list of serial numbers on one line (some 300 or more) runs past the page on the printed invoice.
- Quotes and repeating invoices don't choose places or serial numbers; the invoice made from them takes the oldest at the main location, and says so.
- Correcting a fuel or trip entry, and a picker for the claim or voucher behind a fuel entry, as before.

## 2026-12-25 · Go-live lows

Small things the reviews left for before going live, gathered in one part. Migration `0065a_go_live_lows.sql` (reviewed as 0085; the number is in the file's name alone) for the three only the database can hold: new triggers beside the guards already there, none of which is re-created. No data is changed.

### Closed by the migration, each by SQL only until now

- **News that an asset was added** (review of pull request 86, N1). Whoever may approve assets and not add them could write that line about any asset or bill. Now only about the one they are approving, as they approve it. The same for news that one was sold or written off, for everyone (review of 94, L4).
- **A money account posts to an account that holds money** (reviews of 75 and 79). `0052` and `0059` hold the number, and `0058` what may be added to the chart. An older chart could still have an account of another kind under a bank's number. Asked when a money account is added or brought back into use. One there already keeps working, so that nothing stops at an upgrade: the migration warns with a count, and the go-live checklist has the query that lists them and what to do (review of 94, L1).
- **A session that has ended stays ended** (review of 81). The role that signs people in could clear the end of one. The first end now stands; ending it twice is no fault.

### Closed without the database

- **The approval screen names who typed the exchange rate**, and when, if it is more than 5% from the nearest day before or after it, and says so when that is the person asking (review of 79, N2). It informs; it stops nobody. The company's first rate has nothing to be compared with.
- **One person, one account, on a private deployment** (review of 6, L-2). "ian+1@radd.co.ke" reaches Ian's own mailbox, so it could be a second person who approves the first one's work. It can't be invited or join any more. An invitation already out to such an address answers "not found" to the person, so Settings › People now tells whoever sent it that the link doesn't work, and what to do (review of 94, L2). Signing in is untouched, so nobody who has such an account loses it. The open platform is as before. It stops this one way of holding two accounts, not all: a second name set up on the mail server is still a second address.
- **Leave no longer counts Kenyan public holidays as working days**, from the list the payroll rules already have. Calendar leave (maternity, paternity, pre-adoptive) is as before. Leave already asked for keeps its days. A year with no list yet (2028) leaves out weekends alone, and the page says which years Axyon has.
- **New journal doesn't offer an archived money account.** Choosing one was refused, with the reason.
- **Company look keeps unsaved changes** when a logo or picture is uploaded.
- **The deployment guide**: after a restore, take out again the files taken out since the backup; the go-live checklist names separate database logins and the look at older data that "Table guards" asks for. It also said the API checks the allowed email domains against the database. It doesn't, and the guide now says so.
- The README's package table had test counts from the first week. They are gone.

### Looked at, and already done

The owner's "reopen with no date", reopening held by the database (`0029a`), the sweep of open payments (the worker), inventory accounts beside 1200 (`0058`), the unguarded chart (`0058`), today's date on the bill list, the memory of the API on PostgreSQL ("Memory", 24 Dec), and the page gate's words. A forged invitation to an owner with a forged log line at an upgrade: nothing is live, so there are no such rows.

### Left, and why

| What | Why |
| --- | --- |
| **Separate database logins (L9)** | **The one go-live requirement nobody is building.** Not small: a login for each role, the start-up checks, the runbook, the connection pools and the memory sums. It needs a part of its own |
| Reads by SQL that the API hides (invitations, contacts and more) | The other half of the table audit: a part of its own |
| The allowed email domains kept in the database (review of 6) | The record of a private deployment can never be changed, by design. Keeping the domains there would mean RADD could never add one. For Ian |
| An address isn't proved by a message (review of 6, L-1) | Needs email on. For Ian, as before |
| Sign-in counts kept over a restart (memory, L4); request limits shared between processes | Needed before a second company or a second API process, not before RADD's own |
| How long the outbox keeps addresses; a list of files whose date has passed; clearing old bytes | Each needs a period, from Ian or the adviser on data protection |
| Paystack's fee in the cash flow report; undoing a payout that never came; "last ran" for each job | Online payments are off for Gate 1. They change figures or add a page, and go with the payments parts |
| Refunds against payouts; matching; hint words | Being built: `credit-refunds`, `bank-matching` |
| Paying bills, salaries and claims from a second account | Not small: every form that pays, and the ledger's rules for each. A journal between the two accounts does it until then |
| Words for goods companies ("Cost of delivering services"), the stretched top bar on a phone, "busy" trying again by itself | How the app looks and reads after sign-in, and at it: Ian directs that himself |
| A printed invoice with some 300 serial numbers on one line; correcting a fuel or trip entry; a limit on the number of articles | Not needed to go live |
| The payroll, tax and FX questions | For the accountant |

### Tests

`go-live-lows.test.ts` (8), `upgrade-go-live-lows.test.ts` (2) and the web's `keep-unsaved.test.ts` (2) are new; more is asked in `stock-asset-gaps.test.ts` (N1), `assets.test.ts` (news of an asset sold) and the ledger's `kenya-payroll.test.ts` (leave). With the migration taken out, the tests of its three guards fail. The register of table guards has four changed lines.

### For Ian to confirm

- Plus-sign addresses are refused for new people on RADD's own deployment.
- Public holidays are not taken from anyone's leave.

### Not verified

- The Act says "working days" for annual leave. That public holidays are not among them is common practice, and was not checked against a source here.
- The three changed pages (Journals, New journal, Company look) were type-checked and built, not opened in a browser.
- **The list of public holidays has not been reviewed** by an accountant or a lawyer. The Act was not read: the dates come from summaries (its own header says so). It used to move one due date. It now moves people's leave, and so their final pay.
- Reviewed at `a3ba6c4` (pull request 94): nothing Critical or High, one Medium (the number) and four Lows, all closed here. The commit that closes them has not been reviewed.

### Still to do

- **The holiday list, every year** (`packages/ledger/src/rules/kenya-holidays.ts`), by whoever looks after the rule packs:
  - now: have it read by the accountant or a lawyer;
  - 2027: add the Idd days and election day once they are in the Gazette. Until then they count as leave;
  - by October each year, starting with 2028 in October 2027: the next year's, before anyone books leave across December.
- **Separate database logins (L9)**, before going live.
- The rest of the table above.
## 2026-12-25 · DOC-2 templates, and documents made from records

Part 2 of Documents and signing (waves 2 and 3 design, section 5). Migration 0062. Templates for proposals, contracts, NDAs and letters; a closed list of fields; a PDF writer on the server; and documents filled from a client, a quote, a deal or a project. **Nothing here sends anything to a client.**

### Who may do what

| Action | Needs |
| --- | --- |
| See templates, and documents one may open | `documents:view` |
| Write a template, put one away | `documents:edit` |
| Make a document | `documents:create`, and the right to see every record it is filled from |
| File it on a record | The right to add files there; otherwise the library |
| Say that an advocate has read a contract or an NDA | The company's registered owner alone |

No new grant: 0050 gave them all.

### What holds, in the API and the database

- **Fields come from a closed list**, kept in both (a test compares them). A field from a record the person may not see is refused before the record is looked for.
- **The file stays closed too.** The design says who may make a document, not who may then open it. A proposal filed on a client would show a quote's prices to everyone who sees clients. So the file carries the kinds of record it was filled from (`attachments.drawn_from`), and opens only for people who may see all of them, wherever it is filed. A later version, such as a signed copy, is as closed as the first. Nobody can change it.
- **All records in one document belong to one client.**
- **A document never changes once made.** Its words are frozen (`generated_documents.resolved`), with a fingerprint, and the PDF is stored. The person first looks at the very PDF. If the template, a record, the company's look or the date changes before they press "Make", it is refused and they look again.
- **One exception, for AP-026**: when the file's contents are deleted (taken back, taken out as a mistake, or removed and its space freed), the frozen words go in the same step. The design says "insert only"; otherwise personal data would stay readable after the owner was told it was gone.
- **What a record says is only text.** Fields are filled in one pass and never searched again. The writer draws letters and reads no markup. Characters that hide or reverse text are taken out. In a contract or an NDA it is always on one line and **underlined**, so it can't pass for a term the advocate read. In a letter or a proposal a field with a line to itself keeps its lines, never an empty one.
- **Empty fields** are listed, and print as a line to fill in by hand, only after the person agrees.
- **Figures** are the quote's own stored ones, written as its page writes them.

### Contracts and NDAs

- **Axyon ships headings and blanks, no legal wording** (W2-D14), and none of RADD's own contracts were copied in. Where a term belongs there is a "still to write" part. No document can be made until each is written or taken out.
- **"Not reviewed by an advocate"** shows on the list, the template, the page that makes the document, and the file's details. It is never in the PDF, its name or its hidden details, so a client can't receive it.
- Making a document from an unread contract or NDA takes a tick. The mark stays on that document for good. A later version of the file, added by hand, is shown as someone's own upload. Nothing is said of whether an advocate read it, only that none had read the first, where that is so. A new version of the template has to be read again.

### The PDF writer

**`pdfkit` 0.21.0**, pinned exactly (20 Nov 2026, MIT). Maintainers on npm: blikblum-dev, devongovett, diegomura, liborm85. 4.8 MB unpacked, 11 packages under it, about 12 MB together, all MIT, held by the lockfile. Read in the installed packages: none has an install script, and the files Node loads open no network connection (`png-js` also ships an old browser file that does; nothing loads it). It cannot open a PDF.

| Passed over | Why |
| --- | --- |
| `pdfmake` 0.3.16, the runner-up | It is `pdfkit` with an XML and an SVG reader on top: more code, and parsers we don't want |
| `pdf-lib` 1.17.1 | No release since November 2021, and it opens PDFs |
| `@cantoo/pdf-lib` 2.11.1 | Opens PDFs; brings an HTML parser |
| `jspdf` 4.2.1 | 30 MB, made for browsers, one maintainer |
| `@libpdf/core` 0.5.4 | Opens PDFs, one maintainer, still 0.x |

- **It runs in a thread of its own**, with none of the server's settings: 15 seconds, 256 MB, 100 pages and 10 MB at most, previews included. The memory outside the thread's heap (pictures, the file) is counted from the main thread every 50 ms, because Node's own limit leaves it out. No database connection is held meanwhile.
- **Companies take turns.** Two drawings at once on the server, one for any company; the next place goes to the company that has drawn least in the last minute; three may wait for each and 30 in all, 20 seconds at most; and 30 seconds of drawing a minute for each company while another needs the writer. A person makes or looks at 20 a minute, and makes 200 a day.
- **A known weakness, not reachable here: CVE-2026-151173** (checked on the web by Theo, 25 Dec 2026). `pdfkit` 0.21.0 can be harmed by a font an attacker supplies, and no fixed release is out. Axyon gives it its own two font files and nothing else: tests hold that no user, setting, upload or picture can hand it a font, that the files match their checksums, and that one source file alone speaks to it. **Watch for the next `pdfkit` release and take it.** `fontkit` 3.1.1 is past its two December fixes; an override in `package.json` keeps a rebuilt lockfile from falling back.
- **The same document gives the same bytes**, so DOC-3 can draw a file again and compare. `DRAWING` in `services/doc-merge.ts` goes up when the drawing changes.
- **Letters**: Inter 4.0 (SIL Open Font License), two unmodified files in `packages/api/assets/fonts`, from Debian's package. Latin (Kiswahili, Gĩkũyũ, Vietnamese), Greek and Cyrillic. Any other letter, such as Arabic or Chinese, is refused by name: the font would print empty boxes.
- **Pictures** are the company's own logo and letterhead. JPEGs and plain PNGs go in undecoded. A see-through PNG is unpacked in the thread, after a check that it is no bigger than its header says.

### Tests

New: `doc-templates.test.ts` (19), `pdf.test.ts` (15), `doc-templates.race.test.ts` (2, real PostgreSQL only), the web's `templates.test.ts` (4). Extended: the access matrix, the sample data, the web's access words. With each of four controls taken out of 0062 in turn, a test failed. The setup limit for tests is now 60 seconds, as `main` sets it.

### Review and fixes

One independent security review at `6e5988d` (25 Dec 2026): 2 High, 4 Medium, 3 Low. Each is closed and its proof is a test, but for part of L3.

- **H1.** Saving one line of spaces after `{{` held the whole API for minutes. The pattern reads each letter once now. Looking for the same fault found three more: two in cleaning text (runs of spaces) and one in ordering a long run of accents. All are closed, and every kind of text is timed in a test.
- **H2.** The letterhead was stored again on every page: 65 MB for 40 pages. It is stored once. The file's size and all the memory now have limits that stop the thread.
- **M1.** A version added by hand was shown as made from a template an advocate had read. **M2.** A client's address could add a line that read as a term. **M3.** Two slow documents held everyone back. **M4.** Nothing tested where fonts come from. See above for each.
- **L1.** The `fontkit` override. **L2.** A picture that can't be read is a plain refusal (letterhead) or is left out (logo). **L3.** The template page says that only contracts and NDAs carry the mark.

The fix check at `4018f35` cleared it for merge, with four new Lows. All are closed, each with a test:

- **N1.** The "not reviewed" mark went unsaid once a signed copy was added.
- **N2.** A newcomer waited behind every company already in line.
- **N3.** Two kinds of broken JPEG still ended in a fault. A JPEG's own header is read first now.
- **N4.** Text cleaned twice could differ from text cleaned once, so an unchanged template could lose its advocate's mark.

`main` at 10c2912 (parts 59 to 84), then at 5eb866f (0063), was merged in.

### For Ian

- **An advocate should write or read the terms of the services agreement and the NDA.** Until then neither can be used as it comes.
- **A document made from a quote opens only for people who can see quotes**, even in the library. Recommended.
- **Everyone who can add to the library can now make documents**: the Accountant, Billing, Sales, Project manager and Support agent, each only from records they see. Only you write templates to start with.
- **A contract you make isn't kept as a contract by itself**: until it is signed it can be removed like any file. Mark it under the file's details. DOC-3 will mark what is signed.

### Not verified

- The PDFs were checked with Poppler and pdf.js, not in Adobe Acrobat or on paper. They are not tagged for screen readers.
- Pages opened in Chrome only, at 1440 and 390 wide. Not in Safari or Firefox, or on a real phone.
- The container image with the new font files.

### Still to do

- **FX-2**: a quote in another currency. The figures here are KES, as every quote is today.
- **DOC-3**: draw from `resolved`, and check the drawing against the file before anyone signs. `resolved` names the logo by its fingerprint: a logo changed since must be handled. `attachment_sent()` must count a document sent for signing.
- **PT-2**: a file with `drawn_from` shown to a client is a decision for the person sharing it.
- **L3, the rest:** the owner can't yet mark a letter or a proposal as needing an advocate.
- What someone writes in answer to a contract's question is their own words, under a heading an advocate read. The page says so to them; the document doesn't.
- The memory watch needs Node 22.16 or later (the container runs 26); without it, only the heap, the size and the time are limited.
- A WebP logo doesn't print on a PDF (the name does). Bold or linked words inside a paragraph. Other scripts.
- By plain SQL as the app's role, a person could store words that differ from their PDF. They could upload any PDF anyway; DOC-3's check above closes it for signing.
