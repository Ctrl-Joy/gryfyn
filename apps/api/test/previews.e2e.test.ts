// Stage 4: PR previews on real NAV. The repository is a web app NAV deploys (a NAV web service); GRYFYN delivers the
// agent's branch and asks NAV for a preview of it, follows the preview deploy until NAV's health check passes, and on
// a later round redeploys the same preview with the new head (here a broken one, which NAV reports as failed).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { App } from '../src/app.ts';
import type { Delivery } from '../src/delivery/service.ts';
import type { Session } from '../src/sessions/service.ts';
import { ScriptedModel, toolUse } from './scripted-model.ts';
import { api, gitServer, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

/** A tiny web app as a bare repository (GRYFYN clones and pushes it as file://, NAV clones it over HTTP). */
function webAppRepo(root: string): string {
  const work = mkdtempSync(path.join(tmpdir(), 'gryfyn-webapp-'));
  const w = (f: string, c: string) => writeFileSync(path.join(work, f), c);
  w('package.json', '{"type":"module","scripts":{"start":"node server.js","test":"node --test"}}\n');
  w('message.js', "export const message = 'hello';\n");
  w('server.js', "import http from 'node:http';\nimport { message } from './message.js';\nhttp.createServer((req, res) => res.end(message)).listen(Number(process.env.PORT ?? 10000));\n");
  const g = (...a: string[]) => execFileSync('git', ['-C', work, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('add', '.'); g('-c', 'user.email=t@gryfyn.test', '-c', 'user.name=t', 'commit', '-qm', 'web app');
  const bare = path.join(root, 'webapp.git');
  execFileSync('git', ['clone', '-q', '--bare', work, bare]);
  return bare;
}

describe('stage 4: PR previews on NAV', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 40 * 60_000 }, () => {
  let app: App;
  let base = '';
  let git: { server: Server; url: string };
  let serviceId = '';
  let bare = '';
  const cfg0 = testConfig();
  const nav = async <T>(method: string, p: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${cfg0.NAV_URL}/api/v1${p}`, {
      method, headers: { authorization: `Bearer ${cfg0.NAV_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`NAV ${method} ${p}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };

  before(async () => {
    await resetDatabase(cfg0.GRYFYN_DATABASE_URL);
    const root = mkdtempSync(path.join(tmpdir(), 'gryfyn-git-'));
    bare = webAppRepo(root);
    git = await gitServer(root);
    const { service } = await nav<{ service: { id: string; slug: string } }>('POST', `/workspaces/${cfg0.NAV_WORKSPACE_ID}/services`, {
      name: `webapp-${Date.now().toString(36)}`, type: 'web', repoUrl: `${git.url}/webapp.git`, branch: 'main', healthCheckPath: '/health',
    });
    serviceId = service.id;
    const model = new ScriptedModel([
      () => [
        toolUse('write_file', { path: 'message.js', content: "export const message = 'hello from the PR';\n" }),
        toolUse('shell', { command: 'git add -A && git -c user.email=a@gryfyn.test -c user.name=agent commit -qm "Friendlier message" && git log --oneline -1' }),
      ],
      () => [toolUse('finish', { outcome: 'completed', summary: 'Changed the greeting.' })],
    ]);
    const cfg = testConfig({ GRYFYN_AUTO_DELIVER: '1', GRYFYN_PREVIEW_SERVICES: JSON.stringify({ [pathToFileURL(bare).href]: service.id }) });
    ({ app, base } = await startApp(cfg, { model, engine: { leaseMs: 3000, retryDelaysMs: [] } }));
  });

  after(async () => {
    if (app) {
      const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
      for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
      await app.close().catch(() => {});
    }
    // Deleting the service deletes its previews too.
    if (serviceId) await nav('DELETE', `/services/${serviceId}`).catch(() => {});
    git?.server.close();
  });

  test('a delivered branch goes live as a NAV preview; the next round redeploys the same preview', async () => {
    const s = (await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'Make the greeting friendlier.', repoUrl: pathToFileURL(bare).href })).body;
    const delivery = async () => (await api<{ delivery: Delivery }>(base, 'GET', `/api/v1/sessions/${s.id}/delivery`)).body.delivery;

    const first = await waitFor('preview live', async () => {
      await app.previews.tick();
      const d = await delivery();
      if (d?.preview?.status === 'failed') throw new Error(`preview failed: ${d.preview.detail}`);
      return d?.preview?.status === 'live' ? d : null;
    }, 15 * 60_000);
    assert.equal(first.branch, `gryfyn/${s.id}`);
    assert.equal(first.preview!.head, first.headSha);
    assert.ok(first.preview!.serviceId);
    const previews = await nav<{ items: { id: string; status: string }[] }>('GET', `/services/${serviceId}/previews`);
    assert.deepEqual(previews.items.map((p) => p.id), [first.preview!.serviceId], 'one preview service for the session');
    const deploys = await nav<{ items: { status: string; branch: string | null; commitSha: string | null }[] }>('GET', `/services/${first.preview!.serviceId}/deploys`);
    assert.equal(deploys.items[0].status, 'live');
    assert.equal(deploys.items[0].commitSha, first.headSha, 'the preview runs exactly the delivered head');

    // A human breaks the app in the workspace and delivers again: the same preview is redeployed and NAV's
    // health check fails it.
    const broken = await api<{ exitCode: number }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, {
      command: `printf '{"type":"module","scripts":{"start":"node missing.js"}}\\n' > package.json && git add -A && git -c user.email=h@gryfyn.test -c user.name=human commit -qm "Break start"`,
    });
    assert.equal(broken.body.exitCode, 0);
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/deliver`)).status, 202);
    const second = await waitFor('second round preview settled', async () => {
      await app.previews.tick();
      const d = await delivery();
      return d && d.headSha !== first.headSha && d.preview?.head === d.headSha && d.preview.status !== 'deploying' ? d : null;
    }, 15 * 60_000);
    assert.equal(second.preview!.serviceId, first.preview!.serviceId, 'redeployed, not a second preview');
    assert.equal(second.preview!.status, 'failed');
    assert.match(second.preview!.detail ?? '', /preview deploy .*fail/);

    const events = (await app.db.query(`SELECT payload FROM session_events WHERE session_id = $1 AND type = 'delivery.preview' ORDER BY id`, [s.id])).rows.map((r) => r.payload.status);
    assert.deepEqual(events, ['deploying', 'live', 'deploying', 'failed']);
  });
});
