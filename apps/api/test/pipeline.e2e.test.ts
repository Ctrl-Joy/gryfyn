// Stage 4: the error-to-PR pipeline on real NAV Workflows. NAV builds apps/pipeline from a git server as a workflow
// service; GRYFYN hands an automation event to its `error-to-pr` task; the run creates the session through GRYFYN's
// pipeline API, polls it with durable sleeps, and reports the outcome. A GRYFYN outage mid-run is survived by
// retries and the recorded steps.
//
// Env: the stage 1 variables, plus GRYFYN_TEST_PIPELINE_HOST: the address NAV's workflow containers reach this host
// at (the Docker bridge gateway, e.g. 172.17.0.1). GRYFYN listens only on that address during the test.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { App } from '../src/app.ts';
import type { Automation, AutomationEvent } from '../src/automations/service.ts';
import type { Config } from '../src/config.ts';
import { ScriptedModel, toolUse } from './scripted-model.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const host = process.env.GRYFYN_TEST_PIPELINE_HOST;
const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL && host);
const PIPELINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../pipeline');
const TOKEN = 'pipeline-token-' + 'p'.repeat(24);

/** A read-only git smart-HTTP server (git http-backend) for one directory of bare repositories, on loopback. */
function gitServer(root: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (req.method !== 'GET' && !(req.method === 'POST' && u.pathname.endsWith('/git-upload-pack'))) { res.writeHead(403).end(); return; }
    const cgi = spawn('git', ['http-backend'], { env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1),
      REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_ADDR: '127.0.0.1',
    } });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0), sent = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (sent) { res.write(chunk); return; }
      head = Buffer.concat([head, chunk]);
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, i).toString().split('\r\n')) {
        const [k, ...v] = line.split(':');
        if (k.toLowerCase() === 'status') status = Number(v.join(':').trim().split(' ')[0]);
        else headers[k] = v.join(':').trim();
      }
      res.writeHead(status, headers);
      res.write(head.subarray(i + 4));
      sent = true;
    });
    cgi.on('close', () => res.end());
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` })));
}

describe('stage 4: error-to-PR pipeline on NAV Workflows', { skip: !enabled && 'set NAV_*, GRYFYN_DATABASE_URL and GRYFYN_TEST_PIPELINE_HOST to run', timeout: 40 * 60_000 }, () => {
  let git: { server: Server; url: string };
  let cfg: Config;
  let port = 0;
  let app: App | null = null;
  let base = '';
  let serviceId = '';
  const workflow = `gryfyn-pipeline-${Date.now().toString(36)}`;
  const nav = async <T>(method: string, p: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${cfg.NAV_URL}/api/v1${p}`, {
      method, headers: { authorization: `Bearer ${cfg.NAV_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`NAV ${method} ${p}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const model = () => new ScriptedModel([() => [toolUse('finish', { outcome: 'completed', summary: 'Looked into it; nothing needs to change.' })]]);
  const boot = async () => {
    const r = await startApp(cfg, { model: model(), engine: { leaseMs: 3000, retryDelaysMs: [] } }, { host, port });
    app = r.app;
    port = Number(new URL(r.base).port);
    base = `http://${host}:${port}`;
  };
  const events = async (id: string) => (await api<{ items: AutomationEvent[] }>(base, 'GET', `/api/v1/automations/${id}/events`)).body.items;

  before(async () => {
    // A repository holding just apps/pipeline (without node_modules), as NAV would clone it from GitHub.
    const work = mkdtempSync(path.join(tmpdir(), 'gryfyn-pipeline-src-'));
    cpSync(PIPELINE_DIR, path.join(work, 'apps/pipeline'), { recursive: true, filter: (p) => !p.includes('node_modules') });
    const g = (...a: string[]) => execFileSync('git', ['-C', work, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'main'); g('add', '.'); g('-c', 'user.email=t@gryfyn.test', '-c', 'user.name=t', 'commit', '-qm', 'pipeline');
    const root = mkdtempSync(path.join(tmpdir(), 'gryfyn-git-'));
    execFileSync('git', ['clone', '-q', '--bare', work, path.join(root, 'gryfyn.git')]);
    git = await gitServer(root);

    cfg = testConfig({ GRYFYN_PIPELINE_WORKFLOW: workflow, GRYFYN_PIPELINE_TOKEN: TOKEN, GRYFYN_AUTO_DELIVER: '1', GRYFYN_AUTOMATION_PAUSE_DONE: '1' });
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
    await boot();

    const { service: svc } = await nav<{ service: { id: string; slug: string } }>('POST', `/workspaces/${cfg.NAV_WORKSPACE_ID}/services`, {
      name: workflow, type: 'workflow', repoUrl: `${git.url}/gryfyn.git`, branch: 'main', rootDir: 'apps/pipeline',
      envVars: [{ key: 'GRYFYN_URL', value: base }, { key: 'GRYFYN_PIPELINE_TOKEN', value: TOKEN }, { key: 'GRYFYN_PIPELINE_POLL_SECONDS', value: '2' }],
    });
    serviceId = svc.id;
    assert.equal(svc.slug, workflow, 'GRYFYN addresses the workflow by this slug');
    await waitFor('pipeline deployed and described', async () => {
      const deploys = await nav<{ items: { status: string; failureReason?: string }[] }>('GET', `/services/${serviceId}/deploys`).catch(() => ({ items: [] }));
      const failed = deploys.items.find((d) => /failed/.test(d.status));
      if (failed) throw new Error(`pipeline deploy ${failed.status}: ${failed.failureReason ?? ''}`);
      const w = await nav<{ tasks?: { name: string }[] }>('GET', `/workflows/${workflow}`).catch(() => null);
      return w?.tasks?.some((t) => t.name === 'error-to-pr') ? w : null;
    }, 15 * 60_000).catch(async (err) => {
      const logs = await nav<{ items: { message?: string; line?: string }[] }>('GET', `/services/${serviceId}/logs?stream=build&limit=60`).catch(() => ({ items: [] }));
      throw new Error(`${(err as Error).message}\n${logs.items.map((l) => l.message ?? l.line).join('\n')}`);
    });
  });

  after(async () => {
    if (app) {
      const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
      for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
      await app.close().catch(() => {});
    }
    if (serviceId) await nav('DELETE', `/services/${serviceId}`).catch(() => {});
    git?.server.close();
  });

  test('pipeline automations need the workflow; events go to NAV and come back with an outcome', async () => {
    const fixture = makeFixtureRepo();
    const created = await api<{ automation: Automation; secret: string }>(base, 'POST', '/api/v1/automations', {
      name: 'errors via pipeline', prompt: 'Find and fix the root cause.', repoUrl: fixture.url, pipeline: true, trigger: { type: 'webhook' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const a = created.body.automation;
    assert.equal(a.pipeline, true);

    // The pipeline's token works only on the pipeline API.
    assert.equal((await api(base, 'GET', '/api/v1/automations', undefined, TOKEN)).status, 401);
    assert.equal((await api(base, 'GET', '/api/v1/pipeline/events/999999/state', undefined, TOKEN)).status, 404);

    const hook = await fetch(`${base}/api/v1/hooks/automations/${a.id}`, { method: 'POST', headers: { authorization: `Bearer ${created.body.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'TypeError in checkout' }) });
    assert.equal(hook.status, 202);
    const { eventId } = await hook.json() as { eventId: string };
    const started = await waitFor('handed to NAV', async () => (await events(a.id)).find((e) => e.id === eventId && e.workflowRunId));
    assert.equal(started.status, 'started');

    const done = await waitFor('pipeline reported', async () => (await events(a.id)).find((e) => e.id === eventId && e.status !== 'started'), 15 * 60_000);
    assert.equal(done.status, 'done', done.reason ?? '');
    assert.match(done.reason ?? '', /delivery no_changes/);
    assert.ok(done.sessionId);
    await waitFor('session paused', async () => (await app!.sessions.get(done.sessionId!)).status === 'paused', 300_000);

    await waitFor('run succeeded', async () => (await nav<{ run: { status: string } }>('GET', `/workflow-runs/${started.workflowRunId}`)).run.status === 'succeeded', 120_000);
    const final = await nav<{ run: { status: string; output: any }; tree: { task: string; status: string }[] }>('GET', `/workflow-runs/${started.workflowRunId}`);
    assert.equal(final.run.output.sessionId, done.sessionId);
    assert.equal(final.run.output.delivery, 'no_changes');
    const tasks = final.tree.map((r) => r.task);
    assert.equal(tasks.filter((t) => t === 'gryfyn-session').length, 1, 'one session step');
    assert.equal(tasks.filter((t) => t === 'gryfyn-finish').length, 1, 'one report');
    assert.ok(tasks.filter((t) => t === 'gryfyn-state').length >= 1);
  });

  test('a GRYFYN outage while the run starts is retried; the run still creates exactly one session', async () => {
    const fixture = makeFixtureRepo();
    const { body } = await api<{ automation: Automation; secret: string }>(base, 'POST', '/api/v1/automations', {
      name: 'outage', prompt: 'Investigate.', repoUrl: fixture.url, pipeline: true, trigger: { type: 'webhook' },
    });
    const ev = (await api<{ event: AutomationEvent }>(base, 'POST', `/api/v1/automations/${body.automation.id}/run`)).body.event;
    const started = await waitFor('handed to NAV', async () => (await events(body.automation.id)).find((e) => e.id === ev.id && e.workflowRunId));
    // GRYFYN goes away before the run's first step can reach it, then comes back on the same address.
    await app!.close();
    app = null;
    await new Promise((r) => setTimeout(r, 25_000));
    await boot();

    const done = await waitFor('pipeline reported', async () => (await events(body.automation.id)).find((e) => e.id === ev.id && e.status !== 'started'), 15 * 60_000);
    assert.equal(done.status, 'done', done.reason ?? '');
    const { rows } = await app!.db.query('SELECT count(*)::int AS n FROM sessions WHERE title = $1', [started.title]);
    assert.equal(rows[0].n, 1, 'exactly one session');
    const final = await nav<{ tree: { task: string; attempts: number }[] }>('GET', `/workflow-runs/${started.workflowRunId}`);
    const session = final.tree.find((r) => r.task === 'gryfyn-session')!;
    assert.ok(session.attempts >= 2, `the session step was retried through the outage (attempts ${session.attempts})`);
  });
});
