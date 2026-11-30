// HTTP API for sessions: REST, an SSE event stream with Last-Event-ID resume, and a terminal WebSocket
// proxied to NAV's exec stream.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { NavError, isMissingRoute, type NavClient } from '../nav/client.ts';
import { appendEvent, listEvents, type EventBus } from './events.ts';
import { SessionError, type SessionService, type SessionStatus } from './service.ts';
import { ToolError, writeWorkspaceFile } from '../agent/tools.ts';

const createBody = z.object({
  title: z.string().max(200).optional(),
  prompt: z.string().min(1).max(100_000),
  repoUrl: z.string().max(2000).optional().nullable(),
  repoRef: z.string().max(250).regex(/^[A-Za-z0-9._\/-]+$/, 'invalid ref').optional().nullable(),
});
const execBody = z.object({
  command: z.string().min(1).max(64 * 1024),
  cwd: z.string().max(4096).optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
});

/** One-time, 60 s tickets for the terminal WebSocket (browsers cannot set Authorization on WebSockets). */
class TicketStore {
  #tickets = new Map<string, { sessionId: string; expires: number }>();
  issue(sessionId: string): string {
    const t = randomBytes(24).toString('base64url');
    this.#tickets.set(t, { sessionId, expires: Date.now() + 60_000 });
    return t;
  }
  redeem(ticket: string, sessionId: string): boolean {
    const v = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    for (const [k, x] of this.#tickets) if (x.expires < Date.now()) this.#tickets.delete(k);
    return !!v && v.sessionId === sessionId && v.expires >= Date.now();
  }
}

export function registerSessionRoutes(app: FastifyInstance, deps: { db: Db; sessions: SessionService; bus: EventBus; nav: NavClient; previewPorts?: number[] }): void {
  const { db, sessions, bus, nav } = deps;
  const previewPorts = deps.previewPorts ?? [];
  const tickets = new TicketStore();

  app.post('/api/v1/sessions', async (req, reply) => {
    const body = createBody.parse(req.body);
    reply.code(201);
    return sessions.create(body);
  });

  app.get('/api/v1/sessions', async (req) => {
    const q = z.object({ status: z.string().optional(), limit: z.coerce.number().optional(), before: z.string().optional(), parent: z.string().optional(), top: z.enum(['1']).optional() }).parse(req.query);
    const items = await sessions.list({ status: q.status?.split(',') as SessionStatus[] | undefined, limit: q.limit, before: q.before, parentId: q.parent, topLevel: q.top === '1' });
    return { items };
  });

  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id', async (req) => sessions.get(req.params.id));

  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/events', async (req) => {
    const q = z.object({ after: z.string().regex(/^\d+$/).optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }).parse(req.query);
    await sessions.get(req.params.id);
    return { items: await listEvents(db, req.params.id, q.after ?? '0', q.limit ?? 500) };
  });

  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/exec', async (req) => {
    const body = execBody.parse(req.body);
    return sessions.exec(req.params.id, body.command, { cwd: body.cwd, timeoutSeconds: body.timeoutSeconds, actor: 'user' });
  });

  // Download a file from the workspace (screenshots, logs, build output). Confined to /workspace.
  const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8' };
  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/files', async (req, reply) => {
    const q = z.object({ path: z.string().min(1).max(4096) }).parse(req.query);
    const p = path.posix.resolve('/workspace', q.path);
    if (!p.startsWith('/workspace/')) throw new SessionError(400, 'invalid_path', 'path must be inside /workspace');
    const s = await sessions.get(req.params.id);
    if ((s.status !== 'ready' && s.status !== 'running') || !s.sandboxId) throw new SessionError(409, 'invalid_state', `session is ${s.status}`);
    const bytes = await nav.readFile(s.sandboxId, p);
    // Served as data, never rendered as a page from GRYFYN's origin.
    reply.header('content-type', TYPES[path.posix.extname(p).toLowerCase()] ?? 'application/octet-stream');
    reply.header('content-disposition', `inline; filename="${path.posix.basename(p).replace(/[^\w.-]/g, '_')}"`);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'none'; sandbox");
    return reply.send(Buffer.from(bytes));
  });

  // The editor: list a directory, and save a file the way the agent's tools do (owner and mode kept).
  const workspacePath = (raw: string) => {
    const p = path.posix.resolve('/workspace', raw);
    if (p !== '/workspace' && !p.startsWith('/workspace/')) throw new SessionError(400, 'invalid_path', 'path must be inside /workspace');
    return p;
  };
  const liveSandbox = async (id: string) => {
    const s = await sessions.get(id);
    if ((s.status !== 'ready' && s.status !== 'running') || !s.sandboxId) throw new SessionError(409, 'invalid_state', `session is ${s.status}`);
    return s.sandboxId;
  };
  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/tree', async (req) => {
    const q = z.object({ path: z.string().max(4096).default('/workspace') }).parse(req.query);
    const p = workspacePath(q.path);
    const items = await nav.listDir(await liveSandbox(req.params.id), p);
    // GRYFYN's own scratch space (staging, bundles, browser requests) is not part of the work.
    return { path: p, items: items.filter((e) => !(p === '/workspace' && e.name === '.gryfyn')).map((e) => ({ ...e, path: path.posix.join(p, e.name) })) };
  });
  // The change so far: the repository against the commit the session started from (committed and uncommitted
  // work, plus new files). Read-only, so it is not recorded as a command in the timeline.
  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/diff', async (req) => {
    const sandboxId = await liveSandbox(req.params.id);
    const { rows: [ready] } = await db.query(
      `SELECT payload->>'head' AS head FROM session_events WHERE session_id = $1 AND type = 'repo.ready' ORDER BY id DESC LIMIT 1`, [req.params.id]);
    if (!ready?.head) return { base: null, files: [], patch: '', truncated: false };
    const base = String(ready.head).replace(/[^0-9a-f]/g, '');
    const script = [
      'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null',
      `cd /workspace/repo || exit 3`,
      `git diff --no-color --name-status ${base}`,
      'git ls-files --others --exclude-standard | sed "s/^/A\\t/"',
      'echo "@@GRYFYN-PATCH@@"',
      `git diff --no-color ${base}`,
      'git ls-files --others --exclude-standard -z | head -c 200000 | xargs -0 -r -n1 git diff --no-color --no-index /dev/null 2>/dev/null',
      'true',
    ].join('\n');
    const r = await nav.exec(sandboxId, script, { timeoutSeconds: 60 });
    if (r.exitCode === 3) return { base, files: [], patch: '', truncated: false };
    const [names, patch = ''] = r.stdout.split('@@GRYFYN-PATCH@@\n');
    const files = names.split('\n').filter(Boolean).map((l) => { const [status, ...p] = l.split('\t'); return { status: status[0], path: p[p.length - 1] }; });
    return { base, files, patch, truncated: !!r.stdoutTruncated };
  });

  app.put<{ Params: { id: string } }>('/api/v1/sessions/:id/files', async (req) => {
    const q = z.object({ path: z.string().min(1).max(4096) }).parse(req.query);
    const body = z.object({ content: z.string().max(1024 * 1024) }).parse(req.body);
    const p = workspacePath(q.path);
    if (p === '/workspace' || p.startsWith('/workspace/.gryfyn/')) throw new SessionError(400, 'invalid_path', 'not a writable file path');
    const data = Buffer.from(body.content, 'utf8');
    try { await writeWorkspaceFile(nav, await liveSandbox(req.params.id), p, data); }
    catch (err) { if (err instanceof ToolError) throw new SessionError(422, 'write_failed', err.message); throw err; }
    await appendEvent(db, req.params.id, 'file.written', { path: p, bytes: data.length, actor: 'user' });
    return { path: p, bytes: data.length };
  });

  // Live previews of apps running in the workspace (NAV sandbox previews on GRYFYN_SANDBOX_PREVIEW_PORTS): a short-
  // lived sign-in link that opens the app in the person's own browser.
  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/previews', async (req) => {
    await sessions.get(req.params.id);
    return { ports: previewPorts };
  });
  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/previews', async (req) => {
    const { port } = z.object({ port: z.number().int().min(1).max(65535) }).parse(req.body);
    if (!previewPorts.includes(port)) throw new SessionError(400, 'invalid_port', `port ${port} is not a preview port (configured: ${previewPorts.join(', ') || 'none'}; set GRYFYN_SANDBOX_PREVIEW_PORTS)`);
    const sandboxId = await liveSandbox(req.params.id);
    try {
      return await nav.createSandboxPreview(sandboxId, port);
    } catch (err) {
      if (isMissingRoute(err)) throw new SessionError(501, 'unsupported', 'this NAV does not support sandbox previews yet; upgrade NAV');
      if (err instanceof NavError && err.status === 400) throw new SessionError(409, 'not_a_preview_port', `${err.message} (the workspace was created before this port was configured; restart the session)`);
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/pause', async (req) => sessions.pause(req.params.id));
  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/resume', async (req) => sessions.resume(req.params.id));
  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/stop', async (req) => sessions.stop(req.params.id));

  app.post<{ Params: { id: string } }>('/api/v1/sessions/:id/terminal-ticket', async (req) => {
    const s = await sessions.get(req.params.id);
    if (s.status !== 'ready' && s.status !== 'running') throw new SessionError(409, 'invalid_state', `session is ${s.status}`);
    return { ticket: tickets.issue(s.id), expiresInSeconds: 60 };
  });

  // Server-sent events. Resumes from Last-Event-ID (or ?after=) so a reconnecting client misses nothing.
  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/stream', async (req, reply) => {
    await sessions.get(req.params.id);
    const header = req.headers['last-event-id'];
    let cursor = (typeof header === 'string' && /^\d+$/.test(header) ? header : undefined)
      ?? ((req.query as { after?: string }).after?.match(/^\d+$/)?.[0]) ?? '0';
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let closed = false; let draining = false; let again = false;
    const drain = async () => {
      if (draining) { again = true; return; }
      draining = true;
      try {
        do {
          again = false;
          const evs = await listEvents(db, req.params.id, cursor, 500);
          for (const ev of evs) {
            if (closed) return;
            res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
            cursor = ev.id;
          }
          if (evs.length === 500) again = true;
        } while (again && !closed);
      } catch { /* the next notification retries */ } finally { draining = false; }
    };
    const onEvent = () => { void drain(); };
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    bus.on(`session:${req.params.id}`, onEvent);
    bus.on('reconnected', onEvent);
    req.raw.on('close', () => {
      closed = true; clearInterval(ping);
      bus.off(`session:${req.params.id}`, onEvent); bus.off('reconnected', onEvent);
    });
    await drain();
  });

  // Terminal: ws://…/api/v1/sessions/:id/terminal?ticket=… ↔ NAV /sandboxes/:id/exec/stream (same frame format).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  // Upgraded sockets are not closed by the HTTP server: end open terminals on shutdown.
  app.addHook('onClose', async () => { for (const c of wss.clients) c.terminate(); });
  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/api\/v1\/sessions\/([a-z0-9_]+)\/terminal$/);
    if (!m) { socket.destroy(); return; }
    const sessionId = m[1];
    if (!tickets.redeem(url.searchParams.get('ticket') ?? '', sessionId)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n'); socket.destroy(); return;
    }
    wss.handleUpgrade(req, socket, head, (client) => { void bridgeTerminal(client, sessionId); });
  });

  async function bridgeTerminal(client: WebSocket, sessionId: string): Promise<void> {
    // Listen before the first await: a browser sends its start frame the moment the socket opens, and a message
    // with no listener yet would be dropped (the shell would then never start).
    const pending: { data: RawData; binary: boolean }[] = [];
    let upstream: ReturnType<NavClient['openExecStream']> | null = null;
    client.on('message', (data, binary) => {
      if (upstream && upstream.readyState === upstream.OPEN) upstream.send(data, { binary });
      else pending.push({ data, binary });
    });
    const s = await sessions.get(sessionId).catch(() => null);
    if (!s?.sandboxId || (s.status !== 'ready' && s.status !== 'running')) { client.close(4409, 'session not ready'); return; }
    if (client.readyState !== client.OPEN) return; // the browser left during the lookup
    const up = nav.openExecStream(s.sandboxId);
    upstream = up;
    up.on('open', () => { for (const p of pending.splice(0)) up.send(p.data, { binary: p.binary }); });
    up.on('message', (data, binary) => { if (client.readyState === client.OPEN) client.send(data, { binary }); });
    const closeBoth = (code: number, why: string) => {
      if (client.readyState === client.OPEN) client.close(code, why);
      if (up.readyState === up.OPEN || up.readyState === up.CONNECTING) up.close();
    };
    up.on('close', () => closeBoth(1000, 'shell ended'));
    up.on('error', (err) => closeBoth(1011, `workspace stream error: ${err.message}`.slice(0, 120)));
    client.on('close', () => closeBoth(1000, 'client closed'));
    await appendEvent(db, sessionId, 'terminal.attached', { actor: 'user' });
  }
}
