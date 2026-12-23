# Click-through of Axyon, 23 December 2026

**1,525 page openings: 129 addresses and actions, 10 roles, 3 test companies. 5 things broken, 4 access findings, and 57 addresses with something that looks wrong.** No page answered with a server error, none crashed, and no page threw a console error.

- **Tested:** `main` at `4ec3cd6` (wave 1 merged), the built web app, headless Chrome 159, in development databases of its own. Online payments off. No outside service was called.
- **How:** `npm run e2e` (`packages/e2e/README.md`). 679 openings were of pages the person may open, 846 of pages they may not.
- **One gap, closed:** the shared machine ran out of memory near the end and killed two browser tabs, so 40 or so openings by the Viewer and the Employee in the goods company failed. Both roles were run again in full, and those are the results counted here. The test now opens a new tab and tries again.
- **The counts are of roles × findings grouped by hand.** The full machine list is in `results.md` beside the pictures.

Picture names are files in `/tmp/clicks-report/shots/` on the build machine. They are not in the repository.

## Broken

1. **Print pages on a phone** · Owner, Accountant, Billing and Viewer · invoice, quote, credit note and receipt. At 390 wide the left third of the document, "Back" and part of "Print or save PDF" sit off the left edge, where no scrolling reaches. (`plain_Owner_-invoices-invoiceId-print_phone.png`)
2. **Recording a payment** · Owner. Changing the amount at once shows "Nothing was recorded. Check the fields marked below." in red, before anything is sent, and no field is marked. The payment can still be recorded. Cause: `PaymentSheet.tsx` shows the notice when `fields` has any key, and typing sets `amount: undefined`, which is a key. (`actions_payment-sheet-amount-typed.png`)
3. **Money in, opened by address** · Purchases, Storekeeper, HR, Project manager, Sales, Employee. The refusal shows above grey loading rows that never go away. (`plain_Sales_-money-in.png`)
4. **Profit and loss, and Balance sheet: the total rows are cut in half** · everyone who sees reports, at both widths. "Gross profit", "Operating profit", "Profit" and "Liabilities and equity" are drawn as small grey boxes with the figures cut off and out of line with the columns. On a phone the last total falls out of its card and over the note below. Cause: the class `key` on those rows also belongs to the keyboard-shortcut key (`globals.css` 554, `surfaces.css` 74). These are the figures the reports exist for. (`plain_Owner_-reports-profit-and-loss.png`, `plain_Owner_-reports-balance-sheet.png`)
5. **Development only: `npm run dev:seed` stops with a stack trace** when `AXYON_SEED_COMPANY` names a company that has no clients (`sample/modules.ts`, `addPipeline`), after it has already added people and payroll. The test adds clients first.

## Access

1. **Home sends asset figures to people who may not see assets** · Billing, Purchases, Storekeeper, HR, Project manager, Sales, Employee. `GET /home` returns the latest events with everything recorded about them: an asset's name, tag, cost and depreciation to date, and the month's total depreciation. The page draws only the event's code, but the figures are in the answer the browser receives. Cause: `services/home.ts` hides only `invoice.` and `payment.` events. A disposal would carry its sale price and gain the same way (read in the code, not tried). **Fix this first.**
2. **Eight "new" forms open in full for people who can't save them** · by address only; no menu leads there. New client, invoice, quote, project, employee, supplier, journal and stock item. Nothing says so until the form is sent. Whether the save is refused was not tried here; `access-matrix.test.ts` checks that it is. New bill and New purchase order already say it plainly: copy those. (`plain_Accountant_-people-new.png`)
3. **Refused list and report pages draw their empty shell** · by address only. Clients, Invoices, Quotes, Bills, Leads, Purchase orders, Stock movements and seven reports show filters, a "0 orders · KES 0.00" footer and the like around the refusal. The API refused the data every time. With goods off, even the Owner is told "Your role does not allow you to view purchasing. Ask your company admin." The true reason is that the company does not hold goods. (`plain_Owner_-spend-orders.png`)
4. **Viewer: Journals links to New journal**, which the Viewer may not use. (`plain_Viewer_-reports-journals.png`)

The menu and the tabs matched `lib/access.ts` for every role on every page. Nobody could open someone else's task without `projects:view`, or someone else's payslip.

## Looks wrong

Worst first.

