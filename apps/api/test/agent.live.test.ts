// Live agent test: real Claude, real NAV sandbox, real repository. Runs only when ANTHROPIC_API_KEY is set; it
// spends real tokens (bounded by GRYFYN_AGENT_MAX_TURNS below). Success is judged by the workspace, not by what
// the agent says: the tests must pass and the change must be committed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import { buildApp } from '../src/app.ts';
import type { AgentRun } from '../src/agent/engine.ts';
import type { Session } from '../src/sessions/service.ts';
import { api, makeFixtureRepo, resetDatabase, testConfig, waitForStatus } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL && process.env.ANTHROPIC_API_KEY);

describe('stage 2: live agent (real Claude)', { skip: !enabled && 'set ANTHROPIC_API_KEY (and NAV_*, GRYFYN_DATABASE_URL) to run', timeout: 30 * 60_000 }, () => {
  let app: App;
  let base: string;
  let sessionId: string | undefined;
  const fixture = makeFixtureRepo();

  before(async () => {
    const cfg = testConfig({ GRYFYN_AGENT_AUTOSTART: 'true', GRYFYN_AGENT_MAX_TURNS: '30', GRYFYN_AGENT_EFFORT: 'medium' });
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
    app = await buildApp(cfg, { allowLocalRepos: true, reconcile: false });
    await app.server.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (sessionId) await app.sessions.stop(sessionId, 'test cleanup').catch(() => {});
    await app.close();
  });

  test('implements, tests and commits a small feature on its own', async () => {
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', {
      prompt: 'Add a `subtract(a, b)` function to sum.js, export it, add a test for it next to the existing test, make sure `npm test` passes, and commit.',
      repoUrl: fixture.url,
    });
    assert.equal(r.status, 201);
    sessionId = r.body.id;
    await waitForStatus(base, sessionId, ['running', 'ready']);

    let run: AgentRun | undefined;
    for (const deadline = Date.now() + 25 * 60_000; Date.now() < deadline;) {
      run = (await api<{ items: AgentRun[] }>(base, 'GET', `/api/v1/sessions/${sessionId}/runs`)).body.items.at(-1);
      if (run && !['queued', 'running', 'waiting_approval'].includes(run.status)) break;
      await new Promise((res) => setTimeout(res, 3000));
    }
    assert.ok(run, 'a run started');
    console.log(`live run: ${run.status} (${run.stopReason}) turns=${run.turns} in=${run.inputTokens} out=${run.outputTokens} cacheRead=${run.cacheReadTokens}\n${run.summary ?? ''}`);
    assert.equal(run.status, 'completed', `${run.stopReason}: ${run.summary}`);

    // Judge the workspace, not the summary.
    const check = (await api<{ exitCode: number; stdout: string; stderr: string }>(base, 'POST', `/api/v1/sessions/${sessionId}/exec`, {
      command: 'npm test 2>&1 | tail -n 8; echo "--"; git status --porcelain; echo "--"; git log --oneline -3; echo "--"; node -e "import(\'./sum.js\').then(m => console.log(m.subtract(10, 4)))"',
    })).body;
    assert.match(check.stdout, /fail 0/);
    const [, status, log, value] = check.stdout.split('--\n');
    assert.equal(status.trim(), '', 'working tree is clean (work committed)');
    assert.ok(log.trim().split('\n').length >= 2, 'a new commit exists');
    assert.equal(value.trim(), '6');
  });
});
