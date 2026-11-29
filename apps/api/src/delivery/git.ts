// Moving the agent's work out of the sandbox. The sandbox is untrusted: GRYFYN asks it for a git bundle of the
// commits made since the session's base commit, verifies it on the trusted side, and only ever *fetches* from it
// (no checkout, no hooks, no repository config from the sandbox), so nothing the agent wrote runs here.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { NavClient } from '../nav/client.ts';
import { SANDBOX_REPO_DIR, gitEnv, run } from '../git/transfer.ts';

/** Largest bundle GRYFYN accepts (NAV file reads are capped at 50 MiB). */
export const MAX_BUNDLE_BYTES = 45 * 1024 * 1024;
const OUT_DIR = '/workspace/.gryfyn/out';

export class DeliveryError extends Error {}

export interface SandboxExport {
  head: string;
  commits: number;
  changedFiles: string[];
  /** True when GRYFYN committed changes the agent left uncommitted. */
  autoCommitted: boolean;
  bundle: Uint8Array | null;
}

const SHA = /^[0-9a-f]{40}$/;

export async function exportFromSandbox(nav: NavClient, sandboxId: string, baseSha: string): Promise<SandboxExport> {
  if (!SHA.test(baseSha)) throw new DeliveryError(`invalid base commit ${baseSha}`);
  const script = `set -e
cd ${SANDBOX_REPO_DIR}
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
auto=0
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git -c user.name=GRYFYN -c user.email=gryfyn@users.noreply.invalid commit -q -m "Commit changes the GRYFYN agent left uncommitted"
  auto=1
fi
head=$(git rev-parse HEAD)
git merge-base --is-ancestor ${baseSha} HEAD || { echo "not-descendant"; exit 3; }
n=$(git rev-list --count ${baseSha}..HEAD)
rm -rf ${OUT_DIR}; mkdir -p ${OUT_DIR}
if [ "$n" -gt 0 ]; then
  git bundle create -q ${OUT_DIR}/work.bundle ${baseSha}..HEAD
  git diff --name-only -z ${baseSha} HEAD > ${OUT_DIR}/changed
fi
echo "head=$head commits=$n auto=$auto"`;
  const r = await nav.exec(sandboxId, script, { timeoutSeconds: 300 });
  if (r.exitCode === 3) throw new DeliveryError(`the workspace branch does not build on the session's base commit ${baseSha.slice(0, 12)} (history was rewritten)`);
  if (r.exitCode !== 0) throw new DeliveryError(`exporting commits failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).slice(-600)}`);
  const m = r.stdout.trim().split('\n').pop()?.match(/^head=([0-9a-f]{40}) commits=(\d+) auto=([01])$/);
  if (!m) throw new DeliveryError(`unexpected export output: ${r.stdout.slice(-300)}`);
  const commits = Number(m[2]);
  let bundle: Uint8Array | null = null;
  let changedFiles: string[] = [];
  if (commits > 0) {
    bundle = await nav.readFile(sandboxId, `${OUT_DIR}/work.bundle`);
    if (bundle.length > MAX_BUNDLE_BYTES) throw new DeliveryError(`the change is too large to deliver (${bundle.length} bytes)`);
    changedFiles = Buffer.from(await nav.readFile(sandboxId, `${OUT_DIR}/changed`)).toString('utf8').split('\0').filter(Boolean);
  }
  await nav.exec(sandboxId, `rm -rf ${OUT_DIR}`, { timeoutSeconds: 30 }).catch(() => {});
  return { head: m[1], commits, changedFiles, autoCommitted: m[3] === '1', bundle };
}

const git = async (dir: string, args: string[], token?: string | null, timeoutMs = 600_000) => {
  const r = await run('git', ['-C', dir, ...args], { env: gitEnv(token), timeoutMs });
  if (r.code !== 0) throw new DeliveryError(`git ${args[0]} failed: ${r.stderr.trim().slice(-600)}`);
  return r.stdout.toString().trim();
};

