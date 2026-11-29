// HTTP API for the agent: state, human messages, start, takeover/interrupt, approvals.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AgentEngine } from './engine.ts';

const messageBody = z.object({ body: z.string().min(1).max(100_000), author: z.string().min(1).max(100).optional() });
const decisionBody = z.object({ decision: z.enum(['approve', 'deny']), note: z.string().max(4000).optional(), by: z.string().min(1).max(100).optional() });

export function registerAgentRoutes(app: FastifyInstance, deps: { engine: AgentEngine }): void {
  const { engine } = deps;
  type P = { Params: { id: string } };

  app.get<P>('/api/v1/sessions/:id/agent', async (req) => engine.state(req.params.id));

  app.post<P>('/api/v1/sessions/:id/messages', async (req, reply) => {
    const b = messageBody.parse(req.body);
    reply.code(202);
    return engine.postMessage(req.params.id, b.author ?? 'operator', b.body);
  });

  app.post<P>('/api/v1/sessions/:id/agent/start', async (req, reply) => {
    await engine.start(req.params.id);
    reply.code(202);
    return { ok: true };
  });

  // Takeover: the agent finishes its current step and hands the workspace (terminal, exec) to the human.
  app.post<P>('/api/v1/sessions/:id/takeover', async (req) => engine.control(req.params.id, 'yield'));
  // Interrupt: end the agent's run; the session and its workspace stay up.
  app.post<P>('/api/v1/sessions/:id/agent/stop', async (req) => engine.control(req.params.id, 'stop'));

  app.post<{ Params: { id: string; approvalId: string } }>('/api/v1/sessions/:id/approvals/:approvalId', async (req) => {
    const b = decisionBody.parse(req.body);
    return engine.decide(req.params.id, req.params.approvalId, b.decision, b.by ?? 'operator', b.note);
  });
}
