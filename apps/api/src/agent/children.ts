// Child sessions: an agent splits its task and hands parts to parallel GRYFYN sessions, each in its own NAV
// workspace, then collects their work.
//
//   spawn_session ─► child session (same repository and base, its own sandbox and agent; never delivers a PR)
//   list_sessions / wait_sessions ─► where each child stands (working, finished, asking, waiting for approval)
//   message_session ─► answer a child's question or redirect it
//   collect_session ─► the child's commits move into the parent's repository as branch children/<child id>
//                      (git bundle out of the child's sandbox, fetched in the parent's with hooks off); child stopped
//
// Children run one level deep (a child cannot spawn), at most GRYFYN_MAX_CHILDREN at a time. spawn is keyed by the
// tool call, so a call replayed after a crash returns the child it already created.
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { exportFromSandbox, MAX_BUNDLE_BYTES } from '../delivery/git.ts';
import type { NavClient } from '../nav/client.ts';
import { SessionError, TERMINAL, type Session, type SessionService } from '../sessions/service.ts';
import { appendEvent } from '../sessions/events.ts';
import { SANDBOX_REPO_DIR } from '../git/transfer.ts';
import type { Tool, ToolOutput } from './tools.ts';

export const CHILD_TOOL_NAMES = ['spawn_session', 'list_sessions', 'wait_sessions', 'message_session', 'collect_session'] as const;
export type ChildToolName = (typeof CHILD_TOOL_NAMES)[number];
export const isChildTool = (n: string): n is ChildToolName => (CHILD_TOOL_NAMES as readonly string[]).includes(n);
/** Safe to run again after a crash: spawn is keyed by its tool call; the others only read. */
export const IDEMPOTENT_CHILD_TOOLS = new Set<string>(['spawn_session', 'list_sessions', 'wait_sessions']);

const id = z.string().regex(/^ses_[a-z0-9]+$/, 'a session id (ses_…)');
export const childSchemas = {
  spawn_session: z.object({ task: z.string().min(1).max(20_000), title: z.string().min(1).max(120).optional() }).strict(),
  list_sessions: z.object({}).strict(),
  wait_sessions: z.object({ ids: z.array(id).max(20).optional(), timeout_seconds: z.number().int().min(1).max(1800).optional() }).strict(),
  message_session: z.object({ id, message: z.string().min(1).max(20_000) }).strict(),
  collect_session: z.object({ id }).strict(),
};

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object' as const, properties, required, additionalProperties: false });

export const CHILD_TOOLS: Tool[] = [
  {
    name: 'spawn_session',
    description: 'Start a child session: another GRYFYN agent in its own workspace, with the same repository at the same base commit (not your uncommitted or committed changes). ' +
      'Use it to work on independent parts of a large task in parallel. Give a complete, self-contained task: the child sees nothing of your conversation. ' +
      'Children commit their work; collect it with collect_session. Returns the child\'s id.',
    input_schema: obj({ task: { type: 'string', description: 'The full task for the child, including how to verify it.' }, title: { type: 'string' } }, ['task']),
  },
  {
    name: 'list_sessions',
    description: 'List your child sessions: status, what their agent is doing or how it ended (summary), and any question waiting for you.',
    input_schema: obj({}, []),
  },
  {
    name: 'wait_sessions',
    description: 'Wait until the given child sessions (default: all you have not collected) stop working: finished, blocked, asking a question or waiting for approval. ' +
      'Returns the same report as list_sessions. Prefer this to polling.',
    input_schema: obj({ ids: { type: 'array', items: { type: 'string' } }, timeout_seconds: { type: 'integer', description: 'At most 1800 (default 600).' } }, []),
  },
  {
    name: 'message_session',
    description: 'Send a message to a child session: answer its question or redirect it. A finished child starts working again.',
    input_schema: obj({ id: { type: 'string' }, message: { type: 'string' } }, ['id', 'message']),
  },
  {
    name: 'collect_session',
    description: 'Bring a finished child\'s commits into your repository as the branch children/<id> (your checkout is not changed), then stop the child. ' +
      'Merge or cherry-pick the branch yourself and run the tests.',
    input_schema: obj({ id: { type: 'string' } }, ['id']),
  },
];

