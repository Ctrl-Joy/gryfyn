// Notifications to Slack and Discord (incoming webhooks), driven by the session event log.
//
// An outbox: tick() reads session_events past a cursor, and in the same transaction as moving the cursor writes one
// `notifications` row per (event, channel). Rows are then sent, retried with backoff, and claimed with
// SKIP LOCKED, so a crash never loses one and several GRYFYN processes never send one twice (barring a crash
// between the POST and marking it sent: delivery is at least once).
//
// Which channels: GRYFYN_NOTIFY_DEFAULT for every session, plus the automation's `notify` for sessions it started.
// Channel URLs are secrets and live only in configuration (GRYFYN_NOTIFY_CHANNELS).
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';

export interface Channel { type: 'slack' | 'discord'; url: string }

const MAX_ATTEMPTS = 6;
const BATCH = 200;

interface Row { id: string; session_id: string; type: string; payload: Record<string, any> }

/** The message for an event, or null when the event is not worth a notification. */
export function describe(ev: Row, title: string): string | null {
  const p = ev.payload;
  const s = `"${title}" (${ev.session_id})`;
  switch (ev.type) {
    case 'agent.question': return `❓ GRYFYN needs an answer in ${s}: ${p.question}`;
    case 'agent.approval.requested': return `⏸️ GRYFYN is waiting for approval in ${s}: ${p.tool} ${p.input?.command ?? JSON.stringify(p.input ?? {})} (${p.reason ?? p.rule})`;
    case 'agent.run.ended':
      if (p.status === 'failed') return `⚠️ GRYFYN's agent failed in ${s}: ${p.stopReason}`;
      if (p.status === 'stopped' && /limit/.test(String(p.stopReason))) return `⚠️ GRYFYN's agent hit a limit in ${s}: ${p.stopReason}`;
      if (p.status === 'completed' && p.stopReason === 'blocked') return `🚧 GRYFYN is blocked in ${s}: ${p.summary ?? ''}`;
      return null;
    case 'delivery.finished': {
      const pr = p.pullRequest?.url ? ` ${p.pullRequest.url}` : '';
      if (p.status === 'ready') return `✅ Pull request ready for review from ${s}:${pr}`;
      if (p.status === 'needs_human') return `👀 Pull request needs a human from ${s}:${pr} (${p.reason ?? 'see the review'})`;
      if (p.status === 'failed') return `❌ Delivery failed in ${s}: ${p.reason ?? ''}`;
      if (p.status === 'no_changes') return `ℹ️ No changes to deliver from ${s}.`;
      return null;
    }
    case 'delivery.preview':
      if (p.status === 'live') return `🔍 Preview is live for ${s}: ${p.url ?? '(no public URL)'}`;
      if (p.status === 'failed') return `⚠️ Preview failed for ${s}: ${p.detail ?? ''}`;
      return null;
    case 'status':
      return p.status === 'failed' ? `❌ Session ${s} failed: ${p.reason ?? ''}` : null;
    default: return null;
  }
}

const slackEscape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The request body for a channel. Event text is untrusted: no mentions, no markup it could abuse. */
export function payloadFor(ch: Channel, text: string): Record<string, unknown> {
  if (ch.type === 'slack') return { text: slackEscape(text).slice(0, 3000), unfurl_links: false, unfurl_media: false };
  return { content: text.slice(0, 1900), allowed_mentions: { parse: [] } };
}

export class NotifyService {
  #db: Db;
  #cfg: Config;
  #fetch: typeof fetch;
  #running: Promise<unknown> | null = null;
  #again = false;

  constructor(opts: { db: Db; cfg: Config; fetch?: typeof fetch }) {
    this.#db = opts.db;
    this.#cfg = opts.cfg;
    this.#fetch = opts.fetch ?? fetch;
  }

