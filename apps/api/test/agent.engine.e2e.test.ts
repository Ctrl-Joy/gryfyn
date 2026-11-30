// Stage 2: agent engine end to end. Real NAV sandboxes, real Postgres, real git; the model is the scripted
// test double (see scripted-model.ts), so these tests verify the engine, not the model.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { AgentRun } from '../src/agent/engine.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitForStatus } from './helpers.ts';
import { ScriptedModel, toolResults } from './scripted-model.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

async function waitForRun(base: string, sessionId: string, want: AgentRun['status'][], timeoutMs = 300_000): Promise<AgentRun> {
  const deadline = Date.now() + timeoutMs;
  let last: AgentRun | undefined;
  while (Date.now() < deadline) {
    const runs = (await api<{ items: AgentRun[] }>(base, 'GET', `/api/v1/sessions/${sessionId}/runs`)).body.items;
    last = runs.at(-1);
    if (last && want.includes(last.status)) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for run ${want.join('|')}; last ${last?.status} ${last?.stopReason}`);
}

const exec = async (base: string, id: string, command: string) =>
  (await api<{ exitCode: number; stdout: string; stderr: string }>(base, 'POST', `/api/v1/sessions/${id}/exec`, { command })).body;

describe('stage 2: agent engine', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  let cfg: Config;
  let app: App;
  let base: string;
  const model = new ScriptedModel();
  const fixture = makeFixtureRepo();
  const created: string[] = [];

  before(async () => {
    cfg = testConfig({ GRYFYN_AGENT_AUTOSTART: 'true', GRYFYN_AGENT_MAX_TURNS: '6', GRYFYN_AGENT_LEASE_SECONDS: '15' });
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
    ({ app, base } = await startApp(cfg, { model, ownerId: 'process-A' }));
  });

  after(async () => {
    for (const id of created) await app.sessions.stop(id, 'test cleanup').catch(() => {});
    await app.close();
  });

  async function newSession(script: string, task: string): Promise<Session> {
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: `${task}\n[script:${script}]`, repoUrl: fixture.url });
    assert.equal(r.status, 201);
    created.push(r.body.id);
    return r.body;
  }

  test('autostarts on a new session and completes a task: plan, read, edit, write, test, commit, finish', async () => {
    model.script('full', [
      { text: 'Looking at the code first.', tools: [
        { id: 'tu_plan1', name: 'update_plan', input: { steps: [{ title: 'Add multiply', status: 'in_progress' }, { title: 'Test and commit', status: 'pending' }] } },
        { id: 'tu_read', name: 'read_file', input: { path: 'sum.js' } },
      ] },
      { tools: [
        { id: 'tu_stale', name: 'edit_file', input: { path: 'README.md', old_str: '# fixture', new_str: '# fixture lib' } },
        { id: 'tu_edit', name: 'edit_file', input: { path: 'sum.js', old_str: 'export const sum = (a, b) => a + b;', new_str: 'export const sum = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;' } },
        { id: 'tu_write', name: 'write_file', input: { path: 'multiply.test.js', content: "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { multiply } from './sum.js';\ntest('multiply', () => assert.equal(multiply(3, 4), 12));\n" } },
      ] },
      { tools: [{ id: 'tu_test', name: 'shell', input: { command: 'npm test 2>&1' } }] },
      { tools: [
        { id: 'tu_commit', name: 'shell', input: { command: 'git add -A && git commit -q -m "Add multiply" && git log -1 --format="%an <%ae> %s"' } },
        { id: 'tu_plan2', name: 'update_plan', input: { steps: [{ title: 'Add multiply', status: 'done' }, { title: 'Test and commit', status: 'done' }] } },
      ] },
      { tools: [{ id: 'tu_finish', name: 'finish', input: { outcome: 'completed', summary: 'Added multiply() with a test; npm test passes (2 tests).' } }] },
    ]);
    const s = await newSession('full', 'Add a multiply function with a test.');
    const run = await waitForRun(base, s.id, ['completed', 'failed', 'stopped']);
    assert.equal(run.status, 'completed', run.stopReason ?? '');
    assert.equal(run.summary, 'Added multiply() with a test; npm test passes (2 tests).');
    assert.equal(run.turns, 5);
    assert.equal(run.outputTokens, 1000);

    const calls = model.calls.get('full')!;
    // The first message is the task, with the repository and its HEAD.
    const firstText = JSON.stringify(calls[0][0].content);
    assert.match(firstText, /Add a multiply function/);
    assert.ok(firstText.includes(fixture.head), 'task message names the checked-out commit');

    const results = toolResults(calls[4]);
    assert.match(results.get('tu_read')!.content, /export const sum/);
    assert.equal(results.get('tu_stale')!.isError, true, 'editing an unread file is refused');
    assert.match(results.get('tu_stale')!.content, /read .*README.md before editing/);
    assert.equal(results.get('tu_edit')!.isError, false, results.get('tu_edit')!.content);
    assert.equal(results.get('tu_test')!.isError, false, results.get('tu_test')!.content);
    assert.match(results.get('tu_test')!.content, /pass 2/);
    assert.match(results.get('tu_commit')!.content, /GRYFYN <gryfyn@users\.noreply\.github\.com> Add multiply/);

    // The work is really in the workspace, and the human has the session back.
    const ws = await exec(base, s.id, 'git status --porcelain && git log --oneline | head -2 && node -e "import(\'./sum.js\').then(m => console.log(m.multiply(6, 7)))"');
    assert.equal(ws.exitCode, 0, ws.stderr);
    assert.match(ws.stdout, /Add multiply/);
    assert.match(ws.stdout, /\n42\n$/);
    assert.equal((await api<Session>(base, 'GET', `/api/v1/sessions/${s.id}`)).body.status, 'ready');

    const plan = (await api<{ steps: { status: string }[] }>(base, 'GET', `/api/v1/sessions/${s.id}/plan`)).body;
    assert.deepEqual(plan.steps.map((p) => p.status), ['done', 'done']);

    const types = (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${s.id}/events?limit=1000`)).body.items.map((e) => e.type);
    for (const t of ['agent.run.started', 'agent.message', 'agent.plan', 'agent.tool_call', 'agent.tool_started', 'agent.tool_result', 'agent.usage', 'agent.run.finished']) {
      assert.ok(types.includes(t), `event ${t}`);
    }
  });

  test('a gated command waits for approval; a denial reaches the model and the command never runs', async () => {
    model.script('approval', [
      { tools: [{ id: 'tu_push', name: 'shell', input: { command: 'echo ran > /workspace/push-ran && git push origin HEAD' } }] },
      { tools: [{ id: 'tu_docker', name: 'shell', input: { command: 'docker ps; echo docker-ran > /workspace/docker-ran' } }] },
      { tools: [{ name: 'finish', input: { outcome: 'blocked', summary: 'push denied' } }] },
    ]);
    const s = await newSession('approval', 'Ship it.');
    const waiting = await waitForRun(base, s.id, ['waiting_approval']);
    const pending = (await api<{ items: { id: string; reason: string; request: { input: { command: string } } }[] }>(base, 'GET', `/api/v1/sessions/${s.id}/approvals?status=pending`)).body.items;
    assert.equal(pending.length, 1);
    assert.match(pending[0].reason, /pushes code/);
    assert.match(pending[0].request.input.command, /git push/);
    assert.equal((await exec(base, s.id, 'test -e /workspace/push-ran && echo yes || echo no')).stdout, 'no\n', 'nothing ran while waiting');

    const denied = await api(base, 'POST', `/api/v1/approvals/${pending[0].id}`, { decision: 'deny', note: 'GRYFYN opens the PR itself' });
    assert.equal(denied.status, 200);
    // The second command (docker) is gated too: approve it, so it really runs.
    const second = await (async () => {
      for (let i = 0; i < 60; i++) {
        const items = (await api<{ items: { id: string }[] }>(base, 'GET', `/api/v1/sessions/${s.id}/approvals?status=pending`)).body.items;
        if (items.length) return items[0];
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error('second approval never requested');
    })();
    assert.equal((await api(base, 'POST', `/api/v1/approvals/${second.id}`, { decision: 'approve' })).status, 200);
    assert.equal((await api(base, 'POST', `/api/v1/approvals/${second.id}`, { decision: 'deny' })).status, 409, 'decisions are final');

    const run = await waitForRun(base, s.id, ['stopped', 'completed', 'failed']);
    assert.equal(run.id, waiting.id);
    assert.equal(run.stopReason, 'blocked');
    const results = toolResults(model.calls.get('approval')!.at(-1)!);
    assert.equal(results.get('tu_push')!.isError, true);
    assert.match(results.get('tu_push')!.content, /denied.*GRYFYN opens the PR itself/);
    // The approved command really ran: docker itself is absent from the sandbox, then the echo succeeded.
    assert.equal(results.get('tu_docker')!.isError, false, results.get('tu_docker')!.content);
    assert.match(results.get('tu_docker')!.content, /docker: (command )?not found/);
    assert.doesNotMatch(results.get('tu_docker')!.content, /denied/);
    const after = await exec(base, s.id, 'ls /workspace');
    assert.doesNotMatch(after.stdout, /push-ran/, 'the denied command never ran');
    assert.match(after.stdout, /docker-ran/, 'the approved command ran');
  });

  test('human messages arrive at the next turn; takeover yields the workspace; a new message resumes the agent', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    model.script('takeover', [
      { tools: [{ id: 'tu_sleep', name: 'shell', input: { command: 'sleep 2; echo slept' } }], before: () => {} },
      // Never reached in the first run: takeover yields before the next model call.
      { tools: [{ name: 'finish', input: { outcome: 'completed', summary: 'resumed after takeover' } }], before: () => gate },
    ]);
    const s = await newSession('takeover', 'Do something slow.');
    await waitForRun(base, s.id, ['running']);
    // Both requests land while the agent is busy.
    const msg = await api<{ delivery: string }>(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'please also update the README' });
    assert.equal(msg.status, 202);
    assert.equal(msg.body.delivery, 'queued');
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/takeover`)).status, 200);

    const yielded = await waitForRun(base, s.id, ['yielded', 'completed', 'failed', 'stopped']);
    assert.equal(yielded.status, 'yielded');
    assert.equal(yielded.stopReason, 'human took over');
    assert.equal(model.calls.get('takeover')!.length, 1, 'no model call after the takeover request');
    // The queued message was recorded with the tool result, so the agent sees it when it resumes.
    const transcript = (await api<{ items: { role: string; content: unknown }[] }>(base, 'GET', `/api/v1/sessions/${s.id}/transcript`)).body.items;
    assert.match(JSON.stringify(transcript.at(-1)), /please also update the README/);

    // The human works in the workspace...
    assert.equal((await api<Session>(base, 'GET', `/api/v1/sessions/${s.id}`)).body.status, 'ready');
    assert.equal((await exec(base, s.id, 'echo human-edit >> README.md && echo ok')).stdout, 'ok\n');
    // ...then hands back with a message, which starts a new run on the same conversation.
    release();
    const resumed = await api<{ delivery: string; runId: string }>(base, 'POST', `/api/v1/sessions/${s.id}/messages`, { body: 'I edited the README, continue' });
    assert.equal(resumed.status, 201);
    assert.equal(resumed.body.delivery, 'started');
    const run2 = await waitForRun(base, s.id, ['completed', 'failed', 'stopped']);
    assert.equal(run2.id, resumed.body.runId);
    assert.equal(run2.status, 'completed');
    const history = model.calls.get('takeover')!.at(-1)!;
    assert.match(JSON.stringify(history), /please also update the README/);
    assert.match(JSON.stringify(history.at(-1)), /I edited the README, continue/);
  });

  test('stop aborts a long model call; limits end runaway runs', async () => {
    model.script('stop', [{ before: (_h, signal) => new Promise<void>((r) => signal.addEventListener('abort', () => r())), text: 'never' }]);
    const s = await newSession('stop', 'Think forever.');
    await waitForRun(base, s.id, ['running']);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/agent/stop`)).status, 200);
    const stopped = await waitForRun(base, s.id, ['stopped', 'failed', 'completed']);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.stopReason, 'stopped by human');
    assert.equal((await waitForStatus(base, s.id, ['ready'])).status, 'ready');

    model.script('loop', Array.from({ length: 10 }, () => ({ tools: [{ name: 'shell', input: { command: 'true' } }] })));
    const l = await newSession('loop', 'Loop.');
    const limited = await waitForRun(base, l.id, ['stopped', 'failed', 'completed']);
    assert.equal(limited.stopReason, 'turn limit (6) reached');
    assert.equal(limited.turns, 6);

    model.script('refuse', [{ text: '', stopReason: 'refusal' }]);
    const r = await newSession('refuse', 'Refuse.');
    const refused = await waitForRun(base, r.id, ['failed', 'stopped', 'completed']);
    assert.equal(refused.status, 'failed');
    assert.match(refused.stopReason!, /model declined \(test\)/);
  });

  test('a run whose process died is resumed elsewhere; a half-finished write is reported, not repeated', async () => {
    let crash!: () => void;
    const crashed = new Promise<void>((r) => { crash = r; });
    model.script('crash', [
      { tools: [{ id: 'tu_w1', name: 'write_file', input: { path: 'crash.txt', content: 'one' } }] },
      // Process A "dies" while this turn is in flight: we stop it below, before it records anything.
      { before: () => crashed, tools: [{ name: 'finish', input: { outcome: 'completed', summary: 'unreachable' } }] },
    ]);
    const s = await newSession('crash', 'Write a file.');
    await waitForRun(base, s.id, ['running']);
    // Wait until the first turn's tool ran and the second model call is pending.
    for (let i = 0; i < 120 && (model.calls.get('crash')?.length ?? 0) < 2; i++) await new Promise((r) => setTimeout(r, 250));
    assert.equal(model.calls.get('crash')!.length, 2);
    const runId = (await api<{ items: AgentRun[] }>(base, 'GET', `/api/v1/sessions/${s.id}/runs`)).body.items.at(-1)!.id;

    // Simulate the crash: a write was in flight (started, never finished) when process A vanished.
    await app.db.query(
      `INSERT INTO agent_messages (session_id, seq, run_id, role, content)
       SELECT $1, MAX(seq) + 1, $2, 'assistant', $3 FROM agent_messages WHERE session_id = $1`,
      [s.id, runId, JSON.stringify([
        { type: 'tool_use', id: 'tu_inflight', name: 'write_file', input: { path: 'crash.txt', content: 'two' } },
        { type: 'tool_use', id: 'tu_reread', name: 'read_file', input: { path: 'crash.txt' } },
      ])]);
    await app.db.query("INSERT INTO session_events (session_id, type, payload) VALUES ($1, 'agent.tool_started', $2), ($1, 'agent.tool_started', $3)",
      [s.id, { runId, toolUseId: 'tu_inflight', name: 'write_file' }, { runId, toolUseId: 'tu_reread', name: 'read_file' }]);
    await app.db.query("UPDATE agent_runs SET lease_owner = 'process-A', lease_until = now() + interval '1 hour' WHERE id = $1", [runId]);

    // Process B starts. While A's lease is valid, B must not take the run.
    const model2 = new ScriptedModel();
    model2.script('crash', [{ tools: [{ name: 'finish', input: { outcome: 'completed', summary: 'recovered' } }] }]);
    const b = await startApp(cfg, { model: model2, ownerId: 'process-B' });
    try {
      assert.deepEqual((await b.app.engine.reconcile()).filter((a) => a.startsWith(runId)), [], 'a live lease is respected');
      // A's lease expires (A is gone).
      await app.db.query("UPDATE agent_runs SET lease_until = now() - interval '1 second' WHERE id = $1", [runId]);
      assert.deepEqual((await b.app.engine.reconcile()).filter((a) => a.startsWith(runId)), [`${runId}: resumed`]);
      const run = await waitForRun(b.base, s.id, ['completed', 'failed', 'stopped']);
      assert.equal(run.status, 'completed', run.stopReason ?? '');
      assert.equal(run.summary, 'recovered');
      const results = toolResults(model2.calls.get('crash')![0]);
      assert.equal(results.get('tu_inflight')!.isError, true);
      assert.match(results.get('tu_inflight')!.content, /effect is unknown/);
      assert.equal(results.get('tu_reread')!.isError, false, 'idempotent reads are re-run');
      assert.match(results.get('tu_reread')!.content, /\bone\b/);
    } finally {
      crash(); // let process A's pending call return; its lease is gone, so it records nothing
      await b.app.close();
    }
  });

  test('without a model the agent API reports 503 and sessions still work', async () => {
    const c = await startApp(testConfig(), { model: null });
    try {
      const health = (await api<{ agent: string }>(c.base, 'GET', '/api/v1/health')).body;
      assert.equal(health.agent, 'no model configured');
      const s = await api<Session>(c.base, 'POST', '/api/v1/sessions', { prompt: 'no model', repoUrl: fixture.url });
      created.push(s.body.id);
      await waitForStatus(c.base, s.body.id, ['ready']);
      const start = await api<{ error: { code: string } }>(c.base, 'POST', `/api/v1/sessions/${s.body.id}/agent/start`);
      assert.equal(start.status, 503);
      assert.equal(start.body.error.code, 'agent_unavailable');
      assert.equal((await exec(c.base, s.body.id, 'echo still-works')).stdout, 'still-works\n');
    } finally {
      await c.app.close();
    }
  });
});
