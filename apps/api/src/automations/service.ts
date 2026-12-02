// Automations: triggers that turn outside events into GRYFYN sessions.
//
//   event ─► normalize/filter ─► dedupe (automation, key) ─► live session for the subject? ─► message it
//                                                         └─► queue ─► dispatch (≤ max_concurrent running,
//                                                                       ≤ max_runs_per_hour) ─► new session
//   tick: due schedules fire (compare-and-swap on next_run_at, so once across instances), started events whose
//   agent and delivery are finished become done, and queues drain.
//
// All state is in Postgres; dispatch takes a per-automation advisory lock, so several API processes can share it.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { AgentEngine } from '../agent/engine.ts';
import type { DeliveryService } from '../delivery/service.ts';
import { NavError, isMissingRoute, type NavClient } from '../nav/client.ts';
import { SessionError, type SessionService } from '../sessions/service.ts';
import { nextRun, parseCron } from './cron.ts';
import { hashSecret, renderFollowup, renderPrompt, scheduleEvent, triggerSchema, type Incoming, type Trigger } from './triggers.ts';

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  prompt: string;
  repoUrl: string | null;
  repoRef: string | null;
  notify: string[];
  /** Events run through the NAV Workflows pipeline (GRYFYN_PIPELINE_WORKFLOW) instead of directly. */
  pipeline: boolean;
  maxRunsPerHour: number;
  maxConcurrent: number;
  queueDepth: number;
  hasSecret: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationEvent {
  id: string;
  automationId: string;
  source: string;
  kind: string;
  subject: string | null;
  status: 'queued' | 'started' | 'messaged' | 'done' | 'skipped' | 'dropped' | 'failed';
  reason: string | null;
  title: string;
  sessionId: string | null;
  workflowRunId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Where a started event's session stands, and its outcome once the agent and any delivery have settled. */
export interface EventState {
  eventId: string;
  eventStatus: AutomationEvent['status'];
  sessionId: string | null;
  sessionStatus: string | null;
  lastRun: { status: string; stopReason: string | null } | null;
  delivery: { status: string; pullRequestUrl: string | null; reason: string | null } | null;
  settled: boolean;
  outcome: Outcome | null;
}
interface Outcome { status: 'done' | 'failed'; reason: string; pause?: boolean }

export const PIPELINE_TASK = 'error-to-pr';
/** Matches apps/pipeline's STATE_SIGNAL. */
export const PIPELINE_SIGNAL = 'gryfyn-state';

export const automationInput = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  trigger: triggerSchema,
  prompt: z.string().trim().min(1).max(20_000),
  repoUrl: z.string().min(1).nullable().optional(),
  repoRef: z.string().min(1).max(200).nullable().optional(),
  notify: z.array(z.string().min(1)).max(10).default([]),
  pipeline: z.boolean().default(false),
  maxRunsPerHour: z.number().int().min(1).max(1000).default(20),
  maxConcurrent: z.number().int().min(1).max(50).default(2),
  queueDepth: z.number().int().min(0).max(500).default(20),
}).strict();
export type AutomationInput = z.input<typeof automationInput>;
export const automationPatch = automationInput.partial().strict();

const COLS = `id, name, enabled, trigger, prompt, repo_url, repo_ref, notify, pipeline, max_runs_per_hour, max_concurrent, queue_depth,
  secret_hash IS NOT NULL AS has_secret, next_run_at, last_run_at, created_at, updated_at`;
const EV_COLS = 'id, automation_id, source, kind, subject, status, reason, title, session_id, workflow_run_id, created_at, started_at, finished_at';
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** An event with its session, latest agent run and delivery: what #assess decides on. */
const STATE_SQL = `SELECT e.id, e.status AS event_status, e.reason AS event_reason, e.session_id, e.started_at, e.workflow_run_id, e.signalled_at,
    s.status AS session_status, s.status_reason, r.status AS run_status, r.stop_reason,
    d.status AS delivery_status, d.status_reason AS delivery_reason, d.pr_url,
    (SELECT count(*)::int FROM agent_runs x WHERE x.session_id = e.session_id) AS runs
  FROM automation_events e
  LEFT JOIN sessions s ON s.id = e.session_id
  LEFT JOIN LATERAL (SELECT status, stop_reason FROM agent_runs WHERE session_id = e.session_id ORDER BY created_at DESC LIMIT 1) r ON true
  LEFT JOIN deliveries d ON d.session_id = e.session_id`;