/**
 * GRYFYN's own clone of the target repository. Persistent when a directory is given (the MANTIS review mirror,
 * which MANTIS reads by path), otherwise temporary.
 */
export class HostRepo {
  readonly dir: string;
  readonly baseRef: string;
  readonly #token: string | null;
  readonly #cleanup: (() => Promise<void>) | null;

  private constructor(dir: string, baseRef: string, token: string | null, cleanup: (() => Promise<void>) | null) {
    this.dir = dir; this.baseRef = baseRef; this.#token = token; this.#cleanup = cleanup;
  }

  static async open(opts: { url: string; ref: string | null; token: string | null; dir?: string; dataDir: string }): Promise<HostRepo> {
    let dir = opts.dir;
    let cleanup: (() => Promise<void>) | null = null;
    if (!dir) {
      await mkdir(path.resolve(opts.dataDir), { recursive: true });
      const base = await mkdtemp(path.join(path.resolve(opts.dataDir), 'deliver-'));
      dir = path.join(base, 'repo');
      cleanup = () => rm(base, { recursive: true, force: true });
    }
    try {
      if (!existsSync(path.join(dir, '.git'))) {
        await mkdir(path.dirname(dir), { recursive: true });
        const args = ['clone', '--quiet', '--no-tags', '--depth', '200'];
        if (opts.ref) args.push('--branch', opts.ref);
        const r = await run('git', [...args, '--', opts.url, dir], { env: gitEnv(opts.token), timeoutMs: 900_000 });
        if (r.code !== 0) throw new DeliveryError(`git clone failed: ${r.stderr.trim().slice(-600)}`);
      }
      const baseRef = opts.ref ?? await git(dir, ['symbolic-ref', '--short', 'HEAD']);
      return new HostRepo(dir, baseRef, opts.token, cleanup);
    } catch (err) {
      await cleanup?.();
      throw err;
    }
  }

  async close(): Promise<void> { await this.#cleanup?.(); }

  /** Makes sure the base commit is present (a shallow clone may not reach it). */
  async ensureCommit(sha: string): Promise<void> {
    const has = await run('git', ['-C', this.dir, 'cat-file', '-e', `${sha}^{commit}`], { env: gitEnv() });
    if (has.code === 0) return;
    await git(this.dir, ['fetch', '--quiet', '--unshallow', 'origin'], this.#token).catch(() => git(this.dir, ['fetch', '--quiet', 'origin', sha], this.#token));
    const again = await run('git', ['-C', this.dir, 'cat-file', '-e', `${sha}^{commit}`], { env: gitEnv() });
    if (again.code !== 0) throw new DeliveryError(`base commit ${sha} is not in the repository`);
  }

  /** Verifies the bundle and points `branch` at its head. Returns the new branch head. */
  async applyBundle(bundle: Uint8Array, branch: string, expectedHead: string): Promise<string> {
    const tmp = await mkdtemp(path.join(tmpdir(), 'gryfyn-bundle-'));
    const file = path.join(tmp, 'work.bundle');
    try {
      await writeFile(file, bundle, { mode: 0o600 });
      await git(this.dir, ['bundle', 'verify', '--quiet', file]);
      await git(this.dir, ['fetch', '--quiet', '--no-tags', file, `+HEAD:refs/heads/${branch}`]);
      const head = await git(this.dir, ['rev-parse', `refs/heads/${branch}`]);
      if (head !== expectedHead) throw new DeliveryError(`bundle head ${head} does not match the workspace head ${expectedHead}`);
      return head;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async push(remoteUrl: string, branch: string): Promise<void> {
    await git(this.dir, ['push', '--quiet', '--force', '--no-verify', remoteUrl, `refs/heads/${branch}:refs/heads/${branch}`], this.#token);
  }

  async log(base: string, head: string): Promise<string[]> {
    const out = await git(this.dir, ['log', '--format=%h %s', `${base}..${head}`]);
    return out ? out.split('\n') : [];
  }
}
