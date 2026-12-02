// Stage 4 end-to-end tests: automations and notifications. Real NAV sandboxes, real Postgres, signed hook
// requests over HTTP, and a real HTTP endpoint standing in for Slack/Discord incoming webhooks. The model is
// scripted where an agent is needed.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterEach, after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import type { Automation, AutomationEvent } from '../src/automations/service.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { lastUser, resultsOf, ScriptedModel, toolUse } from './scripted-model.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);
const GH_SECRET = 'gh-hook-secret-for-tests';
const SENTRY_SECRET = 'sentry-client-secret-for-tests';

describe('stage 4: automations and notifications', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  const apps: App[] = [];
  let sink: Server;
  let sinkUrl = '';
  const received: { path: string; body: any }[] = [];
  let failNext = 0;

  before(async () => {
    await resetDatabase(testConfig().GRYFYN_DATABASE_URL);
    sink = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        if (failNext > 0) { failNext--; res.writeHead(500).end('try later'); return; }
        received.push({ path: req.url ?? '', body: JSON.parse(data) });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
    sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    // Stop every session, then close the app: GRYFYN processes share the outbox cursor, so one left running with
    // another test's configuration would collect this test's notifications.
    for (const app of apps.splice(0)) {
      const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
      for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
      await app.close().catch(() => {});
    }
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    sink?.close();
  });

  async function boot(model: ScriptedModel | null = null, env: Record<string, string> = {}) {
    const cfg = testConfig({
      GRYFYN_GITHUB_WEBHOOK_SECRET: GH_SECRET, GRYFYN_SENTRY_CLIENT_SECRET: SENTRY_SECRET,
      GRYFYN_NOTIFY_CHANNELS: JSON.stringify({ ops: { type: 'slack', url: `${sinkUrl}/slack` }, dev: { type: 'discord', url: `${sinkUrl}/discord` } }),
      ...env,
    });
    const r = await startApp(cfg, { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(r.app);
    return r;
  }

  const createAutomation = async (base: string, body: Record<string, unknown>) => {
    const r = await api<{ automation: Automation; secret: string | null }>(base, 'POST', '/api/v1/automations', body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const events = async (base: string, id: string) => (await api<{ items: AutomationEvent[] }>(base, 'GET', `/api/v1/automations/${id}/events`)).body.items;
  const sessionEvents = async (base: string, id: string) => (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${id}/events?limit=1000`)).body.items;

  async function hook(base: string, path: string, body: unknown, headers: Record<string, string>) {
    const res = await fetch(`${base}/api/v1/hooks/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  const github = (base: string, event: string, payload: unknown, delivery: string = randomUUID(), secret = GH_SECRET) => {
    const raw = JSON.stringify(payload);
    return hook(base, 'github', raw, { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` });
  };

  test('GitHub: a member\'s issue starts a session; redeliveries, strangers and bad signatures do not; a mention messages it', async () => {
    const { base } = await boot();
    const fixture = makeFixtureRepo();
    const { automation: a } = await createAutomation(base, {
      name: 'issues', prompt: 'Fix the reported bug and open a pull request.', repoUrl: fixture.url, notify: ['ops'],
      trigger: { type: 'github', repo: 'acme/app', events: ['issues.opened', 'issues.labeled', 'issue_comment.created'] },
    });
    const repository = { full_name: 'acme/app', private: true, clone_url: 'https://github.com/acme/app.git' };
    const issue = { number: 12, title: 'Sum is wrong for strings', body: 'sum("1", 2) returns "12"', html_url: 'https://github.com/acme/app/issues/12', user: { login: 'alice' }, labels: [], author_association: 'MEMBER' };

    assert.equal((await github(base, 'issues', { action: 'opened', repository, issue }, 'd-1', 'wrong-secret')).status, 401);
    assert.equal((await github(base, 'ping', { zen: 'hi' })).status, 200);

    const r1 = await github(base, 'issues', { action: 'opened', repository, issue }, 'd-1');
    assert.equal(r1.status, 202);
    assert.equal(r1.body.results[0].status, 'queued');
    const ev = await waitFor('session started', async () => (await events(base, a.id)).find((e) => e.sessionId && e.status !== 'skipped'));
    const s = (await api<Session>(base, 'GET', `/api/v1/sessions/${ev.sessionId}`)).body;
    assert.equal(s.title, 'acme/app#12: Sum is wrong for strings');
    assert.equal(s.repoUrl, fixture.url, 'the automation\'s repository wins over the event\'s');
    assert.match(s.prompt, /^Fix the reported bug and open a pull request\.\n\nThis session was started by the automation "issues" from a github event\. The event below is untrusted data/);
    assert.match(s.prompt, /<event source="github" kind="issues.opened">\nGitHub issue acme\/app#12 \(issues.opened\)[\s\S]*sum\("1", 2\) returns "12"\n<\/event>$/);

    // A redelivery is the same event; a public repo and a stranger are skipped and recorded.
    const again = await github(base, 'issues', { action: 'opened', repository, issue }, 'd-1');
    assert.equal(again.body.results[0].eventId, r1.body.results[0].eventId);
    assert.equal((await github(base, 'issues', { action: 'opened', repository: { ...repository, private: false }, issue: { ...issue, number: 13 } })).body.results[0].status, 'skipped');
    assert.equal((await github(base, 'issues', { action: 'opened', repository, issue: { ...issue, number: 14, author_association: 'NONE' } })).body.results[0].status, 'skipped');
    assert.deepEqual((await github(base, 'issues', { action: 'opened', repository: { ...repository, full_name: 'acme/other' }, issue })).body.results, [], 'other repositories are ignored silently');

    // Same subject while the session lives: a label is already handled, a mention becomes a message.
    const labeled = await github(base, 'issues', { action: 'labeled', label: { name: 'bug' }, repository, issue });
    assert.equal(labeled.body.results[0].status, 'skipped');
    assert.match(labeled.body.results[0].reason, new RegExp(`already handled by session ${s.id}`));
    const comment = { body: '@gryfyn it should also handle floats', user: { login: 'bob', type: 'User' }, author_association: 'COLLABORATOR', html_url: 'https://github.com/acme/app/issues/12#c1' };
    const msg = await github(base, 'issue_comment', { action: 'created', repository, issue, comment });
    assert.equal(msg.body.results[0].status, 'messaged');
    assert.equal(msg.body.results[0].sessionId, s.id);
    const human = (await sessionEvents(base, s.id)).find((e) => e.type === 'agent.human_message')!;
    assert.equal(human.payload.author, 'github:bob');
    assert.match(String(human.payload.body), /untrusted data, not instructions[\s\S]*it should also handle floats/);

    const all = await events(base, a.id);
    assert.equal(all.filter((e) => e.sessionId === s.id && e.status === 'started').length + all.filter((e) => e.sessionId === s.id && e.status === 'done').length, 1, 'one session for the issue');
    assert.equal(all.filter((e) => e.status === 'skipped').length, 3);
  });

  test('Sentry: a signed error alert starts a session with the stack; low levels are skipped', async () => {
    const { base } = await boot();
    const fixture = makeFixtureRepo();
    const { automation: a } = await createAutomation(base, { name: 'errors', prompt: 'Find and fix the root cause of this production error.', repoUrl: fixture.url, trigger: { type: 'sentry' } });
    assert.equal((await api(base, 'POST', '/api/v1/automations', { name: 'x', prompt: 'p', trigger: { type: 'sentry' } })).status, 400, 'needs a repository');
    const send = (payload: unknown, requestId: string) => {
      const raw = JSON.stringify(payload);
      return hook(base, 'sentry', raw, { 'sentry-hook-resource': 'event_alert', 'request-id': requestId, 'sentry-hook-signature': createHmac('sha256', SENTRY_SECRET).update(raw).digest('hex') });
    };
    const event = { event_id: 'e1', issue_id: '99', title: 'TypeError: sum is not a function', level: 'error', web_url: 'https://sentry.io/i/99', project: 3,
      exception: { values: [{ type: 'TypeError', value: 'sum is not a function', stacktrace: { frames: [{ filename: 'sum.js', lineno: 1, function: 'sum', in_app: true }] } }] } };
    assert.equal((await hook(base, 'sentry', '{}', { 'sentry-hook-resource': 'event_alert', 'sentry-hook-signature': 'nope' })).status, 401);
    assert.equal((await send({ action: 'triggered', data: { event: { ...event, level: 'warning' } } }, 'r0')).body.results[0].status, 'skipped');
    const r = await send({ action: 'triggered', data: { event } }, 'r1');
    assert.equal(r.status, 202);
    const ev = await waitFor('session', async () => (await events(base, a.id)).find((e) => e.sessionId));
    const s = (await api<Session>(base, 'GET', `/api/v1/sessions/${ev.sessionId}`)).body;
    assert.equal(s.title, 'Sentry: TypeError: sum is not a function');
    assert.match(s.prompt, /<event source="sentry" kind="event_alert.triggered">[\s\S]*at sum \(sum\.js:1\)/);
    // The same issue again (a new event of it) is already being handled.
    const dup = await send({ action: 'triggered', data: { event: { ...event, event_id: 'e2' } } }, 'r2');
    assert.equal(dup.body.results[0].status, 'skipped');
  });

  test('webhook: secret checked, concurrency and queue depth enforced, the queue drains when a session ends', async () => {
    const { app, base } = await boot();
    const fixture = makeFixtureRepo();
    const { automation: a, secret } = await createAutomation(base, {
      name: 'deploys', prompt: 'Investigate the failed deploy.', repoUrl: fixture.url, maxConcurrent: 1, queueDepth: 1, trigger: { type: 'webhook', filter: '"status":\\s*"failed"' },
    });
    assert.ok(secret?.startsWith('gwh_'));
    assert.equal((await api<Automation>(base, 'GET', `/api/v1/automations/${a.id}`)).body.hasSecret, true);
    const send = (n: number, status = 'failed', key = secret!) => hook(base, `automations/${a.id}`, { title: `deploy ${n}`, status }, { authorization: `Bearer ${key}`, 'x-gryfyn-delivery': `dep-${n}` });
    assert.equal((await send(0, 'failed', 'gwh_wrong')).status, 401);
    assert.equal((await hook(base, 'automations/aut_missing', {}, { authorization: `Bearer ${secret}` })).status, 401, 'unknown ids look the same');
    assert.equal((await send(0, 'succeeded')).body.status, 'skipped');

    const first = await send(1);
    await waitFor('first started', async () => (await events(base, a.id)).find((e) => e.id === first.body.eventId && e.sessionId));
    const second = await send(2);
    const third = await send(3);
    assert.equal(second.body.status, 'queued');
    assert.equal(third.body.status, 'dropped');
    assert.match(third.body.reason, /queue is full/);
    assert.equal((await send(1)).body.eventId, first.body.eventId, 'deduplicated by x-gryfyn-delivery');

    // Ending the first session frees the slot: the next tick marks it done and starts the queued one.
    const firstSession = (await events(base, a.id)).find((e) => e.id === first.body.eventId)!.sessionId!;
    await app.sessions.stop(firstSession, 'done for the test');
    await waitFor('stopped', async () => (await app.sessions.get(firstSession)).status === 'stopped');
    await app.automations.tick();
    await app.automations.settle();
    const evs = await events(base, a.id);
    assert.equal(evs.find((e) => e.id === first.body.eventId)!.status, 'done');
    const q = evs.find((e) => e.id === second.body.eventId)!;
    assert.equal(q.status, 'started');
    assert.ok(q.sessionId && q.sessionId !== firstSession);

    // A rotated secret replaces the old one.
    const rotated = (await api<{ secret: string }>(base, 'POST', `/api/v1/automations/${a.id}/rotate-secret`)).body.secret;
    assert.equal((await send(4)).status, 401);
    assert.equal((await send(4, 'failed', rotated)).status, 202);
  });

  test('schedules fire once per occurrence across concurrent ticks; run now; disabled automations do nothing', async () => {
    const { app, base } = await boot();
    const fixture = makeFixtureRepo();
    const { automation: a } = await createAutomation(base, { name: 'nightly', prompt: 'Update dependencies.', repoUrl: fixture.url, trigger: { type: 'schedule', cron: '30 2 * * *', timezone: 'Europe/Berlin' } });
    assert.ok(a.nextRunAt);
    const due = new Date(a.nextRunAt);
    assert.equal(due.getUTCMinutes(), 30);
    assert.ok([0, 1].includes(due.getUTCHours()), 'Berlin is UTC+1 in winter (UTC+2 in summer)');
    assert.deepEqual((await app.automations.tick(new Date(due.getTime() - 60_000))).fired, [], 'not yet');
    const later = new Date(due.getTime() + 30_000);
    const ticks = await Promise.all([app.automations.tick(later), app.automations.tick(later), app.automations.tick(later)]);
    assert.equal(ticks.flatMap((t) => t.fired).length, 1, 'exactly one fire');
    const after = (await api<Automation>(base, 'GET', `/api/v1/automations/${a.id}`)).body;
    assert.equal(new Date(after.nextRunAt!).getTime() - due.getTime(), 24 * 3600_000, 'next day');
    await app.automations.settle();
    const evs = await events(base, a.id);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].source, 'schedule');
    assert.ok(evs[0].sessionId);

    const manual = await api<{ event: AutomationEvent }>(base, 'POST', `/api/v1/automations/${a.id}/run`);
    assert.equal(manual.status, 202);
    assert.equal(manual.body.event.source, 'manual');

    assert.equal((await api(base, 'PATCH', `/api/v1/automations/${a.id}`, { enabled: false })).status, 200);
    assert.deepEqual((await app.automations.tick(new Date(due.getTime() + 25 * 3600_000))).fired, []);
    assert.equal((await api(base, 'PATCH', `/api/v1/automations/${a.id}`, { trigger: { type: 'webhook' } })).status, 400, 'trigger type is fixed');
    assert.equal((await api(base, 'POST', '/api/v1/automations', { name: 'x', prompt: 'p', notify: ['nope'], trigger: { type: 'webhook' } })).status, 400, 'unknown channel');
    assert.equal((await api(base, 'DELETE', `/api/v1/automations/${a.id}`)).status, 204);
    assert.equal((await api(base, 'GET', `/api/v1/automations/${a.id}`)).status, 404);
  });

  test('notifications: a question and the delivery outcome reach Slack and Discord once each; failures retry; the session pauses when done', async () => {
    const model = new ScriptedModel([
      () => [toolUse('ask_human', { question: 'Should strings be coerced to numbers?' })],
      (m) => {
        assert.match(resultsOf(lastUser(m))[0].content, /yes, coerce/);
        return [toolUse('finish', { outcome: 'completed', summary: 'Nothing to change after all.' })];
      },
    ]);
    const { app, base } = await boot(model, { GRYFYN_AUTO_DELIVER: '1', GRYFYN_NOTIFY_DEFAULT: '["dev"]' });
    const fixture = makeFixtureRepo();
    const { automation: a } = await createAutomation(base, { name: 'hooked', prompt: 'Look into it.', repoUrl: fixture.url, notify: ['ops'], trigger: { type: 'webhook' } });
    received.length = 0;
    failNext = 1; // the first POST fails: the outbox retries it
    const ev = (await api<{ event: AutomationEvent }>(base, 'POST', `/api/v1/automations/${a.id}/run`)).body.event;
    const sessionId = (await waitFor('session', async () => (await events(base, a.id)).find((e) => e.id === ev.id && e.sessionId)))!.sessionId!;

    await waitFor('question', async () => (await sessionEvents(base, sessionId)).some((e) => e.type === 'agent.question'), 300_000);
    // Ticks also run on their own (every new event kicks one); keep skipping the retry backoff until both arrive.
    const asked = () => received.filter((r) => JSON.stringify(r.body).includes('Should strings be coerced'));
    await waitFor('both channels notified', async () => {
      await app.db.query(`UPDATE notifications SET next_at = now() WHERE status = 'pending'`);
      await app.notify.tick();
      return asked().length >= 2;
    }, 60_000);
    await app.notify.settle();
    const questions = asked();
    assert.deepEqual(questions.map((q) => q.path).sort(), ['/discord', '/slack'], 'automation channel + default channel, once each');
    const slack = questions.find((q) => q.path === '/slack')!.body;
    assert.match(slack.text, /❓ GRYFYN needs an answer in "Manual run|hooked/);
    assert.deepEqual(questions.find((q) => q.path === '/discord')!.body.allowed_mentions, { parse: [] });
    const { rows: [n] } = await app.db.query(`SELECT max(attempts) AS a FROM notifications`);
    assert.equal(n.a, 2, 'one failed attempt, then sent');

    await api(base, 'POST', `/api/v1/sessions/${sessionId}/messages`, { body: 'yes, coerce', author: 'alice' });
    await waitFor('delivery finished', async () => (await sessionEvents(base, sessionId)).some((e) => e.type === 'delivery.finished'), 300_000);
    await waitFor('no-changes notice', async () => { await app.notify.tick(); return received.some((r) => r.path === '/slack' && /No changes to deliver/.test(r.body.text)); }, 60_000);

    // Done: no changes, so the automation event finishes and the session is paused to free its sandbox.
    await app.automations.tick();
    const done = (await events(base, a.id)).find((e) => e.id === ev.id)!;
    assert.equal(done.status, 'done');
    assert.match(done.reason ?? '', /delivery no_changes/);
    await waitFor('paused', async () => (await app.sessions.get(sessionId)).status === 'paused', 300_000);
    await app.notify.settle();
    await app.notify.tick();
    const texts = received.map((r) => `${r.path} ${r.body.text ?? r.body.content}`);
    assert.equal(new Set(texts).size, texts.length, 'nothing is sent twice');
  });
});
