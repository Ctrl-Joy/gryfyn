// Stage 2 end-to-end tests for the agent engine: real NAV sandboxes, real Postgres, real git. The model is the only
// stand-in: a scripted ModelClient that returns fixed tool calls and asserts on what the engine sends it, so the
// loop mechanics (tools, persistence, approvals, human messages, takeover, limits, crash recovery) are deterministic.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import type { AgentRun, Approval } from '../src/agent/engine.ts';
import type { Message, MessageParam, ModelClient } from '../src/agent/model.ts';
import type { App } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor, waitForStatus } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

// ---- scripted model ------------------------------------------------------------------------------------------

type Block = Record<string, unknown>;
type Step = (messages: MessageParam[], signal: AbortSignal) => Block[] | Promise<Block[]>;

const toolUse = (name: string, input: Record<string, unknown>): Block =>
  ({ type: 'tool_use', id: 'toolu_' + randomBytes(8).toString('hex'), name, input });
const text = (t: string): Block => ({ type: 'text', text: t, citations: null });

function reply(content: Block[]): Message {
  return {
    id: 'msg_' + randomBytes(8).toString('hex'), type: 'message', role: 'assistant', model: 'scripted', content,
    stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    container: null, context_management: null,
  } as unknown as Message;
}

/** Plays `steps` in order, one per model call. A failed assertion inside a step fails the run with its message. */
class ScriptedModel implements ModelClient {
  readonly model = 'scripted';
  calls: MessageParam[][] = [];
  #steps: Step[];
  constructor(steps: Step[]) { this.#steps = steps; }
  isTransient() { return false; }
  async createMessage(messages: MessageParam[], signal: AbortSignal): Promise<Message> {
    this.calls.push(structuredClone(messages));
    const step = this.#steps.shift();
    if (!step) throw new Error('scripted model: no more steps');
    return reply(await step(messages, signal));
  }
}

/** A step that never answers until its call is aborted (takeover, stop, shutdown). */
const blockUntilAborted: Step = (_m, signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
});

const lastUser = (messages: MessageParam[]) => messages[messages.length - 1];
const blocksOf = (m: MessageParam) => (Array.isArray(m.content) ? m.content : []) as unknown as Block[];
const resultsOf = (m: MessageParam) => blocksOf(m).filter((b) => b.type === 'tool_result') as { tool_use_id: string; content: string; is_error?: boolean }[];
const textsOf = (m: MessageParam) => blocksOf(m).filter((b) => b.type === 'text').map((b) => b.text as string);

/** Checks the stored conversation is well formed: alternating roles, every tool_use answered in the next message. */
async function assertConversation(app: App, sessionId: string): Promise<MessageParam[]> {
  const { rows } = await app.db.query('SELECT role, content FROM agent_messages WHERE session_id = $1 ORDER BY seq', [sessionId]);
  rows.forEach((r, i) => assert.equal(r.role, i % 2 === 0 ? 'user' : 'assistant', `message ${i} role`));
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].role !== 'assistant') continue;
    const uses = (rows[i].content as Block[]).filter((b) => b.type === 'tool_use').map((b) => b.id);
    if (!uses.length || i + 1 >= rows.length) continue;
    const answered = (rows[i + 1].content as Block[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    assert.deepEqual(answered, uses, `tool results after message ${i} match its tool calls, in order`);
  }
  return rows;
}

