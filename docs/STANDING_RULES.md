> **This file is a copy. Do not edit it.**
>
> It is a copy of Ian Munywoki's standing rules for Axyon: the file `Radd WIP/Axyon/CLAUDE.md` on his Mac. The Mac file stays the master. If the two ever differ, the Mac file is right and this copy is out of date.
>
> - **Copied:** Fri 4 Dec 2026 (Manila), by Theo, RADD's Technology Engineer agent (hand-off H-035).
> - **The master when copied:** 2,379 bytes, last changed 27 Nov 2026, SHA-256 `587eda7a5a1fc3a5e1a41cafaf681b22bbb70df738a62b1f235fda573211eb1a`.
> - **To change a rule:** Ian changes the master. The copy is then taken again, whole, in a pull request that says so. Nobody edits a rule here.
> - **Why it is here:** so that a build session that clones this repository reads the rules before it plans or writes anything (`docs/DELIVERY.md`, section 1). It is kept under `docs/` and not as `CLAUDE.md` at the top of the repository for two reasons: that name would collide with the master when `main` is copied to the Mac folder, and whether build sessions should load it as their own instructions is Ian's decision, not an agent's.
> - **To check the copy:** everything below the line of dashes is the master's text, byte for byte. `tail -n +13 docs/STANDING_RULES.md | sha256sum` gives the figure above.

---

# Working on Axyon: standing rules

These rules come from Ian Munywoki (Founder, RADD Limited) and apply to every phase of Axyon and to every other platform RADD builds. Read them before planning or writing code.

## 1. Security is the core
- Security is designed in from the start of every feature, never added at the end.
- Before any phase ships, Fable carries out an independent security review. It does not grade its own work: the reviewer is separate from whoever wrote the code. It covers at least:
  - sign-in, sessions and permissions (role checks in the API and again in the database)
  - tenant isolation: one company can never read or change another company's data (row-level security, separate database roles)
  - data exposure in responses, logs, exports, emails and error messages
  - uploads and anything parsed from users (type checks by content, size limits, no server-side parsing of risky formats)
  - secrets and keys (never in code, logs or the database alongside the data they protect)
  - dependencies and supply chain (Dependabot, pinned tools, gitleaks)
- Every finding is fixed before release, or explicitly accepted by Ian, and recorded in `docs/DECISIONS.md`. Open items go under "Still to do".
- Least privilege everywhere: owner-only actions stay owner-only (brand, payment details, reopening books), and AI agents follow the same permissions as people.

## 2. Experience and UI are a competitive edge
- Every flow should be easy, fast and calm: fewest steps, clear next action, no dead ends, plain language.
- The UI must be beautiful and distinctive, not the standard SaaS dashboard look. Follow the approved direction: Home v2, Apple-style type via the system font stack, warm neutral canvas, colour only for brand and status, large figures with tabular digits.
- For each phase, consult Fable on flow, data presentation, icons and visual design, looking for ideas beyond what competitors (QuickBooks, Xero, Odoo, Zoho) do. Bring Ian the two or three strongest options to choose from.

## 3. How a phase runs
1. Propose the scope, the UI options and the security plan. Ian approves.
2. Build only after Ian says to build.
3. Fable security review, fixes, tests green in CI (tests, type checks, web build, gitleaks).
4. Record decisions in `docs/DECISIONS.md`, then ship.

Consult Fable wherever a task is complex or tough, not only for reviews.
