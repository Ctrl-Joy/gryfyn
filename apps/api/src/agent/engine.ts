// GRYFYN's agent engine: a plan → act → observe loop over the Messages API, executing tools in the session's
// NAV workspace.
//
// Durability: the transcript is append-only in Postgres and every turn is persisted before the next begins, so a
// run can be resumed by any GRYFYN process. A run is driven by whichever process holds its lease; the reconciler
// picks up runs whose lease expired. A non-idempotent tool that was executing when a process died is reported to
// the model as "effect unknown" instead of being re-run.
//
// Control: humans can message the agent (delivered at the next turn boundary), approve or deny gated actions,
// take over (the run yields after the current step) or stop it. Hard limits: turns, output tokens, the session
// deadline, per-command timeouts.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Db } from '../db.ts';
import type { NavClient } from '../nav/client.ts';
import { appendEvent } from '../sessions/events.ts';
import { SessionError, type SessionService } from '../sessions/service.ts';
import { SANDBOX_REPO_DIR } from '../git/transfer.ts';
import { isTransientModelError, type Message, type MessageParam, type ModelClient } from './model.ts';
import type { ApprovalPolicy } from './policy.ts';
import { firstUserMessage } from './prompt.ts';
import { IDEMPOTENT_TOOLS, inputSchemas, runSandboxTool, type ToolContext, type ToolName } from './tools.ts';

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'yielded' | 'stopped' | 'failed';
const ACTIVE_RUN: RunStatus[] = ['queued', 'running', 'waiting_approval'];

export interface AgentRun {
  id: string; sessionId: string; status: RunStatus; stopReason: string | null; model: string; turns: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; maxTurns: number; maxOutputTokens: number;
  createdAt: string; updatedAt: string; endedAt: string | null; summary: string | null;
}

export interface EngineConfig {
  maxTurns: number;
  maxOutputTokens: number;
  execTimeoutSeconds: number;
  /** How long a process may hold a run without renewing (renewed every turn and while a tool runs). */
  leaseSeconds: number;
  /** Identifies this process in leases. */
  ownerId: string;
}

type ContentBlock = Message['content'][number];
type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>;
type ToolResultParam = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
type End = { status: Exclude<RunStatus, 'queued' | 'running' | 'waiting_approval'>; reason: string; summary?: string | null };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRun(r: any): AgentRun {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: r.id, sessionId: r.session_id, status: r.status, stopReason: r.stop_reason, model: r.model, turns: r.turns,
    inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cacheReadTokens: Number(r.cache_read_tokens),
    maxTurns: r.max_turns, maxOutputTokens: Number(r.max_output_tokens), createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
    endedAt: iso(r.ended_at), summary: r.summary,
  };
}

const newId = (prefix: string) => prefix + randomBytes(10).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(14, '0').slice(0, 14);

/** Keeps event payloads small: large tool inputs (file contents) are summarised, not copied. */
function summarizeInput(name: string, input: unknown): Record<string, unknown> {
  const i = (input ?? {}) as Record<string, unknown>;
  const clip = (v: unknown, n = 2000) => (typeof v === 'string' && v.length > n ? v.slice(0, n) + `… (${v.length} chars)` : v);
  if (name === 'write_file') return { path: i.path, bytes: typeof i.content === 'string' ? Buffer.byteLength(i.content) : null };
  if (name === 'edit_file') return { path: i.path, old_str: clip(i.old_str, 500), new_str: clip(i.new_str, 500), replace_all: i.replace_all };
  return Object.fromEntries(Object.entries(i).map(([k, v]) => [k, clip(v)]));
}

export class AgentEngine {
  readonly #db: Db;
  readonly #nav: NavClient;
  readonly #sessions: SessionService;
  readonly #model: ModelClient | null;
  readonly #policy: ApprovalPolicy;
  readonly #cfg: EngineConfig;
  readonly #aborts = new Map<string, AbortController>();
  /** Per-session record of file hashes the agent has seen, for edit staleness checks. */
  readonly #seen = new Map<string, Map<string, string>>();
  readonly #inflight = new Set<Promise<unknown>>();

