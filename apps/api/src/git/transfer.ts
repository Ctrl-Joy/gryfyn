// Repository transfer between GRYFYN (trusted side, holds Git credentials) and a NAV sandbox (untrusted side).
// Clones happen here; the sandbox receives a tarball of the working tree including .git, so the agent can use
// git locally but never sees a credential. Pushes (stage 3) go the other way: patch out of the sandbox, applied
// and pushed here.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { NavClient } from '../nav/client.ts';

/** NAV accepts at most 50 MiB per file write; stay under it. */
const CHUNK_BYTES = 45 * 1024 * 1024;
/** Upper bound on a repository tarball moved into a sandbox. */
export const MAX_REPO_TAR_BYTES = 1024 * 1024 * 1024;

export const SANDBOX_REPO_DIR = '/workspace/repo';

export interface RunResult { code: number | null; stdout: Buffer; stderr: string }

export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; maxBytes?: number; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = []; let outLen = 0; let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 600_000);
    child.stdout.on('data', (b: Buffer) => {
      outLen += b.length;
      if (opts.maxBytes && outLen > opts.maxBytes) { child.kill('SIGKILL'); reject(new Error(`${cmd} output exceeded ${opts.maxBytes} bytes`)); return; }
      out.push(b);
    });
    child.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-8000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out), stderr: err }); });
  });
}

export interface CloneOptions {
  url: string;
  ref?: string | null;
  /** Optional token, sent as an HTTP header through GIT_CONFIG_* env: never in argv, the URL or the sandbox. */
  token?: string | null;
  depth?: number;
}

/** Validates a repository URL: https anywhere, or file:// only when local repos are explicitly allowed. */
export function assertRepoUrl(url: string, allowLocal: boolean): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('repoUrl must be an absolute URL'); }
  if (u.protocol === 'https:') { if (u.username || u.password) throw new Error('repoUrl must not embed credentials'); return; }
  if (u.protocol === 'file:' && allowLocal) return;
  throw new Error(allowLocal ? 'repoUrl must be https:// or file://' : 'repoUrl must be https://');
}

/**
 * Environment for host-side git. A token goes in an HTTP header through GIT_CONFIG_* (never argv or a URL), and
 * hooks are disabled: GRYFYN never runs code from a repository on its trusted side.
 */
export function gitEnv(token?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const cfg: [string, string][] = [['core.hooksPath', '/dev/null']];
  if (token) cfg.push(['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  env.GIT_CONFIG_COUNT = String(cfg.length);
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

export async function cloneToTemp(dataDir: string, opts: CloneOptions): Promise<{ dir: string; head: string; cleanup: () => Promise<void> }> {
  const base = await mkdtemp(path.join(path.resolve(dataDir), 'clone-'));
  const dir = path.join(base, 'repo');
  const cleanup = () => rm(base, { recursive: true, force: true });
  const env = gitEnv(opts.token);
  const args = ['clone', '--quiet', '--no-tags', '--depth', String(opts.depth ?? 50)];
  if (opts.ref) args.push('--branch', opts.ref);
  args.push('--', opts.url, dir);
  try {
    const r = await run('git', args, { env, timeoutMs: 900_000 });
    if (r.code !== 0) throw new Error(`git clone failed: ${r.stderr.trim().slice(-600)}`);
    const head = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.toString().trim();
    return { dir, head, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Streams `dir` (including .git) into the sandbox at SANDBOX_REPO_DIR. Returns the tarball size. */
export async function uploadRepo(nav: NavClient, sandboxId: string, dir: string): Promise<number> {
  const tar = await run('tar', ['-C', dir, '-cf', '-', '.'], { maxBytes: MAX_REPO_TAR_BYTES, timeoutMs: 600_000 });
  if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.trim()}`);
  const buf = tar.stdout;
  const parts: string[] = [];
  for (let off = 0, i = 0; off < buf.length; off += CHUNK_BYTES, i++) {
    const name = `.gryfyn/upload/repo.tar.${String(i).padStart(4, '0')}`;
    await nav.writeFile(sandboxId, name, buf.subarray(off, off + CHUNK_BYTES));
    parts.push(`/workspace/${name}`);
  }
  const script = [
    'set -e',
    `mkdir -p ${SANDBOX_REPO_DIR}`,
    // --no-same-owner: files belong to the sandbox user, so git needs no safe.directory override
    // (which would live in $HOME, a tmpfs that does not survive pause/resume).
    `cat ${parts.join(' ')} | tar --no-same-owner -xf - -C ${SANDBOX_REPO_DIR}`,
    'rm -rf /workspace/.gryfyn/upload',
    `git -C ${SANDBOX_REPO_DIR} rev-parse HEAD`,
  ].join('\n');
  const r = await nav.exec(sandboxId, script, { timeoutSeconds: 600 });
  if (r.exitCode !== 0) throw new Error(`unpacking repo in sandbox failed (exit ${r.exitCode}): ${r.stderr.slice(-600)}`);
  return buf.length;
}