  get enabled(): boolean { return Object.keys(this.#cfg.GRYFYN_NOTIFY_CHANNELS).length > 0; }

  /** Starts the cursor at the current end of the event log: history is never announced. */
  async init(): Promise<void> {
    await this.#db.query(`INSERT INTO notify_cursor (id, last_event) SELECT 1, COALESCE(max(id), 0) FROM session_events ON CONFLICT (id) DO NOTHING`);
  }

  /** Runs one tick soon; overlapping calls coalesce. */
  kick(): void {
    if (!this.enabled) return;
    if (this.#running) { this.#again = true; return; }
    this.#running = this.tick().catch(() => {}).finally(() => {
      this.#running = null;
      if (this.#again) { this.#again = false; this.kick(); }
    });
  }

  async settle(): Promise<void> { while (this.#running) await this.#running; }

  async tick(): Promise<{ queued: number; sent: number; failed: number }> {
    if (!this.enabled) return { queued: 0, sent: 0, failed: 0 };
    const queued = await this.#collect();
    const { sent, failed } = await this.#send();
    return { queued, sent, failed };
  }

  /** Moves the cursor over new session events, writing their notifications in the same transaction. */
  async #collect(): Promise<number> {
    const c = await this.#db.connect();
    let total = 0;
    try {
      await c.query('BEGIN');
      const { rows: [cur] } = await c.query('SELECT last_event FROM notify_cursor WHERE id = 1 FOR UPDATE');
      if (!cur) { await c.query('ROLLBACK'); return 0; }
      const { rows } = await c.query(
        `SELECT e.id, e.session_id, e.type, e.payload, s.title,
                (SELECT a.notify FROM automation_events x JOIN automations a ON a.id = x.automation_id
                 WHERE x.session_id = e.session_id ORDER BY x.id LIMIT 1) AS notify
         FROM session_events e JOIN sessions s ON s.id = e.session_id
         WHERE e.id > $1 ORDER BY e.id LIMIT $2`, [cur.last_event, BATCH]);
      for (const r of rows) {
        const text = describe(r, r.title);
        if (!text) continue;
        const channels = new Set([...this.#cfg.GRYFYN_NOTIFY_DEFAULT, ...(r.notify ?? [])].filter((n) => n in this.#cfg.GRYFYN_NOTIFY_CHANNELS));
        for (const ch of channels) {
          const res = await c.query(
            `INSERT INTO notifications (event_id, session_id, channel, text) VALUES ($1,$2,$3,$4) ON CONFLICT (event_id, channel) DO NOTHING`,
            [r.id, r.session_id, ch, text]);
          total += res.rowCount ?? 0;
        }
      }
      if (rows.length) await c.query('UPDATE notify_cursor SET last_event = $1 WHERE id = 1', [rows[rows.length - 1].id]);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    return total;
  }

  async #send(): Promise<{ sent: number; failed: number }> {
    // Claim due rows for a minute so another process skips them while this one sends.
    const { rows } = await this.#db.query(
      `UPDATE notifications SET next_at = now() + interval '60 seconds', attempts = attempts + 1
       WHERE id IN (SELECT id FROM notifications WHERE status = 'pending' AND next_at <= now() ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
       RETURNING id, channel, text, attempts`);
    let sent = 0, failed = 0;
    for (const r of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
      const ch = this.#cfg.GRYFYN_NOTIFY_CHANNELS[r.channel];
      let error: string | null = ch ? null : `channel ${r.channel} is no longer configured`;
      if (ch) {
        try {
          const res = await this.#fetch(ch.url, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payloadFor(ch, r.text)), signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`;
        } catch (err) { error = (err as Error).message; }
      }
      if (!error) {
        await this.#db.query(`UPDATE notifications SET status = 'sent', sent_at = now(), last_error = NULL WHERE id = $1`, [r.id]);
        sent++;
      } else {
        const final = !ch || r.attempts >= MAX_ATTEMPTS;
        await this.#db.query(
          `UPDATE notifications SET status = $2, last_error = $3, next_at = now() + make_interval(secs => $4) WHERE id = $1`,
          [r.id, final ? 'failed' : 'pending', error, 30 * 2 ** (r.attempts - 1)]);
        if (final) failed++;
      }
    }
    return { sent, failed };
  }
}