describe('stage 2: agent engine', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  let cfg: Config;
  const apps: App[] = [];
  const fixture = makeFixtureRepo();
  const created: { app: App; id: string }[] = [];

  before(async () => {
    cfg = testConfig();
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
  });

  // NAV caps live sandboxes per workspace (10 by default): release each test's workspaces when it ends.
  afterEach(async () => {
    for (const { app, id } of created.splice(0)) await app.sessions.stop(id, 'test cleanup').catch(() => {});
  });

  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
  });

  async function boot(model: ModelClient | null, overrides: Record<string, string> = {}) {
    const r = await startApp(testConfig(overrides), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(r.app);
    return r;
  }

  async function newSession(app: App, base: string, prompt: string): Promise<Session> {
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt, repoUrl: fixture.url });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    created.push({ app, id: r.body.id });
    return r.body;
  }

  type AgentState = { available: boolean; activeRun: AgentRun | null; runs: AgentRun[]; plan: { steps: { title: string; status: string }[] } | null; approvals: Approval[]; pendingQuestion: string | null };
  const agentState = async (base: string, id: string) => (await api<AgentState>(base, 'GET', `/api/v1/sessions/${id}/agent`)).body;

  /** Waits until the latest run reaches one of `statuses` and nothing is driving it. */
  async function waitForRun(app: App, base: string, id: string, statuses: string[], nth = 1): Promise<AgentRun> {
    const run = await waitFor(`run #${nth} of ${id} to be ${statuses.join('|')}`, async () => {
      const sess = (await api<Session>(base, 'GET', `/api/v1/sessions/${id}`)).body;
      if (sess.status === 'failed') throw new Error(`session failed: ${sess.statusReason}`);
      const s = await agentState(base, id);
      const latest = s.runs[0]; // newest first
      return s.runs.length >= nth && latest && statuses.includes(latest.status) ? latest : null;
    });
    await app.engine.settle();
    return (await app.engine.getRun(run.id))!;
  }

  const events = async (base: string, id: string) => (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${id}/events`)).body.items;
  const exec = async (base: string, id: string, command: string) =>
    (await api<{ exitCode: number; stdout: string; stderr: string }>(base, 'POST', `/api/v1/sessions/${id}/exec`, { command })).body;

  test('runs a task end to end: plan, read, write, edit (with staleness check), test, commit, finish', async () => {
    const model = new ScriptedModel([
      (m) => {
        const first = textsOf(m[0]).join('\n');
        assert.match(first, /<task>\nadd a mul function with a test\n<\/task>/);
        assert.match(first, new RegExp(`checked out at /workspace/repo at ${fixture.head}`));
        return [text('Looking at the code first.'),
          toolUse('update_plan', { steps: [{ title: 'Read sum.js', status: 'in_progress' }, { title: 'Add mul + test', status: 'pending' }] }),
          toolUse('read_file', { path: 'sum.js' })];
      },
      (m) => {
        const [plan, read] = resultsOf(lastUser(m));
        assert.equal(plan.content, 'Plan updated.');
        assert.match(read.content, /export const sum = \(a, b\) => a \+ b;/);
        return [
          toolUse('write_file', { path: 'mul.js', content: 'export const mul = (a, b) => a * b;\n' }),
          toolUse('write_file', { path: '/workspace/repo/mul.test.js', content: "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { mul } from './mul.js';\ntest('mul', () => assert.equal(mul(2, 3), 6));\n" }),
          toolUse('edit_file', { path: 'README.md', old_str: '# fixture', new_str: '# fixture\n\nsum and mul.' }),
          toolUse('read_file', { path: '/etc/passwd' }),
        ];
      },
      (m) => {
        const [w1, w2, edit, outside] = resultsOf(lastUser(m));
        assert.match(w1.content, /wrote \d+ bytes to \/workspace\/repo\/mul.js/);
        assert.match(w2.content, /mul.test.js/);
        assert.equal(edit.is_error, true);
        assert.match(edit.content, /read \/workspace\/repo\/README.md before editing it/);
        assert.equal(outside.is_error, true);
        assert.match(outside.content, /outside \/workspace/);
        return [toolUse('read_file', { path: 'README.md' })];
      },
      () => [toolUse('edit_file', { path: 'README.md', old_str: '# fixture', new_str: '# fixture\n\nsum and mul.' }),
        toolUse('shell', { command: 'npm test 2>&1' })],
      (m) => {
        const [edit, t] = resultsOf(lastUser(m));
        assert.match(edit.content, /edited \/workspace\/repo\/README.md \(1 replacement\)/);
        assert.match(t.content, /^exit_code: 0/);
        assert.match(t.content, /pass 2/);
        return [toolUse('update_plan', { steps: [{ title: 'Read sum.js', status: 'done' }, { title: 'Add mul + test', status: 'done' }] }),
          toolUse('shell', { command: 'git add -A && git -c user.email=gryfyn@test -c user.name=GRYFYN commit -qm "Add mul" && git status --porcelain' })];
      },
      (m) => {
        const [, commit] = resultsOf(lastUser(m));
        assert.match(commit.content, /^exit_code: 0/);
        return [toolUse('finish', { outcome: 'completed', summary: 'Added mul.js with a test; npm test passes (2 tests).' })];
      },
    ]);
    const { app, base } = await boot(model);
    const s = await newSession(app, base, 'add a mul function with a test');

    const run = await waitForRun(app, base, s.id, ['completed', 'failed', 'stopped']);
    assert.equal(run.status, 'completed', `run ended ${run.status}/${run.stopReason}: ${run.summary}`);
    assert.equal(run.stopReason, 'finished');
    assert.equal(run.summary, 'Added mul.js with a test; npm test passes (2 tests).');
    assert.equal(run.turns, 6);
    assert.equal(run.outputTokens, 60);
    assert.equal(model.calls.length, 6);

    // The work really happened in the NAV workspace.
    const session = await waitForStatus(base, s.id, ['ready']);
    assert.equal(session.status, 'ready', 'session returns to ready when the agent finishes');
    const log = await exec(base, s.id, 'git log --format=%s -n 2 && git status --porcelain && cat README.md');
    assert.equal(log.exitCode, 0);
    assert.match(log.stdout, /^Add mul\nfixture\n# fixture\n\nsum and mul.\n$/);

    const state = await agentState(base, s.id);
    assert.equal(state.available, true);
    assert.equal(state.activeRun, null);
    assert.deepEqual(state.plan?.steps.map((x) => x.status), ['done', 'done']);

    const types = (await events(base, s.id)).map((e) => e.type);
    for (const t of ['agent.run.created', 'agent.run.started', 'agent.message', 'agent.plan', 'agent.tool.started', 'agent.tool.finished', 'agent.run.ended']) {
      assert.ok(types.includes(t), `event ${t}`);
    }
    assert.ok(types.indexOf('status') < types.indexOf('agent.run.started'));
    await assertConversation(app, s.id);
  });

  test('approval policy: a gated command waits for a human; deny and approve both reach the agent', async () => {
    const model = new ScriptedModel([
      () => [toolUse('shell', { command: 'git push origin HEAD' })],
      (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.equal(r.is_error, true);
        assert.match(r.content, /A human denied this command: GRYFYN delivers branches itself\. It was not run\./);
        return [toolUse('shell', { command: 'docker ps; echo ran-after-approval' })];
      },
      (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.match(r.content, /ran-after-approval/);
        return [toolUse('finish', { outcome: 'blocked', summary: 'Cannot push from the workspace.' })];
      },
    ]);
    const { app, base } = await boot(model);
    const s = await newSession(app, base, 'push the branch');

    let run = await waitForRun(app, base, s.id, ['waiting_approval', 'failed']);
    assert.equal(run.status, 'waiting_approval', run.summary ?? '');
    let state = await agentState(base, s.id);
    const [push] = state.approvals;
    assert.equal(push.status, 'pending');
    assert.equal(push.kind, 'git-push');
    assert.deepEqual(push.request, { tool: 'shell', input: { command: 'git push origin HEAD' } });
    assert.equal((await waitForStatus(base, s.id, ['ready'])).status, 'ready', 'session is usable by the human while the agent waits');

    const d = await api<Approval>(base, 'POST', `/api/v1/sessions/${s.id}/approvals/${push.id}`, { decision: 'deny', note: 'GRYFYN delivers branches itself' });
    assert.equal(d.status, 200);
    assert.equal(d.body.status, 'denied');
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/approvals/${push.id}`, { decision: 'approve' })).status, 409, 'decisions are final');

    run = await waitFor('second approval', async () => {
      state = await agentState(base, s.id);
      return state.approvals.find((a) => a.status === 'pending' && a.kind === 'docker') ? state.activeRun : null;
    });
    const docker = state.approvals.find((a) => a.kind === 'docker')!;
    assert.equal((await api<Approval>(base, 'POST', `/api/v1/sessions/${s.id}/approvals/${docker.id}`, { decision: 'approve', by: 'alice' })).body.decidedBy, 'alice');

    run = await waitForRun(app, base, s.id, ['completed', 'failed']);
    assert.equal(run.status, 'completed', run.summary ?? '');
    assert.equal(run.stopReason, 'blocked');
    assert.equal(state.runs.length, 1, 'approvals continue the same run');
    await assertConversation(app, s.id);
  });

  test('ask_human yields; the reply starts a follow-up run; messages sent mid-run arrive at the next turn', async () => {
    let base = '';
    let sessionId = '';
    const model = new ScriptedModel([
      () => [toolUse('ask_human', { question: 'What should the function be called?' })],
      async (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.equal(r.content, 'operator replied:\ncall it mul');
        // A human writes while the model is thinking: it must arrive with the next tool results.
        const posted = await api(base, 'POST', `/api/v1/sessions/${sessionId}/messages`, { body: 'also keep README short' });
        assert.equal(posted.status, 202);
        return [toolUse('shell', { command: 'true' })];
      },
      (m) => {
        const last = lastUser(m);
        assert.match(resultsOf(last)[0].content, /^exit_code: 0/);
        assert.deepEqual(textsOf(last), ['Message from operator (human):\nalso keep README short']);
        return [text('Understood. Nothing else to do.')];
      },
    ]);
    const booted = await boot(model);
    base = booted.base;
    const s = await newSession(booted.app, base, 'add a function');
    sessionId = s.id;

    const first = await waitForRun(booted.app, base, s.id, ['yielded', 'failed']);
    assert.equal(first.status, 'yielded', first.summary ?? '');
    assert.equal(first.stopReason, 'question');
    assert.equal((await agentState(base, s.id)).pendingQuestion, 'What should the function be called?');
    assert.ok((await events(base, s.id)).some((e) => e.type === 'agent.question'));

    await api(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'call it mul' });
    const second = await waitFor('follow-up run to end', async () => {
      const st = await agentState(base, s.id);
      return st.runs.length === 2 && ['completed', 'failed', 'stopped'].includes(st.runs[0].status) ? st.runs[0] : null;
    });
    await booted.app.engine.settle();
    assert.equal(second.status, 'completed', second.summary ?? '');
    assert.equal(second.stopReason, 'end_turn');
    assert.equal(second.summary, 'Understood. Nothing else to do.');
    assert.equal((await agentState(base, s.id)).pendingQuestion, null);
    await assertConversation(booted.app, s.id);
  });

  test('takeover: the agent yields mid-turn, the human works in the workspace, a message hands it back', async () => {
    const model = new ScriptedModel([
      () => [toolUse('shell', { command: 'echo from-agent > /workspace/notes.txt' })],
      blockUntilAborted,
      (m) => {
        assert.deepEqual(textsOf(lastUser(m)), ['Message from operator (human):\nI added a line to notes.txt; continue.']);
        return [toolUse('read_file', { path: '/workspace/notes.txt' })];
      },
      (m) => {
        assert.match(resultsOf(lastUser(m))[0].content, /from-agent\n.*from-human/s);
        return [toolUse('finish', { outcome: 'completed', summary: 'ok' })];
      },
    ]);
    const { app, base } = await boot(model);
    const s = await newSession(app, base, 'take notes');
    await waitFor('first tool call', async () => (await events(base, s.id)).some((e) => e.type === 'agent.tool.finished'));
    await waitFor('second model call', async () => model.calls.length === 2);

    const t = await api<{ run: AgentRun }>(base, 'POST', `/api/v1/sessions/${s.id}/takeover`);
    assert.equal(t.status, 200);
    const run = await waitForRun(app, base, s.id, ['yielded', 'failed']);
    assert.equal(run.status, 'yielded');
    assert.equal(run.stopReason, 'takeover');
    await waitForStatus(base, s.id, ['ready']);

    const h = await exec(base, s.id, 'echo from-human >> /workspace/notes.txt && cat /workspace/notes.txt');
    assert.equal(h.stdout, 'from-agent\nfrom-human\n');

    await api(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'I added a line to notes.txt; continue.' });
    const next = await waitFor('run after takeover', async () => {
      const st = await agentState(base, s.id);
      return st.runs.length === 2 && ['completed', 'failed'].includes(st.runs[0].status) ? st.runs[0] : null;
    });
    await app.engine.settle();
    assert.equal(next.status, 'completed', next.summary ?? '');
    await assertConversation(app, s.id);
  });

  test('stops a run at the turn limit and on interrupt; stopping the session ends its run', async () => {
    const loop: () => Block[] = () => [toolUse('shell', { command: 'true' })];
    const model = new ScriptedModel([loop, loop, loop, loop, blockUntilAborted]);
    const { app, base } = await boot(model, { GRYFYN_MAX_TURNS: '3' });
    const s = await newSession(app, base, 'loop forever');
    const run = await waitForRun(app, base, s.id, ['stopped', 'failed']);
    assert.equal(run.stopReason, 'max_turns');
    assert.equal(run.turns, 3);

    // A new message starts a fresh run with a fresh budget; interrupt it while the model is thinking.
    await api(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'keep going' });
    await waitFor('blocked model call', async () => model.calls.length === 5);
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/agent/stop`)).status, 200);
    const stopped = await waitFor('interrupted run', async () => {
      const st = await agentState(base, s.id);
      return st.runs.length === 2 && st.runs[0].status === 'stopped' ? st.runs[0] : null;
    });
    assert.equal(stopped.stopReason, 'stopped_by_user');
    assert.equal((await waitForStatus(base, s.id, ['ready'])).status, 'ready', 'interrupt keeps the session');

    // Session stop while the agent waits for approval: reconcile ends the run.
    const gated = new ScriptedModel([() => [toolUse('shell', { command: 'git push' })]]);
    const b = await boot(gated);
    const s2 = await newSession(b.app, b.base, 'push');
    await waitForRun(b.app, b.base, s2.id, ['waiting_approval']);
    await api(b.base, 'POST', `/api/v1/sessions/${s2.id}/stop`);
    await b.app.engine.reconcile();
    const ended = (await agentState(b.base, s2.id)).runs[0];
    assert.equal(ended.status, 'stopped');
    assert.equal(ended.stopReason, 'session_ended');
    assert.equal((await agentState(b.base, s2.id)).approvals[0].status, 'expired');
  });

  test('a run survives an API restart: finished tool calls are not repeated, interrupted ones are reported', async () => {
    const modelA = new ScriptedModel([
      () => [toolUse('shell', { command: 'echo once >> /workspace/count' })],
      blockUntilAborted,
    ]);
    const a = await boot(modelA);
    const s = await newSession(a.app, a.base, 'count');
    await waitFor('first tool call', async () => (await events(a.base, s.id)).some((e) => e.type === 'agent.tool.finished'));
    await waitFor('model call in flight', async () => modelA.calls.length === 2);
    await a.app.close();
    apps.splice(apps.indexOf(a.app), 1);

    // Simulate a crash in the middle of a later turn: an assistant message whose tool calls had started.
    const db = (await boot(null)).app.db;
    const interrupted = toolUse('shell', { command: 'echo twice >> /workspace/count' });
    const rerun = toolUse('read_file', { path: '/workspace/count' });
    const { rows: [run] } = await db.query(`SELECT id FROM agent_runs WHERE session_id = $1`, [s.id]);
    await db.query(`INSERT INTO agent_messages (session_id, seq, run_id, role, content) VALUES ($1, 3, $2, 'assistant', $3)`,
      [s.id, run.id, JSON.stringify([interrupted, rerun])]);
    for (const tu of [interrupted, rerun]) {
      await db.query(`INSERT INTO agent_tool_calls (tool_use_id, session_id, run_id, name, input, status) VALUES ($1, $2, $3, $4, $5, 'started')`,
        [tu.id, s.id, run.id, tu.name, JSON.stringify(tu.input)]);
    }
    const sess = await db.query('SELECT status FROM sessions WHERE id = $1', [s.id]);
    assert.equal(sess.rows[0].status, 'running', 'the session is still marked running after the crash');

    const model = new ScriptedModel([(m) => {
      const [r1, r2] = resultsOf(lastUser(m));
      assert.equal(r1.is_error, true);
      assert.match(r1.content, /interrupted by a GRYFYN restart/);
      assert.match(r2.content, /1\tonce\n/);
      return [toolUse('finish', { outcome: 'completed', summary: 'recovered' })];
    }]);
    const b = await boot(model);
    created.push({ app: b.app, id: s.id });
    await b.app.engine.reconcile();
    const done = await waitForRun(b.app, b.base, s.id, ['completed', 'failed']);
    assert.equal(done.status, 'completed', done.summary ?? '');
    assert.equal(done.id, run.id, 'the same run resumed');
    assert.equal((await exec(b.base, s.id, 'cat /workspace/count')).stdout, 'once\n', 'no tool call ran twice');
    await assertConversation(b.app, s.id);
  });

  test('without a model GRYFYN still runs sessions; the agent reports itself unavailable', async () => {
    const { app, base } = await boot(null);
    const s = await newSession(app, base, 'no model');
    await waitForStatus(base, s.id, ['ready']);
    const st = await agentState(base, s.id);
    assert.equal(st.available, false);
    assert.equal(st.runs.length, 0);
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'hello' })).status, 202);
    const start = await api<{ error: { code: string } }>(base, 'POST', `/api/v1/sessions/${s.id}/agent/start`);
    assert.equal(start.status, 503);
    assert.equal(start.body.error.code, 'agent_unavailable');
    assert.equal((await api<{ agent: unknown }>(base, 'GET', '/api/v1/health')).body.agent, null);
    assert.equal((await exec(base, s.id, 'echo works')).stdout, 'works\n');
  });
});
