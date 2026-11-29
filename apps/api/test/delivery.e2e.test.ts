// Stage 3 end-to-end tests: delivery and the MANTIS review loop. Real NAV sandboxes, real Postgres, real git, and a
// real MANTIS server (local-repo mode, dev login). The model is scripted (see scripted-model.ts). MANTIS runs
// without an AI key here, so its reviews are its deterministic "mock" reviews: findings come from static analyzers
// over the real diff, and GRYFYN reports them with MANTIS's mock label.
//
// Env: the stage 1 variables, plus GRYFYN_TEST_MANTIS_URL (MANTIS with MANTIS_AUTH_MODE=dev and
// MANTIS_LOCAL_REPO_ROOTS containing GRYFYN_MANTIS_MIRROR_DIR, default /tmp/gryfyn-review-mirror).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import type { Delivery } from '../src/delivery/service.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { lastUser, resultsOf, ScriptedModel, textsOf, toolUse, type Step } from './scripted-model.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const mantisUrl = process.env.GRYFYN_TEST_MANTIS_URL;
const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);
const MIRROR = process.env.GRYFYN_MANTIS_MIRROR_DIR ?? '/tmp/gryfyn-review-mirror';

// An AWS-style access key, built at runtime so no secret-looking literal is committed in this file.
const FAKE_AWS_KEY = ['AKIA', 'Q'.repeat(16)].join('');

const commit = (msg: string) => `git add -A && git -c user.email=agent@gryfyn.test -c user.name=Agent commit -qm ${JSON.stringify(msg)}`;
const finish = (summary: string): Step => () => [toolUse('finish', { outcome: 'completed', summary })];

