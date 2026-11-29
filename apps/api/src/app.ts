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

export interface App {
  server: FastifyInstance;
  db: Db;
  sessions: SessionService;
  bus: EventBus;
  nav: NavClient;
  close(): Promise<void>;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export async function buildApp(cfg: Config, opts: { allowLocalRepos?: boolean; logger?: boolean; reconcile?: boolean } = {}): Promise<App> {
  const db = createDb(cfg.GRYFYN_DATABASE_URL);
  await migrate(db);
  const nav = new NavClient({ url: cfg.NAV_URL, token: cfg.NAV_TOKEN, workspaceId: cfg.NAV_WORKSPACE_ID });
  const bus = new EventBus(cfg.GRYFYN_DATABASE_URL);
  await bus.start();
  const sessions = new SessionService({ db, nav, cfg, allowLocalRepos: opts.allowLocalRepos });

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
    return { ok: true, service: 'gryfyn-api' };
  });

  registerSessionRoutes(server, { db, sessions, bus, nav });

  let timer: NodeJS.Timeout | undefined;
  if (opts.reconcile ?? true) {
    await sessions.reconcile();
    timer = setInterval(() => { sessions.reconcile().catch((e) => server.log.error(e)); }, cfg.GRYFYN_RECONCILE_INTERVAL_MS);
    timer.unref();
  }

  return {
    server, db, sessions, bus, nav,
    async close() {
      clearInterval(timer);
      await server.close();
      await sessions.settle();
      await bus.stop();
      await db.end();
    },
  };
}
