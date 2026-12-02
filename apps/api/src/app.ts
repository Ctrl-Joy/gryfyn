// Builds the GRYFYN API: auth, error envelope, routes, and the background reconciler.
import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { registerWeb } from './web.ts';
import { AgentEngine, browserEnabled } from './agent/engine.ts';
import { AnthropicModel, type ModelClient } from './agent/model.ts';
import { registerAgentRoutes } from './agent/routes.ts';
import { HOOKS_PREFIX, PIPELINE_PREFIX, registerAutomationRoutes } from './automations/routes.ts';
import { AutomationService } from './automations/service.ts';
import type { Config } from './config.ts';
import type { Forge } from './delivery/forge.ts';
import { MantisClient } from './delivery/mantis.ts';
import { registerDeliveryRoutes } from './delivery/routes.ts';
import { DeliveryService } from './delivery/service.ts';
import { PreviewService } from './delivery/preview.ts';
import { createDb, migrate, type Db } from './db.ts';
import { NavClient, NavError } from './nav/client.ts';
import { NotifyService } from './notify/service.ts';
import { EventBus } from './sessions/events.ts';
import { registerSessionRoutes } from './sessions/routes.ts';
import { SessionError, SessionService } from './sessions/service.ts';

export interface App {
  server: FastifyInstance;
  db: Db;
  sessions: SessionService;
  bus: EventBus;
  nav: NavClient;
  engine: AgentEngine;
  delivery: DeliveryService;
  automations: AutomationService;
  notify: NotifyService;
  previews: PreviewService;
  close(): Promise<void>;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export interface BuildOptions {
  allowLocalRepos?: boolean;
  logger?: boolean;
  reconcile?: boolean;
  /** Overrides the model (tests). Default: AnthropicModel when ANTHROPIC_API_KEY is set, else no agent. */
  model?: ModelClient | null;
  /** Engine tuning (tests). */
  engine?: { leaseMs?: number; retryDelaysMs?: number[]; instanceId?: string };
  /** Overrides the forge per session (tests). */
  forgeFor?: (s: import('./sessions/service.ts').Session) => Forge | null;
  /** Overrides fetch for notifications (tests). */
  notifyFetch?: typeof fetch;
}

export async function buildApp(cfg: Config, opts: BuildOptions = {}): Promise<App> {
  const db = createDb(cfg.GRYFYN_DATABASE_URL);
  await migrate(db);
  const nav = new NavClient({ url: cfg.NAV_URL, token: cfg.NAV_TOKEN, workspaceId: cfg.NAV_WORKSPACE_ID });
  const bus = new EventBus(cfg.GRYFYN_DATABASE_URL);
  await bus.start();
  const sessions = new SessionService({ db, nav, cfg, allowLocalRepos: opts.allowLocalRepos });
  const model = opts.model !== undefined ? opts.model : cfg.ANTHROPIC_API_KEY
    ? new AnthropicModel({ model: cfg.GRYFYN_MODEL, effort: cfg.GRYFYN_EFFORT, fallbacks: cfg.GRYFYN_MODEL_FALLBACKS, compactAtTokens: cfg.GRYFYN_COMPACT_AT_TOKENS, browser: browserEnabled(cfg), children: cfg.GRYFYN_MAX_CHILDREN > 0 })
    : null;
  const engine = new AgentEngine({ db, nav, sessions, cfg, model, ...opts.engine });
  sessions.setHooks({ onReady: (id) => engine.kick(id), onStopping: (id) => engine.onSessionStopping(id) });
  const mantis = cfg.GRYFYN_MANTIS_URL
    ? new MantisClient({ url: cfg.GRYFYN_MANTIS_URL, token: cfg.GRYFYN_MANTIS_TOKEN, devLogin: cfg.GRYFYN_MANTIS_DEV_LOGIN })
    : null;
  const previews = new PreviewService({ db, nav, cfg });
  const delivery = new DeliveryService({ db, nav, sessions, engine, cfg, mantis, allowLocalRepos: opts.allowLocalRepos ?? false, forgeFor: opts.forgeFor, previews });
  engine.setHooks({ onRunEnded: (run) => delivery.onRunEnded(run) });
  const automations = new AutomationService({ db, cfg, sessions, engine, delivery, nav });
  const notify = new NotifyService({ db, cfg, fetch: opts.notifyFetch });
  await notify.init();
  // Every new session event may be worth a notification; ticks coalesce.
  bus.on('event', () => notify.kick());

  const server = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const expected = digest(cfg.GRYFYN_API_TOKEN);
  const pipelineToken = cfg.GRYFYN_PIPELINE_TOKEN ? digest(cfg.GRYFYN_PIPELINE_TOKEN) : null;

  server.addHook('onRequest', async (req, reply) => {
    // Only the API needs the token; the UI's files are public (the app asks for the token itself).
    if (!req.url.startsWith('/api/')) return;
    if (req.url === '/api/v1/health') return;
    // Inbound hooks authenticate with the sender's signature or the automation's secret instead.
    if (req.url.startsWith(HOOKS_PREFIX)) return;
    // The terminal WebSocket authenticates with a one-time ticket in the upgrade handler instead.
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const given = token ? digest(token) : null;
    // The pipeline's token is scoped to its own routes.
    if (given && pipelineToken && req.url.startsWith(PIPELINE_PREFIX) && timingSafeEqual(given, pipelineToken)) return;
    if (!given || !timingSafeEqual(given, expected)) {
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
    return { ok: true, service: 'gryfyn-api', agent: engine.available ? { model: engine.model } : null };
  });

  registerSessionRoutes(server, { db, sessions, bus, nav, previewPorts: cfg.GRYFYN_SANDBOX_PREVIEW_PORTS });
  registerAgentRoutes(server, { engine });
  registerDeliveryRoutes(server, { delivery });
  registerAutomationRoutes(server, { automations, cfg });
  registerWeb(server, cfg.GRYFYN_WEB_DIR);

  let timer: NodeJS.Timeout | undefined;
  if (opts.reconcile ?? true) {
    const tick = async () => { await sessions.reconcile(); await engine.reconcile(); await delivery.reconcile(); await previews.tick(); await automations.tick(); await notify.tick(); };
    await tick();
    timer = setInterval(() => { tick().catch((e) => server.log.error(e)); }, cfg.GRYFYN_RECONCILE_INTERVAL_MS);
    timer.unref();
  }

  return {
    server, db, sessions, bus, nav, engine, delivery, automations, notify, previews,
    async close() {
      clearInterval(timer);
      // In-flight model calls are abandoned; their runs keep their lease state and resume in the next process.
      engine.abortAll();
      await server.close();
      await engine.settle();
      await delivery.settle();
      await automations.settle();
      await notify.settle();
      await sessions.settle();
      await bus.stop();
      await db.end();
    },
  };
}
