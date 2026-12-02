// Stage 1 end-to-end tests: real NAV sandboxes (docker driver), real Postgres, real git. No mocks.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';
import type { App } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { NavError } from '../src/nav/client.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { api, makeFixtureRepo, resetDatabase, startApp, testConfig, TEST_TOKEN, waitForStatus } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);

describe('stage 1: sessions on NAV', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  let cfg: Config;
  let app: App;
  let base: string;
  const fixture = makeFixtureRepo();
  const created: string[] = [];

  before(async () => {
    cfg = testConfig();
    await resetDatabase(cfg.GRYFYN_DATABASE_URL);
    ({ app, base } = await startApp(cfg));
  });

  after(async () => {
    // Never leave sandboxes running: stop every session this suite created.
    for (const id of created) await app.sessions.stop(id, 'test cleanup').catch(() => {});
    await app.close();
  });

  async function newReadySession(prompt = 'stage 1 test'): Promise<Session> {
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt, repoUrl: fixture.url });
    assert.equal(r.status, 201);
    created.push(r.body.id);
    return waitForStatus(base, r.body.id, ['ready']);
  }

  test('rejects requests without the API token', async () => {
    const r = await api(base, 'GET', '/api/v1/sessions', undefined, 'wrong-token-' + 'y'.repeat(20));
    assert.equal(r.status, 401);
    assert.equal((await api(base, 'GET', '/api/v1/health', undefined, '')).status, 200);
  });

  test('rejects credentials embedded in repo URLs', async () => {
    const r = await api<{ error: { code: string } }>(base, 'POST', '/api/v1/sessions', { prompt: 'x', repoUrl: 'https://user:secret@github.com/a/b' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_repo');
  });

  test('provisions an isolated NAV workspace with the repository cloned in', async () => {
    const s = await newReadySession();
    assert.ok(s.sandboxId?.startsWith('sbx_'));
    assert.ok(s.startedAt);

    const head = await api<{ exitCode: number; stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'git rev-parse HEAD && git status --porcelain && ls' });
    assert.equal(head.status, 200);
    assert.equal(head.body.exitCode, 0, JSON.stringify(head.body));
    const [rev, ...rest] = head.body.stdout.trim().split('\n');
    assert.equal(rev, fixture.head, 'sandbox HEAD matches the source repository');
    assert.ok(rest.includes('sum.js') && rest.includes('README.md'), 'working tree is clean and present');

    // The repo's own tests run inside the sandbox.
    const t = await api<{ exitCode: number; stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'npm test 2>&1' });
    assert.equal(t.body.exitCode, 0, t.body.stdout);
    assert.match(t.body.stdout, /pass 1/);

    const ev = await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${s.id}/events`);
    const types = ev.body.items.map((e) => e.type);
    for (const t of ['session.created', 'workspace.created', 'repo.cloning', 'repo.ready', 'command.started', 'command.finished']) {
      assert.ok(types.includes(t), `event ${t} recorded`);
    }
    const ws = ev.body.items.find((e) => e.type === 'workspace.created')!;
    assert.equal(ws.payload.driver, 'docker');
    assert.equal(ws.payload.isolated, true);
    assert.equal(ws.payload.networkAccess, 'none');
  });

  test('sandbox isolation: no network, read-only root, no credentials, no cross-session visibility', async () => {
    const a = await newReadySession('isolation A');
    const b = await newReadySession('isolation B');
    const exec = async (id: string, command: string) =>
      (await api<{ exitCode: number; stdout: string; stderr: string }>(base, 'POST', `/api/v1/sessions/${id}/exec`, { command, cwd: '/workspace' })).body;

    const net = await exec(a.id, 'getent hosts github.com || echo NO_DNS; (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo TCP_OPEN || echo TCP_BLOCKED');
    assert.match(net.stdout, /NO_DNS/);
    assert.match(net.stdout, /TCP_BLOCKED/);

    const ro = await exec(a.id, 'touch /usr/local/bin/x 2>&1; echo rc=$?');
    assert.match(ro.stdout, /Read-only file system/);

    const env = await exec(a.id, 'env');
    for (const secret of [cfg.NAV_TOKEN, TEST_TOKEN, cfg.GRYFYN_DATABASE_URL]) assert.ok(!env.stdout.includes(secret), 'no GRYFYN/NAV secret in sandbox env');
    assert.match(env.stdout, new RegExp(`GRYFYN_SESSION_ID=${a.id}`));

    await exec(a.id, 'echo secret-of-a > /workspace/marker-a');
    const seen = await exec(b.id, 'ls /workspace; cat /workspace/marker-a 2>&1 || true');
    assert.ok(!seen.stdout.includes('secret-of-a'), 'session B cannot read session A files');

    const caps = await exec(a.id, 'grep CapEff /proc/self/status');
    assert.match(caps.stdout, /CapEff:\s+0+\b/, 'no effective capabilities');
  });

  test('pause releases the workspace; resume restores it (native pause on a NAV with it, else snapshot)', async () => {
    const s = await newReadySession('pause/resume');
    const oldSandbox = s.sandboxId!;
    const w = await api<{ exitCode: number }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'echo kept-across-pause > notes.txt && git add notes.txt && echo home-kept > "$HOME/h.txt"' });
    assert.equal(w.body.exitCode, 0);

    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/pause`)).status, 200);
    const paused = await waitForStatus(base, s.id, ['paused']);
    const native = !paused.snapshotId;
    if (native) {
      // The sandbox is kept, paused: no copy, processes stopped, CPU and memory freed.
      assert.equal(paused.sandboxId, oldSandbox);
      assert.equal((await app.nav.getSandbox(oldSandbox)).status, 'paused');
    } else {
      assert.equal(paused.sandboxId, null);
      const old = await app.nav.getSandbox(oldSandbox).catch((e: NavError) => e);
      assert.ok(old instanceof NavError ? old.status === 404 : old.status !== 'running', 'old sandbox is gone');
    }

    // Commands are refused while paused.
    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'true' })).status, 409);

    assert.equal((await api(base, 'POST', `/api/v1/sessions/${s.id}/resume`)).status, 200);
    const resumed = await waitForStatus(base, s.id, ['ready']);
    if (native) assert.equal(resumed.sandboxId, oldSandbox, 'the same sandbox wakes up');
    else assert.notEqual(resumed.sandboxId, oldSandbox);
    const r = await api<{ exitCode: number; stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'cat notes.txt && git diff --cached --name-only' });
    assert.equal(r.body.exitCode, 0);
    assert.equal(r.body.stdout, 'kept-across-pause\nnotes.txt\n');
    if (native) {
      const h = await api<{ stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'cat "$HOME/h.txt"' });
      assert.equal(h.body.stdout, 'home-kept\n', '$HOME survives a native pause');
      assert.ok(Date.parse(resumed.deadlineAt) <= Date.parse((await app.nav.getSandbox(oldSandbox)).expiresAt), 'deadline within the sandbox TTL');
    }
  });

  test('sessions, events and workspaces survive an API restart; SSE resumes from Last-Event-ID', async () => {
    const s = await newReadySession('restart');
    const before = (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${s.id}/events`)).body.items;
    const lastId = before.at(-1)!.id;

    await app.close();
    ({ app, base } = await startApp(cfg));

    const again = (await api<Session>(base, 'GET', `/api/v1/sessions/${s.id}`)).body;
    assert.equal(again.status, 'ready');
    assert.equal(again.sandboxId, s.sandboxId);
    const r = await api<{ exitCode: number; stdout: string }>(base, 'POST', `/api/v1/sessions/${s.id}/exec`, { command: 'echo after-restart' });
    assert.equal(r.body.stdout, 'after-restart\n');

    // SSE from the old cursor replays exactly the events after it.
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/v1/sessions/${s.id}/stream`, { headers: { authorization: `Bearer ${TEST_TOKEN}`, 'last-event-id': lastId }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    let buf = '';
    const ids: string[] = [];
    while (!buf.includes('command.finished')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
    }
    ctrl.abort();
    for (const m of buf.matchAll(/^id: (\d+)$/gm)) ids.push(m[1]);
    assert.ok(ids.length >= 2);
    assert.ok(ids.every((id) => BigInt(id) > BigInt(lastId)), 'no event at or before the cursor is replayed');
    assert.match(buf, /after-restart/);
  });

  test('reconciler finishes a pause interrupted by a crash', async () => {
    const s = await newReadySession('crash during pause');
    // Simulate a crash right after the state change was persisted, before any NAV call.
    await app.db.query("UPDATE sessions SET status = 'pausing', updated_at = now() - interval '10 minutes' WHERE id = $1", [s.id]);
    const r = await app.sessions.reconcile();
    assert.ok(r.actions.some((a) => a.startsWith(`${s.id}: finishing pause`)), JSON.stringify(r.actions));
    await app.sessions.settle();
    const after = await waitForStatus(base, s.id, ['paused']);
    assert.ok(after.snapshotId || (after.sandboxId && (await app.nav.getSandbox(after.sandboxId)).status === 'paused'));
  });

  test('reconciler stops sessions past their deadline and deletes the workspace', async () => {
    const s = await newReadySession('deadline');
    const r = await app.sessions.reconcile({ now: new Date(Date.now() + 2 * 3600_000) });
    assert.ok(r.actions.includes(`${s.id}: stopped (deadline)`), JSON.stringify(r.actions));
    const stopped = (await api<Session>(base, 'GET', `/api/v1/sessions/${s.id}`)).body;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.statusReason, 'deadline exceeded');
    const sb = await app.nav.getSandbox(s.sandboxId!).catch((e: NavError) => e);
    assert.ok(sb instanceof NavError ? sb.status === 404 : sb.status !== 'running');
  });

  test('stopping a session while NAV is still creating its workspace leaves no sandbox behind', async () => {
    const liveSandboxes = async (name: string) => {
      const res = await fetch(`${cfg.NAV_URL}/api/v1/workspaces/${cfg.NAV_WORKSPACE_ID}/sandboxes?status=live`, { headers: { authorization: `Bearer ${cfg.NAV_TOKEN}` } });
      return ((await res.json()) as { items: { name: string }[] }).items.filter((x) => x.name === name).length;
    };
    for (let i = 0; i < 6; i++) {
      const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: `stop early ${i}`, repoUrl: fixture.url });
      created.push(r.body.id);
      // Stop at once (while provisioning), or once NAV has been asked for the sandbox.
      if (i > 0) await new Promise((res) => setTimeout(res, i * 250));
      await app.sessions.stop(r.body.id, 'stopped early').catch(() => {});
      await app.sessions.settle();
      assert.equal((await app.sessions.get(r.body.id)).status, 'stopped');
      assert.equal(await liveSandboxes(`gryfyn-${r.body.id}`), 0, `sandbox of ${r.body.id} leaked`);
    }
  });

  test('terminal WebSocket streams a shell from the workspace (one-time ticket)', async () => {
    const s = await newReadySession('terminal');
    const t = await api<{ ticket: string }>(base, 'POST', `/api/v1/sessions/${s.id}/terminal-ticket`);
    assert.equal(t.status, 200);
    const url = `${base.replace('http', 'ws')}/api/v1/sessions/${s.id}/terminal?ticket=${t.body.ticket}`;
    const out = await new Promise<{ stdout: string; exit: unknown }>((resolve, reject) => {
      const ws = new WebSocket(url);
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('terminal timeout')), 60_000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'start', command: 'echo from-terminal && pwd' })));
      ws.on('message', (data, binary) => {
        if (binary) { const b = data as Buffer; if (b[0] === 1) stdout += b.subarray(1).toString(); return; }
        const msg = JSON.parse(data.toString());
        if (msg.type === 'exit') { clearTimeout(timer); ws.close(); resolve({ stdout, exit: msg }); }
      });
      ws.on('error', reject);
    });
    assert.match(out.stdout, /from-terminal/);
    assert.deepEqual((out.exit as { code: number }).code, 0);

    // The ticket is single-use.
    const reuse = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url);
      ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
      ws.on('open', () => { ws.close(); resolve('opened'); });
      ws.on('error', () => resolve('error'));
    });
    assert.equal(reuse, '401');
  });
});
