// The GRYFYN agent engine: drives one session's agent run (plan → act → observe) against the session's NAV
// workspace, with everything durable in Postgres so a run survives restarts.
//
// The conversation lives in agent_messages and strictly alternates user/assistant. A run is driven by looking at
// the last stored message:
//   - user (task, tool results, human messages)  → call the model, store its reply;
//   - assistant with tool_use blocks              → resolve every tool call, store the results as the next user message;
//   - assistant without tool calls                → the agent ended its turn: deliver pending human messages or end.
// Each tool call has a row in agent_tool_calls, so resolving is resumable: a finished call is never re-run, a call
// interrupted by a crash is re-run only if idempotent, and a call that needs a human (approval, answer) waits.
//
// Human control is checked at every turn boundary: messages (agent_inbox), takeover ('yield'), stop. In-flight model
// calls are aborted on takeover/stop; tool calls are never interrupted halfway.
import { randomBytes } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { SANDBOX_REPO_DIR } from '../git/transfer.ts';
import type { NavClient } from '../nav/client.ts';
import { appendEvent } from '../sessions/events.ts';
import { SessionError, type SessionService } from '../sessions/service.ts';
import { isTransientModelError, type Message, type MessageParam, type ModelClient } from './model.ts';
import { ApprovalPolicy, DEFAULT_RULES } from './policy.ts';
import { firstUserMessage } from './prompt.ts';
import { IDEMPOTENT_TOOLS, inputSchemas, runSandboxTool, type ToolContext, type ToolImage, type ToolName } from './tools.ts';
import { ChildSessions, IDEMPOTENT_CHILD_TOOLS, isChildTool } from './children.ts';

/** Whether this deployment offers the browser tool (it needs the GRYFYN workspace image). */
export function browserEnabled(cfg: Config): boolean {
  return cfg.GRYFYN_BROWSER_TOOL === '1' || (cfg.GRYFYN_BROWSER_TOOL === 'auto' && /(^|\/)gryfyn-workspace(:|@|$)/.test(cfg.GRYFYN_SANDBOX_IMAGE));
}

type Block = Anthropic.Beta.BetaContentBlockParam;
interface ToolUse { type: 'tool_use'; id: string; name: string; input: unknown }

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'yielded' | 'stopped' | 'failed';
const ACTIVE_RUN: RunStatus[] = ['queued', 'running', 'waiting_approval'];

export interface AgentRun {
  id: string;
  sessionId: string;
  status: RunStatus;
  stopReason: string | null;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  maxTurns: number;
  maxOutputTokens: number;
  summary: string | null;
  createdAt: string;
  endedAt: string | null;
}

export interface Approval {
  id: string; sessionId: string; runId: string; toolUseId: string; kind: string; request: Record<string, unknown>;
  reason: string; status: 'pending' | 'approved' | 'denied' | 'expired'; decidedBy: string | null; decisionNote: string | null;
  createdAt: string; decidedAt: string | null;
}

interface Outcome { status: Exclude<RunStatus, 'queued' | 'running'>; stopReason: string; summary?: string | null }

class LeaseLost extends Error {}

const RUN_COLS = `id, session_id, status, stop_reason, model, turns, input_tokens, output_tokens, cache_read_tokens,
  max_turns, max_output_tokens, summary, created_at, ended_at`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRun(r: any): AgentRun {
  return {
    id: r.id, sessionId: r.session_id, status: r.status, stopReason: r.stop_reason, model: r.model, turns: r.turns,
    inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cacheReadTokens: Number(r.cache_read_tokens),
    maxTurns: r.max_turns, maxOutputTokens: Number(r.max_output_tokens), summary: r.summary,
    createdAt: r.created_at.toISOString(), endedAt: r.ended_at ? r.ended_at.toISOString() : null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApproval(r: any): Approval {
  return {
    id: r.id, sessionId: r.session_id, runId: r.run_id, toolUseId: r.tool_use_id, kind: r.kind, request: r.request,
    reason: r.reason, status: r.status, decidedBy: r.decided_by, decisionNote: r.decision_note,
    createdAt: r.created_at.toISOString(), decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
  };
}

const newId = (prefix: string) => prefix + randomBytes(10).toString('hex').slice(0, 16);

type ResultContent = string | ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: 'image/png'; data: string } })[];

const toolResult = (id: string, content: ResultContent, isError = false): Block =>
  ({ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) } as Block);

/** Text plus images (screenshots) as tool_result content; plain text when there are no images. */
function resultContent(text: string, images: ToolImage[] = []): ResultContent {
  if (!images.length) return text;
  return [{ type: 'text', text }, ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mediaType, data: im.data } }))];
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text as string).join('\n').trim() : '';

const toolUsesOf = (content: unknown): ToolUse[] =>
  Array.isArray(content) ? content.filter((b) => b?.type === 'tool_use') as ToolUse[] : [];

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  });
}

