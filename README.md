# Axyon

**One platform. Complete operational control.**

Axyon is RADD's business operating system: customers, sales, projects, services, finance, people and intelligence in one connected, multi-tenant platform. RADD is tenant #1 at `axyon.radd.co.ke`; the commercial SaaS launches on `axyon.co.ke`.

This repository is the start of the build:

| Package | What it is | Status |
| --- | --- | --- |
| `packages/ledger` | The double-entry ledger engine: posting rules, Kenyan tax handling (VAT, withholding tax, withholding VAT, eTIMS checks, Paystack, M-Pesa), versioned tax rule packs, the Kenyan services chart of accounts, trial balance, accrual and cash profit and loss, profitability by division/client/project | 19 tests |
| `packages/db` | The PostgreSQL foundation: workspaces, companies and subscriptions (one subscription runs one company), people, roles and permissions, the append-only ledger, audit log and activity outbox, with row-level security isolating every company; sign-in, sessions, invoices and receipts | 15 tests |
| `packages/web` | The web app (Next.js): sign-up and two-step sign-in; **Home** (what needs attention, a swipeable widget stack: money coming in, money flow, cash ahead, revenue by division; Kenyan tax calendar; recent activity; setup steps for new companies); **Settings** (company look with logo and brand colours applied app-wide, company details and tax, sign-in and security); invoices and payments; trial balance. Apple's SF font (Inter elsewhere), light and dark, phone and desktop | 3 tests + browser walk-through |
| `packages/api` | The API service: sign-up, sign-in with mandatory two-step verification, sessions, role-based permissions, invoices and payments posting through the ledger, trial balance, Home summary, company look and logo, company details, signed-in devices | 47 tests |

## Run it

Requires Node.js 22 or later.

```bash
npm install
npm test          # all tests (database and API tests use an in-memory PostgreSQL, no setup needed)
npm run typecheck
npm run build     # compiles every package, including the web app
```

### Try it on your computer

Two terminals, nothing else to install (the development API keeps its data in `.axyon-dev/`):

```bash
npm run dev:api   # API on http://127.0.0.1:8080
npm run dev:web   # web app on http://localhost:3000
```

Open http://localhost:3000, start a trial, scan the code with your authenticator app, and issue an invoice.

To run the API against a real PostgreSQL: apply `packages/db/migrations/*.sql` in order, create a login role that is a member of `axyon_app`, `axyon_auth` and `axyon_provisioner`, then:

```bash
DATABASE_URL=postgres://... AXYON_SECRET_KEY=$(openssl rand -base64 32) npm start
```

## API (v1)

All amounts are whole cents (KES 1,160.00 is `116000`). All dates are `YYYY-MM-DD`. Requests that change data must be JSON.

| Method | Path | Who |
| --- | --- | --- |
| POST | `/v1/signup` | Anyone. Creates workspace, subscription (1-month trial), company, owner, roles, chart of accounts. |
| POST | `/v1/auth/login` | Email and password. Returns `next: "mfa"` or `"mfa_setup"`. |
| POST | `/v1/auth/mfa/setup` | After password. Returns the authenticator secret and `otpauth://` link. |
| POST | `/v1/auth/mfa/verify` | After password. Issues a fresh, fully signed-in session. |
| POST | `/v1/auth/logout` | Ends the session. |
| GET | `/v1/me` | The person and their companies. |
| GET/POST | `/v1/companies/:id/invoices` | `invoices:view` / `invoices:create` |
| GET | `/v1/companies/:id/invoices/:invoiceId` | `invoices:view` (payments shown with `payments:view`) |
| POST | `/v1/companies/:id/invoices/:invoiceId/receipts` | `payments:create` |
| GET | `/v1/companies/:id/reports/trial-balance?asOf=` | `reports:view` |
| GET | `/v1/companies/:id/home` | Any member; sections follow their permissions |
| GET/PUT | `/v1/companies/:id/settings/look` | Read: any member. Change: `settings:edit` |
| PUT/DELETE | `/v1/companies/:id/settings/logo` | `settings:edit` (PNG, JPEG or WebP up to 512 KB, checked by content; no SVG) |
| GET | `/v1/companies/:id/logo` | Any member |
| GET/PUT | `/v1/companies/:id/settings/company` | Read: any member. Change: `settings:edit` |
| GET | `/v1/me/sessions` · POST `/v1/me/sessions/sign-out-others` | Yourself |

