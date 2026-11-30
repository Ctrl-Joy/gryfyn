// Stage 4 unit tests for child-session states, the child tools offered to the model, and preview repository mapping.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { childStateOf } from '../src/agent/children.ts';
import { systemPrompt } from '../src/agent/prompt.ts';
import { toolDefinitions } from '../src/agent/tools.ts';
import { previewServiceFor } from '../src/delivery/preview.ts';

test('child states', () => {
  const s = (o: Partial<Parameters<typeof childStateOf>[0]>) => childStateOf({ status: 'ready', status_reason: null, run_status: null, stop_reason: null, summary: null, approvals: 0, ...o });
  assert.equal(s({ status: 'provisioning' }), 'starting');
  assert.equal(s({ run_status: 'running', status: 'running' }), 'working');
  assert.equal(s({ run_status: 'completed', stop_reason: 'finished' }), 'finished');
  assert.equal(s({ run_status: 'completed', stop_reason: 'blocked' }), 'blocked');
  assert.equal(s({ run_status: 'yielded', stop_reason: 'question' }), 'question');
  assert.equal(s({ run_status: 'yielded', stop_reason: 'question', unread: 1 }), 'working', 'answered, not yet read');
  assert.equal(s({ run_status: 'waiting_approval' }), 'approval');
  assert.equal(s({ status: 'failed', run_status: 'running' }), 'failed');
  assert.equal(s({ status: 'stopped' }), 'stopped');
});

test('child tools are offered only when enabled, before update_plan, and described in the prompt', () => {
  const names = toolDefinitions({ browser: false, children: true }).map((t) => t.name);
  assert.deepEqual(names, ['shell', 'read_file', 'write_file', 'edit_file', 'search', 'spawn_session', 'list_sessions', 'wait_sessions', 'message_session', 'collect_session', 'update_plan', 'ask_human', 'finish']);
  assert.ok(!toolDefinitions({ browser: true }).some((t) => t.name === 'spawn_session'));
  assert.match(systemPrompt({ browser: false, children: true }), /parallel child sessions/);
  assert.doesNotMatch(systemPrompt({ browser: false }), /__CHILDREN__|child sessions/);
});

test('preview services are matched by repository URL or GitHub owner/name', () => {
  const map = { 'acme/web': 'srv_web', 'https://git.example.com/team/api.git': 'srv_api' };
  assert.equal(previewServiceFor(map, 'https://github.com/Acme/Web.git'), 'srv_web');
  assert.equal(previewServiceFor(map, 'https://github.com/acme/web'), 'srv_web');
  assert.equal(previewServiceFor(map, 'https://git.example.com/team/api'), 'srv_api');
  assert.equal(previewServiceFor(map, 'https://github.com/acme/other.git'), null);
  assert.equal(previewServiceFor(map, null), null);
});

test('empty environment variables count as unset (a NAV blueprint creates unsynced ones empty)', async () => {
  const { loadConfig } = await import('../src/config.ts');
  const cfg = loadConfig({
    GRYFYN_DATABASE_URL: 'postgres://x', GRYFYN_API_TOKEN: 't'.repeat(24), NAV_URL: 'https://nav.example', NAV_TOKEN: 'nav_x', NAV_WORKSPACE_ID: 'ws_x',
    GRYFYN_PREVIEW_SERVICES: '', GRYFYN_NOTIFY_CHANNELS: '', GRYFYN_NOTIFY_DEFAULT: ' ', ANTHROPIC_API_KEY: '', GRYFYN_MANTIS_URL: '', PORT: '10000',
  });
  assert.deepEqual(cfg.GRYFYN_PREVIEW_SERVICES, {});
  assert.deepEqual(cfg.GRYFYN_NOTIFY_CHANNELS, {});
  assert.deepEqual(cfg.GRYFYN_NOTIFY_DEFAULT, []);
  assert.equal(cfg.ANTHROPIC_API_KEY, undefined);
  assert.equal(cfg.GRYFYN_PORT, 10000);
});