export interface AgentEngineDeps {
  db: Db;
  nav: NavClient;
  sessions: SessionService;
  cfg: Config;
  /** null when no model is configured: the engine then reports itself unavailable and never starts runs. */
  model: ModelClient | null;
  policy?: ApprovalPolicy;
  /** Identifies this process in run leases. */
  instanceId?: string;
  leaseMs?: number;
  /** Backoff between engine-level retries of transient model errors (after the SDK's own retries). */
  retryDelaysMs?: number[];
}

export class AgentEngine {
  readonly #db: Db;
  readonly #nav: NavClient;
  readonly #sessions: SessionService;
  readonly #cfg: Config;
  readonly #model: ModelClient | null;
  readonly #policy: ApprovalPolicy;
  readonly #children: ChildSessions;
  readonly #instanceId: string;
  readonly #leaseMs: number;
  readonly #retryDelaysMs: number[];
  /** Sessions this process is currently driving, with the abort controller of the current model call. */
  readonly #driving = new Map<string, { runId: string; controller: AbortController }>();
  /** Serialises kicks per session so two triggers cannot both create a run. */
  readonly #kicking = new Map<string, Promise<void>>();
  readonly #inflight = new Set<Promise<unknown>>();
  #closing = false;
  #hooks: { onRunEnded?(run: AgentRun): void } = {};