function toAutomation(r: any): Automation {
  return {
    id: r.id, name: r.name, enabled: r.enabled, trigger: r.trigger, prompt: r.prompt, repoUrl: r.repo_url, repoRef: r.repo_ref,
    notify: r.notify, pipeline: r.pipeline, maxRunsPerHour: r.max_runs_per_hour, maxConcurrent: r.max_concurrent, queueDepth: r.queue_depth,
    hasSecret: r.has_secret, nextRunAt: iso(r.next_run_at), lastRunAt: iso(r.last_run_at), createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
  };
}
function toEvent(r: any): AutomationEvent {
  return {
    id: String(r.id), automationId: r.automation_id, source: r.source, kind: r.kind, subject: r.subject, status: r.status, reason: r.reason,
    title: r.title, sessionId: r.session_id, workflowRunId: r.workflow_run_id, createdAt: iso(r.created_at)!, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at),
  };
}

/** When a schedule fires next (null: never again). */
export function firstRun(t: Trigger, after: Date): Date | null {
  if (t.type !== 'schedule') return null;
  if (t.runAt) { const at = new Date(t.runAt); return at > after ? at : null; }
  return nextRun(parseCron(t.cron!), t.timezone, after);
}

export interface AutomationDeps {
  db: Db;
  cfg: Config;
  sessions: SessionService;
  engine: AgentEngine;
  delivery: DeliveryService;
  nav: NavClient;
}

export class AutomationService {
  #d: AutomationDeps;
  #inflight = new Set<Promise<unknown>>();

  constructor(d: AutomationDeps) { this.#d = d; }

  // ---- CRUD ------------------------------------------------------------------------------------------------

  async create(raw: unknown): Promise<{ automation: Automation; secret: string | null }> {
    const a = automationInput.parse(raw);
    this.#validate(a.trigger, a.repoUrl ?? null, a.notify, a.pipeline);
    const id = `aut_${randomBytes(8).toString('hex')}`;
    const secret = a.trigger.type === 'webhook' ? `gwh_${randomBytes(24).toString('base64url')}` : null;
    const next = firstRun(a.trigger, new Date());
    const { rows } = await this.#d.db.query(
      `INSERT INTO automations (id, name, enabled, trigger, prompt, repo_url, repo_ref, notify, max_runs_per_hour, max_concurrent, queue_depth, secret_hash, next_run_at, pipeline)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${COLS}`,
      [id, a.name, a.enabled, JSON.stringify(a.trigger), a.prompt, a.repoUrl ?? null, a.repoRef ?? null, a.notify, a.maxRunsPerHour, a.maxConcurrent,
        a.queueDepth, secret ? hashSecret(secret) : null, next, a.pipeline]);
    return { automation: toAutomation(rows[0]), secret };
  }

