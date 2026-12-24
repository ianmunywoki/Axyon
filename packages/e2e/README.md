# The click-through

Opens every page of Axyon in a real browser as a person in each of the ten standard roles, then does the Owner's main jobs once each, and writes down what is broken. Run it after every merge.

## Run it

```bash
npm install
AXYON_API_URL=http://127.0.0.1:18080 npm run build    # the web app keeps the API's address from its build
npm run e2e
```

It refuses to start with `NODE_ENV=production`. It never passes `DATABASE_URL` on to the app.

A full run takes about an hour on a two-CPU machine. If memory runs short, Chrome's tabs are killed and the page is tried once more; add `-- --workers 1`. For less:

```bash
npm run e2e -- --only actions              # the Owner's jobs: about 3 minutes
npm run e2e -- --only plain --roles Sales  # one part, one role
npm run e2e -- --only goods --all          # every page again, in a company that holds goods
```

It needs Google Chrome at `/usr/bin/google-chrome`; set `AXYON_E2E_CHROME` for another place. Nothing is downloaded. The API runs on 18080 and the web app on 13000, so `dev:api` and `dev:web` can stay up (`AXYON_E2E_API_PORT` and `AXYON_E2E_WEB_PORT` change them; build again for a new API port). The build's API address must be `127.0.0.1`, `localhost` or `[::1]` on that port; anything else is refused.

`npm test -w @axyon/e2e` tests the harness's own refusals. It needs no build and no browser.

The run ends with an error code if anything is Broken or wrong with Access, or if no page was opened. `--workers` takes 1 to 8. "Looks wrong" alone does not fail it.

## What it does

1. **Set-up** (`setup.mjs`, once for each database). The owner signs up, the sample-data seed fills "RADD ltd", the owner invites one person per role, and each accepts, chooses a password and sets up an authenticator. It uses the app's own addresses throughout; no check is switched off.
2. **Pages** (`pages.mjs`, `click.mjs`). The list comes from `packages/web/app` and the rules from `packages/web/lib/access.ts` and `SYSTEM_ROLES`. A new page with a fixed address joins by itself once it is in `PAGES`. A new page for one record (`/things/[thingId]`) stops the run until it has a line in `RECORDS`.
3. **Looks** (`look.mjs`). At 1440 and 390 wide: sideways scrolling, things past the edge, cut or overlapping text, split amounts, pictures that don't load. Dark mode once per page as the Owner, for text that is hard to read; there a 5xx, crash, console error and the like fail a page as in the main pass.
4. **Actions** (`actions.mjs`). Client, quote, invoice, payment, bill, asset, petty cash, limits, roles, Company look, purchase order, goods received, count, and a new person joining. Totals on screen are checked. It starts from a new company every time.

## Where things are

Everything is under `.axyon-dev/e2e/`, which git ignores (`AXYON_E2E_DIR` moves it). A folder you name for it, or for `AXYON_E2E_OUT`, must be new or empty, and outside the repository or ignored by it. The harness marks its folders with a `.axyon-e2e` file and refuses one that holds other things. If `.axyon-dev/e2e` is left from an older version, without that file, delete it.

- `plain`, `goods`, `actions`: the three databases, each with `people.json`, the generated test sign-ins. They work only there. Don't copy them anywhere.
- `out` (`AXYON_E2E_OUT` moves it): `results.md`, `results.json`, the servers' logs, and `shots/`.

Delete `.axyon-dev/e2e/plain` and `goods` to start from new companies: do that after a merge that changes the seed or adds a migration you want tried from empty. Kept, they also try the migration on data that is already there.

## What it can't see

- Whether a page is beautiful. Look at the pictures in `shots/`.
- Overlaps it can't measure, such as a bubble over a bubble. Its overlap check is simple and can also be wrong: look at the picture before you report one.
- Online payments, eTIMS and any other outside service: off, and the browser can reach only this Axyon.
- Safari, Firefox and a real phone. The phone width is Chrome at 390 by 844.