  constructor(deps: AgentEngineDeps) {
    this.#db = deps.db;
    this.#nav = deps.nav;
    this.#sessions = deps.sessions;
    this.#cfg = deps.cfg;
    this.#model = deps.model;
    this.#policy = deps.policy ?? new ApprovalPolicy(DEFAULT_RULES, deps.cfg.GRYFYN_APPROVAL_PATTERNS);
    this.#children = new ChildSessions({
      db: deps.db, nav: deps.nav, sessions: deps.sessions, cfg: deps.cfg,
      postMessage: (id, author, body) => this.postMessage(id, author, body), agentAvailable: () => this.available,
    });
    this.#instanceId = deps.instanceId ?? `gryfyn-${process.pid}-${randomBytes(4).toString('hex')}`;
    this.#leaseMs = deps.leaseMs ?? 60_000;
    this.#retryDelaysMs = deps.retryDelaysMs ?? [2_000, 10_000, 30_000];
  }

  /** Hooks for later stages (delivery), kept out of the engine's dependencies. */
  setHooks(hooks: { onRunEnded?(run: AgentRun): void }): void { this.#hooks = hooks; }

  get available(): boolean { return this.#model !== null; }
  get model(): string | null { return this.#model?.model ?? null; }

  /** Resolves once every background drive started so far has settled (tests and shutdown). */
  async settle(): Promise<void> {
    while (this.#inflight.size) await Promise.all([...this.#inflight]);
  }

  /**
   * Shutdown: aborts in-flight model calls and stops at the next boundary without ending runs. Their leases are
   * released, so the next process (or another replica) resumes them on its first reconcile.
   */
  abortAll(): void {
    this.#closing = true;
    for (const d of this.#driving.values()) d.controller.abort();
  }

  #background(p: Promise<unknown>): void {
    const tracked = p.catch(() => { /* recorded on the run */ }).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  // ---- triggers ----------------------------------------------------------------------------------------------

  /**
   * Looks at a session and does whatever the agent should do next: start the first run, continue a run that is
   * unblocked (approval decided, lease expired), or start a follow-up run for new human messages. Idempotent.
   */
  kick(sessionId: string, opts: { start?: boolean } = {}): void {
    const prev = this.#kicking.get(sessionId) ?? Promise.resolve();
    const next = prev.then(() => this.#kickNow(sessionId, opts)).finally(() => {
      if (this.#kicking.get(sessionId) === next) this.#kicking.delete(sessionId);
    });
    this.#kicking.set(sessionId, next);
    this.#background(next);
  }

  async #kickNow(sessionId: string, opts: { start?: boolean }): Promise<void> {
    if (!this.#model || this.#closing || this.#driving.has(sessionId)) return;
    const s = await this.#sessions.get(sessionId).catch(() => null);
    if (!s || (s.status !== 'ready' && s.status !== 'running')) return;

    let run = await this.#activeRunRow(sessionId);
    if (run) {
      if (run.status === 'waiting_approval') {
        const { rows } = await this.#db.query(`SELECT 1 FROM approvals WHERE run_id = $1 AND status = 'pending' LIMIT 1`, [run.id]);
        if (rows.length) return;
      } else if (run.lease_owner && run.lease_owner !== this.#instanceId && run.lease_until > new Date()) {
        return; // another live process is driving it
      }
    } else {
      const { rows: [counts] } = await this.#db.query(
        `SELECT (SELECT count(*) FROM agent_runs WHERE session_id = $1)::int AS runs,
                (SELECT count(*) FROM agent_inbox WHERE session_id = $1 AND delivered_at IS NULL)::int AS inbox`, [sessionId]);
      if (counts.runs === 0) {
        if (!this.#cfg.GRYFYN_AGENT_AUTOSTART && !opts.start) return;
        run = await this.#createRun(sessionId, true);
      } else if (counts.inbox > 0 || opts.start) {
        run = await this.#createRun(sessionId, false);
      } else {
        if (s.status === 'running') await this.#sessions.markAgentIdle(sessionId);
        return;
      }
      if (!run) return;
    }
    await this.#drive(sessionId, run.id);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async #activeRunRow(sessionId: string): Promise<any | null> {
    const { rows } = await this.#db.query(
      `SELECT * FROM agent_runs WHERE session_id = $1 AND status = ANY($2)`, [sessionId, ACTIVE_RUN]);
    return rows[0] ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async #createRun(sessionId: string, initial: boolean): Promise<any | null> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO agent_runs (id, session_id, status, model, max_turns, max_output_tokens)
         VALUES ($1, $2, 'queued', $3, $4, $5) RETURNING *`,
        [newId('run_'), sessionId, this.#model!.model, this.#cfg.GRYFYN_MAX_TURNS, this.#cfg.GRYFYN_MAX_OUTPUT_TOKENS]);
      if (initial) {
        const s = await this.#sessions.get(sessionId);
        const { rows: [repo] } = await client.query(
          `SELECT payload->>'head' AS head FROM session_events WHERE session_id = $1 AND type = 'repo.ready' ORDER BY id DESC LIMIT 1`, [sessionId]);
        const text = firstUserMessage({ prompt: s.prompt, repoUrl: s.repoUrl, repoRef: s.repoRef, head: repo?.head ?? null, previewPorts: this.#cfg.GRYFYN_SANDBOX_PREVIEW_PORTS });
        await this.#appendMessage(client, sessionId, rows[0].id, 'user', [{ type: 'text', text }]);
      }
      await client.query('COMMIT');
      await appendEvent(this.#db, sessionId, 'agent.run.created', { runId: rows[0].id, model: rows[0].model, initial });
      return rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err as { code?: string }).code === '23505') return null; // another trigger created the active run first
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- driving a run -----------------------------------------------------------------------------------------

  async #drive(sessionId: string, runId: string): Promise<void> {
    const entry = { runId, controller: new AbortController() };
    this.#driving.set(sessionId, entry);
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const { rows } = await this.#db.query(
        `WITH old AS (SELECT id, status FROM agent_runs WHERE id = $1 FOR UPDATE)
         UPDATE agent_runs r SET status = 'running', lease_owner = $2, lease_until = now() + make_interval(secs => $3), updated_at = now()
         FROM old WHERE r.id = old.id AND r.status = ANY($4) AND (r.lease_owner IS NULL OR r.lease_owner = $2 OR r.lease_until < now())
         RETURNING ${RUN_COLS.split(',').map((c) => 'r.' + c.trim()).join(', ')}, old.status AS previous_status`,
        [runId, this.#instanceId, this.#leaseMs / 1000, ACTIVE_RUN]);
      if (!rows[0]) return;
      const run = toRun(rows[0]);
      try {
        await this.#sessions.markAgentRunning(sessionId);
      } catch (err) {
        if (err instanceof SessionError) { await this.#endRun(run, { status: 'stopped', stopReason: 'session_not_ready' }); return; }
        throw err;
      }
      await appendEvent(this.#db, sessionId, 'agent.run.started', { runId, model: run.model, resumed: rows[0].previous_status !== 'queued' });
      heartbeat = setInterval(() => { this.#renewLease(runId).catch(() => entry.controller.abort()); }, Math.max(1000, this.#leaseMs / 3));
      heartbeat.unref();

      let outcome: Outcome;
      try {
        outcome = await this.#loop(sessionId, run, entry);
      } catch (err) {
        if (err instanceof LeaseLost) return; // shutting down, or another process took over; it owns the run now
        outcome = { status: 'failed', stopReason: 'error', summary: (err as Error).message.slice(0, 2000) };
      }
      await this.#endRun(run, outcome);
    } finally {
      clearInterval(heartbeat);
      this.#driving.delete(sessionId);
    }
  }

  async #renewLease(runId: string): Promise<void> {
    const { rowCount } = await this.#db.query(
      `UPDATE agent_runs SET lease_until = now() + make_interval(secs => $3), updated_at = now() WHERE id = $1 AND lease_owner = $2`,
      [runId, this.#instanceId, this.#leaseMs / 1000]);
    if (!rowCount) throw new LeaseLost(`lost lease on ${runId}`);
  }

  async #endRun(run: AgentRun, outcome: Outcome): Promise<void> {
    const ended = outcome.status !== 'waiting_approval';
    const { rows } = await this.#db.query(
      `UPDATE agent_runs SET status = $2, stop_reason = $3, summary = COALESCE($4, summary), lease_owner = NULL, lease_until = NULL,
         updated_at = now(), ended_at = CASE WHEN $5 THEN now() ELSE NULL END
       WHERE id = $1 RETURNING ${RUN_COLS}`,
      [run.id, outcome.status, outcome.stopReason, outcome.summary ?? null, ended]);
    const r = toRun(rows[0]);
    await appendEvent(this.#db, run.sessionId, ended ? 'agent.run.ended' : 'agent.run.waiting', {
      runId: run.id, status: r.status, stopReason: r.stopReason, summary: r.summary,
      turns: r.turns, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens,
    });
    await this.#sessions.markAgentIdle(run.sessionId, ended ? `agent ${r.status}: ${r.stopReason}` : 'agent waiting for approval');
    if (ended) this.#hooks.onRunEnded?.(r);
  }

  /** Reads human control and session state at a turn boundary. */
  async #checkControl(sessionId: string): Promise<Outcome | null> {
    const { rows: [s] } = await this.#db.query(
      `WITH old AS (SELECT status, agent_control FROM sessions WHERE id = $1 FOR UPDATE)
       UPDATE sessions SET agent_control = NULL FROM old WHERE sessions.id = $1 RETURNING old.status, old.agent_control AS control`, [sessionId]);
    if (!s) return { status: 'stopped', stopReason: 'session_deleted' };
    if (s.status !== 'running') return { status: 'stopped', stopReason: `session_${s.status}` };
    if (s.control === 'stop') return { status: 'stopped', stopReason: 'stopped_by_user' };
    if (s.control === 'yield') return { status: 'yielded', stopReason: 'takeover' };
    return null;
  }

  async #loop(sessionId: string, run: AgentRun, entry: { controller: AbortController }): Promise<Outcome> {
    const session = await this.#sessions.get(sessionId);
    if (!session.sandboxId) return { status: 'failed', stopReason: 'no_workspace' };
    const ctx: ToolContext = {
      nav: this.#nav, sandboxId: session.sandboxId, baseDir: session.repoUrl ? SANDBOX_REPO_DIR : '/workspace',
      execTimeoutSeconds: this.#cfg.GRYFYN_EXEC_TIMEOUT_SECONDS, seen: new Map(), browser: browserEnabled(this.#cfg),
      abortSignal: () => entry.controller.signal,
    };

    for (;;) {
      if (this.#closing) {
        await this.#db.query('UPDATE agent_runs SET lease_owner = NULL, lease_until = NULL WHERE id = $1 AND lease_owner = $2', [run.id, this.#instanceId]);
        throw new LeaseLost('shutting down');
      }
      const control = await this.#checkControl(sessionId);
      if (control) return control;
      await this.#renewLease(run.id);

      const last = await this.#lastMessage(sessionId);
      if (last?.role === 'assistant') {
        const uses = toolUsesOf(last.content);
        if (!uses.length) {
          // The agent ended its turn without a tool call: continue only if a human has written since.
          if (await this.#appendUserTurn(sessionId, run.id, [])) continue;
          return { status: 'completed', stopReason: 'end_turn', summary: textOf(last.content) || null };
        }
        const resolved = await this.#resolveTools(sessionId, run, uses, ctx);
        if ('outcome' in resolved) return resolved.outcome;
        await this.#appendUserTurn(sessionId, run.id, resolved.results);
        continue;
      }

      // The last message is from the user side: it is the model's turn.
      if (run.turns >= run.maxTurns) return { status: 'stopped', stopReason: 'max_turns' };
      if (run.outputTokens >= run.maxOutputTokens) return { status: 'stopped', stopReason: 'max_output_tokens' };
      await this.#deliverInboxToLastUser(sessionId, run.id);
      // Each model call gets its own controller: takeover/stop abort the call in flight, not later ones.
      entry.controller = new AbortController();
      const msg = await this.#callModel(sessionId, await this.#loadMessages(sessionId), entry.controller);
      if (!msg) continue; // aborted by takeover or stop: the next boundary check says which
      await this.#recordAssistant(sessionId, run, msg);
      if (msg.stop_reason === 'refusal') return { status: 'failed', stopReason: 'refusal', summary: textOf(msg.content) || null };
      if (msg.stop_reason === 'max_tokens') return { status: 'failed', stopReason: 'max_tokens', summary: 'the model reply hit the output token limit' };
    }
  }

  async #callModel(sessionId: string, messages: MessageParam[], controller: AbortController): Promise<Message | null> {
    for (let attempt = 0; ; attempt++) {
      // Shutdown may start between the boundary check and this call: never begin a call once closing.
      if (controller.signal.aborted || this.#closing) return null;
      try {
        return await this.#model!.createMessage(messages, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return null;
        const transient = this.#model!.isTransient ? this.#model!.isTransient(err) : isTransientModelError(err);
        if (!transient || attempt >= this.#retryDelaysMs.length) throw err;
        await appendEvent(this.#db, sessionId, 'agent.retry', { attempt: attempt + 1, error: (err as Error).message.slice(0, 500) });
        await sleep(this.#retryDelaysMs[attempt], controller.signal);
      }
    }
  }

  async #recordAssistant(sessionId: string, run: AgentRun, msg: Message): Promise<void> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      await this.#appendMessage(client, sessionId, run.id, 'assistant', msg.content as unknown as Block[]);
      const { rows: [r] } = await client.query(
        `UPDATE agent_runs SET turns = turns + 1, input_tokens = input_tokens + $2, output_tokens = output_tokens + $3,
           cache_read_tokens = cache_read_tokens + $4, updated_at = now() WHERE id = $1 RETURNING turns, output_tokens`,
        [run.id, msg.usage.input_tokens ?? 0, msg.usage.output_tokens ?? 0, msg.usage.cache_read_input_tokens ?? 0]);
      await client.query('COMMIT');
      run.turns = r.turns;
      run.outputTokens = Number(r.output_tokens);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const text = textOf(msg.content);
    if (text) await appendEvent(this.#db, sessionId, 'agent.message', { runId: run.id, text });
  }

  // ---- tools -------------------------------------------------------------------------------------------------

  async #resolveTools(sessionId: string, run: AgentRun, uses: ToolUse[], ctx: ToolContext): Promise<{ results: Block[] } | { outcome: Outcome }> {
    const results: Block[] = [];
    for (let n = 0; n < uses.length; n++) {
      const tu = uses[n];
      const rec = await this.#toolCall(tu.id);
      if (rec?.status === 'done') { results.push(toolResult(tu.id, rec.result_blocks ?? rec.result ?? '', rec.is_error)); continue; }

      const done = async (content: string, isError = false, images: ToolImage[] = []) => {
        const rich = resultContent(content, images);
        await this.#saveToolCall(sessionId, run.id, tu, 'done', content, isError, this.#db, typeof rich === 'string' ? null : rich);
        results.push(toolResult(tu.id, rich, isError));
      };

      if (isChildTool(tu.name) && this.#cfg.GRYFYN_MAX_CHILDREN > 0) {
        // GRYFYN-side tools: no sandbox command runs, so no approval applies.
        if (rec?.status === 'started' && !IDEMPOTENT_CHILD_TOOLS.has(tu.name)) {
          await done('This tool call was interrupted by a GRYFYN restart and its outcome is unknown. Check with list_sessions before retrying it.', true);
          continue;
        }
        await this.#saveToolCall(sessionId, run.id, tu, 'started', null, false);
        await appendEvent(this.#db, sessionId, 'agent.tool.started', { runId: run.id, toolUseId: tu.id, tool: tu.name, input: tu.input });
        const out = await this.#children.run(tu.name, tu.input, { sessionId, toolUseId: tu.id, signal: ctx.abortSignal?.() })
          .catch((err) => ({ content: err instanceof z.ZodError ? `invalid input: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` : (err as Error).message, isError: true }));
        await done(out.content, out.isError ?? false);
        await appendEvent(this.#db, sessionId, 'agent.tool.finished', {
          runId: run.id, toolUseId: tu.id, tool: tu.name, isError: out.isError ?? false, output: out.content, ...('meta' in out && out.meta ? { meta: out.meta } : {}) });
        continue;
      }
      if (!(tu.name in inputSchemas)) { await done(`unknown tool ${tu.name}`, true); continue; }
      const name = tu.name as ToolName;

      if (name === 'finish') {
        const p = inputSchemas.finish.safeParse(tu.input);
        if (!p.success) { await done(`invalid input: ${p.error.issues.map((i) => i.message).join('; ')}`, true); continue; }
        await done('Run ended; your summary was delivered to the human.');
        for (const later of uses.slice(n + 1)) await this.#saveToolCall(sessionId, run.id, later, 'done', 'not run: finish was called first', true);
        return { outcome: { status: 'completed', stopReason: p.data.outcome === 'blocked' ? 'blocked' : 'finished', summary: p.data.summary } };
      }

      if (name === 'ask_human') {
        const p = inputSchemas.ask_human.safeParse(tu.input);
        if (!p.success) { await done(`invalid input: ${p.error.issues.map((i) => i.message).join('; ')}`, true); continue; }
        const answer = await this.#answerFromInbox(sessionId, run.id, tu);
        if (answer !== null) { results.push(toolResult(tu.id, answer)); continue; }
        if (!rec) {
          await this.#saveToolCall(sessionId, run.id, tu, 'waiting', null, false);
          await appendEvent(this.#db, sessionId, 'agent.question', { runId: run.id, toolUseId: tu.id, question: p.data.question });
        }
        return { outcome: { status: 'yielded', stopReason: 'question', summary: p.data.question } };
      }

      if (name === 'update_plan') {
        const p = inputSchemas.update_plan.safeParse(tu.input);
        if (!p.success) { await done(`invalid input: ${p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, true); continue; }
        await this.#db.query(
          `INSERT INTO agent_plans (session_id, steps) VALUES ($1, $2)
           ON CONFLICT (session_id) DO UPDATE SET steps = EXCLUDED.steps, updated_at = now()`, [sessionId, JSON.stringify(p.data.steps)]);
        await appendEvent(this.#db, sessionId, 'agent.plan', { runId: run.id, steps: p.data.steps });
        await done('Plan updated.');
        continue;
      }

      // Sandbox tools: approval policy first.
      const decision = this.#policy.check(name, tu.input);
      if (decision.needsApproval) {
        const ap = await this.#approvalFor(tu.id);
        if (!ap) {
          const id = newId('apr_');
          await this.#db.query(
            `INSERT INTO approvals (id, session_id, run_id, tool_use_id, kind, request, reason) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, sessionId, run.id, tu.id, decision.ruleId, JSON.stringify({ tool: name, input: tu.input }), decision.reason]);
          await this.#saveToolCall(sessionId, run.id, tu, 'waiting', null, false);
          await appendEvent(this.#db, sessionId, 'agent.approval.requested', {
            runId: run.id, approvalId: id, toolUseId: tu.id, tool: name, input: tu.input, rule: decision.ruleId, reason: decision.reason });
          return { outcome: { status: 'waiting_approval', stopReason: 'approval_required' } };
        }
        if (ap.status === 'pending') return { outcome: { status: 'waiting_approval', stopReason: 'approval_required' } };
        if (ap.status !== 'approved') {
          const why = ap.status === 'denied' ? 'A human denied this command' : 'The approval request for this command expired';
          await done(`${why}${ap.decisionNote ? `: ${ap.decisionNote}` : ''}. It was not run. Do not retry it as is; find another way or explain why it is needed.`, true);
          continue;
        }
      }

      if (rec?.status === 'started' && !IDEMPOTENT_TOOLS.has(name)) {
        await done('This tool call was interrupted by a GRYFYN restart and its outcome is unknown. Inspect the workspace before retrying it.', true);
        continue;
      }
      await this.#saveToolCall(sessionId, run.id, tu, 'started', null, false);
      await appendEvent(this.#db, sessionId, 'agent.tool.started', { runId: run.id, toolUseId: tu.id, tool: name, input: tu.input });
      const out = await runSandboxTool(name, tu.input, ctx);
      await done(out.content, out.isError ?? false, out.images);
      await appendEvent(this.#db, sessionId, 'agent.tool.finished', {
        runId: run.id, toolUseId: tu.id, tool: name, isError: out.isError ?? false, output: out.content, ...(out.meta ? { meta: out.meta } : {}) });
    }
    return { results };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async #toolCall(toolUseId: string): Promise<any | null> {
    const { rows } = await this.#db.query('SELECT * FROM agent_tool_calls WHERE tool_use_id = $1', [toolUseId]);
    return rows[0] ?? null;
  }

  async #saveToolCall(sessionId: string, runId: string, tu: ToolUse, status: 'started' | 'waiting' | 'done', result: string | null, isError: boolean,
    db: Db | pg.PoolClient = this.#db, blocks: ResultContent | null = null): Promise<void> {
    await db.query(
      `INSERT INTO agent_tool_calls (tool_use_id, session_id, run_id, name, input, status, result, is_error, finished_at, result_blocks)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 = 'done' THEN now() END, $9)
       ON CONFLICT (tool_use_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result, is_error = EXCLUDED.is_error,
         run_id = EXCLUDED.run_id, finished_at = EXCLUDED.finished_at, result_blocks = EXCLUDED.result_blocks`,
      [tu.id, sessionId, runId, tu.name, JSON.stringify(tu.input ?? {}), status, result, isError, blocks === null ? null : JSON.stringify(blocks)]);
  }

  async #approvalFor(toolUseId: string): Promise<Approval | null> {
    const { rows } = await this.#db.query('SELECT * FROM approvals WHERE tool_use_id = $1', [toolUseId]);
    return rows[0] ? toApproval(rows[0]) : null;
  }

  // ---- conversation storage ----------------------------------------------------------------------------------

  async #appendMessage(db: Db | pg.PoolClient, sessionId: string, runId: string, role: 'user' | 'assistant', content: Block[]): Promise<void> {
    await db.query(
      `INSERT INTO agent_messages (session_id, seq, run_id, role, content)
       VALUES ($1, (SELECT COALESCE(max(seq) + 1, 0) FROM agent_messages WHERE session_id = $1), $2, $3, $4)`,
      [sessionId, runId, role, JSON.stringify(content)]);
  }

  async #lastMessage(sessionId: string): Promise<{ role: 'user' | 'assistant'; content: unknown } | null> {
    const { rows } = await this.#db.query(
      'SELECT role, content FROM agent_messages WHERE session_id = $1 ORDER BY seq DESC LIMIT 1', [sessionId]);
    return rows[0] ?? null;
  }

  async #loadMessages(sessionId: string): Promise<MessageParam[]> {
    const { rows } = await this.#db.query('SELECT role, content FROM agent_messages WHERE session_id = $1 ORDER BY seq', [sessionId]);
    return rows.map((r) => ({ role: r.role, content: r.content }));
  }

  /** Takes all undelivered human messages, oldest first, marking them delivered inside `client`'s transaction. */
  async #takeInbox(client: pg.PoolClient, sessionId: string): Promise<{ author: string; body: string }[]> {
    const { rows } = await client.query(
      `UPDATE agent_inbox SET delivered_at = now()
       WHERE id IN (SELECT id FROM agent_inbox WHERE session_id = $1 AND delivered_at IS NULL ORDER BY id FOR UPDATE)
       RETURNING id, author, body`, [sessionId]);
    return rows.sort((a, b) => Number(a.id) - Number(b.id));
  }

  /**
   * Appends the next user message: tool results first (the API requires it), then any pending human messages.
   * Returns false (and appends nothing) when there is nothing to send.
   */
  async #appendUserTurn(sessionId: string, runId: string, results: Block[]): Promise<boolean> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const inbox = await this.#takeInbox(client, sessionId);
      const content: Block[] = [...results, ...inbox.map((m) => ({ type: 'text' as const, text: `Message from ${m.author} (human):\n${m.body}` }))];
      if (!content.length) { await client.query('ROLLBACK'); return false; }
      await this.#appendMessage(client, sessionId, runId, 'user', content);
      await client.query('COMMIT');
      if (inbox.length) await appendEvent(this.#db, sessionId, 'agent.human_message.delivered', { runId, count: inbox.length });
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * When the last message is already a user message (e.g. the run stopped right after storing tool results), new
   * human messages are appended to it: the API needs strictly alternating roles. The model has not answered that
   * message yet, so extending it changes nothing the model has acted on.
   */
  async #deliverInboxToLastUser(sessionId: string, runId: string): Promise<void> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const inbox = await this.#takeInbox(client, sessionId);
      if (!inbox.length) { await client.query('ROLLBACK'); return; }
      const blocks = inbox.map((m) => ({ type: 'text', text: `Message from ${m.author} (human):\n${m.body}` }));
      const { rowCount } = await client.query(
        `UPDATE agent_messages SET content = content || $2::jsonb
         WHERE session_id = $1 AND role = 'user' AND seq = (SELECT max(seq) FROM agent_messages WHERE session_id = $1)`,
        [sessionId, JSON.stringify(blocks)]);
      if (!rowCount) throw new Error('last message is not a user message');
      await client.query('COMMIT');
      await appendEvent(this.#db, sessionId, 'agent.human_message.delivered', { runId, count: inbox.length });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Answers a pending ask_human call from the inbox (atomically), or returns null if no human has replied yet. */
  async #answerFromInbox(sessionId: string, runId: string, tu: ToolUse): Promise<string | null> {
    const client = await this.#db.connect();
    try {
      await client.query('BEGIN');
      const inbox = await this.#takeInbox(client, sessionId);
      if (!inbox.length) { await client.query('ROLLBACK'); return null; }
      const answer = inbox.map((m) => `${m.author} replied:\n${m.body}`).join('\n\n');
      await this.#saveToolCall(sessionId, runId, tu, 'done', answer, false, client);
      await client.query('COMMIT');
      await appendEvent(this.#db, sessionId, 'agent.human_message.delivered', { runId, count: inbox.length, answers: tu.id });
      return answer;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- human actions -----------------------------------------------------------------------------------------

  /** A human message for the agent. Delivered at the next turn boundary, or starts a follow-up run. */
  async postMessage(sessionId: string, author: string, body: string): Promise<{ id: string }> {
    const s = await this.#sessions.get(sessionId);
    if (s.status === 'stopped' || s.status === 'failed') throw new SessionError(409, 'invalid_state', `session ${sessionId} is ${s.status}`);
    const { rows: [r] } = await this.#db.query(
      'INSERT INTO agent_inbox (session_id, author, body) VALUES ($1, $2, $3) RETURNING id', [sessionId, author, body]);
    await appendEvent(this.#db, sessionId, 'agent.human_message', { id: String(r.id), author, body });
    this.kick(sessionId);
    return { id: String(r.id) };
  }

  /** Explicitly starts (or continues) the agent, e.g. when autostart is off. */
  async start(sessionId: string): Promise<void> {
    if (!this.#model) throw new SessionError(503, 'agent_unavailable', 'no model is configured (set ANTHROPIC_API_KEY)');
    const s = await this.#sessions.get(sessionId);
    if (s.status !== 'ready' && s.status !== 'running') throw new SessionError(409, 'invalid_state', `session ${sessionId} is ${s.status}`);
    this.kick(sessionId, { start: true });
  }

  /**
   * Takeover ('yield') or interrupt ('stop'): the agent stops at the next turn boundary (an in-flight model call is
   * aborted; a running command finishes first). A run waiting for approval ends immediately.
   */
  async control(sessionId: string, action: 'yield' | 'stop'): Promise<{ run: AgentRun | null }> {
    await this.#sessions.get(sessionId);
    const run = await this.#activeRunRow(sessionId);
    if (!run) return { run: null };
    if (run.status === 'waiting_approval') {
      await this.#db.query(`UPDATE approvals SET status = 'expired', decided_at = now() WHERE run_id = $1 AND status = 'pending'`, [run.id]);
      await this.#endRun(toRun(run), action === 'yield' ? { status: 'yielded', stopReason: 'takeover' } : { status: 'stopped', stopReason: 'stopped_by_user' });
    } else {
      await this.#db.query('UPDATE sessions SET agent_control = $2 WHERE id = $1', [sessionId, action]);
      this.#driving.get(sessionId)?.controller.abort();
    }
    return { run: await this.getRun(run.id) };
  }

  /** The session is stopping or failed: abort the in-flight model call; the loop then ends the run. */
  onSessionStopping(sessionId: string): void {
    this.#driving.get(sessionId)?.controller.abort();
  }

  async decide(sessionId: string, approvalId: string, decision: 'approve' | 'deny', by: string, note?: string): Promise<Approval> {
    const { rows } = await this.#db.query(
      `UPDATE approvals SET status = $3, decided_by = $4, decision_note = $5, decided_at = now()
       WHERE id = $1 AND session_id = $2 AND status = 'pending' RETURNING *`,
      [approvalId, sessionId, decision === 'approve' ? 'approved' : 'denied', by, note ?? null]);
    if (!rows[0]) {
      const { rows: cur } = await this.#db.query('SELECT status FROM approvals WHERE id = $1 AND session_id = $2', [approvalId, sessionId]);
      if (!cur[0]) throw new SessionError(404, 'not_found', `approval ${approvalId} not found`);
      throw new SessionError(409, 'already_decided', `approval ${approvalId} is ${cur[0].status}`);
    }
    const ap = toApproval(rows[0]);
    await appendEvent(this.#db, sessionId, 'agent.approval.decided', { approvalId, status: ap.status, by, note: note ?? null });
    this.kick(sessionId);
    return ap;
  }

  // ---- queries -----------------------------------------------------------------------------------------------

  async getRun(runId: string): Promise<AgentRun | null> {
    const { rows } = await this.#db.query(`SELECT ${RUN_COLS} FROM agent_runs WHERE id = $1`, [runId]);
    return rows[0] ? toRun(rows[0]) : null;
  }

  async state(sessionId: string): Promise<{
    available: boolean; model: string | null; activeRun: AgentRun | null; runs: AgentRun[];
    plan: { steps: unknown; updatedAt: string } | null; approvals: Approval[]; pendingQuestion: string | null;
  }> {
    await this.#sessions.get(sessionId);
    const [runs, plan, approvals, question] = await Promise.all([
      this.#db.query(`SELECT ${RUN_COLS} FROM agent_runs WHERE session_id = $1 ORDER BY created_at DESC LIMIT 50`, [sessionId]),
      this.#db.query('SELECT steps, updated_at FROM agent_plans WHERE session_id = $1', [sessionId]),
      this.#db.query(`SELECT * FROM approvals WHERE session_id = $1 ORDER BY created_at DESC LIMIT 50`, [sessionId]),
      this.#db.query(`SELECT input->>'question' AS q FROM agent_tool_calls WHERE session_id = $1 AND name = 'ask_human' AND status = 'waiting'
                      ORDER BY created_at DESC LIMIT 1`, [sessionId]),
    ]);
    const all = runs.rows.map(toRun);
    return {
      available: this.available, model: this.model,
      activeRun: all.find((r) => ACTIVE_RUN.includes(r.status)) ?? null, runs: all,
      plan: plan.rows[0] ? { steps: plan.rows[0].steps, updatedAt: plan.rows[0].updated_at.toISOString() } : null,
      approvals: approvals.rows.map(toApproval), pendingQuestion: question.rows[0]?.q ?? null,
    };
  }

  // ---- recovery ----------------------------------------------------------------------------------------------

  /**
   * Runs at boot and periodically:
   * - ends active runs whose session is gone (stopped, failed, paused mid-wait),
   * - resumes runs whose driving process died (lease expired), approvals that were decided, unread human messages,
   * - returns `running` sessions with nothing driving them to `ready`.
   */
  async reconcile(): Promise<{ actions: string[] }> {
    const actions: string[] = [];
    const { rows: orphans } = await this.#db.query(
      `SELECT r.* FROM agent_runs r JOIN sessions s ON s.id = r.session_id
       WHERE r.status = ANY($1) AND s.status IN ('stopping','stopped','failed')`, [ACTIVE_RUN]);
    for (const r of orphans) {
      if (this.#driving.has(r.session_id)) continue;
      await this.#db.query(`UPDATE approvals SET status = 'expired', decided_at = now() WHERE run_id = $1 AND status = 'pending'`, [r.id]);
      await this.#endRun(toRun(r), { status: 'stopped', stopReason: 'session_ended' });
      actions.push(`${r.session_id}: run ${r.id} stopped (session ended)`);
    }
    if (!this.#model) return { actions };
    const { rows: sessions } = await this.#db.query(`SELECT id FROM sessions WHERE status IN ('ready','running')`);
    for (const { id } of sessions) {
      if (this.#driving.has(id)) continue;
      this.kick(id);
    }
    return { actions };
  }
}