export interface ChildState {
  id: string;
  title: string;
  status: string;
  /** working | finished | blocked | question | approval | failed | stopped | starting */
  state: string;
  summary: string | null;
  question: string | null;
}

/** What a child is doing, from its session and latest agent run. */
export function childStateOf(r: { status: string; status_reason: string | null; run_status: string | null; stop_reason: string | null; summary: string | null; approvals: number; unread?: number }): string {
  if (r.status === 'failed') return 'failed';
  if (r.status === 'stopped') return 'stopped';
  if (['pending', 'provisioning'].includes(r.status)) return 'starting';
  // A message it has not read yet (e.g. the parent's answer) means it is about to work again.
  if (r.unread && ['ready', 'running', 'paused', 'resuming', 'pausing'].includes(r.status)) return 'working';
  if (r.run_status === 'waiting_approval' || r.approvals > 0) return 'approval';
  if (!r.run_status || ['queued', 'running'].includes(r.run_status)) return r.status === 'paused' ? 'paused' : 'working';
  if (r.run_status === 'yielded' && r.stop_reason === 'question') return 'question';
  if (r.run_status === 'completed') return r.stop_reason === 'blocked' ? 'blocked' : 'finished';
  return r.run_status; // stopped / failed / yielded (takeover)
}
const SETTLED = new Set(['finished', 'blocked', 'question', 'approval', 'failed', 'stopped', 'paused', 'yielded']);

export interface ChildDeps {
  db: Db;
  nav: NavClient;
  sessions: SessionService;
  cfg: Config;
  postMessage: (sessionId: string, author: string, body: string) => Promise<unknown>;
  agentAvailable: () => boolean;
}

export interface ChildCall { sessionId: string; toolUseId: string; signal?: AbortSignal }

export class ChildSessions {
  #d: ChildDeps;
  constructor(d: ChildDeps) { this.#d = d; }

  async run(name: ChildToolName, raw: unknown, call: ChildCall): Promise<ToolOutput> {
    const parent = await this.#d.sessions.get(call.sessionId);
    if (parent.parentId) return { content: 'Child sessions cannot manage sessions of their own. Do the work yourself, or finish and explain.', isError: true };
    switch (name) {
      case 'spawn_session': return this.#spawn(parent, childSchemas.spawn_session.parse(raw), call.toolUseId);
      case 'list_sessions': return this.#report(await this.states(parent.id));
      case 'wait_sessions': {
        const i = childSchemas.wait_sessions.parse(raw);
        return this.#wait(parent.id, i.ids ?? null, (i.timeout_seconds ?? 600) * 1000, call.signal);
      }
      case 'message_session': {
        const i = childSchemas.message_session.parse(raw);
        const child = await this.#child(parent.id, i.id);
        if (TERMINAL.includes(child.status)) return { content: `${child.id} is ${child.status}; it cannot receive messages.`, isError: true };
        if (child.status === 'paused') await this.#d.sessions.resume(child.id);
        await this.#d.postMessage(child.id, `session:${parent.id}`, i.message);
        return { content: `Message delivered to ${child.id}; it reads it at its next step (or starts working again if it had finished).` };
      }
      case 'collect_session': return this.#collect(parent, childSchemas.collect_session.parse(raw).id);
    }
  }

  async #child(parentId: string, childId: string): Promise<Session> {
    const s = await this.#d.sessions.get(childId).catch(() => null);
    if (!s || s.parentId !== parentId) throw new SessionError(404, 'not_found', `${childId} is not one of your child sessions`);
    return s;
  }

