// Stage 3 browser checks, end to end: a real NAV sandbox running the published GRYFYN workspace image
// (ghcr.io/ctrl-joy/gryfyn-workspace), a real app served inside it, real headless Chromium. The model is scripted.
//
// Env: the stage 1 variables, plus GRYFYN_TEST_WORKSPACE_IMAGE (a published tag of the workspace image; NAV must
// allow it: NAV_SANDBOX_IMAGES=ghcr.io/ctrl-joy/gryfyn-workspace).
import assert from 'node:assert/strict';
import { afterEach, after, before, describe, test } from 'node:test';
import { browserEnabled } from '../src/agent/engine.ts';
import { systemPrompt } from '../src/agent/prompt.ts';
import { toolDefinitions } from '../src/agent/tools.ts';
import type { App } from '../src/app.ts';
import type { SessionEvent } from '../src/sessions/events.ts';
import type { Session } from '../src/sessions/service.ts';
import { blocksOf, lastUser, resultsOf, ScriptedModel, toolUse, type Block } from './scripted-model.ts';
import { TEST_TOKEN, api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const image = process.env.GRYFYN_TEST_WORKSPACE_IMAGE;
const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL && image);

const APP = `<!doctype html><title>Counter</title>
<button id="inc">+1</button> <span id="n">0</span>
<script>
  document.getElementById('inc').onclick = () => { const n = document.getElementById('n'); n.textContent = String(Number(n.textContent) + 1); };
  console.error('counter: deliberate console error');
</script>`;

test('browser tool is offered only with the workspace image', () => {
  const cfg = (img: string, flag = 'auto') => testConfig({ GRYFYN_SANDBOX_IMAGE: img, GRYFYN_BROWSER_TOOL: flag });
  assert.equal(browserEnabled(cfg('node:22-bookworm')), false);
  assert.equal(browserEnabled(cfg('ghcr.io/ctrl-joy/gryfyn-workspace:pw1.64.1')), true);
  assert.equal(browserEnabled(cfg('ghcr.io/ctrl-joy/gryfyn-workspace-evil:1')), false);
  assert.equal(browserEnabled(cfg('node:22-bookworm', '1')), true);
  assert.equal(browserEnabled(cfg('ghcr.io/ctrl-joy/gryfyn-workspace:x', '0')), false);
  assert.deepEqual(toolDefinitions({ browser: true }).map((t) => t.name),
    ['shell', 'read_file', 'write_file', 'edit_file', 'search', 'browser', 'update_plan', 'ask_human', 'finish']);
  assert.ok(!toolDefinitions({ browser: false }).some((t) => t.name === 'browser'));
  assert.match(systemPrompt({ browser: true }), /- browser: headless Chromium/);
  assert.doesNotMatch(systemPrompt({ browser: false }), /browser|__BROWSER__/);
});

