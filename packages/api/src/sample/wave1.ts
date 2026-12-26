import { startingVat } from '@axyon/ledger';
import type { Sql } from '../db.js';
import { assignCustody, addFuel, addTrip, createEquipment, saveVehicle } from '../services/equipment.js';
import { createOpeningAsset, listCategories, runDepreciation } from '../services/assets.js';
import { createSupplier } from '../services/bills.js';
import { createInvoice } from '../services/invoicing.js';
import { createMoneyAccount, STANDARD_MONEY_ACCOUNTS } from '../services/money-accounts.js';
import type { Actor } from '../services/permissions.js';
import { approveOrder, billFromOrder, createOrder, receiveGoods, sendOrder } from '../services/purchasing.js';
import { createLocation, createStockItem, listLocations, openingStock, saveCount, startCount, submitCount, updateStockSettings } from '../services/stock.js';
import { addDays } from '../services/validate.js';
import { actIn, clientsOf, countFor, datesFrom, openDates, withBooksReopened, type SeedContext } from './kit.js';

// Sample data for wave 1's parts (development only): money accounts, the asset register, and, for a
// company that holds goods, stock and purchase orders. Like the other top-ups, each runs only while
// what it adds is missing, acts as the owner through the same services as the API, and counts its
// dates from the seed's today. None of it needs online payments.

type Fn<T> = (sql: Sql, actor: Actor) => Promise<T>;

export async function addWave1Samples(ctx: SeedContext, opts: { goods?: boolean } = {}): Promise<string[]> {
  const added: string[] = [];
  if (await addMoneyAccounts(ctx)) added.push('a second bank account and a second M-Pesa till');
  if (await addAssets(ctx)) added.push('eight assets, three small items, a vehicle with fuel and trips, and two months of depreciation');
  if (await addStock(ctx, Boolean(opts.goods))) added.push('goods: two more locations, ten items, two purchase orders, sales and a stock count');
  return added;
}

// ------------------------------------------------------------ money accounts

/**
 * Every company has the four standard money accounts (bank, M-Pesa, Paystack, Wise). This adds a
 * second bank account and a second M-Pesa till, each on its own ledger account, as the owner would.
 * Only the last four digits of an account number are ever kept.
 */
async function addMoneyAccounts(ctx: SeedContext): Promise<boolean> {
  const standard = STANDARD_MONEY_ACCOUNTS.map((a) => a.ledgerAccount);
  if ((await countFor(ctx, 'money_accounts', 'ledger_account <> all($2::text[])', [standard])) > 0) return false;
  const own = <T>(fn: Fn<T>) => actIn(ctx)(ctx.owner.id, fn);
  await own((sql, a) => createMoneyAccount(sql, ctx.deps, a, { kind: 'bank', name: 'KCB savings', lastFour: '4410', hintWords: ['KCB', 'SAVINGS'] }));
  await own((sql, a) => createMoneyAccount(sql, ctx.deps, a, { kind: 'mpesa', name: 'M-Pesa till, front desk', lastFour: '7731', hintWords: ['TILL'] }));
  return true;
}

// -------------------------------------------------------------------- assets

interface SampleAsset {
  key: string; kind: string; name: string; cost: number; monthsOld: number; serialNumber?: string; location: string; condition?: string;
  warrantyInDays?: number; insuranceInDays?: number; holder?: number; notes?: string;
}

/**
 * The asset register: eight assets from before Axyon across five categories, five of them in
 * someone's hands; a vehicle with its registration, dates coming up, fuel and trips; three small
 * items; and depreciation run for the two months before this one.
 *
 * The assets come in as at the end of the month three months back, with the depreciation they had
 * by then. In the sample company the books are locked through two months back, so, as the payroll
 * sample does, they are opened back far enough, the entries are posted, and they are locked again to
 * the same day. Both steps are in the audit log.
 */
