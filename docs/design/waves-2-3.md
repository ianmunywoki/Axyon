# Axyon waves 2 and 3: the build design

Design by Fable for Theo (AG-07) and Ian · written Thu 17 Dec 2026, rewritten into this repository Tue 22 Dec 2026 after the build machine was replaced · for the Opus builders · no production code in this paper.
Read from `main` at `6aec9fc`, read only. Nothing was run: no tests, no servers.

**Standing.** Ian approved building everything still waiting (Approvals AP-015, 17 Dec 2026) and full use of Fable (AP-016). Every "Decision for Ian" below carries a recommendation. Builders take the recommendation, record it in `docs/DECISIONS.md` and list it under "For Ian" in their report, as the wave 1 common rules say.

## Status of this document

Kept current at every save. Last saved: Tue 22 Dec 2026. If Fable's allowance runs out, Opus 5.5 continues from Appendix B.

| Section | State |
| --- | --- |
| 0 to 2 · Reading guide, what exists, wave 1 changes, rules, migration numbers, W2-00, W2-01 | Not started (the migration numbers are in Appendix A) |
| 3 · Gate 2 money with USD | Not started |
| 4 · Service desk | Skeleton only (Appendix A) |
| 5 · Documents and e-signature | Skeleton only (Appendix A) |
| 6 · Client portal | Skeleton only (Appendix A) |
| 7 · Wave 3 shared ground and Automation | Skeleton only (Appendix A) |
| 8 · Report builder and budgets | Skeleton only (Appendix A) |
| 9 · AI agents | Skeleton only (Appendix A) |
| 10 · Plans and billing for tenants | Skeleton only (Appendix A) |
| 11 · Importers | Skeleton only (Appendix A) |
| 12 to 15 · Plans, review, decisions, risks | Not started (Appendix B.6 says how) |
| 16 and 17 · Not verified, sources | Not started |
| Appendix A · Every part at a glance | Done |
| Appendix B · How to continue this design (for Opus 5.5) | Not started |
| Appendix C · Builder briefs | Not started |

---

<!-- S0 -->

<!-- S3 -->

<!-- S4 -->

<!-- S5 -->

<!-- S6 -->

<!-- S7 -->

<!-- S8 -->

<!-- S9 -->

<!-- S10 -->

<!-- S11 -->

<!-- S12 -->

<!-- S16 -->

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

<!-- APPB -->

<!-- APPC -->
