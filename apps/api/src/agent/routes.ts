// HTTP API for the agent: messages, runs, plan, transcript, approvals, takeover and stop.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SessionService } from '../sessions/service.ts';
import type { AgentEngine } from './engine.ts';

const messageBody = z.object({ body: z.string().min(1).max(50_000) });
const decisionBody = z.object({ decision: z.enum(['approve', 'deny']), note: z.string().max(4000).optional() });

export function registerAgentRoutes(app: FastifyInstance, deps: { engine: AgentEngine; sessions: SessionService }): void {
  const { engine, sessions } = deps;
  type P = { Params: { id: string } };

  /** Talk to the agent. Queued for the active run, or starts a new run on an idle (ready) session. */
  app.post<P>('/api/v1/sessions/:id/messages', async (req, reply) => {
    const { body } = messageBody.parse(req.body);
    await sessions.get(req.params.id);
    const r = await engine.sendMessage(req.params.id, body, 'user');
    reply.code(r.delivery === 'started' ? 201 : 202);
    return r;
  });

  /** Starts the agent on the session's task (for sessions created with autostart off). */
  app.post<P>('/api/v1/sessions/:id/agent/start', async (req, reply) => {
    reply.code(201);
    return engine.startRun(req.params.id);
  });

  /** Takeover: the agent finishes its current step, then the workspace is the human's (terminal, exec). */
  app.post<P>('/api/v1/sessions/:id/takeover', async (req) => engine.requestControl(req.params.id, 'yield'));
  /** Stops the agent immediately; the session and its workspace stay. */
  app.post<P>('/api/v1/sessions/:id/agent/stop', async (req) => engine.requestControl(req.params.id, 'stop'));

  app.get<P>('/api/v1/sessions/:id/runs', async (req) => {
    await sessions.get(req.params.id);
    return { items: await engine.listRuns(req.params.id) };
  });
  app.get<{ Params: { id: string } }>('/api/v1/runs/:id', async (req) => engine.getRun(req.params.id));

  app.get<P>('/api/v1/sessions/:id/plan', async (req) => {
    await sessions.get(req.params.id);
    return (await engine.plan(req.params.id)) ?? { steps: [], updatedAt: null };
  });

  /** The exact conversation with the model (assistant thinking blocks included as returned by the API). */
  app.get<P>('/api/v1/sessions/:id/transcript', async (req) => {
    await sessions.get(req.params.id);
    return { items: await engine.transcript(req.params.id) };
  });

  app.get<P>('/api/v1/sessions/:id/approvals', async (req) => {
    const q = z.object({ status: z.enum(['pending', 'approved', 'denied', 'expired']).optional() }).parse(req.query);
    await sessions.get(req.params.id);
    return { items: await engine.approvals(req.params.id, q.status) };
  });

  app.post<P>('/api/v1/approvals/:id', async (req) => {
    const { decision, note } = decisionBody.parse(req.body);
    return engine.decideApproval(req.params.id, decision, 'user', note);
  });
}