async function addAssets(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'fixed_assets')) > 0 || (await countFor(ctx, 'equipment_items')) > 0) return false;
  const { deps, owner, today, pg, companyId } = ctx;
  const d = datesFrom(today);
  const own = <T>(fn: Fn<T>) => actIn(ctx)(owner.id, fn);
  const monthsBetween = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

  const { categories } = await own((sql, a) => listCategories(sql, deps, a));
  const category = (kind: string) => categories.find((c) => c.kind === kind && c.standard && !c.archived) ?? categories.find((c) => c.kind === kind && !c.archived);
  const { rows: staff } = await pg.query<{ id: string }>(
    `select id from employees where company_id = $1::uuid and status <> 'left' and start_date <= $2::date order by employee_number limit 6`, [companyId, today]);

  const asAt = d.monthEnd(d.month(-3));
  const through = d.month(-3);
  const assets: SampleAsset[] = [
    { key: 'laptop', kind: 'computers', name: 'Dell Latitude 5440 laptop', cost: 14_500_000, monthsOld: 10, serialNumber: 'DL5440-7HX2K93', location: 'Head office', warrantyInDays: 21, holder: 1 },
    { key: 'macbook', kind: 'computers', name: 'MacBook Pro 14-inch', cost: 32_000_000, monthsOld: 14, serialNumber: 'C02FK1XJMD6T', location: 'Head office', holder: 0 },
    { key: 'firewall', kind: 'computers', name: 'Fortinet firewall and network rack', cost: 21_000_000, monthsOld: 18, serialNumber: 'FGT60F-TK21004455', location: 'Server room', warrantyInDays: 160 },
    { key: 'printer', kind: 'office_equipment', name: 'HP LaserJet Pro multifunction printer', cost: 6_800_000, monthsOld: 8, serialNumber: 'VNB3R19456', location: 'Front office', condition: 'fair' },
    { key: 'table', kind: 'furniture', name: 'Boardroom table and ten chairs', cost: 18_500_000, monthsOld: 22, location: 'Boardroom' },
    { key: 'desk', kind: 'furniture', name: 'Reception desk', cost: 5_400_000, monthsOld: 22, location: 'Reception', holder: 2 },
    { key: 'probox', kind: 'vehicles', name: 'Toyota Probox', cost: 145_000_000, monthsOld: 20, location: 'Head office parking', insuranceInDays: 12, holder: 3, notes: 'Field visits and deliveries' },
    { key: 'generator', kind: 'machinery', name: 'Standby generator, 10 kVA', cost: 42_000_000, monthsOld: 16, serialNumber: 'PRK10-228841', location: 'Generator bay', holder: 4 },
  ];

  // Whatever happens below, the books are locked again to the same day (a rerun skips this top-up).
  // Only for a company the seed made itself, and never in production (withBooksReopened): for any
  // other company whose books are locked that far back, the sample assets are left out altogether.
  const made: Record<string, string> = {};
  const ran = await withBooksReopened(ctx, asAt, 'Bringing in sample assets and their depreciation for months already locked (development seed)', 'sample assets, small items and a vehicle', async () => {
    for (const s of assets) {
      const cat = category(s.kind);
      if (!cat) continue;
      // Bought on the 10th of its month; depreciation to date is a full month from the month of purchase.
      const acquiredOn = `${d.month(-3 - s.monthsOld)}-10`;
      const months = Math.min(monthsBetween(acquiredOn, `${through}-01`) + 1, cat.lifeMonths ?? 96);
      const accumulated = Math.floor((s.cost * months) / (cat.lifeMonths ?? 96) / 100) * 100;
      const asset = await own((sql, a) => createOpeningAsset(sql, deps, a, {
        categoryId: cat.id, name: s.name, cost: s.cost, acquiredOn, accumulated, asAt,
        ...(s.serialNumber ? { serialNumber: s.serialNumber } : {}), location: s.location, condition: s.condition ?? 'good',
        ...(s.warrantyInDays ? { warrantyEnd: d.ahead(s.warrantyInDays) } : {}), ...(s.insuranceInDays ? { insuranceEnd: d.ahead(s.insuranceInDays) } : {}),
        ...(s.notes ? { notes: s.notes } : {}),
      }));
      made[s.key] = asset.asset.id;
    }
    // One journal a month, for the two months that have ended since.
    for (const month of [d.month(-2), d.month(-1)]) await own((sql, a) => runDepreciation(sql, deps, a, { month }));
  });
  if (!ran) return false;

  // Who holds what: handed over a while ago, by the owner.
  for (const s of assets) {
    const holder = s.holder === undefined ? undefined : staff[s.holder];
    if (holder && made[s.key]) await own((sql, a) => assignCustody(sql, deps, a, { assetId: made[s.key], employeeId: holder.id, date: d.back(60 + s.holder! * 9), note: 'Signed for on handover' }));
  }

  // The vehicle: its papers, what is due soon, fuel and trips (one of them billable to a project).
  if (made.probox) {
    const car = made.probox;
    await own((sql, a) => saveVehicle(sql, a, car, {
      registration: 'KDG 412X', logbookNumber: 'K2298841B', makeModel: 'Toyota Probox 1.5 (2019)', inspectionDue: d.ahead(25), serviceDueOn: d.ahead(40), serviceDueKm: 96_000, odometerKm: 91_200, ratePerKm: 6_000,
    }));
    const { rows: project } = await pg.query<{ id: string }>(`select id from projects where company_id = $1::uuid and status = 'active' order by created_at limit 1`, [companyId]);
    const trips: [number, number, number, string, boolean][] = [
      [24, 91_200, 91_262, 'Site survey and return, Industrial Area', false],
      [11, 91_262, 91_410, 'Server delivery and installation, Thika', true],
      [3, 91_410, 91_446, 'Bank and KRA errands, Upper Hill', false],
    ];
    for (const [ago, startKm, endKm, purpose, billable] of trips) {
      const onProject = billable && project[0];
      await own((sql, a) => addTrip(sql, deps, a, car, { date: d.back(ago), startKm, endKm, purpose, driver: 'Kevin Ochieng', ...(onProject ? { projectId: project[0]!.id, billable: true } : {}) }));
    }
    const fuel: [number, number, number, number][] = [[22, 38.5, 720_000, 91_240], [10, 41.2, 771_000, 91_400], [2, 35, 655_000, 91_446]];
    for (const [ago, litres, amount, odometerKm] of fuel) await own((sql, a) => addFuel(sql, deps, a, car, { date: d.back(ago), litres, amount, odometerKm, note: 'Shell, Waiyaki Way' }));
  }

  // Small items: at or under the limit, so tracked without depreciation.
  const small = [
    { name: 'Logitech H340 headset', serialNumber: '2219LZ0B7K', cost: 420_000, holder: 1 },
    { name: 'Wireless keyboard and mouse', cost: 390_000, holder: 2 },
    { name: 'USB-C to HDMI adapter', cost: 180_000, holder: undefined },
  ];
  for (const s of small) {
    const list = await own((sql, a) => createEquipment(sql, deps, a, { name: s.name, ...(s.serialNumber ? { serialNumber: s.serialNumber } : {}), cost: s.cost, acquiredOn: d.back(75), location: 'Head office', condition: 'good' }));
    const item = list.items.find((i) => i.name === s.name);
    const holder = s.holder === undefined ? undefined : staff[s.holder];
    if (item && holder) await own((sql, a) => assignCustody(sql, deps, a, { itemId: item.id, employeeId: holder.id, date: d.back(70) }));
  }
  return true;
}