  #validate(t: Trigger, repoUrl: string | null, notify: string[], pipeline: boolean): void {
    if (pipeline && !this.#d.cfg.GRYFYN_PIPELINE_WORKFLOW) throw new SessionError(400, 'invalid_input', 'pipeline automations need GRYFYN_PIPELINE_WORKFLOW (the NAV workflow running apps/pipeline)');
    const unknown = notify.filter((n) => !(n in this.#d.cfg.GRYFYN_NOTIFY_CHANNELS));
    if (unknown.length) throw new SessionError(400, 'invalid_input', `unknown notification channel(s): ${unknown.join(', ')} (configure GRYFYN_NOTIFY_CHANNELS)`);
    if (t.type === 'sentry' && !repoUrl) throw new SessionError(400, 'invalid_input', 'a sentry automation needs repoUrl: the repository the errors come from');
  }

  async list(): Promise<Automation[]> {
    const { rows } = await this.#d.db.query(`SELECT ${COLS} FROM automations ORDER BY created_at`);
    return rows.map(toAutomation);
  }

  async get(id: string): Promise<Automation> {
    const { rows } = await this.#d.db.query(`SELECT ${COLS} FROM automations WHERE id = $1`, [id]);
    if (!rows[0]) throw new SessionError(404, 'not_found', `automation ${id} not found`);
    return toAutomation(rows[0]);
  }

  async update(id: string, raw: unknown): Promise<Automation> {
    const cur = await this.get(id);
    const p = automationPatch.parse(raw);
    const next = { ...cur, ...p, trigger: p.trigger ?? cur.trigger };
    if (p.trigger && p.trigger.type !== cur.trigger.type) throw new SessionError(400, 'invalid_input', 'the trigger type cannot change; create a new automation');
    this.#validate(next.trigger, next.repoUrl ?? null, next.notify, next.pipeline);
    const nextRunAt = p.trigger || (p.enabled && !cur.enabled) ? firstRun(next.trigger, new Date()) : cur.nextRunAt;
    const { rows } = await this.#d.db.query(
      `UPDATE automations SET name=$2, enabled=$3, trigger=$4, prompt=$5, repo_url=$6, repo_ref=$7, notify=$8, max_runs_per_hour=$9,
         max_concurrent=$10, queue_depth=$11, next_run_at=$12, pipeline=$13, updated_at=now() WHERE id=$1 RETURNING ${COLS}`,
      [id, next.name, next.enabled, JSON.stringify(next.trigger), next.prompt, next.repoUrl ?? null, next.repoRef ?? null, next.notify,
        next.maxRunsPerHour, next.maxConcurrent, next.queueDepth, nextRunAt, next.pipeline]);
    this.#background(this.dispatch(id));
    return toAutomation(rows[0]);
  }

  async remove(id: string): Promise<void> {
    const { rowCount } = await this.#d.db.query('DELETE FROM automations WHERE id = $1', [id]);
    if (!rowCount) throw new SessionError(404, 'not_found', `automation ${id} not found`);
  }

  async rotateSecret(id: string): Promise<string> {
    const a = await this.get(id);
    if (a.trigger.type !== 'webhook') throw new SessionError(400, 'invalid_input', 'only webhook automations have a secret');
    const secret = `gwh_${randomBytes(24).toString('base64url')}`;
    await this.#d.db.query('UPDATE automations SET secret_hash = $2, updated_at = now() WHERE id = $1', [id, hashSecret(secret)]);
    return secret;
  }

  async secretMatches(id: string, secret: string): Promise<boolean> {
    const { rows } = await this.#d.db.query('SELECT secret_hash = $2 AS ok FROM automations WHERE id = $1 AND secret_hash IS NOT NULL', [id, hashSecret(secret)]);
    return rows[0]?.ok === true;
  }

  async events(id: string, limit = 50): Promise<AutomationEvent[]> {
    await this.get(id);
    const { rows } = await this.#d.db.query(`SELECT ${EV_COLS} FROM automation_events WHERE automation_id = $1 ORDER BY id DESC LIMIT $2`, [id, Math.min(limit, 500)]);
    return rows.map(toEvent);
  }

  async enabledOfType(type: Trigger['type']): Promise<Automation[]> {
    const { rows } = await this.#d.db.query(`SELECT ${COLS} FROM automations WHERE enabled AND trigger->>'type' = $1 ORDER BY created_at`, [type]);
    return rows.map(toAutomation);
  }

  /** Records an event that was filtered out, so operators can see why nothing happened (not deduplicated). */
  async recordSkip(a: Automation, source: string, kind: string, reason: string): Promise<void> {
    await this.#d.db.query(
      `INSERT INTO automation_events (automation_id, source, kind, dedupe_key, status, reason, title, body, finished_at)
       VALUES ($1,$2,$3,$4,'skipped',$5,$6,'',now())`,
      [a.id, source, kind, `skip:${randomBytes(8).toString('hex')}`, reason.slice(0, 500), `${source} ${kind}`]);
  }

  // ---- ingest ----------------------------------------------------------------------------------------------

