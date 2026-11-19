# Axyon

**One platform. Complete operational control.**

Axyon is RADD's business operating system: customers, sales, projects, services, finance, people and intelligence in one connected, multi-tenant platform. RADD is tenant #1 at `axyon.radd.co.ke`; the commercial SaaS launches on `axyon.co.ke`.

This repository is the start of the build. It contains the two foundations everything else stands on:

| Package | What it is | Status |
| --- | --- | --- |
| `packages/ledger` | The double-entry ledger engine: posting rules, Kenyan tax handling (VAT, withholding tax, withholding VAT, eTIMS checks, Paystack, M-Pesa), versioned tax rule packs, the Kenyan services chart of accounts, trial balance, accrual and cash profit and loss, profitability by division/client/project | 18 tests passing |
| `packages/db` | The PostgreSQL foundation: workspaces, companies and subscriptions (one subscription runs one company), people, roles and permissions, the append-only ledger, audit log and activity outbox, with row-level security isolating every company | 15 tests passing |

## Run it

Requires Node.js 22 or later.

```bash
npm install
npm test          # runs all tests (the database tests use an in-memory PostgreSQL, no setup needed)
npm run typecheck
```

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

**Database**
- An unbalanced entry is rejected when the transaction commits, and nothing is kept.
- Ledger and audit rows can't be changed or deleted, even by a database administrator.
- One company can't read or write another's data; with no company set, the app sees nothing.
- Users, workspaces and subscriptions are visible only through the current company.
- A subscription can run only one company; a second company in a workspace needs its own subscription.

## Important

Tax rules in `packages/ledger/src/rules/kenya.ts` and the chart of accounts are marked **draft-unreviewed**. They follow the Axyon Accounting Review (19 Nov 2026) but must be confirmed and signed by an ICPAK-registered accountant before any company other than RADD relies on them. See `docs/DECISIONS.md`.

## Next

1. API service (typed REST, OpenAPI) with sign-in, MFA and the permission checks.
2. The web app shell in Next.js using the Axyon Design System.
3. Customers and contacts, then quotes and invoices posting through this ledger.