describe('stage 3: delivery and MANTIS review', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  const apps: App[] = [];
  const created: { app: App; id: string }[] = [];

  before(async () => { await resetDatabase(testConfig().GRYFYN_DATABASE_URL); });
  afterEach(async () => {
    for (const { app, id } of created.splice(0)) {
      await app.delivery.settle();
      await app.sessions.stop(id, 'test cleanup').catch(() => {});
    }
  });
  after(async () => { for (const app of apps) await app.close().catch(() => {}); });

  async function boot(model: ScriptedModel, overrides: Record<string, string> = {}) {
    const cfg = testConfig({
      GRYFYN_AUTO_DELIVER: '1',
      GRYFYN_MANTIS_URL: mantisUrl ?? '',
      GRYFYN_MANTIS_MODE: 'local',
      GRYFYN_MANTIS_DEV_LOGIN: '1',
      GRYFYN_MANTIS_MIRROR_DIR: MIRROR,
      GRYFYN_REVIEW_TIMEOUT_SECONDS: '300',
      ...overrides,
    });
    const r = await startApp(cfg, { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(r.app);
    return r;
  }

  async function newSession(app: App, base: string, prompt: string, repoUrl: string): Promise<Session> {
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt, repoUrl });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    created.push({ app, id: r.body.id });
    return r.body;
  }

  const delivery = async (base: string, id: string) => (await api<{ delivery: Delivery | null }>(base, 'GET', `/api/v1/sessions/${id}/delivery`)).body.delivery;
  const events = async (base: string, id: string) => (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${id}/events?limit=1000`)).body.items;

  async function waitForDelivery(base: string, id: string, statuses: string[], minRound = 1): Promise<Delivery> {
    return waitFor(`delivery of ${id} to be ${statuses.join('|')}`, async () => {
      const d = await delivery(base, id);
      return d && d.round >= minRound && statuses.includes(d.status) ? d : null;
    }, 400_000);
  }

  const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  test('review loop: MANTIS finds a committed secret, the agent fixes it, the re-review passes, the PR is marked ready',
    { skip: !mantisUrl && 'set GRYFYN_TEST_MANTIS_URL to run' }, async () => {
      const fixture = makeFixtureRepo();
      const model = new ScriptedModel([
        () => [toolUse('write_file', { path: 'config.js', content: `export const awsKey = '${FAKE_AWS_KEY}';\n` }),
          toolUse('shell', { command: commit('Add AWS config') })],
        finish('Added config.js.'),
        // Round 2: the findings arrive as a message from MANTIS.
        (m) => {
          const msg = textsOf(lastUser(m)).join('\n');
          assert.match(msg, /^Message from mantis \(human\):\nMANTIS reviewed your branch \(review round 1 of 3\)/);
          assert.match(msg, /\n1\. \[CRITICAL [a-z_]+\] .*AWS access key.* — config\.js:1 \(secret\/aws-access-key\)\n/);
          assert.doesNotMatch(msg, new RegExp(FAKE_AWS_KEY), 'the secret value itself is not echoed back');
          assert.match(msg, /mock/i);
          return [toolUse('write_file', { path: 'config.js', content: 'export const awsKey = process.env.AWS_ACCESS_KEY_ID;\n' }),
            toolUse('shell', { command: commit('Read the AWS key from the environment') })];
        },
        finish('Moved the AWS key to the environment.'),
      ]);
      const { app, base } = await boot(model, { GRYFYN_REVIEW_FIX_MOCK: '1' });
      const s = await newSession(app, base, 'configure AWS', fixture.url);

      const r1 = await waitForDelivery(base, s.id, ['fixing', 'ready', 'needs_human', 'failed', 'no_changes']);
      assert.equal(r1.status, 'fixing', `${r1.status}: ${r1.statusReason}`);
      assert.equal(r1.round, 1);
      assert.equal(r1.forge, 'local');
      assert.equal(r1.branch, `gryfyn/${s.id}`);
      assert.equal(r1.baseSha, fixture.head);
      assert.equal(r1.baseRef, 'main');
      assert.deepEqual(r1.pullRequest, { number: null, url: null, draft: true });
      assert.equal(r1.review?.mock, true);
      assert.deepEqual(r1.review?.providers, ['mock:deterministic']);
      assert.equal(r1.review?.blocking[0]?.path, 'config.js');
      assert.equal(r1.review?.blocking[0]?.severity, 'critical');
      assert.equal(gitIn(fixture.dir, 'rev-parse', `refs/heads/gryfyn/${s.id}`), r1.headSha, 'branch pushed to the remote');

      const r2 = await waitForDelivery(base, s.id, ['ready', 'needs_human', 'failed'], 2);
      assert.equal(r2.status, 'ready', `${r2.status}: ${r2.statusReason}`);
      assert.equal(r2.round, 2);
      assert.equal(r2.pullRequest?.draft, false, 'marked ready for review');
      assert.equal(r2.review?.blocking.length, 0);
      assert.notEqual(r2.review?.reviewId, r1.review?.reviewId, 'a new MANTIS review of the new head');
      assert.equal(r2.mantis.pullId, r1.mantis.pullId, 'the same MANTIS pull request is re-reviewed');
      assert.equal(r2.summary, 'Moved the AWS key to the environment.');

      // The remote branch holds both agent commits on top of the base, and nothing else.
      assert.equal(gitIn(fixture.dir, 'rev-parse', `refs/heads/gryfyn/${s.id}`), r2.headSha);
      assert.equal(gitIn(fixture.dir, 'log', '--format=%s', `${fixture.head}..gryfyn/${s.id}`), 'Read the AWS key from the environment\nAdd AWS config');
      assert.equal(gitIn(fixture.dir, 'rev-parse', 'main'), fixture.head, 'the base branch is untouched');
      assert.ok(existsSync(path.join(MIRROR, s.id, 'repo', '.git')), 'MANTIS reviewed GRYFYN\'s mirror clone');

      const types = (await events(base, s.id)).map((e) => e.type);
      for (const t of ['delivery.started', 'delivery.exported', 'delivery.pushed', 'delivery.pull_request', 'delivery.review.started', 'delivery.review.finished', 'delivery.finished']) {
        assert.ok(types.includes(t), `event ${t}`);
      }
      assert.equal(types.filter((t) => t === 'delivery.pull_request').length, 1, 'one pull request across rounds');
      assert.equal((await app.engine.state(s.id)).runs.length, 2, 'the fix was a follow-up run');
    });

  test('findings stay with a human when rounds run out, or when the review is a mock and auto-fix is off',
    { skip: !mantisUrl && 'set GRYFYN_TEST_MANTIS_URL to run' }, async () => {
      const plant: Step = () => [toolUse('write_file', { path: 'config.js', content: `export const awsKey = '${FAKE_AWS_KEY}';\n` }),
        toolUse('shell', { command: commit('Add AWS config') })];

      const a = await boot(new ScriptedModel([plant, finish('done')]), { GRYFYN_REVIEW_FIX_MOCK: '1', GRYFYN_REVIEW_MAX_ROUNDS: '1' });
      const s1 = await newSession(a.app, a.base, 'configure AWS', makeFixtureRepo().url);
      const d1 = await waitForDelivery(a.base, s1.id, ['fixing', 'ready', 'needs_human', 'failed']);
      assert.equal(d1.status, 'needs_human');
      assert.equal(d1.statusReason, 'blocking findings remain after 1 review round');
      assert.equal(d1.pullRequest?.draft, true);

      const b = await boot(new ScriptedModel([plant, finish('done')]));
      const s2 = await newSession(b.app, b.base, 'configure AWS', makeFixtureRepo().url);
      const d2 = await waitForDelivery(b.base, s2.id, ['fixing', 'ready', 'needs_human', 'failed']);
      assert.equal(d2.status, 'needs_human');
      assert.equal(d2.statusReason, 'blocking findings from a mock MANTIS review are not auto-fixed');
      assert.equal((await b.app.engine.state(s2.id)).runs.length, 1, 'nothing was sent to the agent');
    });

  test('protected paths keep a clean PR in draft for a human', { skip: !mantisUrl && 'set GRYFYN_TEST_MANTIS_URL to run' }, async () => {
    const { app, base } = await boot(new ScriptedModel([
      () => [toolUse('write_file', { path: '.github/workflows/ci.yml', content: 'name: ci\non: push\njobs: {}\n' }), toolUse('shell', { command: commit('Add CI') })],
      finish('Added CI.'),
    ]));
    const s = await newSession(app, base, 'add CI', makeFixtureRepo().url);
    const d = await waitForDelivery(base, s.id, ['ready', 'needs_human', 'failed', 'fixing']);
    assert.equal(d.status, 'needs_human', `${d.status}: ${d.statusReason}`);
    assert.deepEqual(d.protectedChanges, ['.github/workflows/ci.yml']);
    assert.match(d.statusReason ?? '', /protected paths/);
    assert.equal(d.pullRequest?.draft, true);
  });

  test('export: uncommitted work is committed by GRYFYN; no commits means nothing to deliver; rewritten history is refused', async () => {
    const fixture = makeFixtureRepo();
    const model = new ScriptedModel([
      () => [toolUse('write_file', { path: 'notes.md', content: 'left uncommitted\n' })],
      finish('Wrote notes.'),
    ]);
    // No MANTIS: the branch and draft PR are still delivered, marked unreviewed.
    const { app, base } = await boot(model, { GRYFYN_MANTIS_URL: '' });
    const s = await newSession(app, base, 'write notes', fixture.url);
    const d = await waitForDelivery(base, s.id, ['needs_human', 'failed', 'ready']);
    assert.equal(d.status, 'needs_human', `${d.status}: ${d.statusReason}`);
    assert.equal(d.statusReason, 'MANTIS is not configured, so the pull request was not reviewed');
    assert.equal(d.commits, 1);
    assert.deepEqual(d.changedFiles, ['notes.md']);
    assert.equal(gitIn(fixture.dir, 'log', '-1', '--format=%an: %s', `gryfyn/${s.id}`), 'GRYFYN: Commit changes the GRYFYN agent left uncommitted');
    const exported = (await events(base, s.id)).find((e) => e.type === 'delivery.exported')!;
    assert.equal(exported.payload.autoCommitted, true);

    const none = await boot(new ScriptedModel([finish('Nothing to change.')]), { GRYFYN_MANTIS_URL: '' });
    const s2 = await newSession(none.app, none.base, 'look around', makeFixtureRepo().url);
    const d2 = await waitForDelivery(none.base, s2.id, ['no_changes', 'failed', 'needs_human']);
    assert.equal(d2.status, 'no_changes');
    assert.equal(d2.pullRequest, null);

    const rewrite = await boot(new ScriptedModel([
      () => [toolUse('shell', { command: `git checkout -q --orphan fresh && ${commit('Start over')}` })],
      finish('Rewrote history.'),
    ]), { GRYFYN_MANTIS_URL: '' });
    const f3 = makeFixtureRepo();
    const s3 = await newSession(rewrite.app, rewrite.base, 'rewrite', f3.url);
    const d3 = await waitForDelivery(rewrite.base, s3.id, ['failed', 'needs_human', 'no_changes']);
    assert.equal(d3.status, 'failed');
    assert.match(d3.statusReason ?? '', /does not build on the session's base commit/);
    assert.equal(gitIn(f3.dir, 'branch', '--list', 'gryfyn/*'), '', 'nothing was pushed');
  });

  test('manual delivery: a human commit after takeover is delivered on request; a run that ends blocked is not', async () => {
    const fixture = makeFixtureRepo();
    const { app, base } = await boot(new ScriptedModel([() => [toolUse('finish', { outcome: 'blocked', summary: 'Need credentials.' })]]), { GRYFYN_MANTIS_URL: '' });
    const s = await newSession(app, base, 'needs creds', fixture.url);
    await waitFor('blocked run', async () => (await app.engine.state(s.id)).runs[0]?.stopReason === 'blocked');
    await app.delivery.settle();
    assert.equal(await delivery(base, s.id), null, 'a blocked run is not delivered');

    const ex = await api<{ exitCode: number }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: `echo human > human.txt && ${commit('Human fix')}` });
    assert.equal(ex.body.exitCode, 0);
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/deliver`)).status, 202);
    const d = await waitForDelivery(base, s.id, ['needs_human', 'failed', 'ready']);
    assert.equal(d.commits, 1);
    assert.equal(gitIn(fixture.dir, 'log', '-1', '--format=%s', `gryfyn/${s.id}`), 'Human fix');

    const noRepo = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'no repo' });
    created.push({ app, id: noRepo.body.id });
    const r = await api<{ error: { code: string } }>(base, 'POST', `/api/v1/sessions/${noRepo.body.id}/deliver`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'no_repository');
  });
});