  /**
   * Accepts one normalized event for an automation. Returns the event row (an existing one for a redelivery).
   * A follow-up about a subject with a live session becomes a message to that session.
   */
  async ingest(a: Automation, e: Incoming): Promise<AutomationEvent> {
    const db = this.#d.db;
    const repoUrl = a.repoUrl ?? e.repoUrl;
    const { rows: [ins] } = await db.query(
      `INSERT INTO automation_events (automation_id, source, kind, dedupe_key, subject, status, title, body, repo_url, repo_ref)
       VALUES ($1,$2,$3,$4,$5,'queued',$6,$7,$8,$9) ON CONFLICT (automation_id, dedupe_key) DO NOTHING RETURNING ${EV_COLS}`,
      [a.id, e.source, e.kind, e.dedupeKey, e.subject, e.title, e.body, repoUrl, e.repoRef]);
    if (!ins) {
      const { rows } = await db.query(`SELECT ${EV_COLS} FROM automation_events WHERE automation_id = $1 AND dedupe_key = $2`, [a.id, e.dedupeKey]);
      return toEvent(rows[0]);
    }
    const ev = toEvent(ins);

    // A GitHub comment or CI failure on a GRYFYN pull request goes to the session that delivered it.
    const owner = await this.#liveSessionFor(a.id, e);
    if (owner) {
      if (e.followup === 'skip') return this.#finish(ev.id, 'skipped', `already handled by session ${owner}`, owner);
      try {
        await this.#message(owner, e);
        return this.#finish(ev.id, 'messaged', null, owner);
      } catch (err) {
        return this.#finish(ev.id, 'failed', `could not message session ${owner}: ${(err as Error).message}`, owner);
      }
    }

    // Queue depth: events beyond it are dropped, not delayed forever.
    const { rows: [q] } = await db.query(`SELECT count(*)::int AS n FROM automation_events WHERE automation_id = $1 AND status = 'queued' AND id <> $2`, [a.id, ev.id]);
    if (q.n >= a.queueDepth) return this.#finish(ev.id, 'dropped', `queue is full (${a.queueDepth} waiting)`);
    this.#background(this.dispatch(a.id));
    return ev;
  }

