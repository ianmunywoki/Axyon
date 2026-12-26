# Axyon

**One platform. Complete operational control.**

Axyon is RADD's business operating system: customers, sales, projects, services, finance, people and intelligence in one connected, multi-tenant platform. RADD is tenant #1 at `axyon.radd.co.ke`; the commercial SaaS launches on `axyon.co.ke`.

This repository is the start of the build:

| Package | What it is |
| --- | --- |
| `packages/ledger` | The double-entry ledger engine: posting rules, Kenyan tax handling (VAT, withholding tax, withholding VAT, eTIMS checks, Paystack, M-Pesa), versioned tax rule packs, the Kenyan services chart of accounts, trial balance, accrual and cash profit and loss, profitability by division/client/project |
| `packages/db` | The PostgreSQL foundation: workspaces, companies and subscriptions (one subscription runs one company), people, roles and permissions, the append-only ledger, audit log and activity outbox, with row-level security isolating every company; sign-in, sessions, invoices and receipts |
| `packages/web` | The web app (Next.js): sign-up and two-step sign-in; **Home** (what needs attention, a swipeable widget stack: money coming in, money flow, cash ahead, revenue by division; Kenyan tax calendar; recent activity; setup steps for new companies); **Settings** (company look with logo and brand colours applied app-wide, company details and tax, sign-in and security); invoices and payments; trial balance. Apple's SF font (Inter elsewhere), light and dark, phone and desktop |
| `packages/api` | The API service: sign-up, sign-in with mandatory two-step verification, sessions, role-based permissions, invoices and payments posting through the ledger, trial balance, Home summary, company look and logo, company details, signed-in devices |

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

To run the API against a real PostgreSQL: create the roles with `deploy/postgres/bootstrap.sql`, apply the migrations as the schema owner, then start the API with its six logins, one for each kind of work (`docs/DEPLOY.md`, "Database roles"). Give each a password first, in psql with `\password`:

```bash
npm run build
MIGRATION_DATABASE_URL=postgres://axyon_owner:...@host/axyon npm run migrate      # add -- --check to only check
export DATABASE_URL=postgres://axyon_api:...@host/axyon AXYON_SYSTEM_DATABASE_URL=postgres://axyon_system_api:...@host/axyon \
  AXYON_AUTH_DATABASE_URL=postgres://axyon_auth_api:...@host/axyon AXYON_PUBLIC_DATABASE_URL=postgres://axyon_public_api:...@host/axyon \
  AXYON_WORKER_DATABASE_URL=postgres://axyon_worker_api:...@host/axyon AXYON_JOINING_DATABASE_URL=postgres://axyon_joining_api:...@host/axyon
NODE_ENV=development AXYON_SECRET_KEY=$(openssl rand -base64 32) AXYON_DEPLOYMENT=open npm start
```

(`NODE_ENV=development` skips the start-up checks and the Secure cookie flag, for plain http on your own computer. Anywhere else, leave it out: the checks run unless `NODE_ENV` is `development` or `test`.)


### Settings

The API reads its settings from the environment at start-up. Keep secrets in the host's secret store, never in a file in this repository.

| Setting | What it does | If unset |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection for the requests of people signed in (`axyon_api`) | Required |
| `AXYON_SYSTEM_DATABASE_URL`, `AXYON_AUTH_DATABASE_URL`, `AXYON_PUBLIC_DATABASE_URL`, `AXYON_WORKER_DATABASE_URL`, `AXYON_JOINING_DATABASE_URL` | The same for the API's five other logins: `docs/DEPLOY.md`, "Database roles" | Required |
| `AXYON_SECRET_KEY` | 32 random bytes, base64. Seals authenticator seeds, payment keys and client link tokens | Required: the API does not start |
| `AXYON_PUBLIC_URL` | The https address people and payment providers reach Axyon on. The only place the host name is set | `http://localhost:3000` |
| `AXYON_TRUST_PROXY` | Which proxy may say where a request came from: the web server's address (the supported layout), a number of proxies, or `true`. Sign-in limits and audit logs depend on it | None trusted; a warning is logged in production |
| `AXYON_DEPLOYMENT` | Which kind of deployment this is: `private` (one company, public sign-up closed) or `open` (the platform, public sign-up). Stated outright, so that a missing or mistyped setting can never open a private deployment | Required by `npm start`: the API does not start. Development (`dev:api`) runs as the open platform when none of these three settings is present |
| `AXYON_ALLOWED_EMAIL_DOMAINS` | Comma-separated email domains, for example `radd.co.ke`. Only addresses at exactly these domains can sign up, be invited, join or sign in. A sub-domain counts only if it is listed | Private: required. Open: any domain |
| `AXYON_OWNER_EMAIL` | The owner of a private deployment's one company. The company is created for this address by `npm run provision`, with a subscription that is never charged | Private: required. Open: must not be set |
| `PORT` | Port the API listens on | `8080` |

Production adds a few more (`MIGRATION_DATABASE_URL` for the migrate job, `AXYON_TRUST_PROXY_ACKNOWLEDGED`, backup keys): `docs/DEPLOY.md` lists them all.

The three deployment settings are read together, and anything that is not clearly one of the two kinds stops the API at start-up with a plain message. That covers a setting that is present but blank, `private` with the owner or the domains missing, an owner on a deployment marked `open`, either setting with `AXYON_DEPLOYMENT` missing, a domain with a typing slip, and an owner outside the allowed domains. It never falls back to open sign-up. On a server (unless `NODE_ENV` is `development` or `test`) the API and the set-up command also refuse a domain kept for examples, such as `example.com`, and a stand-in such as `<owner>@…`, which development allows.

