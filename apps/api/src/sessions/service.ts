// Session lifecycle on NAV sandboxes.
//
//   pending → provisioning → ready ⇄ running            (running: an agent turn is active; stage 2)
//                              ↓ pause      ↑ resume
//                           pausing → paused → resuming
//   any active state → stopping → stopped;  errors → failed
//
// Every transition is a compare-and-set UPDATE, and each long operation persists its intent before calling
// NAV, so a crash leaves a transitional state the reconciler can finish (see reconcile()).
import { randomBytes } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { appendEvent } from './events.ts';
import { NavError, isMissingRoute, type NavClient, type NavExecResult } from '../nav/client.ts';
import { assertRepoUrl, cloneToTemp, uploadRepo, SANDBOX_REPO_DIR } from '../git/transfer.ts';

export type SessionStatus =
  | 'pending' | 'provisioning' | 'ready' | 'running' | 'pausing' | 'paused' | 'resuming' | 'stopping' | 'stopped' | 'failed';

export const ACTIVE: SessionStatus[] = ['pending', 'provisioning', 'ready', 'running', 'pausing', 'resuming'];
export const TERMINAL: SessionStatus[] = ['stopped', 'failed'];

export interface Session {
  id: string;
  title: string;
  prompt: string;
  repoUrl: string | null;
  repoRef: string | null;
  status: SessionStatus;
  statusReason: string | null;
  sandboxId: string | null;
  snapshotId: string | null;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  deadlineAt: string;
}

export class SessionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'SessionError';
    this.status = status;
    this.code = code;
  }
}

const COLS = `id, title, prompt, repo_url, repo_ref, status, status_reason, sandbox_id, snapshot_id, parent_id,
  created_at, updated_at, started_at, ended_at, deadline_at`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toSession(r: any): Session {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: r.id, title: r.title, prompt: r.prompt, repoUrl: r.repo_url, repoRef: r.repo_ref, status: r.status,
    statusReason: r.status_reason, sandboxId: r.sandbox_id, snapshotId: r.snapshot_id, parentId: r.parent_id,
    createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
    deadlineAt: iso(r.deadline_at)!,
  };
}

export function newSessionId(): string {
  return 'ses_' + randomBytes(10).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 16);
}

/** Callbacks for the agent engine; kept as hooks so the session layer does not depend on it. */
export interface SessionHooks {
  /** A session's workspace became ready (after provisioning or resume). */
  onReady?(id: string): void;
  /** A session is stopping: abort any agent work for it. */
  onStopping?(id: string): void;
}

export interface CreateSessionInput { title?: string; prompt: string; repoUrl?: string | null; repoRef?: string | null; parentId?: string | null; spawnKey?: string | null }

export class SessionService {
  readonly #db: Db;
  readonly #nav: NavClient;
  readonly #cfg: Config;
  readonly #allowLocalRepos: boolean;
  /** In-flight background operations, so tests and shutdown can wait for them. */
  readonly #inflight = new Set<Promise<unknown>>();
  #hooks: SessionHooks = {};

  constructor(deps: { db: Db; nav: NavClient; cfg: Config; allowLocalRepos?: boolean }) {
    this.#db = deps.db;
    this.#nav = deps.nav;
    this.#cfg = deps.cfg;
    this.#allowLocalRepos = deps.allowLocalRepos ?? false;
  }

