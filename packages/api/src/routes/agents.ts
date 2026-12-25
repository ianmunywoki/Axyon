import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { ApiError } from '../errors.js';
import { clientAddress } from '../security/client-address.js';
import type { RateLimiter } from '../security/rate-limiter.js';
import { agentList, agentMe, agentSignIn, AGENT_LISTS, tokenRefused, type AgentCaller, type AgentList } from '../services/agent-reads.js';
import { checkNewToken, getAgent, listAgents, makeAgent, makeToken, revokeToken, stopAllAgents, switchAgent, updateAgent } from '../services/agents.js';
import { confirmWithAuthenticator, type RequestMeta, type Session } from '../services/auth.js';
import type { Actor } from '../services/permissions.js';

type InCompany = <T>(req: FastifyRequest, fn: (sql: Sql, actor: Actor) => Promise<T>) => Promise<T>;

declare module 'fastify' {
  interface FastifyRequest {
    agent: AgentCaller | null;
  }
}

/** Settings › AI agents, for people (services/agents.ts, migration 0072). Permission first, in each service. */
export function registerAgentRoutes(app: FastifyInstance, deps: Deps, inCompany: InCompany, who: (req: FastifyRequest) => { session: Session; meta: RequestMeta }): void {
  const base = '/v1/companies/:companyId/agents';
  const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
  const id = (req: FastifyRequest) => param(req, 'agentId');
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get(base, async (req) => inCompany(req, (sql, actor) => listAgents(sql, deps, actor)));
  app.post(base, async (req, reply) => reply.status(201).send(await inCompany(req, (sql, actor) => makeAgent(sql, deps, actor, body(req)))));
  app.post(`${base}/stop-all`, async (req) => inCompany(req, (sql, actor) => stopAllAgents(sql, deps, actor, true)));
  app.post(`${base}/start`, async (req) => inCompany(req, (sql, actor) => stopAllAgents(sql, deps, actor, false)));
  app.get(`${base}/:agentId`, async (req) => inCompany(req, (sql, actor) => getAgent(sql, deps, actor, id(req))));
  app.put(`${base}/:agentId`, async (req) => inCompany(req, (sql, actor) => updateAgent(sql, deps, actor, id(req), body(req))));
  app.post(`${base}/:agentId/on`, async (req) => inCompany(req, (sql, actor) => switchAgent(sql, deps, actor, id(req), 'on')));
  app.post(`${base}/:agentId/off`, async (req) => inCompany(req, (sql, actor) => switchAgent(sql, deps, actor, id(req), 'off')));
  app.post(`${base}/:agentId/stop`, async (req) => inCompany(req, (sql, actor) => switchAgent(sql, deps, actor, id(req), 'stopped')));
  app.post(`${base}/:agentId/ready`, async (req) => inCompany(req, (sql, actor) => switchAgent(sql, deps, actor, id(req), 'ready')));
  // A token opens Axyon without a second step, so making one asks for the owner's: their authenticator's code,
  // spent here, as for new recovery codes. Whether they may, and whether it makes sense, is asked first.
  app.post(`${base}/:agentId/tokens`, async (req, reply) => {
    await inCompany(req, (sql, actor) => checkNewToken(sql, deps, actor, id(req), body(req)));
    const { session, meta } = who(req);
    await confirmWithAuthenticator(deps, session, body(req).code, meta, 'agent_token');
    return reply.status(201).send(await inCompany(req, (sql, actor) => makeToken(sql, deps, actor, id(req), body(req))));
  });
  app.post(`${base}/:agentId/tokens/:tokenId/revoke`, async (req) => inCompany(req, (sql, actor) => revokeToken(sql, deps, actor, id(req), param(req, 'tokenId'))));
}

/** Where agents come in. Nothing else under /v1 takes their tokens, and nothing here takes a person's sign-in. */
export const AGENT_PATH = '/v1/agent/';
/** An agent's token in the header a session's may also come in. Told apart by how it begins. */
export const agentTokenIn = (req: FastifyRequest): string | null => /^Bearer\s+(axy_\S*)\s*$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;

/** In a minute, each kept in this process's memory. What holds over a day is counted in the database. */
export const AGENT_PER_MINUTE = { address: 600, failures: 30, failuresUnknown: 300, token: 120 } as const;

/**
 * What an AI agent may ask for: who it is, and five lists. Only where AXYON_AGENTS=on; otherwise none of it is
 * served. `limiter` is these routes' own: nothing a stranger sends may push out the counts of signed-in people.
 */
export function registerAgentReads(app: FastifyInstance, deps: Deps, limiter: RateLimiter): void {
  const slow = () => new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many requests. Wait a minute and try again.');
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith(AGENT_PATH)) return;
    const client = clientAddress(req.ip);
    // Failures from addresses that can't be told apart share one count, so guessing is never free.
    const [fails, most] = client.distinct ? [`f:${client.key}`, AGENT_PER_MINUTE.failures] : ['f:*', AGENT_PER_MINUTE.failuresUnknown];
    if (limiter.full(fails) || (client.distinct && !limiter.allow(`a:${client.key}`, AGENT_PER_MINUTE.address))) throw slow();
    const token = agentTokenIn(req);
    const agent = token ? await agentSignIn(deps, token, client.key) : null;
    if (!agent) {
      limiter.allow(fails, most);
      throw tokenRefused();
    }
    // By the token's id, and only once it is known to be real.
    if (!limiter.allow(`t:${agent.tokenId}`, AGENT_PER_MINUTE.token)) throw slow();
    req.agent = agent;
  });
  app.get(`${AGENT_PATH}me`, async (req) => agentMe(req.agent!));
  for (const name of Object.keys(AGENT_LISTS) as AgentList[]) {
    app.get(`${AGENT_PATH}${name}`, async (req) => agentList(deps, req.agent!, name, req.query as Record<string, unknown>));
  }
}