  constructor(deps: { db: Db; nav: NavClient; sessions: SessionService; model: ModelClient | null; policy: ApprovalPolicy; cfg: EngineConfig }) {
    this.#db = deps.db; this.#nav = deps.nav; this.#sessions = deps.sessions; this.#model = deps.model;
    this.#policy = deps.policy; this.#cfg = deps.cfg;
  }

  get available(): boolean { return this.#model !== null; }

  #background(p: Promise<unknown>): void {
    const tracked = p.catch(() => {}).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  async settle(): Promise<void> { while (this.#inflight.size) await Promise.all([...this.#inflight]); }

  /** Aborts the active run of a session that is being stopped (its workspace is going away). */
  async abortSession(sessionId: string): Promise<void> {
    const active = await this.activeRun(sessionId);
    if (active) this.#aborts.get(active.id)?.abort();
  }

  /** Aborts every model call and tool wait in this process (shutdown). Leases expire and another process resumes. */
  abortAll(): void { for (const ac of this.#aborts.values()) ac.abort(); }

  // ---- queries -----------------------------------------------------------------------------------------------

  async getRun(id: string): Promise<AgentRun> {
    const { rows } = await this.#db.query('SELECT * FROM agent_runs WHERE id = $1', [id]);
    if (!rows[0]) throw new SessionError(404, 'not_found', `run ${id} not found`);
    return toRun(rows[0]);
  }

  async listRuns(sessionId: string): Promise<AgentRun[]> {
    const { rows } = await this.#db.query('SELECT * FROM agent_runs WHERE session_id = $1 ORDER BY created_at', [sessionId]);
    return rows.map(toRun);
  }

  async activeRun(sessionId: string): Promise<AgentRun | null> {
    const { rows } = await this.#db.query('SELECT * FROM agent_runs WHERE session_id = $1 AND status = ANY($2)', [sessionId, ACTIVE_RUN]);
    return rows[0] ? toRun(rows[0]) : null;
  }

  async transcript(sessionId: string): Promise<MessageParam[]> {
    // Content is stored exactly as the API returned or accepted it, so it round-trips as a message param.
    const { rows } = await this.#db.query<{ role: 'user' | 'assistant'; content: unknown }>(
      'SELECT role, content FROM agent_messages WHERE session_id = $1 ORDER BY seq', [sessionId]);
    return rows.map((r) => ({ role: r.role, content: r.content }) as MessageParam);
  }

  async plan(sessionId: string): Promise<{ steps: unknown[]; updatedAt: string } | null> {
    const { rows } = await this.#db.query('SELECT steps, updated_at FROM agent_plans WHERE session_id = $1', [sessionId]);
    return rows[0] ? { steps: rows[0].steps, updatedAt: rows[0].updated_at.toISOString() } : null;
  }

  async approvals(sessionId: string, status?: string): Promise<unknown[]> {
    const { rows } = await this.#db.query(
      `SELECT id, run_id, tool_use_id, kind, request, reason, status, decided_by, decision_note, created_at, decided_at
       FROM approvals WHERE session_id = $1 ${status ? 'AND status = $2' : ''} ORDER BY created_at`, status ? [sessionId, status] : [sessionId]);
    return rows.map((r) => ({
      id: r.id, runId: r.run_id, toolUseId: r.tool_use_id, kind: r.kind, request: r.request, reason: r.reason, status: r.status,
      decidedBy: r.decided_by, decisionNote: r.decision_note, createdAt: r.created_at.toISOString(), decidedAt: r.decided_at?.toISOString() ?? null,
    }));
  }

  // ---- commands from humans ------------------------------------------------------------------------------------

  /** Starts a run on a ready session. `text` becomes the next user message (the task itself for the first run). */
  async startRun(sessionId: string, opts: { text?: string; author?: string } = {}): Promise<AgentRun> {
    if (!this.#model) throw new SessionError(503, 'agent_unavailable', 'no model is configured (set ANTHROPIC_API_KEY)');
    const session = await this.#sessions.get(sessionId);
    if (session.status !== 'ready') throw new SessionError(409, 'invalid_state', `session is ${session.status}; the agent starts on a ready session`);
    const history = await this.transcript(sessionId);
    let text: string;
    if (history.length === 0) {
      const repo = await this.#db.query("SELECT payload FROM session_events WHERE session_id = $1 AND type = 'repo.ready' ORDER BY id DESC LIMIT 1", [sessionId]);
      text = firstUserMessage({ prompt: session.prompt, repoUrl: session.repoUrl, repoRef: session.repoRef, head: repo.rows[0]?.payload?.head ?? null });
      if (opts.text) text += `\n\nMessage from the human (${opts.author ?? 'user'}): ${opts.text}`;
    } else {
      if (!opts.text) throw new SessionError(400, 'invalid_input', 'a message is required to continue the session');
      text = `Message from the human (${opts.author ?? 'user'}): ${opts.text}`;
    }

    const id = newId('run_');
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agent_runs (id, session_id, status, model, max_turns, max_output_tokens) VALUES ($1, $2, 'queued', $3, $4, $5)`,
        [id, sessionId, this.#model.model, this.#cfg.maxTurns, this.#cfg.maxOutputTokens]);
      await this.#appendMessage(client, sessionId, id, 'user', [{ type: 'text', text }]);
      await client.query('UPDATE sessions SET agent_control = NULL WHERE id = $1', [sessionId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      if ((err as { code?: string }).code === '23505') throw new SessionError(409, 'run_active', 'the agent is already working on this session');
      throw err;
    } finally {
      client.release();
    }
    await this.#sessions.markRunning(sessionId).catch(async (err) => {
      await this.#endRun(id, { status: 'failed', reason: `session not ready: ${(err as Error).message}` });
      throw err;
    });
    await appendEvent(this.#db, sessionId, 'agent.run.started', { runId: id, model: this.#model.model, trigger: history.length ? 'message' : 'task' });
    this.#background(this.drive(id));
    return this.getRun(id);
  }

  /** A human message: queued for the active run, or starts a new run when the agent is idle. */
  async sendMessage(sessionId: string, body: string, author = 'user'): Promise<{ delivery: 'queued' | 'started'; runId: string }> {
    const active = await this.activeRun(sessionId);
    if (active) {
      await this.#db.query('INSERT INTO agent_inbox (session_id, author, body) VALUES ($1, $2, $3)', [sessionId, author, body]);
      await appendEvent(this.#db, sessionId, 'human.message', { author, body, delivery: 'queued', runId: active.id });
      return { delivery: 'queued', runId: active.id };
    }
    await appendEvent(this.#db, sessionId, 'human.message', { author, body, delivery: 'started' });
    const run = await this.startRun(sessionId, { text: body, author });
    return { delivery: 'started', runId: run.id };
  }

  /** Takeover ('yield': the agent finishes its current step, then hands over) or 'stop' (abort now). */
  async requestControl(sessionId: string, action: 'yield' | 'stop'): Promise<{ run: AgentRun | null }> {
    await this.#sessions.get(sessionId);
    const active = await this.activeRun(sessionId);
    if (!active) return { run: null };
    await this.#db.query('UPDATE sessions SET agent_control = $2 WHERE id = $1', [sessionId, action]);
    await appendEvent(this.#db, sessionId, action === 'yield' ? 'human.takeover_requested' : 'human.stop_requested', { runId: active.id });
    if (action === 'stop') this.#aborts.get(active.id)?.abort();
    // A run waiting for approval holds no lease: settle it here.
    if (active.status === 'waiting_approval') {
      await this.#db.query("UPDATE approvals SET status = 'expired', decided_at = now() WHERE run_id = $1 AND status = 'pending'", [active.id]);
      await this.#finish(active.id, sessionId, action === 'yield'
        ? { status: 'yielded', reason: 'human took over' } : { status: 'stopped', reason: 'stopped by human' });
    }
    return { run: await this.getRun(active.id) };
  }

  async decideApproval(approvalId: string, decision: 'approve' | 'deny', by = 'user', note?: string): Promise<unknown> {
    const { rows } = await this.#db.query(
      `UPDATE approvals SET status = $2, decided_by = $3, decision_note = $4, decided_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING session_id, run_id`,
      [approvalId, decision === 'approve' ? 'approved' : 'denied', by, note ?? null]);
    if (!rows[0]) throw new SessionError(409, 'not_pending', `approval ${approvalId} is not pending`);
    const { session_id: sessionId, run_id: runId } = rows[0];
    await appendEvent(this.#db, sessionId, 'approval.decided', { approvalId, decision, by, note: note ?? null });
    const pending = await this.#db.query("SELECT 1 FROM approvals WHERE run_id = $1 AND status = 'pending'", [runId]);
    if (!pending.rowCount) {
      const resumed = await this.#db.query("UPDATE agent_runs SET status = 'running', updated_at = now() WHERE id = $1 AND status = 'waiting_approval'", [runId]);
      if (resumed.rowCount) this.#background(this.drive(runId));
    }
    return (await this.approvals(sessionId)).find((a) => (a as { id: string }).id === approvalId);
  }

  // ---- the loop ------------------------------------------------------------------------------------------------

  async #acquireLease(runId: string): Promise<boolean> {
    const { rowCount } = await this.#db.query(
      `UPDATE agent_runs SET lease_owner = $2, lease_until = now() + make_interval(secs => $3), updated_at = now(),
         status = CASE WHEN status = 'queued' THEN 'running' ELSE status END
       WHERE id = $1 AND status IN ('queued','running')
         AND (lease_owner IS NULL OR lease_owner = $2 OR lease_until < now())`,
      [runId, this.#cfg.ownerId, this.#cfg.leaseSeconds]);
    return rowCount === 1;
  }

  async #renewLease(runId: string): Promise<void> {
    await this.#db.query('UPDATE agent_runs SET lease_until = now() + make_interval(secs => $3) WHERE id = $1 AND lease_owner = $2',
      [runId, this.#cfg.ownerId, this.#cfg.leaseSeconds]);
  }

  /** Drives a run until it ends, waits for approval, or this process loses its lease. Safe to call repeatedly. */
  async drive(runId: string): Promise<void> {
    if (!this.#model) return;
    if (!(await this.#acquireLease(runId))) return;
    const ac = new AbortController();
    this.#aborts.set(runId, ac);
    try {
      for (;;) {
        await this.#renewLease(runId);
        const run = await this.getRun(runId);
        if (run.status !== 'running') return;
        const { rows: [s] } = await this.#db.query('SELECT status, agent_control, deadline_at, sandbox_id, repo_url FROM sessions WHERE id = $1', [run.sessionId]);
        if (s.status !== 'running') { await this.#endRun(runId, { status: 'stopped', reason: `session ${s.status}` }); return; }
        if (s.agent_control === 'stop') { await this.#finish(runId, run.sessionId, { status: 'stopped', reason: 'stopped by human' }); return; }

        const history = await this.transcript(run.sessionId);
        const last = history.at(-1);
        const toolUses = last?.role === 'assistant' && Array.isArray(last.content)
          ? (last.content as ContentBlock[]).filter((b): b is ToolUse => b.type === 'tool_use') : [];

        if (toolUses.length) {
          const outcome = await this.#handleTools(run, s.sandbox_id, s.repo_url ? SANDBOX_REPO_DIR : '/workspace', toolUses, ac.signal);
          if (outcome === 'wait') return;
          if (outcome) { await this.#finish(runId, run.sessionId, outcome); return; }
          continue;
        }
        if (last?.role === 'assistant') {
          // Crashed after storing a final answer but before ending the run.
          await this.#finish(runId, run.sessionId, { status: 'completed', reason: 'end_turn', summary: textOf(last.content as ContentBlock[]) });
          return;
        }

        // Turn boundary: honour takeover and limits before calling the model again.
        if (s.agent_control === 'yield') { await this.#finish(runId, run.sessionId, { status: 'yielded', reason: 'human took over' }); return; }
        if (run.turns >= run.maxTurns) { await this.#finish(runId, run.sessionId, { status: 'stopped', reason: `turn limit (${run.maxTurns}) reached` }); return; }
        if (run.outputTokens >= run.maxOutputTokens) { await this.#finish(runId, run.sessionId, { status: 'stopped', reason: `output token budget (${run.maxOutputTokens}) reached` }); return; }
        if (s.deadline_at.getTime() < Date.now()) { await this.#finish(runId, run.sessionId, { status: 'stopped', reason: 'session deadline reached' }); return; }

        const message = await this.#callModel(run, history, ac.signal);
        if (!message) return; // aborted or failed (already recorded)
        const end = await this.#recordTurn(run, message);
        if (end) { await this.#finish(runId, run.sessionId, end); return; }
      }
    } catch (err) {
      if (err instanceof LeaseLost) return; // another process owns the run now
      if (ac.signal.aborted) {
        const run = await this.getRun(runId).catch(() => null);
        const { rows } = await this.#db.query('SELECT agent_control FROM sessions WHERE id = $1', [run?.sessionId]);
        if (run && rows[0]?.agent_control === 'stop') await this.#finish(runId, run.sessionId, { status: 'stopped', reason: 'stopped by human' });
        else if (run) {
          const st = await this.#sessions.get(run.sessionId).catch(() => null);
          if (st && st.status !== 'running') await this.#endRun(runId, { status: 'stopped', reason: `session ${st.status}` });
        }
        // Otherwise this process is shutting down: keep the run 'running' and let the lease expire.
        return;
      }
      const run = await this.getRun(runId).catch(() => null);
      if (run) await this.#finish(runId, run.sessionId, { status: 'failed', reason: `engine error: ${(err as Error).message}`.slice(0, 2000) });
      throw err;
    } finally {
      this.#aborts.delete(runId);
    }
  }

  async #callModel(run: AgentRun, history: MessageParam[], signal: AbortSignal): Promise<Message | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#model!.createMessage(history, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        if (isTransientModelError(err) && attempt < 4) {
          await appendEvent(this.#db, run.sessionId, 'agent.model_retry', { runId: run.id, attempt, error: (err as Error).message.slice(0, 500) });
          await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
          await this.#renewLease(run.id);
          continue;
        }
        await this.#finish(run.id, run.sessionId, { status: 'failed', reason: `model error: ${(err as Error).message}`.slice(0, 2000) });
        return null;
      }
    }
  }

  /** Persists an assistant turn and its usage; returns an End if the turn ends the run. */
  async #recordTurn(run: AgentRun, message: Message): Promise<End | null> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const u = message.usage;
      // Only the lease holder may write: another process may have taken the run over while this call was in flight.
      const owned = await client.query(
        `UPDATE agent_runs SET turns = turns + 1, input_tokens = input_tokens + $2, output_tokens = output_tokens + $3,
           cache_read_tokens = cache_read_tokens + $4, updated_at = now() WHERE id = $1 AND lease_owner = $5 AND status = 'running'`,
        [run.id, (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, this.#cfg.ownerId]);
      if (owned.rowCount !== 1) { await client.query('ROLLBACK'); throw new LeaseLost(); }
      await this.#appendMessage(client, run.sessionId, run.id, 'assistant', message.content);
      await client.query('COMMIT');
    } catch (err) {
      if (!(err instanceof LeaseLost)) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    for (const b of message.content) {
      if (b.type === 'text' && b.text.trim()) await appendEvent(this.#db, run.sessionId, 'agent.message', { runId: run.id, text: b.text });
      else if (b.type === 'tool_use') await appendEvent(this.#db, run.sessionId, 'agent.tool_call', { runId: run.id, toolUseId: b.id, name: b.name, input: summarizeInput(b.name, b.input) });
      else if (b.type === 'compaction') await appendEvent(this.#db, run.sessionId, 'agent.context_compacted', { runId: run.id });
      else if (b.type === 'fallback') await appendEvent(this.#db, run.sessionId, 'agent.model_fallback', { runId: run.id, from: b.from?.model, to: b.to?.model });
    }
    await appendEvent(this.#db, run.sessionId, 'agent.usage', {
      runId: run.id, model: message.model, stopReason: message.stop_reason,
      inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens, cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    });

    const hasTools = message.content.some((b) => b.type === 'tool_use');
    switch (message.stop_reason) {
      case 'refusal':
        return { status: 'failed', reason: `model declined (${message.stop_details?.category ?? 'unspecified'})` };
      case 'max_tokens':
        if (hasTools) {
          // A tool input cut off mid-stream must not run: answer every call with an error and let the model retry smaller.
          const results = message.content.filter((b): b is ToolUse => b.type === 'tool_use').map((t) => ({
            type: 'tool_result' as const, tool_use_id: t.id, is_error: true,
            content: 'Your response hit the output limit and this tool input was cut off, so it was not run. Retry with a smaller input (for example, edit a large file in several smaller edits).',
          }));
          await this.#appendMessageTx(run.sessionId, run.id, 'user', results);
          return null;
        }
        return { status: 'stopped', reason: 'output limit reached without a tool call' };
      case 'pause_turn':
        return null;
      default:
        if (hasTools) return null;
        return { status: 'completed', reason: 'end_turn', summary: textOf(message.content) };
    }
  }

  /** Runs (or gates) the tools of the last assistant turn. Returns 'wait' for approvals, an End, or null to continue. */
  async #handleTools(run: AgentRun, sandboxId: string | null, baseDir: string, toolUses: ToolUse[], signal: AbortSignal): Promise<End | 'wait' | null> {
    // 1. Approvals: gated calls need a decision before anything in this turn runs.
    const decisions = new Map<string, { status: string; note: string | null }>();
    let waiting = false;
    for (const tu of toolUses) {
      const verdict = (tu.name in inputSchemas) ? this.#policy.check(tu.name as ToolName, tu.input) : { needsApproval: false };
      if (!verdict.needsApproval) continue;
      const { rows } = await this.#db.query('SELECT status, decision_note FROM approvals WHERE tool_use_id = $1', [tu.id]);
      if (rows[0]) { decisions.set(tu.id, { status: rows[0].status, note: rows[0].decision_note }); if (rows[0].status === 'pending') waiting = true; continue; }
      const approvalId = newId('apr_');
      await this.#db.query(
        `INSERT INTO approvals (id, session_id, run_id, tool_use_id, kind, request, reason) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [approvalId, run.sessionId, run.id, tu.id, `tool:${tu.name}`, { tool: tu.name, input: summarizeInput(tu.name, tu.input) }, verdict.reason]);
      await appendEvent(this.#db, run.sessionId, 'approval.requested', { approvalId, runId: run.id, tool: tu.name, input: summarizeInput(tu.name, tu.input), reason: verdict.reason, rule: verdict.ruleId });
      waiting = true;
    }
    if (waiting) {
      await this.#db.query("UPDATE agent_runs SET status = 'waiting_approval', lease_owner = NULL, lease_until = NULL, updated_at = now() WHERE id = $1", [run.id]);
      await appendEvent(this.#db, run.sessionId, 'agent.waiting_approval', { runId: run.id });
      return 'wait';
    }

    // 2. Calls that started but never finished (this or another process died mid-tool).
    const { rows: startedRows } = await this.#db.query(
      `SELECT payload->>'toolUseId' AS id, bool_or(type = 'agent.tool_result') AS finished FROM session_events
       WHERE session_id = $1 AND type IN ('agent.tool_started','agent.tool_result') AND payload->>'toolUseId' = ANY($2)
       GROUP BY 1`, [run.sessionId, toolUses.map((t) => t.id)]);
    const interrupted = new Set(startedRows.filter((r) => !r.finished).map((r) => r.id as string));

    // 3. Execute in order (sequential: later calls may depend on earlier ones' effects).
    let seen = this.#seen.get(run.sessionId);
    if (!seen) { seen = new Map(); this.#seen.set(run.sessionId, seen); }
    const results: ToolResultParam[] = [];
    let end: End | null = null;
    for (const tu of toolUses) {
      if (signal.aborted) throw new Error('aborted');
      const name = tu.name as ToolName;
      const result = (content: string, isError = false) => results.push({ type: 'tool_result', tool_use_id: tu.id, content, ...(isError ? { is_error: true } : {}) });
      if (!(name in inputSchemas)) { result(`unknown tool ${tu.name}`, true); continue; }
      if (interrupted.has(tu.id) && !IDEMPOTENT_TOOLS.has(name)) {
        result('GRYFYN restarted while this call was running, so its effect is unknown. Inspect the workspace (git status, file contents) before retrying it.', true);
        await appendEvent(this.#db, run.sessionId, 'agent.tool_result', { runId: run.id, toolUseId: tu.id, name, isError: true, interrupted: true });
        continue;
      }
      const decision = decisions.get(tu.id);
      if (decision && decision.status !== 'approved') {
        result(decision.status === 'denied'
          ? `A human denied this action${decision.note ? `: ${decision.note}` : '.'} Do not retry it; find another way or explain why it is needed.`
          : 'The approval request expired without a decision; the action did not run.', true);
        await appendEvent(this.#db, run.sessionId, 'agent.tool_result', { runId: run.id, toolUseId: tu.id, name, isError: true, denied: true });
        continue;
      }

      switch (name) {
        case 'update_plan': {
          const p = inputSchemas.update_plan.safeParse(tu.input);
          if (!p.success) { result(`invalid input: ${p.error.message}`, true); break; }
          await this.#db.query(
            `INSERT INTO agent_plans (session_id, steps, updated_at) VALUES ($1, $2, now())
             ON CONFLICT (session_id) DO UPDATE SET steps = EXCLUDED.steps, updated_at = now()`, [run.sessionId, JSON.stringify(p.data.steps)]);
          await appendEvent(this.#db, run.sessionId, 'agent.plan', { runId: run.id, steps: p.data.steps });
          result('plan updated');
          break;
        }
        case 'ask_human': {
          const p = inputSchemas.ask_human.safeParse(tu.input);
          if (!p.success) { result(`invalid input: ${p.error.message}`, true); break; }
          await appendEvent(this.#db, run.sessionId, 'agent.question', { runId: run.id, question: p.data.question });
          result('Your question was sent. This run now pauses; the answer will arrive as the next message.');
          end = { status: 'yielded', reason: 'waiting for a human answer', summary: p.data.question };
          break;
        }
        case 'finish': {
          const p = inputSchemas.finish.safeParse(tu.input);
          if (!p.success) { result(`invalid input: ${p.error.message}`, true); break; }
          result('run finished');
          end = { status: p.data.outcome === 'completed' ? 'completed' : 'stopped', reason: p.data.outcome === 'completed' ? 'finished' : 'blocked', summary: p.data.summary };
          break;
        }
        default: {
          if (!sandboxId) { result('the workspace is not available', true); break; }
          await appendEvent(this.#db, run.sessionId, 'agent.tool_started', { runId: run.id, toolUseId: tu.id, name });
          // Keep the lease alive through long commands.
          const keepalive = setInterval(() => { this.#renewLease(run.id).catch(() => {}); }, (this.#cfg.leaseSeconds * 1000) / 3);
          let out;
          try {
            out = await runSandboxTool(name, tu.input, { nav: this.#nav, sandboxId, baseDir, execTimeoutSeconds: this.#cfg.execTimeoutSeconds, seen } satisfies ToolContext);
          } catch (err) {
            out = { content: `tool failed: ${(err as Error).message}`, isError: true };
          } finally {
            clearInterval(keepalive);
          }
          result(out.content, !!out.isError);
          await appendEvent(this.#db, run.sessionId, 'agent.tool_result', {
            runId: run.id, toolUseId: tu.id, name, isError: !!out.isError, preview: out.content.slice(0, 4000), ...(out.meta ?? {}),
          });
        }
      }
    }

    // 4. Deliver human messages that arrived meanwhile, in the same user turn as the tool results.
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const owned = await client.query("SELECT 1 FROM agent_runs WHERE id = $1 AND lease_owner = $2 AND status = 'running' FOR UPDATE", [run.id, this.#cfg.ownerId]);
      if (owned.rowCount !== 1) { await client.query('ROLLBACK'); throw new LeaseLost(); }
      const inbox = await client.query(
        `UPDATE agent_inbox SET delivered_at = now() WHERE session_id = $1 AND delivered_at IS NULL RETURNING author, body`, [run.sessionId]);
      const content: unknown[] = [...results];
      for (const m of inbox.rows) content.push({ type: 'text', text: `Message from the human (${m.author}): ${m.body}` });
      await this.#appendMessage(client, run.sessionId, run.id, 'user', content);
      await client.query('COMMIT');
    } catch (err) {
      if (!(err instanceof LeaseLost)) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return end;
  }

  // ---- persistence helpers -------------------------------------------------------------------------------------

  async #appendMessage(client: pg.PoolClient, sessionId: string, runId: string, role: 'user' | 'assistant', content: unknown): Promise<void> {
    await client.query(
      `INSERT INTO agent_messages (session_id, seq, run_id, role, content)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4 FROM agent_messages WHERE session_id = $1`,
      [sessionId, runId, role, JSON.stringify(content)]);
  }

  async #appendMessageTx(sessionId: string, runId: string, role: 'user' | 'assistant', content: unknown): Promise<void> {
    const client = await this.#db.connect();
    try { await this.#appendMessage(client, sessionId, runId, role, content); } finally { client.release(); }
  }

  async #endRun(runId: string, end: End): Promise<AgentRun | null> {
    const { rows } = await this.#db.query(
      `UPDATE agent_runs SET status = $2, stop_reason = $3, summary = COALESCE($4, summary), ended_at = now(), updated_at = now(),
         lease_owner = NULL, lease_until = NULL
       WHERE id = $1 AND status = ANY($5) RETURNING *`, [runId, end.status, end.reason, end.summary ?? null, ACTIVE_RUN]);
    if (!rows[0]) return null;
    const run = toRun(rows[0]);
    await this.#db.query('UPDATE sessions SET agent_control = NULL WHERE id = $1', [run.sessionId]);
    await appendEvent(this.#db, run.sessionId, 'agent.run.finished', {
      runId, status: end.status, reason: end.reason, summary: end.summary ?? null, turns: run.turns, outputTokens: run.outputTokens,
    });
    return run;
  }

  /** Ends the run and hands the session back to humans (running → ready). */
  async #finish(runId: string, sessionId: string, end: End): Promise<void> {
    if (await this.#endRun(runId, end)) await this.#sessions.markIdle(sessionId, `agent ${end.status}: ${end.reason}`);
  }

  // ---- recovery ------------------------------------------------------------------------------------------------

  /** Resumes runs whose driving process died (expired lease) and closes runs whose session ended. */
  async reconcile(): Promise<string[]> {
    const actions: string[] = [];
    const { rows } = await this.#db.query(
      `SELECT r.id, r.status, s.status AS session_status FROM agent_runs r JOIN sessions s ON s.id = r.session_id
       WHERE r.status = ANY($1)`, [ACTIVE_RUN]);
    for (const r of rows) {
      if (!['running'].includes(r.session_status)) {
        await this.#endRun(r.id, { status: 'stopped', reason: `session ${r.session_status}` });
        actions.push(`${r.id}: closed (session ${r.session_status})`);
        continue;
      }
      if (r.status === 'waiting_approval') continue;
      const lease = await this.#db.query('SELECT 1 FROM agent_runs WHERE id = $1 AND (lease_owner IS NULL OR lease_until < now())', [r.id]);
      if (lease.rowCount && this.#model) { this.#background(this.drive(r.id)); actions.push(`${r.id}: resumed`); }
    }
    return actions;
  }
}

/** Thrown when this process no longer holds a run's lease; it must stop driving the run without writing. */
class LeaseLost extends Error {}

function textOf(content: ContentBlock[]): string {
  return content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n').trim();
}