  async #finish(eventId: string, status: AutomationEvent['status'], reason: string | null, sessionId: string | null = null): Promise<AutomationEvent> {
    const { rows } = await this.#d.db.query(
      `UPDATE automation_events SET status = $2, reason = $3, session_id = COALESCE($4, session_id), finished_at = now() WHERE id = $1 RETURNING ${EV_COLS}`,
      [eventId, status, reason, sessionId]);
    return toEvent(rows[0]);
  }

  /** The session already working on this event's subject, pull request or branch, if it is still alive. */
  async #liveSessionFor(automationId: string, e: Incoming): Promise<string | null> {
    const db = this.#d.db;
    const alive = `SELECT 1 FROM sessions s WHERE s.id = x.session_id AND s.status NOT IN ('stopped','failed')`;
    if (e.pullRequestUrl || e.branch) {
      const { rows } = await db.query(
        `SELECT x.session_id FROM deliveries x WHERE (x.pr_url = $1 OR x.branch = $2) AND EXISTS (${alive}) ORDER BY x.updated_at DESC LIMIT 1`,
        [e.pullRequestUrl ?? null, e.branch ?? null]);
      if (rows[0]) return rows[0].session_id;
    }
    if (!e.subject) return null;
    const { rows } = await db.query(
      `SELECT x.session_id FROM automation_events x WHERE x.automation_id = $1 AND x.subject = $2 AND x.session_id IS NOT NULL
         AND x.status IN ('started','done','messaged') AND EXISTS (${alive}) ORDER BY x.id DESC LIMIT 1`,
      [automationId, e.subject]);
    return rows[0]?.session_id ?? null;
  }

  async #message(sessionId: string, e: Incoming): Promise<void> {
    const s = await this.#d.sessions.get(sessionId);
    if (s.status === 'paused') await this.#d.sessions.resume(sessionId);
    await this.#d.engine.postMessage(sessionId, e.author, renderFollowup(e));
  }

  // ---- dispatch --------------------------------------------------------------------------------------------

  /** Starts queued events while the automation is under its concurrency and hourly limits. */
  async dispatch(automationId: string): Promise<string[]> {
    const started: string[] = [];
    for (;;) {
      const next = await this.#claim(automationId);
      if (!next) return started;
      const { a, ev } = next;
      if (a.pipeline) {
        // The pipeline creates the session through /api/v1/pipeline; the idempotency key makes a retried start
        // (after a crash between NAV's answer and this update) return the same run.
        try {
          const run = await this.#d.nav.runWorkflowTask(this.#d.cfg.GRYFYN_PIPELINE_WORKFLOW!, PIPELINE_TASK,
            { eventId: String(ev.id), automation: a.name, title: ev.title }, `gryfyn-event-${ev.id}`);
          await this.#d.db.query('UPDATE automation_events SET workflow_run_id = $2, reason = NULL WHERE id = $1', [ev.id, run.id]);
          started.push(run.id);
        } catch (err) {
          // Back in the queue: the next tick tries again.
          await this.#d.db.query(`UPDATE automation_events SET status = 'queued', started_at = NULL, reason = $2 WHERE id = $1 AND status = 'started'`,
            [ev.id, `waiting: could not start the pipeline run: ${(err as Error).message}`.slice(0, 1000)]);
          return started;
        }
        continue;
      }
      try {
        const s = await this.#createSession(a, ev);
        await this.#d.db.query('UPDATE automation_events SET session_id = $2 WHERE id = $1', [ev.id, s.id]);
        started.push(s.id);
      } catch (err) {
        await this.#finish(String(ev.id), 'failed', `could not start a session: ${(err as Error).message}`);
      }
    }
  }

  #createSession(a: Automation, ev: { title: string; source: string; kind: string; body: string; repo_url: string | null; repo_ref: string | null }) {
    return this.#d.sessions.create({
      title: ev.title, prompt: renderPrompt(a, { source: ev.source as Incoming['source'], kind: ev.kind, body: ev.body }),
      repoUrl: ev.repo_url, repoRef: ev.repo_ref ?? a.repoRef ?? null,
    });
  }

  /** Under the automation's lock: the oldest queued event, marked started, if a slot and the hourly budget allow. */
  async #claim(automationId: string): Promise<{ a: Automation; ev: any } | null> {
    const c = await this.#d.db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(727004, hashtext($1))', [automationId]);
      const { rows: [ar] } = await c.query(`SELECT ${COLS} FROM automations WHERE id = $1`, [automationId]);
      if (!ar || !ar.enabled) { await c.query('ROLLBACK'); return null; }
      const a = toAutomation(ar);
      const { rows: [n] } = await c.query(
        `SELECT count(*) FILTER (WHERE status = 'started')::int AS running,
                count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour
         FROM automation_events WHERE automation_id = $1 AND started_at IS NOT NULL`, [automationId]);
      if (n.running >= a.maxConcurrent || n.hour >= a.maxRunsPerHour) { await c.query('ROLLBACK'); return null; }
      const { rows: [ev] } = await c.query(
        `UPDATE automation_events SET status = 'started', started_at = now()
         WHERE id = (SELECT id FROM automation_events WHERE automation_id = $1 AND status = 'queued' ORDER BY id LIMIT 1)
         RETURNING id, source, kind, title, body, repo_url, repo_ref`, [automationId]);
      await c.query('COMMIT');
      return ev ? { a, ev } : null;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  // ---- background tick -------------------------------------------------------------------------------------

  async tick(now = new Date()): Promise<{ fired: string[]; finished: string[] }> {
    const fired = await this.#fireSchedules(now);
    const finished = await this.#finishStarted();
    const { rows } = await this.#d.db.query(`SELECT DISTINCT automation_id FROM automation_events WHERE status = 'queued'`);
    for (const r of rows) await this.dispatch(r.automation_id).catch(() => {});
    return { fired, finished };
  }

  async #fireSchedules(now: Date): Promise<string[]> {
    const { rows } = await this.#d.db.query(`SELECT ${COLS} FROM automations WHERE enabled AND next_run_at <= $1`, [now]);
    const fired: string[] = [];
    for (const r of rows) {
      const a = toAutomation(r);
      const due = r.next_run_at as Date;
      const following = a.trigger.type === 'schedule' && a.trigger.cron ? firstRun(a.trigger, now) : null;
      // Compare-and-swap: only the instance that moves next_run_at fires this occurrence.
      const { rowCount } = await this.#d.db.query(
        'UPDATE automations SET next_run_at = $3, last_run_at = $2, updated_at = now() WHERE id = $1 AND next_run_at = $2', [a.id, due, following]);
      if (!rowCount) continue;
      await this.ingest(a, scheduleEvent(a.name, due));
      fired.push(a.id);
    }
    return fired;
  }

  /** A started event is done once its session's agent has stopped and its delivery has settled. */
  async #finishStarted(): Promise<string[]> {
    const { rows } = await this.#d.db.query(`${STATE_SQL} WHERE e.status = 'started'`);
    const done: string[] = [];
    for (const r of rows) {
      let outcome: Outcome | null;
      if (r.workflow_run_id) {
        // The pipeline owns this event and reports its outcome; step in only if its run ended without doing so.
        outcome = await this.#orphanedPipeline(r.workflow_run_id);
        // Its outcome is ready: wake a run waiting for it (NAV with workflow signals) instead of letting it poll.
        if (!outcome && !r.signalled_at && this.#assess(r).outcome) await this.#signal(String(r.id), r.workflow_run_id);
      } else {
        const a = this.#assess(r);
        if (a.startAgent) await this.#d.engine.start(r.session_id).catch(() => {});
        outcome = a.outcome;
      }
      if (outcome && await this.#apply(r.id, r.session_id, outcome)) done.push(String(r.id));
    }
    return done;
  }

  /** Signals once; a NAV without signals (or a finished run) is not an error: the pipeline polls then. */
  async #signal(eventId: string, runId: string): Promise<void> {
    try {
      await this.#d.nav.signalWorkflowRun(runId, PIPELINE_SIGNAL, { eventId });
    } catch (err) {
      if (!isMissingRoute(err) && !(err instanceof NavError && err.status === 409)) return; // retried next tick
    }
    await this.#d.db.query('UPDATE automation_events SET signalled_at = now() WHERE id = $1', [eventId]);
  }

  async #orphanedPipeline(runId: string): Promise<Outcome | null> {
    const run = await this.#d.nav.getWorkflowRun(runId).catch(() => null);
    if (!run || !['succeeded', 'failed', 'canceled'].includes(run.status)) return null;
    return { status: 'failed', reason: `pipeline run ${runId} ${run.status}${run.error ? `: ${run.error}` : ''} without reporting an outcome` };
  }

  #assess(r: any): { outcome: Outcome | null; startAgent: boolean } {
    const none = { outcome: null, startAgent: false };
    if (!r.session_id) {
      // Claimed, but the process died before the session was created (pipeline events wait for the pipeline).
      if (!r.workflow_run_id && Date.now() - r.started_at.getTime() > 5 * 60_000) return { outcome: { status: 'failed', reason: 'session was never created' }, startAgent: false };
      return none;
    }
    if (!r.session_status) return { outcome: { status: 'failed', reason: 'session deleted' }, startAgent: false };
    if (r.session_status === 'failed' || r.session_status === 'stopped') {
      return { outcome: { status: r.session_status === 'failed' ? 'failed' : 'done', reason: `session ${r.session_status}${r.status_reason ? `: ${r.status_reason}` : ''}` }, startAgent: false };
    }
    if (r.session_status === 'ready' && r.runs === 0) {
      if (!this.#d.engine.available) return { outcome: { status: 'done', reason: 'no agent is configured (ANTHROPIC_API_KEY); the workspace is ready for a human' }, startAgent: false };
      return { outcome: null, startAgent: !this.#d.cfg.GRYFYN_AGENT_AUTOSTART };
    }
    if (r.session_status === 'ready' && r.run_status && !['queued', 'running', 'waiting_approval'].includes(r.run_status)
      && !['exporting', 'pushing', 'reviewing', 'fixing'].includes(r.delivery_status ?? '')) {
      const d = r.delivery_status as string | null;
      const reason = d ? `delivery ${d}${r.pr_url ? ` ${r.pr_url}` : ''}${r.delivery_reason ? `: ${r.delivery_reason}` : ''}` : `agent ${r.run_status}: ${r.stop_reason}`;
      return { outcome: { status: 'done', reason, pause: d === 'ready' || d === 'no_changes' }, startAgent: false };
    }
    return none;
  }

  /** Finishes a started event once; a clean finish pauses the session (the snapshot keeps the workspace). */
  async #apply(eventId: string, sessionId: string | null, o: Outcome): Promise<boolean> {
    const { rowCount } = await this.#d.db.query(
      `UPDATE automation_events SET status = $2, reason = $3, finished_at = now() WHERE id = $1 AND status = 'started'`, [eventId, o.status, o.reason.slice(0, 1000)]);
    if (!rowCount) return false;
    if (o.pause && sessionId && this.#d.cfg.GRYFYN_AUTOMATION_PAUSE_DONE) await this.#d.sessions.pause(sessionId).catch(() => {});
    return true;
  }

  // ---- pipeline API (called by apps/pipeline on NAV Workflows) ---------------------------------------------

  async #pipelineEvent(eventId: string): Promise<any> {
    if (!/^\d+$/.test(eventId)) throw new SessionError(404, 'not_found', `event ${eventId} not found`);
    const { rows: [r] } = await this.#d.db.query(`${STATE_SQL} WHERE e.id = $1`, [eventId]);
    if (!r || !r.workflow_run_id) throw new SessionError(404, 'not_found', `pipeline event ${eventId} not found`);
    return r;
  }

  /** Step 1: the event's session, created once (repeat calls return the same one). */
  async pipelineSession(eventId: string): Promise<{ sessionId: string; created: boolean }> {
    await this.#pipelineEvent(eventId);
    const c = await this.#d.db.connect();
    try {
      await c.query('BEGIN');
      const { rows: [ev] } = await c.query(
        `SELECT e.id, e.status, e.session_id, e.title, e.source, e.kind, e.body, e.repo_url, e.repo_ref, e.automation_id FROM automation_events e WHERE e.id = $1 FOR UPDATE`, [eventId]);
      if (ev.session_id) { await c.query('COMMIT'); return { sessionId: ev.session_id, created: false }; }
      if (ev.status !== 'started') throw new SessionError(409, 'invalid_state', `event ${eventId} is ${ev.status}`);
      const a = await this.get(ev.automation_id);
      const s = await this.#createSession(a, ev);
      await c.query('UPDATE automation_events SET session_id = $2 WHERE id = $1', [eventId, s.id]);
      await c.query('COMMIT');
      return { sessionId: s.id, created: true };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  /** Step 2 (polled): where the session stands; `settled` once there is an outcome to report. */
  async pipelineState(eventId: string): Promise<EventState> {
    const r = await this.#pipelineEvent(eventId);
    const a = r.event_status === 'started' ? this.#assess(r) : { outcome: { status: r.event_status === 'failed' ? 'failed' : 'done', reason: r.event_reason ?? r.event_status } as Outcome, startAgent: false };
    if (a.startAgent) await this.#d.engine.start(r.session_id).catch(() => {});
    return {
      eventId: String(r.id), eventStatus: r.event_status, sessionId: r.session_id, sessionStatus: r.session_status ?? null,
      lastRun: r.run_status ? { status: r.run_status, stopReason: r.stop_reason } : null,
      delivery: r.delivery_status ? { status: r.delivery_status, pullRequestUrl: r.pr_url, reason: r.delivery_reason } : null,
      settled: !!a.outcome, outcome: a.outcome,
    };
  }

  /**
   * Step 3: the pipeline reports the end. GRYFYN's own assessment wins when it has one; otherwise (the pipeline gave
   * up, e.g. timed out) the pipeline's status and reason are recorded. Idempotent.
   */
  async pipelineFinish(eventId: string, input: { status: 'done' | 'failed'; reason: string }): Promise<AutomationEvent> {
    const r = await this.#pipelineEvent(eventId);
    if (r.event_status === 'started') {
      const own = this.#assess(r).outcome;
      await this.#apply(String(r.id), r.session_id, own ?? { status: input.status, reason: `pipeline: ${input.reason}` });
    }
    const { rows } = await this.#d.db.query(`SELECT ${EV_COLS} FROM automation_events WHERE id = $1`, [eventId]);
    return toEvent(rows[0]);
  }

  /** "Run now": a manual event that bypasses the trigger but not the limits. */
  async runNow(id: string): Promise<AutomationEvent> {
    const a = await this.get(id);
    return this.ingest(a, scheduleEvent(a.name, new Date(), true));
  }

  #background(p: Promise<unknown>): void {
    const t = p.catch(() => {}).finally(() => this.#inflight.delete(t));
    this.#inflight.add(t);
  }

  async settle(): Promise<void> {
    while (this.#inflight.size) await Promise.all([...this.#inflight]);
  }
}
