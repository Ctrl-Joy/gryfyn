// Session event log: append-only rows in session_events, fanned out with Postgres NOTIFY so any GRYFYN
// process can serve any session's live stream. The row id is the SSE cursor (Last-Event-ID).
import { EventEmitter } from 'node:events';
import pg from 'pg';
import type { Db } from '../db.ts';

export const EVENTS_CHANNEL = 'gryfyn_session_events';

export interface SessionEvent {
  id: string;
  sessionId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** Event payloads are capped so a runaway command cannot bloat the log; full output belongs in artifacts. */
const MAX_PAYLOAD_CHARS = 64 * 1024;

function capPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const s = JSON.stringify(payload);
  if (s.length <= MAX_PAYLOAD_CHARS) return payload;
  const out: Record<string, unknown> = { truncated: true };
  for (const [k, v] of Object.entries(payload)) {
    out[k] = typeof v === 'string' && v.length > 8192 ? v.slice(0, 4096) + `\n…[${v.length - 8192} chars elided]…\n` + v.slice(-4096) : v;
  }
  return JSON.stringify(out).length <= MAX_PAYLOAD_CHARS ? out : { truncated: true, note: 'payload too large' };
}

function rowToEvent(r: { id: string; session_id: string; type: string; payload: Record<string, unknown>; created_at: Date }): SessionEvent {
  return { id: String(r.id), sessionId: r.session_id, type: r.type, payload: r.payload, createdAt: r.created_at.toISOString() };
}

export async function appendEvent(db: Db | pg.PoolClient, sessionId: string, type: string, payload: Record<string, unknown> = {}): Promise<SessionEvent> {
  const { rows } = await db.query(
    'INSERT INTO session_events (session_id, type, payload) VALUES ($1, $2, $3) RETURNING id, session_id, type, payload, created_at',
    [sessionId, type, capPayload(payload)],
  );
  const ev = rowToEvent(rows[0]);
  await db.query('SELECT pg_notify($1, $2)', [EVENTS_CHANNEL, `${ev.sessionId}:${ev.id}`]);
  return ev;
}

export async function listEvents(db: Db, sessionId: string, afterId = '0', limit = 500): Promise<SessionEvent[]> {
  const { rows } = await db.query(
    'SELECT id, session_id, type, payload, created_at FROM session_events WHERE session_id = $1 AND id > $2 ORDER BY id LIMIT $3',
    [sessionId, afterId, limit],
  );
  return rows.map(rowToEvent);
}

/**
 * One LISTEN connection per process. Emits `session:<id>` with no payload; subscribers then read from their
 * own cursor, so a missed or duplicated notification can never lose or reorder events.
 */
export class EventBus extends EventEmitter {
  #client: pg.Client | null = null;
  #url: string;
  #closed = false;

  constructor(url: string) {
    super();
    this.#url = url;
    this.setMaxListeners(0);
  }

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.#url });
    client.on('notification', (n) => {
      const sessionId = n.payload?.split(':')[0];
      if (sessionId) { this.emit(`session:${sessionId}`); this.emit('event', sessionId); }
    });
    client.on('error', () => { /* reconnect below */ });
    client.on('end', () => { if (!this.#closed) setTimeout(() => this.start().catch(() => {}), 1000); });
    await client.connect();
    await client.query(`LISTEN ${EVENTS_CHANNEL}`);
    this.#client = client;
    // Wake every subscriber after a (re)connect so none waits on a notification lost while disconnected.
    this.emit('reconnected');
  }

  async stop(): Promise<void> {
    this.#closed = true;
    await this.#client?.end().catch(() => {});
  }
}
