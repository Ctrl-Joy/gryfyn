// Builds the GRYFYN API: auth, error envelope, routes, and the background reconciler.
import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Config } from './config.ts';
import { createDb, migrate, type Db } from './db.ts';
import { NavClient, NavError } from './nav/client.ts';
import { EventBus } from './sessions/events.ts';
import { registerSessionRoutes } from './sessions/routes.ts';
import { SessionError, SessionService } from './sessions/service.ts';
import { hostname } from 'node:os';
import { AgentEngine } from './agent/engine.ts';
import { AnthropicModel, type ModelClient } from './agent/model.ts';
import { ApprovalPolicy } from './agent/policy.ts';
import { registerAgentRoutes } from './agent/routes.ts';

export interface App {
  server: FastifyInstance;
  db: Db;
  sessions: SessionService;
  bus: EventBus;
  nav: NavClient;
  engine: AgentEngine;
  close(): Promise<void>;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export async function buildApp(cfg: Config, opts: { allowLocalRepos?: boolean; logger?: boolean; reconcile?: boolean; model?: ModelClient | null; ownerId?: string } = {}): Promise<App> {
  const db = createDb(cfg.GRYFYN_DATABASE_URL);
  await migrate(db);
  const nav = new NavClient({ url: cfg.NAV_URL, token: cfg.NAV_TOKEN, workspaceId: cfg.NAV_WORKSPACE_ID });
  const bus = new EventBus(cfg.GRYFYN_DATABASE_URL);
  await bus.start();
  const sessions = new SessionService({ db, nav, cfg, allowLocalRepos: opts.allowLocalRepos });

  // The model is optional: without a credential GRYFYN still runs sessions, terminals and exec; agent routes return 503.
  const hasCredential = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const model: ModelClient | null = opts.model !== undefined ? opts.model : hasCredential
    ? new AnthropicModel({ model: cfg.GRYFYN_AGENT_MODEL, effort: cfg.GRYFYN_AGENT_EFFORT, fallbacks: cfg.GRYFYN_AGENT_FALLBACKS === 'on', compactAtTokens: cfg.GRYFYN_AGENT_COMPACT_AT_TOKENS })
    : null;
  const policy = new ApprovalPolicy(undefined, cfg.GRYFYN_APPROVAL_PATTERNS.split('\n').map((l) => l.trim()).filter(Boolean));
  const engine = new AgentEngine({
    db, nav, sessions, model, policy,
    cfg: {
      maxTurns: cfg.GRYFYN_AGENT_MAX_TURNS, maxOutputTokens: cfg.GRYFYN_AGENT_MAX_OUTPUT_TOKENS, execTimeoutSeconds: cfg.GRYFYN_EXEC_TIMEOUT_SECONDS,
      leaseSeconds: cfg.GRYFYN_AGENT_LEASE_SECONDS, ownerId: opts.ownerId ?? `${hostname()}:${process.pid}:${Date.now().toString(36)}`,
    },
  });
  sessions.onStopping = (id) => { engine.abortSession(id).catch(() => {}); };
  if (cfg.GRYFYN_AGENT_AUTOSTART === 'true' && model) {
    sessions.onReady = (id) => { engine.startRun(id).catch(() => { /* recorded on the session */ }); };
  }

  const server = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const expected = digest(cfg.GRYFYN_API_TOKEN);

  server.addHook('onRequest', async (req, reply) => {
    if (req.url === '/api/v1/health') return;
    // The terminal WebSocket authenticates with a one-time ticket in the upgrade handler instead.
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!token || !timingSafeEqual(digest(token), expected)) {
      return reply.code(401).send({ error: { code: 'unauthorized', message: 'missing or invalid bearer token' } });
    }
  });

  server.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: { code: 'invalid_input', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') } });
    }
    if (err instanceof SessionError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof NavError) {
      const status = err.status === 429 ? 429 : 502;
      return reply.code(status).send({ error: { code: `nav_${err.code}`, message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) server.log.error(err);
    return reply.code(status).send({ error: { code: status >= 500 ? 'internal' : 'bad_request', message: status >= 500 ? 'internal error' : (err as Error).message } });
  });

  server.get('/api/v1/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, service: 'gryfyn-api', agent: engine.available ? 'available' : 'no model configured' };
  });

  registerSessionRoutes(server, { db, sessions, bus, nav });
  registerAgentRoutes(server, { engine, sessions });

  let timer: NodeJS.Timeout | undefined;
  if (opts.reconcile ?? true) {
    await sessions.reconcile();
    await engine.reconcile();
    timer = setInterval(() => {
      sessions.reconcile().then(() => engine.reconcile()).catch((e) => server.log.error(e));
    }, cfg.GRYFYN_RECONCILE_INTERVAL_MS);
    timer.unref();
  }

  return {
    server, db, sessions, bus, nav, engine,
    async close() {
      clearInterval(timer);
      engine.abortAll();
      await server.close();
      await engine.settle();
      await sessions.settle();
      await bus.stop();
      await db.end();
    },
  };
}
