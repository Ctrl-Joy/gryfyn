// HTTP API for delivery: the session's branch, pull request and MANTIS review loop.
import type { FastifyInstance } from 'fastify';
import type { DeliveryService } from './service.ts';

export function registerDeliveryRoutes(app: FastifyInstance, deps: { delivery: DeliveryService }): void {
  const { delivery } = deps;
  type P = { Params: { id: string } };
  app.get<P>('/api/v1/sessions/:id/delivery', async (req) => ({ delivery: await delivery.get(req.params.id) }));
  // Deliver now (e.g. after a human committed in the terminal, or with GRYFYN_AUTO_DELIVER=0).
  app.post<P>('/api/v1/sessions/:id/deliver', async (req, reply) => {
    const d = await delivery.start(req.params.id);
    reply.code(202);
    return { delivery: d };
  });
}