  async #spawn(parent: Session, i: z.infer<typeof childSchemas.spawn_session>, key: string): Promise<ToolOutput> {
    const existing = await this.#d.db.query('SELECT id FROM sessions WHERE spawn_key = $1', [key]);
    if (existing.rows[0]) return { content: `Started child session ${existing.rows[0].id}.`, meta: { childId: existing.rows[0].id } };
    if (!this.#d.agentAvailable()) return { content: 'Child sessions need an agent model, and none is configured.', isError: true };
    const { rows: [n] } = await this.#d.db.query(
      `SELECT count(*) FILTER (WHERE status NOT IN ('stopped','failed'))::int AS live, count(*)::int AS total FROM sessions WHERE parent_id = $1`, [parent.id]);
    const max = this.#d.cfg.GRYFYN_MAX_CHILDREN;
    if (n.live >= max) return { content: `You already have ${n.live} live child sessions (the limit is ${max}). Wait for one and collect it, or stop it, before starting another.`, isError: true };
    if (n.total >= max * 5) return { content: `This session has started ${n.total} child sessions, the most it may.`, isError: true };
    const prompt = `${i.task.trim()}

You are a child session started by another GRYFYN session (${parent.id}) to do part of its task. Your parent collects your commits as a branch when you finish: commit your work and leave the tree clean. You do not open a pull request. If you must ask something, use ask_human: your parent answers.`;
    try {
      const child = await this.#d.sessions.create({ title: i.title ?? i.task, prompt, repoUrl: parent.repoUrl, repoRef: parent.repoRef, parentId: parent.id, spawnKey: key });
      await appendEvent(this.#d.db, parent.id, 'session.child_started', { childId: child.id, title: child.title });
      return { content: `Started child session ${child.id} ("${child.title}"). It is setting up its workspace; use wait_sessions to wait for it.`, meta: { childId: child.id } };
    } catch (err) {
      // A replay raced the first call: the unique spawn_key holds the child it created.
      const again = await this.#d.db.query('SELECT id FROM sessions WHERE spawn_key = $1', [key]);
      if (again.rows[0]) return { content: `Started child session ${again.rows[0].id}.`, meta: { childId: again.rows[0].id } };
      throw err;
    }
  }