describe('stage 3: browser checks in the workspace', { skip: !enabled && 'set NAV_*, GRYFYN_DATABASE_URL and GRYFYN_TEST_WORKSPACE_IMAGE to run', timeout: 30 * 60_000 }, () => {
  const apps: App[] = [];
  const created: { app: App; id: string }[] = [];
  before(async () => { await resetDatabase(testConfig().GRYFYN_DATABASE_URL); });
  afterEach(async () => { for (const { app, id } of created.splice(0)) await app.sessions.stop(id, 'test cleanup').catch(() => {}); });
  after(async () => { for (const app of apps) await app.close().catch(() => {}); });

  test('the agent runs an app, drives it in Chromium, sees errors and the screenshot; humans can download it', async () => {
    let shot = '';
    const model = new ScriptedModel([
      () => [
        toolUse('write_file', { path: '/workspace/site/index.html', content: APP }),
        toolUse('shell', { command: 'nohup python3 -m http.server 8000 --directory /workspace/site > /tmp/site.log 2>&1 & sleep 1; echo up', cwd: '/workspace' }),
      ],
      (m) => {
        assert.match(resultsOf(lastUser(m))[1].content, /up/);
        return [toolUse('browser', { url: 'http://127.0.0.1:8000/', actions: [{ type: 'click', selector: '#inc' }, { type: 'click', selector: '#inc' }] })];
      },
      (m) => {
        const [r] = resultsOf(lastUser(m)) as unknown as { content: Block[]; is_error?: boolean }[];
        assert.ok(Array.isArray(r.content), 'text and image blocks');
        const textBlock = r.content.find((b) => b.type === 'text') as { text: string };
        const img = r.content.find((b) => b.type === 'image') as { source: { media_type: string; data: string } };
        assert.equal(r.is_error, undefined);
        assert.match(textBlock.text, /^url: http:\/\/127\.0\.0\.1:8000\/\nstatus: 200\ntitle: Counter\n/);
        assert.match(textBlock.text, /ok click #inc\n {2}ok click #inc/);
        assert.match(textBlock.text, /console errors: \n {2}- counter: deliberate console error/);
        assert.match(textBlock.text, /visible text:\n\+1 2/);
        assert.equal(img.source.media_type, 'image/png');
        assert.ok(Buffer.from(img.source.data, 'base64').subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'a PNG');
        shot = textBlock.text.match(/screenshot: (\S+)/)![1];
        return [toolUse('browser', { url: 'http://127.0.0.1:8000/', actions: [{ type: 'click', selector: '#missing' }, { type: 'click', selector: '#inc' }] })];
      },
      (m) => {
        const [r] = resultsOf(lastUser(m)) as unknown as { content: Block[]; is_error?: boolean }[];
        assert.equal(r.is_error, true, 'a failed action is an error result');
        const t = (r.content.find((b) => b.type === 'text') as { text: string }).text;
        assert.match(t, /FAILED click #missing — page\.click: Timeout/);
        assert.doesNotMatch(t, /ok click #inc/, 'actions stop at the first failure');
        return [toolUse('browser', { url: 'https://example.com/' })];
      },
      (m) => {
        const [r] = resultsOf(lastUser(m)) as unknown as { content: Block[] | string; is_error?: boolean }[];
        const t = typeof r.content === 'string' ? r.content : (r.content.find((b) => b.type === 'text') as { text: string }).text;
        assert.equal(r.is_error, true, 'no internet from the workspace');
        assert.match(t, /error: .*ERR_/);
        return [toolUse('finish', { outcome: 'completed', summary: 'checked the counter in the browser' })];
      },
    ]);
    const { app, base } = await startApp(testConfig({ GRYFYN_SANDBOX_IMAGE: image! }), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(app);
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'check the counter', repoUrl: makeFixtureRepo().url });
    assert.equal(r.status, 201);
    created.push({ app, id: r.body.id });

    const run = await waitFor('run to end', async () => {
      const s = await app.engine.state(r.body.id);
      return s.runs[0] && ['completed', 'failed', 'stopped'].includes(s.runs[0].status) ? s.runs[0] : null;
    }, 600_000);
    assert.equal(run.status, 'completed', run.summary ?? '');

    // The screenshot stays in the workspace and is downloadable through GRYFYN's API.
    const res = await fetch(`${base}/api/v1/sessions/${r.body.id}/files?path=${encodeURIComponent(shot)}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await res.arrayBuffer()).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
    assert.equal((await api(base, 'GET', `/api/v1/sessions/${r.body.id}/files?path=${encodeURIComponent('/etc/passwd')}`)).status, 400);

    // Events carry the metadata, not the image bytes; the stored conversation keeps the image for replay.
    const ev = (await api<{ items: SessionEvent[] }>(base, 'GET', `/api/v1/sessions/${r.body.id}/events?limit=1000`)).body.items;
    const fin = ev.find((e) => e.type === 'agent.tool.finished' && e.payload.tool === 'browser')!;
    assert.equal((fin.payload.meta as { screenshot: string }).screenshot, shot);
    assert.ok(JSON.stringify(fin.payload).length < 20_000, 'no base64 image in events');
    const { rows } = await app.db.query(`SELECT result_blocks FROM agent_tool_calls WHERE session_id = $1 AND name = 'browser' ORDER BY created_at LIMIT 1`, [r.body.id]);
    assert.equal(rows[0].result_blocks[1].type, 'image');
    void blocksOf;
  });

  test('the workspace runs unprivileged; file tools keep owner and mode, so the agent can keep using its files', async () => {
    const model = new ScriptedModel([
      () => [toolUse('shell', { command: "printf '#!/bin/sh\\necho old\\n' > run.sh && chmod 755 run.sh && id -u && git -C /workspace/repo status --porcelain" })],
      (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.match(r.content, /^exit_code: 0/);
        assert.doesNotMatch(r.content, /stdout:\n0\n/, 'not root');
        return [toolUse('read_file', { path: 'run.sh' })];
      },
      () => [
        toolUse('edit_file', { path: 'run.sh', old_str: 'echo old', new_str: 'echo new' }),
        toolUse('write_file', { path: '/workspace/notes/todo.txt', content: 'one\n' }),
      ],
      (m) => {
        const [edit, write] = resultsOf(lastUser(m));
        assert.match(edit.content, /edited \/workspace\/repo\/run.sh/);
        assert.match(write.content, /wrote 4 bytes/);
        return [toolUse('shell', { command: 'stat -c "%a %u" run.sh /workspace/notes/todo.txt && ./run.sh && echo two >> /workspace/notes/todo.txt && cat /workspace/notes/todo.txt && ls -A /workspace/.gryfyn/staging | wc -l' })];
      },
      (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.match(r.content, /^exit_code: 0\nstdout:\n755 (\d+)\n644 \1\nnew\none\ntwo\n0\n$/, 'edited script stays executable; files belong to the sandbox user; staging is cleaned up');
        assert.doesNotMatch(r.content, /^exit_code: 0\nstdout:\n755 0\n/);
        return [toolUse('finish', { outcome: 'completed', summary: 'ok' })];
      },
    ]);
    const { app, base } = await startApp(testConfig({ GRYFYN_SANDBOX_IMAGE: image! }), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(app);
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'edit a script', repoUrl: makeFixtureRepo().url });
    created.push({ app, id: r.body.id });
    const run = await waitFor('run', async () => {
      const s = await app.engine.state(r.body.id);
      return s.runs[0] && ['completed', 'failed', 'stopped'].includes(s.runs[0].status) ? s.runs[0] : null;
    }, 600_000);
    assert.equal(run.status, 'completed', run.summary ?? '');
  });

  test('with a plain image the browser tool reports itself unavailable', async () => {
    const model = new ScriptedModel([
      () => [toolUse('browser', { url: 'http://127.0.0.1:8000/' })],
      (m) => {
        const [r] = resultsOf(lastUser(m));
        assert.equal(r.is_error, true);
        assert.equal(r.content, 'the browser tool is not available in this workspace image');
        return [toolUse('finish', { outcome: 'completed', summary: 'ok' })];
      },
    ]);
    const { app, base } = await startApp(testConfig({ GRYFYN_SANDBOX_IMAGE: 'node:22-bookworm' }), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } });
    apps.push(app);
    const r = await api<Session>(base, 'POST', '/api/v1/sessions', { prompt: 'x', repoUrl: makeFixtureRepo().url });
    created.push({ app, id: r.body.id });
    const run = await waitFor('run', async () => {
      const s = await app.engine.state(r.body.id);
      return s.runs[0] && ['completed', 'failed'].includes(s.runs[0].status) ? s.runs[0] : null;
    }, 300_000);
    assert.equal(run.status, 'completed', run.summary ?? '');
  });
});