The database keeps its own record too. Once `npm run provision` has created the company, the database is marked as a private deployment's own (migration 0010): it refuses any further company, the API refuses sign-up on it whatever the settings say, and before it listens the API checks its settings against that record and stops if they disagree. The first log line states which rules are in force.

### A private deployment (one company, never charged)

For an organization running Axyon for itself, as RADD does:

1. Set `AXYON_DEPLOYMENT` to `private`, `AXYON_OWNER_EMAIL` to the owner's address and `AXYON_ALLOWED_EMAIL_DOMAINS` to the organization's email domains, for the API and for the command below. All three are needed.
2. Apply every migration in `packages/db/migrations`, in order, on a database of its own. A database that already holds a company cannot become private.
3. On the server, the owner runs `npm run provision` themselves, at a terminal. It asks for the company name, the KRA PIN, the owner's name and a password, typed at the prompt and not shown. It does not accept piped or redirected input, so the password is never left in a shell history or a script. It creates the company once, records in the database that the deployment is private, and refuses to run a second time. With the production stack the command runs in the API's container, where there is no npm: `docs/DEPLOY.md`, step 12, gives it.
4. Start the API, or restart it if it was already running (until step 3 it logs that the deployment has no company yet, and sign-up stays closed meanwhile). The log must read `Private deployment for <owner>: public sign-up closed, accounts limited to <domains>.`, and `GET /v1/auth/options` must answer `{"signUp":"closed"}`.
5. The owner opens Axyon, signs in, sets up the authenticator app and keeps the recovery codes offline. Everyone else is invited from Settings, People. Nobody but the owner runs step 3 or types the owner's password, and no AI agent ever does.

A private deployment stays private. Making its database open again is a deliberate act by a database administrator, never a setting.

To try it on your computer: stop `dev:api`, run `AXYON_DEV_DIR=.axyon-dev/private AXYON_DEPLOYMENT=private AXYON_OWNER_EMAIL=you@example.com AXYON_ALLOWED_EMAIL_DOMAINS=example.com npm run dev:provision`, then start `dev:api` with the same four settings. `AXYON_DEV_DIR` gives it a development database of its own, because one that already holds a company cannot become private.

### Production

`docs/DEPLOY.md` is the runbook: container images (`Dockerfile`), the production stack with HTTPS at the edge (`deploy/docker-compose.yml`), database roles, migrations, encrypted backups and the restore drill, updates and rollback, and the go-live checklist. The stack is a private deployment, as above: `deploy/.env` sets `AXYON_DEPLOYMENT=private`, and the operator fills in `AXYON_OWNER_EMAIL` and `AXYON_ALLOWED_EMAIL_DOMAINS` (its step 5); the owner creates the company at a terminal on the server (its step 12); and the edge refuses `/v1/signup` as well. Unless `NODE_ENV` is `development` or `test`, the API refuses to start, saying why, if its settings, its database role or the schema version are wrong. `deploy/gen-secrets.sh` makes every production secret without any of them reaching a command line.

## API (v1)

All amounts are whole cents (KES 1,160.00 is `116000`). All dates are `YYYY-MM-DD`. Requests that change data must be JSON.

| Method | Path | Who |
| --- | --- | --- |
| POST | `/v1/signup` | Anyone, at an allowed email domain. Creates workspace, subscription (1-month trial), company, owner, roles, chart of accounts. Closed to everyone on a private deployment. |
| GET | `/v1/auth/options` | Anyone. Whether sign-up is `open` or `closed` here, so the pages offer the right thing. |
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
- Where email domains are limited, only an exact match gets in: `radd.co.ke.example.com`, `xradd.co.ke` and unlisted sub-domains are refused at sign-up, invitation, joining and sign-in. An outside address gets the same sign-in answer as an unknown one, and a session opened before the limit stops working.
- On a private deployment nobody can sign up, before or after its company exists. The company is created once from the server, owned by the configured address, and a second one is refused. Its subscription has no trial, is never charged, and the database refuses to let it lapse. Owner-only actions stay with the owner, and two-step sign-in stays mandatory.
- With none of the deployment settings present, sign-up, trials, invitations and sign-in behave in development and the tests exactly as before. The server itself does not start until `AXYON_DEPLOYMENT` says which kind of deployment it is.
- A blank or partial private-deployment setting stops start-up, as does a mistyped setting name, because the real one is then missing. Nothing falls back to open sign-up.
- The database records that a deployment is private in the same transaction that creates its company. On that database sign-up stays closed even when the API is started with its settings missing, the database itself refuses a second company for every role, and nobody can change or remove the record. The API stops at start-up when its settings and that record disagree.
- The set-up command reads nothing from a pipe or a file: a piped password stays unread. At a terminal the password is never shown.
- An invitation and a client link expire by the clock that judges them, so the period cannot run short or long.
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

Read Ian's standing rules first: [docs/STANDING_RULES.md](docs/STANDING_RULES.md) is a copy of them (the master is Ian's own file, and the copy says so). Build only a scope Ian has approved.

Every change reaches `main` the same way: a branch, a pull request, the automated checks, an independent review, then a squash merge. Deploying is a separate step that only Ian approves. See [docs/DELIVERY.md](docs/DELIVERY.md).

## Next

1. Real documents: invoice PDF and email in the company's look (logo, colours, footer).
2. Passkeys (WebAuthn) as a second step and as passwordless sign-in; recovery codes; inviting team members and editing roles.
3. Customers and contacts, quotes, credit notes and overpayments; Paystack and M-Pesa Daraja webhooks recording payments automatically.
4. Team invites and roles in Settings; the company's own sign-in address (axyon.radd.co.ke) with its branded sign-in page.
5. OpenAPI description generated from the routes.
