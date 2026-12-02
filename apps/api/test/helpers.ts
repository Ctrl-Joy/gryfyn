// Shared setup for end-to-end tests. These run against a real NAV control plane and real Postgres: nothing is
// mocked. Required env (see .env.example): GRYFYN_DATABASE_URL, NAV_URL, NAV_TOKEN, NAV_WORKSPACE_ID.
import { execFileSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { buildApp, type App, type BuildOptions } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { Session, SessionStatus } from '../src/sessions/service.ts';

export const TEST_TOKEN = 'test-token-' + 'x'.repeat(24);

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    // Placeholders so unit tests that only need a Config run without NAV or Postgres; e2e suites check the real
    // variables themselves and skip when they are unset.
    GRYFYN_DATABASE_URL: 'postgres://unset@127.0.0.1:1/unset',
    NAV_URL: 'http://127.0.0.1:1',
    NAV_TOKEN: 'nav_unset',
    NAV_WORKSPACE_ID: 'ws_unset',
    ...process.env,
    GRYFYN_API_TOKEN: TEST_TOKEN,
    GRYFYN_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'gryfyn-data-')),
    GRYFYN_SANDBOX_PLAN: process.env.GRYFYN_SANDBOX_PLAN ?? 'small',
    GRYFYN_SESSION_MAX_SECONDS: '1800',
    GRYFYN_RECONCILE_INTERVAL_MS: '3600000',
    ANTHROPIC_API_KEY: '',
    GRYFYN_AUTO_DELIVER: '0',
    GRYFYN_MANTIS_URL: '',
    ...overrides,
  });
}

/** Drops and recreates the schema so every test file starts from an empty database. */
export async function resetDatabase(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); } finally { await c.end(); }
}

/** Starts the API on a random port. No model unless one is passed, so tests never call a real model by accident. */
export async function startApp(cfg: Config, opts: BuildOptions = {}, listen: { host?: string; port?: number } = {}): Promise<{ app: App; base: string }> {
  const app = await buildApp(cfg, { allowLocalRepos: true, reconcile: false, model: null, ...opts });
  await app.server.listen({ port: listen.port ?? 0, host: listen.host ?? '127.0.0.1' });
  const addr = app.server.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return { app, base: `http://127.0.0.1:${addr.port}` };
}

export async function api<T = unknown>(base: string, method: string, p: string, body?: unknown, token = TEST_TOKEN): Promise<{ status: number; body: T }> {
  const res = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

export async function waitForStatus(base: string, id: string, want: SessionStatus[], timeoutMs = 600_000): Promise<Session> {
  const deadline = Date.now() + timeoutMs;
  let last: Session | undefined;
  while (Date.now() < deadline) {
    last = (await api<Session>(base, 'GET', `/api/v1/sessions/${id}`)).body;
    if (want.includes(last.status)) return last;
    if (last.status === 'failed' && !want.includes('failed')) throw new Error(`session failed: ${last.statusReason}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for ${want.join('|')}; last status ${last?.status}`);
}

/** A real git repository on disk, served to GRYFYN as a file:// URL. */
export function makeFixtureRepo(): { url: string; head: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'gryfyn-fixture-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@gryfyn.test');
  git('config', 'user.name', 'Fixture');
  writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  writeFileSync(path.join(dir, 'sum.js'), 'export const sum = (a, b) => a + b;\n');
  writeFileSync(path.join(dir, 'sum.test.js'),
    "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.js';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n");
  writeFileSync(path.join(dir, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'fixture');
  return { url: pathToFileURL(dir).href, head: git('rev-parse', 'HEAD'), dir };
}

/** Polls `fn` until it returns a truthy value. */
export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A read-only git smart-HTTP server (git http-backend) for one directory of bare repositories, on loopback. */
export function gitServer(root: string): Promise<{ server: Server; url: string }> {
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

