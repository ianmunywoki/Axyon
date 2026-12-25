import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { decideAddition, listAdditions, requestAddition, withdrawAddition } from '../services/asset-additions.js';
import {
  billLineForAsset, createAssetFromBill, createCategory, createOpeningAsset, decideDisposal, depreciationOverview, getAsset, listAssets, listCategories,
  requestDisposal, runDepreciation, taxView, undoDepreciationRun, updateAsset, updateCategory, withdrawDisposal,
} from '../services/assets.js';
import {
  addFuel, addTrip, assignCustody, createEquipment, custodyPeople, employeeCustody, listEquipment, listVehicles, myEquipment, returnCustody, saveVehicle, updateEquipment,
} from '../services/equipment.js';
import type { Actor } from '../services/permissions.js';
import { queryText } from '../services/validate.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;
type Body = Record<string, unknown>;

/**
 * Assets: the register, depreciation, disposals and the tax view; small items; who holds what; and
 * vehicles. Every route runs in the company's row-level security through `inCompany`, and each
 * service checks the permission before it looks anything up.
 */
export function registerAssetRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId';
  const body = (req: FastifyRequest): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name] ?? '';
  const created = <T>(reply: FastifyReply, v: T) => reply.status(201).send(v);

  // ------------------------------------------------------------ the register
  app.get(`${base}/assets`, async (req) => inCompany(req, (sql, actor) => listAssets(sql, deps, actor)));
  app.get(`${base}/assets/categories`, async (req) => inCompany(req, (sql, actor) => listCategories(sql, deps, actor)));
  app.post(`${base}/assets/categories`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createCategory(sql, deps, actor, body(req)))));
  app.put(`${base}/assets/categories/:categoryId`, async (req) => inCompany(req, (sql, actor) => updateCategory(sql, deps, actor, param(req, 'categoryId'), body(req))));
  app.get(`${base}/assets/bill-lines/:billId/:line`, async (req) =>
    inCompany(req, (sql, actor) => billLineForAsset(sql, actor, param(req, 'billId'), Number(param(req, 'line')))));
  app.post(`${base}/assets`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createAssetFromBill(sql, deps, actor, body(req)))));
  app.post(`${base}/assets/opening`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createOpeningAsset(sql, deps, actor, body(req)))));

  // With no bill: the owners brought it in, or it was paid for straight from a money account.
  app.get(`${base}/assets/additions`, async (req) => inCompany(req, (sql, actor) => listAdditions(sql, actor)));
  app.post(`${base}/assets/additions`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => requestAddition(sql, deps, actor, body(req)))));
  app.post(`${base}/assets/additions/:additionId/decision`, async (req) => inCompany(req, (sql, actor) => decideAddition(sql, deps, actor, param(req, 'additionId'), body(req))));
  app.post(`${base}/assets/additions/:additionId/withdraw`, async (req) => inCompany(req, (sql, actor) => withdrawAddition(sql, actor, param(req, 'additionId'))));

  // ------------------------------------------------------------ depreciation
  app.get(`${base}/assets/depreciation`, async (req) => inCompany(req, (sql, actor) => depreciationOverview(sql, deps, actor)));
  app.post(`${base}/assets/depreciation/runs`, async (req, reply) => {
    const out = await inCompany(req, (sql, actor) => runDepreciation(sql, deps, actor, body(req)));
    // A month already run changes nothing: 200, not 201.
    return reply.status(out.alreadyRun ? 200 : 201).send(out);
  });
  app.post(`${base}/assets/depreciation/runs/:runId/undo`, async (req) => inCompany(req, (sql, actor) => undoDepreciationRun(sql, deps, actor, param(req, 'runId'), body(req))));
  app.get(`${base}/assets/tax`, async (req) => inCompany(req, (sql, actor) => taxView(sql, deps, actor, queryText((req.query as Body).year))));

  // ---------------------------------------------------------------- vehicles
  app.get(`${base}/assets/vehicles`, async (req) => inCompany(req, (sql, actor) => listVehicles(sql, deps, actor)));

  // ---------------------------------------------------------------- one asset
  app.get(`${base}/assets/:assetId`, async (req) => inCompany(req, (sql, actor) => getAsset(sql, deps, actor, param(req, 'assetId'))));
  app.put(`${base}/assets/:assetId`, async (req) => inCompany(req, (sql, actor) => updateAsset(sql, deps, actor, param(req, 'assetId'), body(req))));
  app.post(`${base}/assets/:assetId/disposals`, async (req, reply) =>
    created(reply, await inCompany(req, (sql, actor) => requestDisposal(sql, deps, actor, param(req, 'assetId'), body(req)))));
  app.put(`${base}/assets/:assetId/vehicle`, async (req) => inCompany(req, (sql, actor) => saveVehicle(sql, actor, param(req, 'assetId'), body(req))));
  app.post(`${base}/assets/:assetId/fuel`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => addFuel(sql, deps, actor, param(req, 'assetId'), body(req)))));
  app.post(`${base}/assets/:assetId/trips`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => addTrip(sql, deps, actor, param(req, 'assetId'), body(req)))));
  app.post(`${base}/asset-disposals/:disposalId/decision`, async (req) => inCompany(req, (sql, actor) => decideDisposal(sql, deps, actor, param(req, 'disposalId'), body(req))));
  app.post(`${base}/asset-disposals/:disposalId/withdraw`, async (req) => inCompany(req, (sql, actor) => withdrawDisposal(sql, deps, actor, param(req, 'disposalId'))));

  // -------------------------------------------------------------- small items
  app.get(`${base}/equipment`, async (req) => inCompany(req, (sql, actor) => listEquipment(sql, actor)));
  app.post(`${base}/equipment`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => createEquipment(sql, deps, actor, body(req)))));
  app.put(`${base}/equipment/:itemId`, async (req) => inCompany(req, (sql, actor) => updateEquipment(sql, deps, actor, param(req, 'itemId'), body(req))));

  // ------------------------------------------------------------------ custody
  app.get(`${base}/custody/people`, async (req) => inCompany(req, (sql, actor) => custodyPeople(sql, actor)));
  // Your own equipment: anyone may ask, and row-level security shows only what is yours.
  app.get(`${base}/custody/mine`, async (req) => inCompany(req, (sql, actor) => myEquipment(sql, actor)));
  app.get(`${base}/custody/employees/:employeeId`, async (req) => inCompany(req, (sql, actor) => employeeCustody(sql, actor, param(req, 'employeeId'))));
  app.post(`${base}/custody`, async (req, reply) => created(reply, await inCompany(req, (sql, actor) => assignCustody(sql, deps, actor, body(req)))));
  app.post(`${base}/custody/:custodyId/return`, async (req) => inCompany(req, (sql, actor) => returnCustody(sql, deps, actor, param(req, 'custodyId'), body(req))));
}
