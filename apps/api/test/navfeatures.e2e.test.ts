// GRYFYN on a NAV with the platform fixes (Ctrl-Joy/nav gryfyn-platform-fixes): live previews of workspace ports
// and an egress allowlist. Skipped features are reported, not failed, on an older NAV (it lacks the routes).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { App } from '../src/app.ts';
import type { Session } from '../src/sessions/service.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitForStatus } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

describe('NAV platform features: previews and allowed hosts', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 15 * 60_000 }, () => {
  let app: App;
  let base = '';
  before(async () => {
    const cfg = testConfig({ GRYFYN_SANDBOX_PREVIEW_PORTS: '[3000]', GRYFYN_SANDBOX_ALLOWED_HOSTS: '["registry.npmjs.org"]' });
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
    ({ app, base } = await startApp(cfg));
  });
  after(async () => {
    const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
    for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
    await app.close();
  });

  test('a workspace serves a preview port and can reach only its allowed hosts', async (t) => {
    const created = (await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'previews', repoUrl: makeFixtureRepo().url })).body;
    const s = await waitForStatus(base, created.id, ['ready']);

    assert.deepEqual((await api<{ ports: number[] }>(base, 'GET', `/api/v1/sessions/${s.id}/previews`)).body.ports, [3000]);
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/previews`, { port: 4000 })).status, 400, 'only configured ports');
    const p = await api<{ port: number; url: string; signInUrl: string; signInExpiresAt: string; error?: { code: string } }>(base, 'POST', `/api/v1/sessions/${s.id}/previews`, { port: 3000 });
    if (p.status === 501) { t.skip('this NAV has no sandbox previews'); return; }
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.match(p.body.url, new RegExp(`^https?://sbx-${s.sandboxId!.replace(/^sbx_/, '')}-3000\\.`));
    assert.ok(p.body.signInUrl.startsWith(`${p.body.url}/__nav/sandbox-auth?token=`));
    assert.ok(Date.parse(p.body.signInExpiresAt) > Date.now());

    // Egress goes through NAV's proxy, which refuses hosts outside the allowlist.
    const r = await api<{ exitCode: number; stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, {
      command: 'echo "proxy=${HTTPS_PROXY:+set}"; curl -sS -o /dev/null -w "%{http_code}" --max-time 15 https://example.com/ 2>&1 | tail -c 200; echo',
    });
    assert.match(r.body.stdout, /^proxy=set\n/, 'NAV points the workspace at its egress proxy');
    assert.doesNotMatch(r.body.stdout, /\n200/, 'a host outside the allowlist is refused');
  });
});