// --------------------------------------------------------------------- stock

/**
 * Goods, for a company that holds them. A services firm has none, so this adds nothing unless the
 * company already said it holds goods, or the seed was run with AXYON_SEED_GOODS=1, which switches
 * goods on first. Then: two more locations, ten items with KRA's codes, opening stock, a purchase
 * order received and billed and another part received, three sales, and a count handed in.
 */
async function addStock(ctx: SeedContext, switchOn: boolean): Promise<boolean> {
  const { deps, owner, today, pg, companyId } = ctx;
  const { rows: on } = await pg.query<{ enabled: boolean }>(`select enabled from stock_settings where company_id = $1::uuid`, [companyId]);
  if (!on[0]?.enabled && !switchOn) return false;
  if ((await countFor(ctx, 'catalogue_items', `kind <> 'service'`)) > 0) return false;
  const d = datesFrom(today);
  const fix = await openDates(ctx);
  const own = <T>(fn: Fn<T>) => actIn(ctx)(owner.id, fn);
  if (!on[0]?.enabled) await own((sql, a) => updateStockSettings(sql, deps, a, { enabled: true }));

  // Locations: the main store is made when goods are switched on.
  const have = await own((sql, a) => listLocations(sql, a));
  for (const l of [{ name: 'Westlands shop', kind: 'shop' }, { name: 'Delivery van', kind: 'van' }]) {
    if (!have.some((x) => x.name.toLowerCase() === l.name.toLowerCase())) await own((sql, a) => createLocation(sql, deps, a, l));
  }
  const locations = await own((sql, a) => listLocations(sql, a));
  const main = locations.find((l) => l.main)!.id;
  const shop = locations.find((l) => l.name === 'Westlands shop')!.id;

  // Ten items. KRA's classification is given as its code; goods are finished products.
  const I = async (input: Record<string, unknown>) => (await own((sql, a) => createStockItem(sql, deps, a, input))).id as string;
  const kra = (itemClass: string) => ({ kra: { itemClass, itemType: '2' } });
  const paper = await I({ name: 'Copy paper A4, 80gsm', sku: 'PAPER-A4', unit: 'ream', salePrice: 65_000, purchasePrice: 48_000, reorderLevel: 40, reorderQuantity: 100, ...kra('14111507') });
  const toner = await I({ name: 'Toner cartridge 85A', sku: 'TONER-85A', unit: 'piece', salePrice: 950_000, purchasePrice: 680_000, reorderLevel: 4, reorderQuantity: 10, ...kra('44103103') });
  const cable = await I({ name: 'Cat6 network cable, 305 m box', sku: 'CAB-CAT6-305', unit: 'box', salePrice: 1_850_000, purchasePrice: 1_320_000, reorderLevel: 3, reorderQuantity: 6, ...kra('26121609') });
  const router = await I({ name: 'Wireless router, dual band', sku: 'RTR-AC1200', unit: 'piece', salePrice: 790_000, purchasePrice: 560_000, reorderLevel: 2, reorderQuantity: 5, trackSerials: true, ...kra('43222609') });
  const monitor = await I({ name: 'Monitor, 24-inch', sku: 'MON-24', unit: 'piece', salePrice: 2_100_000, purchasePrice: 1_550_000, reorderLevel: 2, reorderQuantity: 4, trackSerials: true, ...kra('43211902') });
  const ups = await I({ name: 'UPS, 650 VA', sku: 'UPS-650', unit: 'piece', salePrice: 980_000, purchasePrice: 710_000, reorderLevel: 3, reorderQuantity: 8, ...kra('39121011') });
  const antivirus = await I({ name: 'Antivirus licence card, 1 year', sku: 'AV-1Y', unit: 'card', salePrice: 320_000, purchasePrice: 210_000, reorderLevel: 10, reorderQuantity: 30, trackBatches: true, trackExpiry: true, ...kra('43233205') });
  const hdmi = await I({ name: 'HDMI cable, 2 m', sku: 'HDMI-2M', unit: 'piece', salePrice: 95_000, purchasePrice: 52_000, reorderLevel: 20, reorderQuantity: 50, ...kra('26121604') });
  const bag = await I({ name: 'Laptop bag, 15-inch', sku: 'BAG-15', unit: 'piece', salePrice: 350_000, purchasePrice: 230_000, reorderLevel: 5, reorderQuantity: 15, ...kra('53121706') });
  await I({ name: 'Printer service kit (ordered in)', sku: 'KIT-PRN', kind: 'non_stocked', unit: 'kit', salePrice: 1_450_000, purchasePrice: 1_050_000, ...kra('44103124') });

  // What was on the shelves when stock-keeping started: the owner alone brings it in.
  await own((sql, a) => openingStock(sql, deps, a, { date: fix(d.back(45)), lines: [
    { itemId: paper, locationId: main, quantity: 60, unitCost: 47_000 }, { itemId: paper, locationId: shop, quantity: 25, unitCost: 47_000 },
    { itemId: toner, locationId: main, quantity: 6, unitCost: 670_000 },
    { itemId: cable, locationId: main, quantity: 4, unitCost: 1_300_000 },
    { itemId: router, locationId: main, quantity: 4, unitCost: 550_000, serials: ['RTR1200-0041', 'RTR1200-0042', 'RTR1200-0043', 'RTR1200-0044'] },
    { itemId: monitor, locationId: main, quantity: 3, unitCost: 1_520_000, serials: ['MON24-A7731', 'MON24-A7732', 'MON24-A7733'] },
    { itemId: ups, locationId: main, quantity: 5, unitCost: 700_000 },
    { itemId: antivirus, locationId: main, quantity: 40, unitCost: 205_000, batch: 'AV-2026-11', expiresOn: d.ahead(300) },
    { itemId: hdmi, locationId: shop, quantity: 30, unitCost: 50_000 }, { itemId: hdmi, locationId: main, quantity: 40, unitCost: 50_000 },
    { itemId: bag, locationId: shop, quantity: 8, unitCost: 225_000 },
  ] }));

  // The supplier, and two purchase orders: one received in full and billed, one sent and part received.
  const { rows: sup } = await pg.query<{ id: string }>(`select id from suppliers where company_id = $1::uuid and name = 'Office Mart Wholesalers'`, [companyId]);
  const supplier = sup[0]?.id ?? (await own((sql, a) => createSupplier(sql, deps, a, { name: 'Office Mart Wholesalers', kraPin: 'P051889900G', defaultAccount: '5050', paymentTermsDays: 30, email: 'orders@officemart.example' }))).id;
  const order = async (daysAgo: number, expectedIn: number | null, lines: { itemId: string; quantity: number; unitPrice: number }[]) => {
    const orderDate = fix(d.back(daysAgo));
    const po = await own((sql, a) => createOrder(sql, deps, a, { supplierId: supplier, orderDate, ...(expectedIn === null ? {} : { expectedOn: d.max(orderDate, d.ahead(expectedIn)) }), lines }));
    // The owner raises and approves here; anyone else needs a second person (the API and the database both say so).
    await own((sql, a) => approveOrder(sql, a, po.id));
    await own((sql, a) => sendOrder(sql, a, po.id));
    return { id: po.id as string, orderDate };
  };
  const first = await order(18, null, [{ itemId: paper, quantity: 100, unitPrice: 48_000 }, { itemId: toner, quantity: 10, unitPrice: 680_000 }, { itemId: hdmi, quantity: 50, unitPrice: 52_000 }]);
  const firstIn = d.max(first.orderDate, fix(d.back(12)));
  await own((sql, a) => receiveGoods(sql, deps, a, first.id, { date: firstIn, lines: [{ line: 1, quantity: 100 }, { line: 2, quantity: 10 }, { line: 3, quantity: 50 }], note: 'Delivery note 44817, all boxes sealed' }));
  await own((sql, a) => billFromOrder(sql, deps, a, first.id, { billDate: firstIn, supplierReference: 'OMW-1182', etimsInvoiceNumber: 'KRAETIMSOMW1182' }));
  const second = await order(5, 4, [{ itemId: cable, quantity: 6, unitPrice: 1_320_000 }, { itemId: ups, quantity: 8, unitPrice: 710_000 }, { itemId: bag, quantity: 15, unitPrice: 230_000 }]);
  await own((sql, a) => receiveGoods(sql, deps, a, second.id, { date: d.max(second.orderDate, fix(d.back(2))), lines: [{ line: 1, quantity: 3 }], note: 'Three boxes came; the rest is to follow' }));

  // Sales over the last month, so the stock page can say how long each item will last.
  const clients = await clientsOf(ctx);
  if (clients.length) {
    const sell = (daysAgo: number, client: number, lines: { description: string; itemId: string; quantity: number; rate: number }[]) =>
      own((sql, a) => createInvoice(sql, deps, a, {
        clientId: clients[client % clients.length]!.id, issueDate: fix(d.back(daysAgo)), termsDays: 14,
        lines: lines.map((l) => ({ ...l, vat: startingVat(a.vatRegistered), account: '4050' })),
      }));
    await sell(30, 0, [{ description: 'Copy paper A4, 80gsm', itemId: paper, quantity: 30, rate: 65_000 }, { description: 'Toner cartridge 85A', itemId: toner, quantity: 3, rate: 950_000 }]);
    await sell(14, 1, [{ description: 'UPS, 650 VA', itemId: ups, quantity: 2, rate: 980_000 }, { description: 'HDMI cable, 2 m', itemId: hdmi, quantity: 12, rate: 95_000 }, { description: 'Antivirus licence card, 1 year', itemId: antivirus, quantity: 15, rate: 320_000 }]);
    await sell(3, 2, [{ description: 'Copy paper A4, 80gsm', itemId: paper, quantity: 45, rate: 65_000 }, { description: 'Cat6 network cable, 305 m box', itemId: cable, quantity: 2, rate: 1_850_000 }]);
  }

  // A count at the shop, handed in and waiting for approval: one bag short, one HDMI cable over.
  const count = await own((sql, a) => startCount(sql, deps, a, { kind: 'count', locationId: shop, date: today }));
  const lines = (count.lines ?? []) as { itemId: string; batch: string | null; serial: string | null; expected: number | null }[];
  const counted = lines.map((l) => ({
    itemId: l.itemId, batch: l.batch, serial: l.serial,
    counted: l.itemId === bag ? (l.expected ?? 0) - 1 : l.itemId === hdmi ? (l.expected ?? 0) + 1 : l.expected ?? 0,
  }));
  await own((sql, a) => saveCount(sql, deps, a, count.id, { lines: counted }));
  await own((sql, a) => submitCount(sql, deps, a, count.id));
  return true;
}