1. **Phone: the whole page slides sideways on 41 addresses**, by 9 to 230 pixels. The tab strips of Sales, People, Assets and Stock are wider than the phone and do not scroll inside themselves. Assets is the worst. Leads, Pipeline, Stages, Bill and Settings › People have causes of their own. (`plain_Owner_-assets_phone.png`)
2. **Home, "Recent" shows program codes** to everyone: "INV asset.depreciated", "INV asset.added". (`plain_Employee_-Home-.png`)
3. **"KES" on one line and its figure on the next**: 8 addresses on a desktop, among them the pay run, petty cash, the asset tables and the pipeline cards, and 34 on a phone. (`plain_Owner_-people-payroll-runId-.png`)
4. **Settings › People on a phone**: names and emails run under the role menus, and the invitations are wider than the screen. (`plain_Owner_-settings-people_phone.png`)
5. **Home charts on a phone**: the week labels and the tax calendar's labels are printed over each other. On a desktop, bubbles in "Money coming in" cover each other's figures. (`plain_Owner_-Home-_phone.png`)
6. **Phone: the company's logo is squeezed to a sliver** on every page, because the menu beside it leaves no room. (`plain_Owner_-clients-clientId-_phone.png`)
7. **Balance sheet lists "VAT payable" among the assets.** It is input VAT, money to come back. The ledger's chart gives account 1160 that line name (`kenya-services.ts` 30). For the accountant to confirm.
8. **The client's copy of a document is black where the company's own is blue**, until the company first saves its look: the link gets no colours. (`plain_public_light_-d-token-invoice-.png` against `plain_Owner_-invoices-invoiceId-.png`)
9. **Roles**: the key to the grid is stacked in three lines in mid-air, and one added role pushes the grid 75 pixels off the page. (`actions_13_Add-a-role.png`)
10. **Lead page**: the email runs into the phone number. The same happens on a client's page on a phone. (`plain_Owner_-pipeline-leads-leadId-.png`)
11. **Home on a desktop**: with a long "Needs attention" list, the right half of the page is empty for a screen or more. (`plain_dark_-Home-.png`)
12. **Home, "Cash ahead"** says "Payroll joins once Axyon runs it". Axyon runs payroll now, and the estimate still leaves it out.
13. **An unknown address** shows a bare "404 | This page could not be found." with no name and no way back. (`plain_public_light_a-page-that-does-not-exist.png`)
14. **An empty tab strip** is left as a tiny grey dot above the title where a person has none of its tabs. (`plain_Owner_-stock-items-new.png`)
15. **Company look preview**: the white words in "New invoice" and "Sign in to RADD" have a white glow. (`actions_save-bar-unsaved.png`)
16. **Timesheet**: the Day box touches and overlaps the Hours box. (`plain_Owner_-timesheet.png`)
17. **Asset tax view**: "Total" is small and grey beside heavy figures, and the line above it stops half-way. (`plain_Owner_-assets-tax.png`)
18. **Smaller things**: "24 Oct 2026 to not set" on a project; "3 piece on hand" and "25 card on hand" in stock; a paid invoice's client page still says "How to pay"; the week buttons in Bills and the day labels in the eTIMS list are slightly too narrow on a phone; the hints "Choose a client" and "Description" on the document preview are faint (2.4 to 1).

## The Owner's jobs

All 22 finished, and the totals on screen were right wherever the test checked them. Only the payment step showed a fault (Broken 2).

Add a client · quote · invoice (3 × 12,500 + 16% = 43,500) · payment by hand · bill · asset from the bill line · pay the bill · petty cash voucher · open the depreciation run · propose a limit · edit a role · add a role · Company look with its Save bar · open eTIMS settings · stock item · purchase order · approve and send · receive goods · bill the order · count and hand in · invite someone, who joined and signed in with an authenticator.

"Run a month of depreciation" had nothing to run: the sample data is up to date until December ends.

## Checked and fine

No finding of their own, by module (the menu's squeezed logo on a phone, above, is on all of them):

- **Public:** sign-in, both second steps, sign-up, the client's invoice, quote and credit note, dead links, the invitation, the payment return pages.
- **Sales:** credit note, receipt, quote, services list. **Claims:** the page. **Pipeline:** a deal.
- **Projects:** a project, my tasks, a task. **Assets:** the label. **Reports:** the reports front page.
- **Settings:** eTIMS, keyboard, letterhead, online payments, sign-in and security.
- **Dark mode:** every company page once as the Owner. Nothing hard to read beyond the preview hints above.

## Not checked

- **Beauty, on every page.** About 45 pictures were looked at by eye, across all modules. The rest were only measured. The measuring missed the cut total rows on a desktop, so treat "fine" above as "nothing found".
- **Running depreciation**, for the reason above, and disposing of an asset.
- **Jobs as the other nine roles.** They opened pages; only the Owner did things. So approval by a second person was not clicked through.
- **The whole site with goods on.** The goods company was opened for the 45 addresses that goods can change. `npm run e2e -- --only goods --all` opens the rest.
- **Payslip of one's own** for the eight roles whose sign-in has no employee record.
- Online payments, eTIMS sending, email and WhatsApp sharing, uploads and imports, a company's own roles and a second Owner, Safari, Firefox and a real phone.