Errors are `{ "error": { "code", "message" } }` with plain-language messages.

## What the tests prove

**Ledger engine**
- Every entry balances; amounts are whole cents; bad lines and unknown accounts are refused with clear error codes.
- Posted entries are frozen. Mistakes are fixed only by reversal, once, and never inside a locked period.
- Large manual journals need a second approver; nobody approves their own work.
- An invoice of KES 500,000 + 16% VAT paid as KES 555,000 is settled in full, with KES 25,000 (5% of the amount *before* VAT) held as a withholding tax credit until the client's certificate arrives.
- Government clients deducting 5% withholding tax and 2% withholding VAT are recognised.
- Paystack sales are recorded in full, with the fee as an expense.
- Bills without an eTIMS invoice are flagged and their VAT is not claimed; documented exclusions are accepted.
- The same ledger produces accrual and cash profit and loss, and profit by division.

**API and security**
- Sign-in always needs a second step (authenticator app). A password-only session can do nothing except finish it.
- The session token is replaced after the second step, lives only in an HttpOnly, Secure, SameSite=Strict cookie, and is stored only as a hash. Idle (1 hour), expired (12 hours) and signed-out sessions stop working.
- Wrong password and unknown email give the same answer in the same time. Five failures lock the account for 15 minutes. One-time codes cannot be replayed.
- Passwords use scrypt; authenticator seeds are sealed with AES-256-GCM using a key the database never sees.
- A company's invoices are invisible to other companies, and company IDs cannot be probed (non-members get "not found").
- Roles are enforced: a Viewer can read but not issue invoices or record payments.
- A KES 100,000 + VAT invoice paid by M-Pesa net of 5% withholding tax is matched, posted and marked paid; the same M-Pesa code cannot be recorded twice; part payments work, overpayments are refused for now; locked periods are respected; the trial balance balances.
- Tenant code cannot read credentials or sessions, or edit invoice amounts, even with direct database access.

**Database**
- An unbalanced entry is rejected when the transaction commits, and nothing is kept.
- Ledger and audit rows can't be changed or deleted, even by a database administrator.
- One company can't read or write another's data; with no company set, the app sees nothing.
- Users, workspaces and subscriptions are visible only through the current company.
- A subscription can run only one company; a second company in a workspace needs its own subscription.

## Important

Tax rules in `packages/ledger/src/rules/kenya.ts` and the chart of accounts are marked **draft-unreviewed**. They follow the Axyon Accounting Review (19 Nov 2026) but must be confirmed and signed by an ICPAK-registered accountant before any company other than RADD relies on them. See `docs/DECISIONS.md`.

## Changing the code

Every change reaches `main` the same way: a branch, a pull request, the automated checks, an independent review, then a squash merge. Deploying is a separate step that only Ian approves. See [docs/DELIVERY.md](docs/DELIVERY.md).

## Next

1. Real documents: invoice PDF and email in the company's look (logo, colours, footer).
2. Passkeys (WebAuthn) as a second step and as passwordless sign-in; recovery codes; inviting team members and editing roles.
3. Customers and contacts, quotes, credit notes and overpayments; Paystack and M-Pesa Daraja webhooks recording payments automatically.
4. Team invites and roles in Settings; the company's own sign-in address (axyon.radd.co.ke) with its branded sign-in page.
5. OpenAPI description generated from the routes.
