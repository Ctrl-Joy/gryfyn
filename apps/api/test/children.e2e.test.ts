// Stage 4: child sessions, end to end on real NAV workspaces. A parent agent splits a task between two children,
// answers one child's question, collects both children's commits as branches, merges them and verifies; children
// never open pull requests, cannot start children, and stop with their parent. Models are scripted per session.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import { ChildSessions } from '../src/agent/children.ts';
import type { Session } from '../src/sessions/service.ts';
import { lastUser, resultsOf, RoutedModel, toolUse } from './scripted-model.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor, waitForStatus } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

describe('stage 4: child sessions', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  const apps: App[] = [];
  before(async () => { await resetDatabase(testConfig().GRYFYN_DATABASE_URL); });
  after(async () => {
    for (const app of apps) {
      const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
      for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
      await app.close().catch(() => {});
    }
  });

  test('a parent fans out to two children, answers a question, collects and merges their branches', async () => {
    const ids: Record<string, string> = {};
    const commit = (msg: string) => toolUse('shell', { command: `git add -A && git -c user.email=c@gryfyn.test -c user.name=child commit -qm "${msg}" && git log --oneline -1` });
    const model = new RoutedModel({
      'PARENT-TASK': [
        () => [
          toolUse('spawn_session', { title: 'mul', task: 'CHILD-A: add mul.js exporting mul(a, b) with a node:test test, and commit.' }),
          toolUse('spawn_session', { title: 'sub', task: 'CHILD-B: add a subtraction function with a node:test test, and commit.' }),
        ],
        (m) => {
          const [a, b] = resultsOf(lastUser(m));
          ids.a = /Started child session (ses_\w+)/.exec(a.content)![1];
          ids.b = /Started child session (ses_\w+)/.exec(b.content)![1];
          return [toolUse('wait_sessions', { timeout_seconds: 900 })];
        },
        (m) => {
          const [w] = resultsOf(lastUser(m));
          assert.match(w.content, new RegExp(`${ids.a} "mul": finished\\n  summary: added mul`));
          assert.match(w.content, new RegExp(`${ids.b} "sub": question\\n  question: Should it be called sub or minus\\?`));
          return [toolUse('message_session', { id: ids.b, message: 'Call it sub.' }), toolUse('wait_sessions', { ids: [ids.b], timeout_seconds: 900 })];
        },
        (m) => {
          const [msg, w] = resultsOf(lastUser(m));
          assert.match(msg.content, /Message delivered/);
          assert.match(w.content, new RegExp(`${ids.b} "sub": finished\\n  summary: added sub`));
          return [toolUse('collect_session', { id: ids.a }), toolUse('collect_session', { id: ids.b }), toolUse('list_sessions', {})];
        },
        (m) => {
          const [ca, cb, list] = resultsOf(lastUser(m));
          assert.match(ca.content, new RegExp(`Collected ${ids.a} into branch children/${ids.a} \\(1 commit, 2 files changed\\)`));
          assert.match(cb.content, new RegExp(`Collected ${ids.b} into branch children/${ids.b} \\(1 commit, 2 files changed\\)`));
          assert.match(list.content, new RegExp(`${ids.a} "mul": stopped`));
          return [toolUse('shell', { command: `git -c user.email=p@gryfyn.test -c user.name=parent merge -q --no-edit children/${ids.a} children/${ids.b} && npm test 2>&1 | grep -E "^# (pass|fail)" && git status --porcelain && ls` })];
        },
        (m) => {
          const [t] = resultsOf(lastUser(m));
          assert.match(t.content, /^exit_code: 0\n[\s\S]*# pass 3\n# fail 0\n/);
          assert.match(t.content, /mul\.js[\s\S]*sub\.js/);
          return [toolUse('finish', { outcome: 'completed', summary: 'Merged mul and sub from two child sessions; 3 tests pass.' })];
        },
      ],
      'CHILD-A': [
        () => [toolUse('spawn_session', { task: 'grandchild' })],
        (m) => {
          assert.match(resultsOf(lastUser(m))[0].content, /Child sessions cannot manage sessions of their own/);
          return [
            toolUse('write_file', { path: 'mul.js', content: 'export const mul = (a, b) => a * b;\n' }),
            toolUse('write_file', { path: 'mul.test.js', content: "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { mul } from './mul.js';\ntest('mul', () => assert.equal(mul(2, 3), 6));\n" }),
            commit('Add mul'),
          ];
        },
        () => [toolUse('finish', { outcome: 'completed', summary: 'added mul' })],
      ],
      'CHILD-B': [
        () => [toolUse('ask_human', { question: 'Should it be called sub or minus?' })],
        (m) => {
          assert.match(resultsOf(lastUser(m))[0].content, /Call it sub\./);
          return [
            toolUse('write_file', { path: 'sub.js', content: 'export const sub = (a, b) => a - b;\n' }),
            toolUse('write_file', { path: 'sub.test.js', content: "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sub } from './sub.js';\ntest('sub', () => assert.equal(sub(5, 3), 2));\n" }),
            commit('Add sub'),
          ];
        },
        () => [toolUse('finish', { outcome: 'completed', summary: 'added sub' })],
      ],
    });
    const { app, base } = await startApp(testConfig({ GRYFYN_AUTO_DELIVER: '1' }), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(app);
    const fixture = makeFixtureRepo();
    const parent = (await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'PARENT-TASK: add mul and sub, in parallel.', repoUrl: fixture.url })).body;

    const run = await waitFor('parent run ended', async () => {
      const s = await app.engine.state(parent.id);
      return s.runs[0] && ['completed', 'failed', 'stopped'].includes(s.runs[0].status) ? s.runs[0] : null;
    }, 20 * 60_000);
    assert.equal(run.status, 'completed', run.summary ?? '');

    const { rows: children } = await app.db.query('SELECT id, parent_id, status FROM sessions WHERE parent_id = $1 ORDER BY created_at', [parent.id]);
    assert.deepEqual(children.map((c) => c.id), [ids.a, ids.b], 'exactly the two children');
    assert.deepEqual(children.map((c) => c.status), ['stopped', 'stopped'], 'collected children are stopped');
    const { rows: childDeliveries } = await app.db.query('SELECT session_id FROM deliveries WHERE session_id = ANY($1)', [[ids.a, ids.b]]);
    assert.equal(childDeliveries.length, 0, 'children never deliver');
    await waitFor('parent delivered', async () => (await app.db.query(`SELECT status, commits FROM deliveries WHERE session_id = $1 AND status NOT IN ('exporting','pushing','reviewing')`, [parent.id])).rows[0], 300_000)
      .then((d) => assert.equal(d.commits, 3, 'both child commits and the merge'));
    const types = (await app.db.query(`SELECT type FROM session_events WHERE session_id = $1`, [parent.id])).rows.map((r) => r.type);
    assert.equal(types.filter((t) => t === 'session.child_started').length, 2);
    assert.equal(types.filter((t) => t === 'session.child_collected').length, 2);
  });

  test('a replayed spawn returns the same child; limits apply; children stop with their parent', async () => {
    const cfg = testConfig({ GRYFYN_MAX_CHILDREN: '1' });
    const { app, base } = await startApp(cfg);
    apps.push(app);
    const fixture = makeFixtureRepo();
    const parent = (await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'coordinator', repoUrl: fixture.url })).body;
    await waitForStatus(base, parent.id, ['ready']);
    const children = new ChildSessions({ db: app.db, nav: app.nav, sessions: app.sessions, cfg, postMessage: async () => {}, agentAvailable: () => true });
    const call = { sessionId: parent.id, toolUseId: 'toolu_replay_1' };
    const first = await children.run('spawn_session', { task: 'one' }, call);
    const again = await children.run('spawn_session', { task: 'one' }, call);
    assert.equal(again.meta?.childId, first.meta?.childId, 'same tool call, same child');
    const over = await children.run('spawn_session', { task: 'two' }, { ...call, toolUseId: 'toolu_other' });
    assert.equal(over.isError, true);
    assert.match(over.content, /limit is 1/);
    const bad = await children.run('message_session', { id: 'ses_notmine' }, call).catch((e: Error) => e);
    assert.ok(bad instanceof Error, 'invalid input is rejected');
    const foreign = await children.run('collect_session', { id: parent.id }, call).catch((e: Error) => e);
    assert.match(String(foreign), /is not one of your child sessions/);

    const childId = first.meta!.childId as string;
    await waitForStatus(base, childId, ['ready']);
    await app.sessions.stop(parent.id, 'done');
    assert.equal((await app.sessions.get(childId)).status, 'stopped');
    assert.match((await app.sessions.get(childId)).statusReason ?? '', new RegExp(`parent ${parent.id} stopped`));
  });
});
