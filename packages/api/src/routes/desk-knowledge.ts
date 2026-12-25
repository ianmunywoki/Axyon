import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import { archiveCanned, cannedFor, createCanned, listCanned, updateCanned } from '../services/canned-replies.js';
import { countRead, createArticle, getArticle, getVersion, listArticles, publishArticle, setArticleStatus, setAudience, writeVersion } from '../services/help-articles.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

/** The help desk's saved replies and help articles (migration 0049). Every service checks the permission first. */
export function registerDeskKnowledgeRoutes(app: FastifyInstance, inCompany: InCompany): void {
  const base = '/v1/companies/:companyId/desk';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  const reply = `${base}/canned/:cannedId`;
  const canned = (req: FastifyRequest) => param(req, 'cannedId');
  app.get(`${base}/canned`, async (req) => inCompany(req, (sql, actor) => listCanned(sql, actor)));
  app.post(`${base}/canned`, async (req, res) => res.status(201).send(await inCompany(req, (sql, actor) => createCanned(sql, actor, body(req)))));
  app.put(reply, async (req) => inCompany(req, (sql, actor) => updateCanned(sql, actor, canned(req), body(req))));
  app.post(`${reply}/archive`, async (req) => inCompany(req, (sql, actor) => archiveCanned(sql, actor, canned(req))));
  app.get(`${base}/requests/:requestId/canned/:cannedId`, async (req) => inCompany(req, (sql, actor) => cannedFor(sql, actor, param(req, 'requestId'), canned(req))));

  const one = `${base}/articles/:articleId`;
  const id = (req: FastifyRequest) => param(req, 'articleId');
  app.get(`${base}/articles`, async (req) => inCompany(req, (sql, actor) => listArticles(sql, actor)));
  app.post(`${base}/articles`, async (req, res) => res.status(201).send(await inCompany(req, (sql, actor) => createArticle(sql, actor, body(req)))));
  app.get(one, async (req) => inCompany(req, (sql, actor) => getArticle(sql, actor, id(req))));
  app.post(`${one}/versions`, async (req, res) => res.status(201).send(await inCompany(req, (sql, actor) => writeVersion(sql, actor, id(req), body(req)))));
  app.get(`${one}/versions/:versionId`, async (req) => inCompany(req, (sql, actor) => getVersion(sql, actor, id(req), param(req, 'versionId'))));
  app.put(`${one}/audience`, async (req) => inCompany(req, (sql, actor) => setAudience(sql, actor, id(req), body(req))));
  app.post(`${one}/publish`, async (req) => inCompany(req, (sql, actor) => publishArticle(sql, actor, id(req), body(req))));
  app.post(`${one}/status`, async (req) => inCompany(req, (sql, actor) => setArticleStatus(sql, actor, id(req), body(req))));
  app.post(`${one}/read`, async (req) => inCompany(req, (sql, actor) => countRead(sql, actor, id(req))));
}
