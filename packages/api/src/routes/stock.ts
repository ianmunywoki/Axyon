import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import type { Actor } from '../services/permissions.js';
import {
  approveBillMatch, approveOrder, billFromOrder, cancelOrder, createOrder, getOrder, listOrders, orderOptions, receiveGoods, receivingList, sendOrder, updateOrder,
} from '../services/purchasing.js';
import {
  cancelCount, createLocation, createStockItem, decideCount, getCount, getStockItem, getStockSettings, listCounts, listLocations, listMovements, listStockItems,
  openingStock, saveCount, startCount, submitCount, transferStock, updateLocation, updateStockItem, updateStockSettings,
} from '../services/stock.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/**
 * Products and stock, and purchase orders (services/stock.ts, services/purchasing.ts; migration 0028).
 * Every route runs in the company's row-level security through `inCompany`, and each service checks
 * its permission first. Until the company says it sells or holds goods, the inventory and purchasing
 * grants count for nothing (loadActor), so every route here but the settings answers 403.
 */
export function registerStockRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const query = (req: FastifyRequest) => req.query as Record<string, unknown>;

  // Whether the company holds goods, and how it values them.
  app.get(`${base}/stock/settings`, async (req) => inCompany(req, (sql, actor) => getStockSettings(sql, actor)));
  app.put(`${base}/stock/settings`, async (req) => inCompany(req, (sql, actor) => updateStockSettings(sql, deps, actor, body(req))));

  // Items, locations and movements.
  app.get(`${base}/stock/items`, async (req) => inCompany(req, (sql, actor) => listStockItems(sql, deps, actor, { all: query(req).all === 'true' })));
  app.post(`${base}/stock/items`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createStockItem(sql, deps, actor, body(req)))));
  app.get(`${base}/stock/items/:itemId`, async (req) => inCompany(req, (sql, actor) => getStockItem(sql, deps, actor, param(req, 'itemId'))));
  app.put(`${base}/stock/items/:itemId`, async (req) => inCompany(req, (sql, actor) => updateStockItem(sql, deps, actor, param(req, 'itemId'), body(req))));
  app.get(`${base}/stock/locations`, async (req) => inCompany(req, (sql, actor) => listLocations(sql, actor)));
  app.post(`${base}/stock/locations`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createLocation(sql, deps, actor, body(req)))));
  app.put(`${base}/stock/locations/:locationId`, async (req) => inCompany(req, (sql, actor) => updateLocation(sql, actor, param(req, 'locationId'), body(req))));
  app.get(`${base}/stock/movements`, async (req) => {
    const q = query(req);
    const opts = { itemId: queryText(q.itemId), locationId: queryText(q.locationId), limit: typeof q.limit === 'string' ? Number(q.limit) : undefined } as { itemId?: string; locationId?: string; limit?: number };
    return inCompany(req, (sql, actor) => listMovements(sql, actor, opts));
  });
  app.post(`${base}/stock/transfers`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => transferStock(sql, deps, actor, body(req)))));
  app.post(`${base}/stock/opening`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => openingStock(sql, deps, actor, body(req)))));

  // Counts and adjustments: entered, submitted, then approved or rejected.
  app.get(`${base}/stock/counts`, async (req) => inCompany(req, (sql, actor) => listCounts(sql, actor)));
  app.post(`${base}/stock/counts`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => startCount(sql, deps, actor, body(req)))));
  app.get(`${base}/stock/counts/:countId`, async (req) => inCompany(req, (sql, actor) => getCount(sql, actor, param(req, 'countId'))));
  app.put(`${base}/stock/counts/:countId`, async (req) => inCompany(req, (sql, actor) => saveCount(sql, deps, actor, param(req, 'countId'), body(req))));
  app.post(`${base}/stock/counts/:countId/submit`, async (req) => inCompany(req, (sql, actor) => submitCount(sql, deps, actor, param(req, 'countId'))));
  app.post(`${base}/stock/counts/:countId/cancel`, async (req) => inCompany(req, (sql, actor) => cancelCount(sql, actor, param(req, 'countId'))));
  app.post(`${base}/stock/counts/:countId/decision`, async (req) => inCompany(req, (sql, actor) => decideCount(sql, deps, actor, param(req, 'countId'), body(req))));

  // Receiving: orders waiting for goods (quantities only), and goods received notes.
  app.get(`${base}/stock/receiving`, async (req) => inCompany(req, (sql, actor) => receivingList(sql, actor)));
  app.post(`${base}/purchase-orders/:orderId/receipts`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => receiveGoods(sql, deps, actor, param(req, 'orderId'), body(req)))));

  // Purchase orders, and the bill matched against one.
  app.get(`${base}/purchase-orders`, async (req) => inCompany(req, (sql, actor) => listOrders(sql, actor)));
  app.get(`${base}/purchase-orders/options`, async (req) => inCompany(req, (sql, actor) => orderOptions(sql, actor)));
  app.post(`${base}/purchase-orders`, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => createOrder(sql, deps, actor, body(req)))));
  app.get(`${base}/purchase-orders/:orderId`, async (req) => inCompany(req, (sql, actor) => getOrder(sql, actor, param(req, 'orderId'))));
  app.put(`${base}/purchase-orders/:orderId`, async (req) => inCompany(req, (sql, actor) => updateOrder(sql, deps, actor, param(req, 'orderId'), body(req))));
  app.post(`${base}/purchase-orders/:orderId/approve`, async (req) => inCompany(req, (sql, actor) => approveOrder(sql, actor, param(req, 'orderId'))));
  app.post(`${base}/purchase-orders/:orderId/send`, async (req) => inCompany(req, (sql, actor) => sendOrder(sql, actor, param(req, 'orderId'))));
  app.post(`${base}/purchase-orders/:orderId/cancel`, async (req) => inCompany(req, (sql, actor) => cancelOrder(sql, actor, param(req, 'orderId'), body(req))));
  app.post(`${base}/purchase-orders/:orderId/bill`, async (req, reply) =>
    reply.status(201).send(await inCompany(req, (sql, actor) => billFromOrder(sql, deps, actor, param(req, 'orderId'), body(req)))));
  app.post(`${base}/bills/:billId/match-approval`, async (req) => inCompany(req, (sql, actor) => approveBillMatch(sql, actor, param(req, 'billId'), body(req))));
}
