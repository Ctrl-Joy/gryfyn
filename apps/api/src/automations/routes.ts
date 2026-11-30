// Automation API (operator token) and inbound hooks (signed by the sender, no operator token).
//
// Hooks read the raw body, because signatures are computed over the exact bytes. Each answers 202 with what
// happened to the event per automation, and never says whether an automation id exists to an unsigned caller.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { AutomationService } from './service.ts';
import { normalizeGithub, normalizeSentry, normalizeWebhook, verifyGithubSignature, verifySentrySignature, type GithubTrigger, type SentryTrigger } from './triggers.ts';

export const HOOKS_PREFIX = '/api/v1/hooks/';
/** Routes the pipeline's token may call (it is refused everywhere else). */
export const PIPELINE_PREFIX = '/api/v1/pipeline/';

type P = { Params: { id: string } };
const header = (req: FastifyRequest, k: string) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
const unauthorized = (reply: FastifyReply) => reply.code(401).send({ error: { code: 'unauthorized', message: 'invalid signature or secret' } });
const parseJson = (raw: Buffer): Record<string, any> | null => { try { const v = JSON.parse(raw.toString('utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };

export function registerAutomationRoutes(app: FastifyInstance, deps: { automations: AutomationService; cfg: Config }): void {
  const { automations, cfg } = deps;

  app.get('/api/v1/automations', async () => ({ items: await automations.list() }));
  app.post('/api/v1/automations', async (req, reply) => reply.code(201).send(await automations.create(req.body)));
  app.get<P>('/api/v1/automations/:id', async (req) => automations.get(req.params.id));
  app.patch<P>('/api/v1/automations/:id', async (req) => automations.update(req.params.id, req.body));
  app.delete<P>('/api/v1/automations/:id', async (req, reply) => { await automations.remove(req.params.id); return reply.code(204).send(); });
  app.get<P & { Querystring: { limit?: string } }>('/api/v1/automations/:id/events', async (req) =>
    ({ items: await automations.events(req.params.id, Number(req.query.limit ?? 50) || 50) }));
  app.post<P>('/api/v1/automations/:id/run', async (req, reply) => reply.code(202).send({ event: await automations.runNow(req.params.id) }));
  app.post<P>('/api/v1/automations/:id/rotate-secret', async (req) => ({ secret: await automations.rotateSecret(req.params.id) }));

  // The error-to-PR pipeline (apps/pipeline): create the session, poll its state, report the end.
  const finishBody = z.object({ status: z.enum(['done', 'failed']), reason: z.string().min(1).max(1000) }).strict();
  app.post<P>(`${PIPELINE_PREFIX}events/:id/session`, async (req) => automations.pipelineSession(req.params.id));
  app.get<P>(`${PIPELINE_PREFIX}events/:id/state`, async (req) => automations.pipelineState(req.params.id));
  app.post<P>(`${PIPELINE_PREFIX}events/:id/finish`, async (req) => ({ event: await automations.pipelineFinish(req.params.id, finishBody.parse(req.body)) }));

  app.register(async (hooks) => {
    // Raw bytes for every content type: the signature is over them.
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    hooks.post(`${HOOKS_PREFIX}github`, async (req, reply) => {
      if (!cfg.GRYFYN_GITHUB_WEBHOOK_SECRET) return reply.code(404).send({ error: { code: 'not_found', message: 'GitHub hooks are not configured' } });
      const raw = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
      if (!verifyGithubSignature(cfg.GRYFYN_GITHUB_WEBHOOK_SECRET, raw, header(req, 'x-hub-signature-256'))) return unauthorized(reply);
      const event = header(req, 'x-github-event') ?? '';
      if (event === 'ping') return { ok: true };
      const payload = parseJson(raw);
      if (!payload) return reply.code(400).send({ error: { code: 'invalid_input', message: 'expected a JSON payload (content type application/json)' } });
      const delivery = header(req, 'x-github-delivery') ?? `${event}:${Date.now()}`;
      const results = [];
      for (const a of await automations.enabledOfType('github')) {
        const t = a.trigger as GithubTrigger;
        const n = normalizeGithub(t, event, delivery, payload);
        if (!n.ok) {
          // Events for other repositories are not this automation's business; anything else is worth recording.
          if (payload.repository?.full_name?.toLowerCase() === t.repo.toLowerCase()) {
            await automations.recordSkip(a, 'github', `${event}.${payload.action ?? ''}`, n.reason);
            results.push({ automationId: a.id, status: 'skipped', reason: n.reason });
          }
          continue;
        }
        const ev = await automations.ingest(a, n.event);
        results.push({ automationId: a.id, eventId: ev.id, status: ev.status, reason: ev.reason, sessionId: ev.sessionId });
      }
      return reply.code(202).send({ results });
    });

    hooks.post(`${HOOKS_PREFIX}sentry`, async (req, reply) => {
      if (!cfg.GRYFYN_SENTRY_CLIENT_SECRET) return reply.code(404).send({ error: { code: 'not_found', message: 'Sentry hooks are not configured' } });
      const raw = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
      if (!verifySentrySignature(cfg.GRYFYN_SENTRY_CLIENT_SECRET, raw, header(req, 'sentry-hook-signature'))) return unauthorized(reply);
      const resource = header(req, 'sentry-hook-resource') ?? '';
      if (resource === 'installation') return { ok: true };
      const payload = parseJson(raw);
      if (!payload) return reply.code(400).send({ error: { code: 'invalid_input', message: 'expected a JSON payload' } });
      const results = [];
      for (const a of await automations.enabledOfType('sentry')) {
        const n = normalizeSentry(a.trigger as SentryTrigger, resource, header(req, 'request-id'), payload);
        if (!n.ok) {
          await automations.recordSkip(a, 'sentry', `${resource}.${payload.action ?? ''}`, n.reason);
          results.push({ automationId: a.id, status: 'skipped', reason: n.reason });
          continue;
        }
        const ev = await automations.ingest(a, n.event);
        results.push({ automationId: a.id, eventId: ev.id, status: ev.status, reason: ev.reason, sessionId: ev.sessionId });
      }
      return reply.code(202).send({ results });
    });

    hooks.post<P>(`${HOOKS_PREFIX}automations/:id`, async (req, reply) => {
      const auth = header(req, 'authorization');
      const secret = auth?.startsWith('Bearer ') ? auth.slice(7) : header(req, 'x-gryfyn-secret');
      if (!secret || !(await automations.secretMatches(req.params.id, secret))) return unauthorized(reply);
      const a = await automations.get(req.params.id);
      if (!a.enabled) return reply.code(409).send({ error: { code: 'disabled', message: 'automation is disabled' } });
      const raw = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
      const n = normalizeWebhook(a.name, a.trigger.type === 'webhook' ? a.trigger.filter : undefined, raw, req.headers);
      if (!n.ok) {
        await automations.recordSkip(a, 'webhook', 'webhook.received', n.reason);
        return reply.code(202).send({ status: 'skipped', reason: n.reason });
      }
      const ev = await automations.ingest(a, n.event);
      return reply.code(202).send({ eventId: ev.id, status: ev.status, reason: ev.reason, sessionId: ev.sessionId });
    });
  });
}