  async states(parentId: string, ids: string[] | null = null): Promise<ChildState[]> {
    const { rows } = await this.#d.db.query(
      `SELECT s.id, s.title, s.status, s.status_reason, r.status AS run_status, r.stop_reason, r.summary,
              (SELECT count(*)::int FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending') AS approvals,
              (SELECT count(*)::int FROM agent_inbox i WHERE i.session_id = s.id AND i.delivered_at IS NULL) AS unread,
              (SELECT p.payload->>'question' FROM session_events p WHERE p.session_id = s.id AND p.type = 'agent.question' ORDER BY p.id DESC LIMIT 1) AS question
       FROM sessions s
       LEFT JOIN LATERAL (SELECT status, stop_reason, summary FROM agent_runs WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) r ON true
       WHERE s.parent_id = $1 AND ($2::text[] IS NULL OR s.id = ANY($2)) ORDER BY s.created_at`, [parentId, ids]);
    return rows.map((r) => {
      const state = childStateOf(r);
      return { id: r.id, title: r.title, status: r.status, state, summary: r.summary ?? (state === 'failed' ? r.status_reason : null), question: state === 'question' ? r.question : null };
    });
  }

  #report(list: ChildState[], note = ''): ToolOutput {
    if (!list.length) return { content: `${note}You have no child sessions.` };
    const lines = list.map((c) => {
      const out = [`- ${c.id} "${c.title}": ${c.state}`];
      if (c.question) out.push(`  question: ${c.question}`);
      if (c.summary) out.push(`  summary: ${c.summary}`);
      return out.join('\n');
    });
    return { content: `${note}${lines.join('\n')}`, meta: { children: list.map((c) => ({ id: c.id, state: c.state })) } };
  }

  async #wait(parentId: string, ids: string[] | null, timeoutMs: number, signal?: AbortSignal): Promise<ToolOutput> {
    if (ids) for (const x of ids) await this.#child(parentId, x);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // Without explicit ids: every child that is not stopped (collected children are stopped).
      const list = (await this.states(parentId, ids)).filter((c) => ids || c.status !== 'stopped');
      if (list.every((c) => SETTLED.has(c.state))) return this.#report(list);
      if (Date.now() > deadline) return this.#report(list, 'Timed out; some children are still working:\n');
      if (signal?.aborted) return this.#report(list, 'Interrupted; current state:\n');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async #collect(parent: Session, childId: string): Promise<ToolOutput> {
    const child = await this.#child(parent.id, childId);
    const [st] = await this.states(parent.id, [childId]);
    if (child.status !== 'ready' || !['finished', 'blocked', 'question', 'stopped', 'yielded'].includes(st.state)) {
      return { content: `${childId} is ${st.state} (${child.status}); collect it once it has finished.`, isError: true };
    }
    if (!parent.sandboxId || !child.sandboxId) return { content: 'Both workspaces must be running to collect.', isError: true };
    const { rows: [ready] } = await this.#d.db.query(
      `SELECT payload->>'head' AS head FROM session_events WHERE session_id = $1 AND type = 'repo.ready' ORDER BY id DESC LIMIT 1`, [childId]);
    if (!ready?.head) return { content: `${childId} has no repository to collect.`, isError: true };
    const ex = await exportFromSandbox(this.#d.nav, child.sandboxId, ready.head);
    if (!ex.commits || !ex.bundle) {
      await this.#d.sessions.stop(childId, `collected by ${parent.id}: no commits`).catch(() => {});
      return { content: `${childId} made no commits; nothing to collect. The child session was stopped.` };
    }
    if (ex.bundle.length > MAX_BUNDLE_BYTES) return { content: `${childId}'s change is too large to collect (${ex.bundle.length} bytes).`, isError: true };
    const branch = `children/${childId}`;
    const file = `/workspace/.gryfyn/children/${childId}.bundle`;
    await this.#d.nav.exec(parent.sandboxId, 'mkdir -p /workspace/.gryfyn/children', { timeoutSeconds: 30 });
    await this.#d.nav.writeFile(parent.sandboxId, file, ex.bundle);
    // The bundle came from another untrusted workspace: verify it, fetch with hooks off, check the head.
    const script = [
      'set -e',
      'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null',
      `cd ${SANDBOX_REPO_DIR}`,
      `git bundle verify -q ${file} >/dev/null`,
      `git fetch -q --no-tags ${file} "HEAD:refs/heads/${branch}" --force`,
      `test "$(git rev-parse ${branch})" = "${ex.head}"`,
      `rm -f ${file}`,
      `git log --oneline ${ready.head}..${branch}`,
    ].join('\n');
    const r = await this.#d.nav.exec(parent.sandboxId, script, { timeoutSeconds: 300 });
    if (r.exitCode !== 0) return { content: `Collecting ${childId} failed: ${(r.stderr || r.stdout).trim().slice(-800)}`, isError: true };
    await this.#d.sessions.stop(childId, `collected by ${parent.id}`).catch(() => {});
    await appendEvent(this.#d.db, parent.id, 'session.child_collected', { childId, branch, head: ex.head, commits: ex.commits, files: ex.changedFiles.length });
    return {
      content: `Collected ${childId} into branch ${branch} (${ex.commits} commit${ex.commits === 1 ? '' : 's'}, ${ex.changedFiles.length} file${ex.changedFiles.length === 1 ? '' : 's'} changed${ex.autoCommitted ? '; GRYFYN committed changes the child left uncommitted' : ''}):\n${r.stdout.trim()}\nFiles: ${ex.changedFiles.slice(0, 50).join(', ')}\nThe child session was stopped. Merge the branch (e.g. git merge --no-edit ${branch}) and run the tests.`,
      meta: { childId, branch, head: ex.head, commits: ex.commits },
    };
  }
}