  setHooks(hooks: SessionHooks): void { this.#hooks = hooks; }

  // ---- queries ---------------------------------------------------------------------------------------------

  async get(id: string): Promise<Session> {
    const { rows } = await this.#db.query(`SELECT ${COLS} FROM sessions WHERE id = $1`, [id]);
    if (!rows[0]) throw new SessionError(404, 'not_found', `session ${id} not found`);
    return toSession(rows[0]);
  }

  async list(opts: { status?: SessionStatus[]; limit?: number; before?: string; parentId?: string; topLevel?: boolean } = {}): Promise<Session[]> {
    const where: string[] = []; const args: unknown[] = [];
    if (opts.parentId) { args.push(opts.parentId); where.push(`parent_id = $${args.length}`); }
    else if (opts.topLevel) where.push('parent_id IS NULL');
    if (opts.status?.length) { args.push(opts.status); where.push(`status = ANY($${args.length})`); }
    if (opts.before) { args.push(opts.before); where.push(`created_at < (SELECT created_at FROM sessions WHERE id = $${args.length})`); }
    args.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
    const { rows } = await this.#db.query(
      `SELECT ${COLS} FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${args.length}`, args);
    return rows.map(toSession);
  }

  // ---- transitions -----------------------------------------------------------------------------------------

  /** Compare-and-set: moves `id` from one of `from` to `to`, or throws 409 with the current state. */
  async #transition(id: string, from: SessionStatus[], to: SessionStatus, set: Record<string, unknown> = {}, reason: string | null = null): Promise<Session> {
    const cols = Object.keys(set);
    const assigns = cols.map((c, i) => `${c} = $${i + 4}`);
    const ended = TERMINAL.includes(to) ? ', ended_at = now()' : '';
    const { rows } = await this.#db.query(
      `UPDATE sessions SET status = $2, status_reason = $3, updated_at = now()${ended}${assigns.length ? ', ' + assigns.join(', ') : ''}
       WHERE id = $1 AND status = ANY($${cols.length + 4}) RETURNING ${COLS}`,
      [id, to, reason, ...cols.map((c) => set[c]), from],
    );
    if (!rows[0]) {
      const cur = await this.get(id);
      throw new SessionError(409, 'invalid_state', `session ${id} is ${cur.status}; expected one of ${from.join(', ')}`);
    }
    const s = toSession(rows[0]);
    await appendEvent(this.#db, id, 'status', { status: to, reason });
    return s;
  }

  #background(p: Promise<unknown>): void {
    const tracked = p.catch(() => { /* failures are recorded on the session */ }).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  /** Resolves once every background operation started so far has settled. */
  async settle(): Promise<void> {
    while (this.#inflight.size) await Promise.all([...this.#inflight]);
  }

  /** Environment of every workspace: the session id, no git prompts, and a git identity so commits work. */
  #sandboxEnv(id: string): Record<string, string> {
    const name = this.#cfg.GRYFYN_GIT_AUTHOR_NAME, email = this.#cfg.GRYFYN_GIT_AUTHOR_EMAIL;
    return { GRYFYN_SESSION_ID: id, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  }

  /** Newer NAV options, sent only when configured so an older NAV is unaffected. */
  #sandboxExtras(): { allowedHosts?: string[]; ports?: number[]; networkAccess?: 'egress' } {
    const out: { allowedHosts?: string[]; ports?: number[]; networkAccess?: 'egress' } = {};
    // NAV takes an allowlist only with egress on (its proxy then refuses every other host).
    if (this.#cfg.GRYFYN_SANDBOX_ALLOWED_HOSTS.length) { out.allowedHosts = this.#cfg.GRYFYN_SANDBOX_ALLOWED_HOSTS; out.networkAccess = 'egress'; }
    if (this.#cfg.GRYFYN_SANDBOX_PREVIEW_PORTS.length) out.ports = this.#cfg.GRYFYN_SANDBOX_PREVIEW_PORTS;
    return out;
  }

  #ttlFor(deadlineAt: string): number {
    const remaining = Math.ceil((Date.parse(deadlineAt) - Date.now()) / 1000) + 300;
    return Math.min(86_400, Math.max(60, remaining));
  }

  // ---- create / provision ----------------------------------------------------------------------------------

  async create(input: CreateSessionInput): Promise<Session> {
    if (!input.prompt?.trim()) throw new SessionError(400, 'invalid_input', 'prompt is required');
    if (input.repoUrl) {
      try { assertRepoUrl(input.repoUrl, this.#allowLocalRepos); }
      catch (err) { throw new SessionError(400, 'invalid_repo', (err as Error).message); }
    }
    const id = newSessionId();
    const title = (input.title?.trim() || input.prompt.trim().split('\n')[0]).slice(0, 120);
    const { rows } = await this.#db.query(
      `INSERT INTO sessions (id, title, prompt, repo_url, repo_ref, status, parent_id, deadline_at, spawn_key)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, now() + make_interval(secs => $7), $8) RETURNING ${COLS}`,
      [id, title, input.prompt, input.repoUrl ?? null, input.repoRef ?? null, input.parentId ?? null, this.#cfg.GRYFYN_SESSION_MAX_SECONDS, input.spawnKey ?? null],
    );
    await appendEvent(this.#db, id, 'session.created', { title, repoUrl: input.repoUrl ?? null, repoRef: input.repoRef ?? null });
    this.#background(this.provision(id));
    return toSession(rows[0]);
  }

  /** pending|provisioning → ready. Safe to re-run after a crash: a leftover sandbox is deleted first. */
  async provision(id: string): Promise<void> {
    let s = await this.get(id);
    if (s.status === 'pending') s = await this.#transition(id, ['pending'], 'provisioning');
    else if (s.status !== 'provisioning') return;
    let created: string | null = null;
    try {
      if (s.sandboxId) await this.#nav.deleteSandbox(s.sandboxId);
      const sb = await this.#nav.createSandbox({
        name: `gryfyn-${id}`,
        image: this.#cfg.GRYFYN_SANDBOX_IMAGE,
        plan: this.#cfg.GRYFYN_SANDBOX_PLAN,
        networkAccess: this.#cfg.GRYFYN_SANDBOX_NETWORK,
        ttlSeconds: this.#ttlFor(s.deadlineAt),
        env: this.#sandboxEnv(id),
        ...this.#sandboxExtras(),
      });
      created = sb.id;
      if (!(await this.#claimSandbox(id, 'provisioning', sb.id))) return;
      await appendEvent(this.#db, id, 'workspace.created', {
        sandboxId: sb.id, image: sb.image, plan: sb.plan, networkAccess: sb.networkAccess, driver: sb.driver,
        isolated: sb.isolated, egressFiltered: sb.egressFiltered, expiresAt: sb.expiresAt,
      });
      if (s.repoUrl) {
        await appendEvent(this.#db, id, 'repo.cloning', { url: s.repoUrl, ref: s.repoRef });
        // The GitHub token is only ever sent to github.com, and only from this (trusted) side.
        const token = /^https:\/\/github\.com\//.test(s.repoUrl) ? this.#cfg.GRYFYN_GITHUB_TOKEN ?? null : null;
        const clone = await cloneToTemp(this.#cfg.GRYFYN_DATA_DIR, { url: s.repoUrl, ref: s.repoRef, token });
        try {
          const bytes = await uploadRepo(this.#nav, sb.id, clone.dir);
          await appendEvent(this.#db, id, 'repo.ready', { head: clone.head, path: SANDBOX_REPO_DIR, bytes });
        } finally {
          await clone.cleanup();
        }
      }
      await this.#transition(id, ['provisioning'], 'ready', { started_at: new Date() });
      this.#hooks.onReady?.(id);
    } catch (err) {
      if (created && await this.#endedMeanwhile(id, created)) return;
      await this.#fail(id, `provisioning failed: ${(err as Error).message}`);
      throw err;
    }
  }

  /**
   * Records a sandbox only while the session is still in `status`. A stop or failure while NAV was creating it saw
   * no sandbox to delete, so the creating attempt deletes it instead.
   */
  async #claimSandbox(id: string, status: SessionStatus, sandboxId: string): Promise<boolean> {
    const { rowCount } = await this.#db.query('UPDATE sessions SET sandbox_id = $2, updated_at = now() WHERE id = $1 AND status = $3', [id, sandboxId, status]);
    if (!rowCount) await this.#nav.deleteSandbox(sandboxId).catch(() => {});
    return !!rowCount;
  }

  /** The session was stopped (or is stopping) while this attempt worked: make sure the sandbox it created is gone. */
  async #endedMeanwhile(id: string, sandboxId: string): Promise<boolean> {
    const now = await this.get(id).catch(() => null);
    if (now && !TERMINAL.includes(now.status) && now.status !== 'stopping') return false;
    await this.#nav.deleteSandbox(sandboxId).catch(() => {});
    return true;
  }

  async #fail(id: string, reason: string): Promise<void> {
    const s = await this.get(id).catch(() => null);
    // A stop in progress owns the outcome (its own sandbox delete is often what made the work fail).
    if (!s || TERMINAL.includes(s.status) || s.status === 'stopping') return;
    this.#hooks.onStopping?.(id);
    if (s.sandboxId) await this.#nav.deleteSandbox(s.sandboxId).catch(() => {});
    await this.#transition(id, ACTIVE.concat(['stopping', 'paused']), 'failed', {}, reason.slice(0, 2000)).catch(() => {});
  }

  // ---- exec ------------------------------------------------------------------------------------------------

  async exec(id: string, command: string, opts: { cwd?: string; timeoutSeconds?: number; actor?: string } = {}): Promise<NavExecResult> {
    const s = await this.get(id);
    if (s.status !== 'ready' && s.status !== 'running') {
      throw new SessionError(409, 'invalid_state', `session ${id} is ${s.status}; commands need a ready or running session`);
    }
    if (!s.sandboxId) throw new SessionError(409, 'no_workspace', `session ${id} has no workspace`);
    const timeoutSeconds = Math.min(opts.timeoutSeconds ?? this.#cfg.GRYFYN_EXEC_TIMEOUT_SECONDS, this.#cfg.GRYFYN_EXEC_TIMEOUT_SECONDS);
    const cwd = opts.cwd ?? (s.repoUrl ? SANDBOX_REPO_DIR : '/workspace');
    await appendEvent(this.#db, id, 'command.started', { command, cwd, actor: opts.actor ?? 'user' });
    let r: NavExecResult;
    try {
      r = await this.#nav.exec(s.sandboxId, command, { cwd, timeoutSeconds });
    } catch (err) {
      await appendEvent(this.#db, id, 'command.error', { command, error: (err as Error).message });
      if (err instanceof NavError && err.status === 404) await this.#fail(id, 'workspace disappeared');
      throw err;
    }
    await appendEvent(this.#db, id, 'command.finished', {
      command, exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs,
      stdout: r.stdout, stderr: r.stderr, stdoutTruncated: r.stdoutTruncated, stderrTruncated: r.stderrTruncated,
    });
    return r;
  }

  // ---- agent turns ----------------------------------------------------------------------------------------

  /** ready → running when an agent run starts driving the session. Already running (crash recovery) is fine. */
  async markAgentRunning(id: string): Promise<Session> {
    const s = await this.get(id);
    if (s.status === 'running') return s;
    return this.#transition(id, ['ready'], 'running');
  }

  /** running → ready when the agent hands control back. No-op if the session already left `running`. */
  async markAgentIdle(id: string, reason: string | null = null): Promise<void> {
    await this.#transition(id, ['running'], 'ready', {}, reason).catch((err) => {
      if (!(err instanceof SessionError && err.code === 'invalid_state')) throw err;
    });
  }

  // ---- pause / resume / stop -------------------------------------------------------------------------------

  /** ready → paused: snapshot /workspace, then release the sandbox. Nothing runs (or costs) while paused. */
  async pause(id: string): Promise<Session> {
    const s = await this.#transition(id, ['ready'], 'pausing');
    this.#background(this.#finishPause(id));
    return s;
  }

  async #finishPause(id: string): Promise<void> {
    const s = await this.get(id);
    try {
      // A NAV with native pause keeps the sandbox (processes stopped, /workspace and $HOME kept, TTL clock stopped):
      // nothing to copy, and resume is instant. An older NAV answers "route not found": snapshot and delete instead.
      if (s.sandboxId) {
        try {
          await this.#nav.pauseSandbox(s.sandboxId, { keepHome: true });
          await this.#db.query('UPDATE sessions SET snapshot_id = NULL, updated_at = now() WHERE id = $1', [id]);
          await appendEvent(this.#db, id, 'workspace.paused', { sandboxId: s.sandboxId, native: true });
          await this.#transition(id, ['pausing'], 'paused');
          return;
        } catch (err) {
          if (!isMissingRoute(err) && !(await this.#alreadyPaused(s.sandboxId))) throw err;
          if (!isMissingRoute(err)) {
            // A pause retried after a crash: the sandbox is already paused.
            await this.#transition(id, ['pausing'], 'paused');
            return;
          }
        }
      }
      if (!s.snapshotId || s.status === 'pausing') {
        const snap = await this.#nav.createSnapshot(s.sandboxId!, `gryfyn-${id}`);
        await this.#db.query('UPDATE sessions SET snapshot_id = $2, updated_at = now() WHERE id = $1', [id, snap.id]);
        await appendEvent(this.#db, id, 'workspace.snapshotted', { snapshotId: snap.id });
      }
      await this.#nav.deleteSandbox(s.sandboxId!);
      await this.#transition(id, ['pausing'], 'paused', { sandbox_id: null });
    } catch (err) {
      await this.#fail(id, `pause failed: ${(err as Error).message}`);
    }
  }

  /** paused → ready: a fresh sandbox from the snapshot. The deadline restarts from now. */
  async resume(id: string): Promise<Session> {
    const s = await this.#transition(id, ['paused'], 'resuming', {
      deadline_at: new Date(Date.now() + this.#cfg.GRYFYN_SESSION_MAX_SECONDS * 1000),
    });
    this.#background(this.#finishResume(id));
    return s;
  }

  async #alreadyPaused(sandboxId: string): Promise<boolean> {
    const sb = await this.#nav.getSandbox(sandboxId).catch(() => null);
    return sb?.status === 'paused';
  }

  async #finishResume(id: string): Promise<void> {
    const s = await this.get(id);
    let created: string | null = null;
    // Paused natively (the sandbox was kept, no snapshot): wake the same sandbox.
    if (s.sandboxId && !s.snapshotId) {
      try {
        const sb = await this.#nav.resumeSandbox(s.sandboxId);
        // NAV resumes with the TTL that was left and cannot extend it: the session ends when its workspace does.
        const expires = Date.parse(sb.expiresAt);
        const set = Number.isFinite(expires) && expires < Date.parse(s.deadlineAt) ? { deadline_at: new Date(expires - 60_000) } : {};
        await appendEvent(this.#db, id, 'workspace.resumed', { sandboxId: sb.id, native: true, expiresAt: sb.expiresAt });
        await this.#transition(id, ['resuming'], 'ready', set);
        this.#hooks.onReady?.(id);
      } catch (err) {
        await this.#fail(id, `resume failed: ${(err as Error).message}`);
      }
      return;
    }
    try {
      if (s.sandboxId) await this.#nav.deleteSandbox(s.sandboxId);
      const sb = await this.#nav.createSandbox({
        name: `gryfyn-${id}`, snapshotId: s.snapshotId!, plan: this.#cfg.GRYFYN_SANDBOX_PLAN,
        networkAccess: this.#cfg.GRYFYN_SANDBOX_NETWORK, ttlSeconds: this.#ttlFor(s.deadlineAt),
        env: this.#sandboxEnv(id),
        ...this.#sandboxExtras(),
      });
      created = sb.id;
      if (!(await this.#claimSandbox(id, 'resuming', sb.id))) return;
      await appendEvent(this.#db, id, 'workspace.created', { sandboxId: sb.id, fromSnapshotId: s.snapshotId, expiresAt: sb.expiresAt });
      await this.#transition(id, ['resuming'], 'ready');
      this.#hooks.onReady?.(id);
    } catch (err) {
      if (created && await this.#endedMeanwhile(id, created)) return;
      await this.#fail(id, `resume failed: ${(err as Error).message}`);
    }
  }

  /** Any non-terminal state → stopped. Deletes the sandbox; the snapshot (if any) is kept for audit. */
  async stop(id: string, reason = 'stopped by user'): Promise<Session> {
    await this.#transition(id, ACTIVE.concat(['paused']), 'stopping', {}, reason);
    this.#hooks.onStopping?.(id);
    await this.#finishStop(id, reason);
    // Child sessions do not outlive their parent.
    const { rows } = await this.#db.query(`SELECT id FROM sessions WHERE parent_id = $1 AND status NOT IN ('stopped','failed','stopping')`, [id]);
    for (const c of rows) await this.stop(c.id, `parent ${id} stopped`).catch(() => {});
    return this.get(id);
  }

  async #finishStop(id: string, reason: string): Promise<void> {
    const s = await this.get(id);
    if (s.sandboxId) await this.#nav.deleteSandbox(s.sandboxId);
    await this.#transition(id, ['stopping'], 'stopped', { sandbox_id: null }, reason);
  }

  // ---- recovery --------------------------------------------------------------------------------------------

  /**
   * Brings every session to a consistent state. Runs at boot and periodically:
   * - finishes transitions interrupted by a crash or restart,
   * - stops sessions past their deadline,
   * - fails ready sessions whose sandbox NAV no longer has (TTL expiry, node loss).
   * `inflightOk` skips sessions this process is already working on.
   */
  async reconcile(opts: { now?: Date } = {}): Promise<{ checked: number; actions: string[] }> {
    const actions: string[] = [];
    const now = opts.now ?? new Date();
    const sessions = await this.list({ status: [...ACTIVE, 'stopping'], limit: 200 });
    for (const s of sessions) {
      try {
        if (Date.parse(s.deadlineAt) < now.getTime() && s.status !== 'stopping') {
          await this.stop(s.id, 'deadline exceeded');
          actions.push(`${s.id}: stopped (deadline)`);
          continue;
        }
        // Only touch transitional sessions that have not changed for a while: they are not in flight here.
        const idleMs = now.getTime() - Date.parse(s.updatedAt);
        const stale = idleMs > 120_000;
        switch (s.status) {
          case 'pending':
          case 'provisioning':
            if (stale) { this.#background(this.provision(s.id)); actions.push(`${s.id}: re-provisioning`); }
            break;
          case 'pausing':
            if (stale) { this.#background(this.#finishPause(s.id)); actions.push(`${s.id}: finishing pause`); }
            break;
          case 'resuming':
            if (stale) { this.#background(this.#finishResume(s.id)); actions.push(`${s.id}: finishing resume`); }
            break;
          case 'stopping':
            if (stale) { await this.#finishStop(s.id, s.statusReason ?? 'stopped'); actions.push(`${s.id}: finished stop`); }
            break;
          case 'ready':
          case 'running':
            if (s.sandboxId) {
              try {
                const sb = await this.#nav.getSandbox(s.sandboxId);
                if (sb.status !== 'running') { await this.#fail(s.id, `workspace ${sb.status}`); actions.push(`${s.id}: failed (workspace ${sb.status})`); }
              } catch (err) {
                if (err instanceof NavError && err.status === 404) { await this.#fail(s.id, 'workspace disappeared'); actions.push(`${s.id}: failed (workspace gone)`); }
                else throw err;
              }
            }
            break;
        }
      } catch (err) {
        actions.push(`${s.id}: reconcile error ${(err as Error).message}`);
      }
    }
    return { checked: sessions.length, actions };
  }
}
