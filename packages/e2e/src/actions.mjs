import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { code, newPassword, SHOTS, WEB } from './env.mjs';
import { browserFor, DESKTOP, launch, shotName, watched } from './click.mjs';
import { fit, read, settle } from './look.mjs';

/**
 * The Owner's main actions, once each, typed and clicked as a person would, in the `actions`
 * database. Each step stands alone where it can: one that fails is reported and the next still runs.
 */
export async function ownerActions({ set, data, sessions, report }) {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await launch();
  const ctx = await browserFor(browser, sessions.Owner);
  const { page, take } = await watched(ctx);
  page.setDefaultTimeout(8_000);
  const run = String(Date.now()).slice(-6);
  const base = `/c/${data.companyId}`;
  const made = {};
  let n = 0;

  const go = async (path) => {
    await page.goto(WEB + base + path, { waitUntil: 'domcontentloaded' });
    await settle(page);
  };
  const button = (name, where = page) => where.getByRole('button', { name, exact: typeof name === 'string' });
  const at = (pattern) => page.waitForURL((u) => pattern.test(u.pathname), { timeout: 10_000 }).then(() => settle(page));
  const idIn = () => new URL(page.url()).pathname.split('/').pop();
  const see = async (...words) => {
    const { text } = await read(page);
    for (const w of words) if (!(w instanceof RegExp ? w.test(text) : text.includes(w))) throw new Error(`The page does not show “${w}”. It reads: “${text.slice(0, 300)}”`);
  };
  const snap = async (name) => {
    await page.screenshot({ path: join(SHOTS, shotName(set, name)) });
    return shotName(set, name);
  };
  const need = (key) => {
    if (!made[key]) throw new Error(`Not tried: it needs the ${key} an earlier step should have made`);
    return made[key];
  };
  /** Choose the first real option, or the one holding `text`. */
  const pick = async (select, text) => {
    await select.waitFor();
    const handle = await page.waitForFunction(([el, t]) => [...el.options].find((o) => o.value && !o.disabled && (!t || o.textContent.includes(t)))?.value, [await select.elementHandle(), text]);
    await select.selectOption(await handle.jsonValue());
  };

  async function act(name, fn) {
    n += 1;
    const where = { set, role: 'Owner', path: `Action: ${name}`, module: 'Actions' };
    const shot = shotName(set, String(n).padStart(2, '0'), name);
    report.checked(where, true);
    await page.setViewportSize(DESKTOP);
    take();
    let failed = null;
    try {
      await fn();
      await settle(page);
    } catch (err) {
      failed = String(err.message).split('\n')[0];
    }
    await page.screenshot({ path: join(SHOTS, shot), fullPage: true }).catch(() => {});
    const seen = await read(page).catch(() => ({ alerts: [], odd: [], crashed: true, text: '' }));
    const log = take();
    if (failed) report.add('Broken', { ...where, what: `${failed}${seen.alerts.length ? ` The page says: “${seen.alerts[0].slice(0, 200)}”` : ''}`, shot });
    if (seen.crashed) report.add('Broken', { ...where, what: 'The page crashed', shot });
    for (const a of log.api) if (a.status >= 500 || (a.status >= 400 && !failed)) report.add('Broken', { ...where, what: `${a.method} ${a.path} answered ${a.status}`, shot });
    for (const e of new Set(log.errors)) report.add('Broken', { ...where, what: `Console error: ${e}`, shot });
    if (seen.odd.length) report.add('Looks wrong', { ...where, what: `The page shows “${seen.odd.join('”, “')}”`, shot });
    const f = await fit(page).catch(() => null);
    if (f?.scrolls) report.add('Looks wrong', { ...where, what: `The page scrolls sideways by ${f.scrolls}px`, shot });
    console.log(`  ${failed ? 'FAILED' : 'done'}: ${name}`);
  }

  await act('Add a client', async () => {
    await go('/clients/new');
    await page.getByLabel('Client name').fill(`Mwamba Stores ${run}`);
    await page.getByLabel('KRA PIN').fill('P051777888Z');
    await page.getByLabel('Billing email').fill('accounts@mwamba.example');
    await button('Add client').click();
    await at(/\/clients\/[0-9a-f-]{36}$/);
    made.client = idIn();
    await see(`Mwamba Stores ${run}`, 'P051777888Z');
  });

  const fillDocument = async (path) => {
    await go(path);
    const who = page.getByLabel('Bill to');
    await who.fill(`Mwamba Stores ${run}`);
    await page.getByRole('option', { name: new RegExp(`Mwamba Stores ${run}`) }).first().click();
    await page.locator('[id^="desc-"]').first().fill('Network survey and report');
    await page.keyboard.press('Escape');
    await page.getByLabel('Line 1 quantity').fill('3');
    await page.getByLabel('Line 1 price before VAT').fill('12,500');
    // 3 x 12,500 = 37,500, and 16% VAT is 6,000.
    await see(/43,500\.00/);
  };
  await act('Make a quote', async () => {
    need('client');
    await fillDocument('/quotes/new');
    await page.locator('form.editor-form button.btn-primary').click();
    await at(/\/quotes\/[0-9a-f-]{36}$/);
    await see('37,500.00', '6,000.00', '43,500.00');
  });
  await act('Issue an invoice', async () => {
    need('client');
    await fillDocument('/invoices/new');
    await page.locator('form.editor-form button.btn-primary').click();
    await at(/\/invoices\/[0-9a-f-]{36}$/);
    made.invoice = idIn();
    await see('37,500.00', '6,000.00', '43,500.00');
  });
  await act('Record a payment by hand', async () => {
    await go(`/invoices/${need('invoice')}`);
    await button(/^Record payment/).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Amount received').fill('20,000');
    // Typing an amount is not a mistake: no refusal before anything was sent.
    const early = await sheet.getByRole('alert').allInnerTexts();
    if (early.length) report.add('Broken', { set, role: 'Owner', path: 'Action: Record a payment by hand', module: 'Actions', what: `Changing the amount shows “${early[0]}” before anything is sent, and no field is marked`, shot: await snap('payment sheet, amount typed') });
    await sheet.getByRole('radio', { name: 'Bank' }).check();
    await sheet.locator('input[id$="-ref"]').fill(`FT${run}CLICK`);
    await sheet.locator('form button.btn-primary').click();
    await button('Done', sheet).click();
    await settle(page);
    await see('23,500.00');
  });

  await act('Record a bill', async () => {
    await go('/spend/bills/new');
    await pick(page.locator('form.bill-layout select').first());
    await page.getByLabel(/^Their invoice number/).fill(`CLK-${run}`);
    await page.getByLabel('eTIMS invoice number').fill(`KRACU${run}/1`);
    await page.getByLabel('Line 1 description').fill('Lenovo ThinkCentre desktop');
    await pick(page.getByLabel('Line 1 account'), '1500');
    await page.getByLabel('Line 1 amount before VAT').fill('120,000');
    await see('139,200.00');
    await button('Record bill').click();
    await at(/\/spend\/bills\/[0-9a-f-]{36}$/);
    made.bill = idIn();
    await see('139,200.00', '19,200.00');
  });
  await act('Make an asset from the bill line', async () => {
    await go(`/spend/bills/${need('bill')}`);
    await page.getByRole('link', { name: 'Make this an asset' }).first().click();
    await at(/\/assets\/new$/);
    await pick(page.locator('form.asset-section select').first(), 'Computers');
    await button(/^Add to the register/).click();
    await at(/\/assets(\/[0-9a-f-]{36})?$/);
    made.asset = idIn();
    await see('Lenovo ThinkCentre desktop', '120,000');
  });
  await act('Pay the bill', async () => {
    await go(`/spend/bills/${need('bill')}`);
    await button(/^Record payment/).click();
    const d = page.getByRole('dialog');
    await d.getByLabel('Bank reference').fill(`PAY${run}`);
    await button(/^Record KES/, d).click();
    await d.waitFor({ state: 'hidden' });
    await settle(page);
    await see(/Paid/);
  });
  await act('Write a petty cash voucher', async () => {
    await go('/spend/petty-cash');
    await button(/New voucher/).click();
    const d = page.getByRole('dialog');
    await d.getByLabel('Amount paid').fill('650');
    await d.getByLabel('Paid to').fill('Mama Mboga');
    await d.getByLabel('For', { exact: true }).fill(`Tea and milk ${run}`);
    await pick(d.locator('select').first());
    await d.locator('button.btn-primary').click();
    await d.waitFor({ state: 'hidden' });
    await settle(page);
    await see(`Tea and milk ${run}`);
  });
  await act('Open the depreciation run', async () => {
    await go('/assets/depreciation');
    await see(/Depreciation/);
  });
  await act('Run a month of depreciation', async () => {
    await go('/assets/depreciation');
    const b = button(/^Run /);
    if (!(await b.count()) || (await b.first().isDisabled())) {
      report.note({ set, role: 'Owner', path: 'Action: Run a month of depreciation', module: 'Actions' }, 'There was no month to run on this date.');
      return;
    }
    await b.first().click();
    await settle(page);
    if ((await read(page)).alerts.length) throw new Error('The run was refused.');
  });
  await act('Propose an approval limit', async () => {
    await go('/settings/limits');
    const f = page.locator('form.card').last();
    await f.locator('input[inputmode="decimal"]').fill('750,000');
    await f.locator('input[minlength="3"]').fill('Click-through test');
    await button('Propose', f).click();
    await settle(page);
    await see('750,000');
  });
  await act('Edit a role', async () => {
    await go('/settings/roles');
    await button('Edit').first().click();
    const d = page.getByRole('dialog');
    await d.waitFor();
    await snap('role editor');
    await button('Cancel', d).click();
    await d.waitFor({ state: 'hidden' });
  });
  await act('Add a role', async () => {
    await go('/settings/roles');
    await button(/Add a role/).click();
    const d = page.getByRole('dialog');
    await d.getByLabel('Name').fill(`Office manager ${run}`);
    await button('Add role', d).click();
    await settle(page);
    await see(`Office manager ${run}`);
  });
  await act('Change the company look and save it from the Save bar', async () => {
    await go('/settings/look');
    const bar = page.getByRole('group', { name: 'Save the look' });
    if (!(await button('Saved', bar).isDisabled())) throw new Error('Save is on before anything changed');
    await page.getByLabel(/footer|foot of/i).or(page.locator('input[maxlength="200"]')).first().fill(`RADD ltd · Nairobi · ${run}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(400);
    const box = await bar.boundingBox();
    await snap('save bar, unsaved');
    if (!box || box.y + box.height > DESKTOP.height + 1 || box.y < 0) throw new Error('The Save bar is not on the screen while there are unsaved changes');
    await button('Save look', bar).click();
    await button('Saved', bar).waitFor();
    await page.reload();
    await settle(page);
    if (!(await page.locator('input[maxlength="200"]').first().inputValue()).includes(run)) throw new Error('The change was gone after opening the page again');
  });
  await act('Open the eTIMS settings', async () => {
    await go('/settings/etims');
    await see(/eTIMS/, 'Device serial number');
  });

  // ------------------------------------------------------------------ goods
  await act('Add an item of stock', async () => {
    await go('/stock/items/new');
    await page.getByLabel('Name', { exact: true }).fill(`Patch cable ${run}`);
    await page.getByLabel(/^Code/).fill(`PC-${run}`);
    await page.getByLabel(/^Selling price/).fill('900');
    await page.getByLabel(/^Usual buying price/).fill('500');
    await button('Add item').click();
    await at(/\/stock(\/items\/[0-9a-f-]{36})?$/);
    made.item = true;
    await see(`Patch cable ${run}`);
  });
  await act('Raise a purchase order', async () => {
    need('item');
    await go('/spend/orders/new');
    await pick(page.locator('form select').first());
    await pick(page.getByLabel('Line 1 item'), `Patch cable ${run}`);
    await page.getByLabel('Line 1 quantity').fill('40');
    await page.getByLabel('Line 1 price').fill('500');
    await button('Raise the order').click();
    await at(/\/spend\/orders\/[0-9a-f-]{36}$/);
    made.order = idIn();
    await see('20,000.00');
    made.number = (await page.locator('h1').first().innerText()).match(/PO-\d{4}-\d+/)?.[0];
  });
  await act('Approve the order and mark it sent', async () => {
    await go(`/spend/orders/${need('order')}`);
    if (await button('Approve').count()) await button('Approve').click();
    await button('Mark as sent to the supplier').click();
    await page.getByRole('link', { name: 'Receive goods' }).waitFor();
  });
  await act('Receive the goods', async () => {
    need('order');
    await go('/stock/receive');
    const card = page.locator('section, article, .card').filter({ hasText: need('number') }).filter({ has: button('Receive goods') }).last();
    await card.getByRole('button', { name: 'Receive goods' }).click();
    await button(/^All 40/).click();
    await button('Record what arrived').click();
    await settle(page);
    await go('/stock');
    await see(new RegExp(`Patch cable ${run}`));
    const row = await page.locator('tr', { hasText: `Patch cable ${run}` }).innerText();
    if (!/\b40\b/.test(row)) throw new Error(`Forty came in, and the list shows “${row.replace(/\s+/g, ' ')}”`);
  });
  await act('Bill the order', async () => {
    await go(`/spend/orders/${need('order')}`);
    await button('Record the supplier’s bill').click();
    await page.getByLabel('Their invoice number').fill(`GRN-${run}`);
    await page.getByLabel(/^eTIMS invoice number/).fill(`KRACU${run}/2`);
    await button('Record the bill').click();
    await at(/\/spend\/bills\/[0-9a-f-]{36}$/);
    await see('23,200.00');
  });
  await act('Count stock and hand it in', async () => {
    await go('/stock/counts');
    await button(/Start a count/).click();
    await pick(page.locator('form select').first(), 'Main store');
    await button('Start').click();
    await at(/\/stock\/counts\/[0-9a-f-]{36}$/);
    const fields = page.getByLabel(/ counted$/);
    await fields.first().waitFor();
    const total = await fields.count();
    if (!total) throw new Error('The count has nothing to count');
    // What Axyon holds, line by line, but one fewer of the first line that has more than one.
    let short = false;
    for (let i = 0; i < total; i++) {
      const held = Number((await fields.nth(i).locator('xpath=ancestor::tr[1]/td[2]').innerText()).replace(/,/g, ''));
      const count = !short && held > 1 ? held - 1 : held;
      if (count !== held) short = true;
      await fields.nth(i).fill(String(count));
    }
    await button('Hand in for approval').click();
    await button('Approve').waitFor();
  });
  // ------------------------------------------------------------- a new person
  await act('Invite someone, who joins and signs in with an authenticator', async () => {
    const api = `/v1/companies/${data.companyId}`;
    const { roles } = await sessions.Owner.ok('GET', `${api}/team`);
    const email = `joiner.${run}@clicks.example`;
    const { token } = await sessions.Owner.ok('POST', `${api}/team/invitations`, { email, roleId: roles.find((r) => r.name === 'Viewer').id });
    const theirs = await browserFor(browser, null);
    try {
      const p = (await watched(theirs)).page;
      p.setDefaultTimeout(8_000);
      const password = newPassword();
      await p.goto(`${WEB}/join/${token}`);
      await p.getByLabel('Your name').fill('Jo Joiner');
      await p.getByLabel(/^Choose a password/).fill(password);
      await p.getByLabel('Type it again').fill(password);
      await p.getByRole('button', { name: 'Create account and join' }).click();
      await p.getByRole('link', { name: 'Sign in' }).click();
      await p.getByLabel('Work email').fill(email);
      await p.getByLabel('Password').fill(password);
      await p.getByRole('button', { name: 'Continue' }).click();
      await p.waitForURL(/\/sign-in\/setup$/);
      const key = await p.locator('.secret').innerText();
      await p.locator('input[inputmode="numeric"], input[autocomplete="one-time-code"]').first().fill(code(key));
      // The code may send itself once six digits are in.
      const on = p.getByRole('button', { name: 'Turn on and continue' });
      if (await on.isVisible().catch(() => false)) await on.click({ timeout: 3_000 }).catch(() => {});
      await p.getByRole('heading', { name: /recovery codes/i }).waitFor();
      await p.getByRole('checkbox').check({ timeout: 2_000 }).catch(() => {});
      await p.locator('button.btn-primary').last().click();
      await p.waitForURL(/\/c\/[0-9a-f-]{36}$/);
      await settle(p);
      if (!/Good (morning|afternoon|evening), Jo/.test((await read(p)).text)) throw new Error('They did not arrive on Home');
    } finally {
      await theirs.close();
    }
  });
  await browser.close();
}
