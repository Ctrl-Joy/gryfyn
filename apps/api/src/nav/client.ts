// NAV Sandboxes client: the contract is NAV's docs/API.md ("Sandboxes"), see docs/contracts/NAV.md.
// GRYFYN only talks to NAV through this module.
import WebSocket from 'ws';

export interface NavSandbox {
  id: string;
  workspaceId: string;
  name: string | null;
  image: string;
  plan: string;
  networkAccess: 'none' | 'egress';
  status: string;
  driver: string;
  isolated: boolean;
  egressFiltered: boolean;
  expiresAt: string;
  fromSnapshotId: string | null;
}

export interface NavExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface NavSnapshot { id: string; sandboxId: string; name: string | null; sizeBytes?: number; status?: string }

export interface CreateSandboxInput {
  name?: string;
  image?: string;
  plan?: string;
  ttlSeconds?: number;
  networkAccess?: 'none' | 'egress';
  env?: Record<string, string>;
  snapshotId?: string;
  /** Egress only to these hosts (NAV with allowed hosts; implies egress). */
  allowedHosts?: string[];
  /** Ports that get a private preview URL (NAV with sandbox previews). */
  ports?: number[];
}

export interface NavSandboxPreview { port: number; url: string; signInUrl: string; signInExpiresAt: string; sessionSeconds: number }

export class NavError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`NAV ${status} ${code}: ${message}`);
    this.name = 'NavError';
    this.status = status;
    this.code = code;
  }
}

export interface NavService { id: string; slug: string; name: string; status: string; url: string | null }
export interface NavDeploy { id: string; serviceId: string; status: string; commitSha: string | null; error: string | null }

export interface NavFileEntry { name: string; path: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number; modifiedAt: string }

export interface NavWorkflowRun {
  id: string;
  task: string;
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled';
  output: unknown;
  error: string | null;
  attempts: number;
}

/** An older NAV that lacks an endpoint answers 404 "route not found" (not "sandbox not found"). */
export function isMissingRoute(err: unknown): boolean {
  return err instanceof NavError && err.status === 404 && /route not found/i.test(err.message);
}

export class NavClient {
  readonly #base: string;
  readonly #token: string;
  readonly #workspaceId: string;

  constructor(opts: { url: string; token: string; workspaceId: string }) {
    this.#base = opts.url.replace(/\/+$/, '') + '/api/v1';
    this.#token = opts.token;
    this.#workspaceId = opts.workspaceId;
  }

  async #request(method: string, path: string, init: { json?: unknown; body?: Uint8Array; timeoutMs?: number; raw?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}` };
    let body: BodyInit | undefined;
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    else if (init.body) { headers['content-type'] = 'application/octet-stream'; body = new Blob([init.body as Uint8Array<ArrayBuffer>]); }
    const res = await fetch(this.#base + path, { method, headers, body, signal: AbortSignal.timeout(init.timeoutMs ?? 120_000) });
    if (!res.ok) {
      let code = 'http_error', message = res.statusText;
      try { const e = (await res.json()) as { error?: { code?: string; message?: string } }; code = e.error?.code ?? code; message = e.error?.message ?? message; } catch { /* non-JSON error body */ }
      throw new NavError(res.status, code, message);
    }
    return res;
  }

  async #json<T>(method: string, path: string, init: { json?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const res = await this.#request(method, path, init);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  createSandbox(input: CreateSandboxInput): Promise<NavSandbox> {
    // Image pulls can take minutes on a cold node.
    return this.#json('POST', `/workspaces/${this.#workspaceId}/sandboxes`, { json: input, timeoutMs: 600_000 });
  }

  getSandbox(id: string): Promise<NavSandbox> { return this.#json('GET', `/sandboxes/${id}`); }

  /** A preview of a Git-backed service for a branch (idempotent per PR number) and its first deploy. */
  createPreview(serviceId: string, input: { branch: string; prNumber?: number }): Promise<{ service: NavService; deploy: NavDeploy | null }> {
    return this.#json('POST', `/services/${encodeURIComponent(serviceId)}/previews`, { json: input });
  }

  deployService(serviceId: string, input: { commitSha?: string }): Promise<NavDeploy> {
    return this.#json('POST', `/services/${encodeURIComponent(serviceId)}/deploys`, { json: input });
  }

  getDeploy(id: string): Promise<NavDeploy> { return this.#json('GET', `/deploys/${encodeURIComponent(id)}`); }

  /** Starts a workflow run; the same idempotency key returns the run it already started. */
  runWorkflowTask(workflow: string, task: string, input: unknown, idempotencyKey: string): Promise<NavWorkflowRun> {
    return this.#json('POST', `/workflows/${encodeURIComponent(workflow)}/tasks/${encodeURIComponent(task)}/runs`, { json: { input, idempotencyKey } });
  }

  async getWorkflowRun(id: string): Promise<NavWorkflowRun> {
    return (await this.#json<{ run: NavWorkflowRun }>('GET', `/workflow-runs/${encodeURIComponent(id)}`)).run;
  }

  async deleteSandbox(id: string): Promise<void> {
    try { await this.#request('DELETE', `/sandboxes/${id}`); }
    catch (err) { if (!(err instanceof NavError && err.status === 404)) throw err; }
  }

  exec(id: string, command: string, opts: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number; stdin?: string } = {}): Promise<NavExecResult> {
    const timeoutMs = ((opts.timeoutSeconds ?? 60) + 30) * 1000;
    return this.#json('POST', `/sandboxes/${id}/exec`, { json: { command, ...opts }, timeoutMs });
  }

  async writeFile(id: string, path: string, data: Uint8Array, mode?: string): Promise<void> {
    const q = new URLSearchParams({ path }); if (mode) q.set('mode', mode);
    await this.#request('PUT', `/sandboxes/${id}/files?${q}`, { body: data, timeoutMs: 300_000 });
  }

  /** Lists a directory under /workspace. */
  async listDir(id: string, path: string): Promise<NavFileEntry[]> {
    return (await this.#json<{ items: NavFileEntry[] }>('GET', `/sandboxes/${id}/ls?${new URLSearchParams({ path })}`)).items;
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const res = await this.#request('GET', `/sandboxes/${id}/files?${new URLSearchParams({ path })}`, { timeoutMs: 300_000 });
    return new Uint8Array(await res.arrayBuffer());
  }

  /** A sign-in link for one preview port (valid 5 minutes; it sets a cookie for that preview host). */
  createSandboxPreview(id: string, port: number): Promise<NavSandboxPreview> {
    return this.#json('POST', `/sandboxes/${id}/previews`, { json: { port } });
  }

  /** Wakes a workflow run waiting in ctx.waitForSignal(name) (buffered when it is not waiting yet). */
  signalWorkflowRun(runId: string, name: string, payload?: unknown): Promise<{ delivered: boolean; buffered: boolean }> {
    return this.#json('POST', `/workflow-runs/${encodeURIComponent(runId)}/signal`, { json: { name, payload } });
  }

  /** Native pause (NAV with pause/resume): processes stop, /workspace and $HOME stay, the TTL clock stops. */
  pauseSandbox(id: string, opts: { keepHome?: boolean } = {}): Promise<NavSandbox> {
    return this.#json('POST', `/sandboxes/${id}/pause`, { json: { keepHome: opts.keepHome ?? true }, timeoutMs: 300_000 });
  }

  /** Native resume, on the same node with the TTL that was left. */
  resumeSandbox(id: string): Promise<NavSandbox> {
    return this.#json('POST', `/sandboxes/${id}/resume`, { json: {}, timeoutMs: 300_000 });
  }

  createSnapshot(id: string, name?: string): Promise<NavSnapshot> {
    return this.#json('POST', `/sandboxes/${id}/snapshots`, { json: { name }, timeoutMs: 600_000 });
  }

  /** Opens NAV's exec stream (interactive shell when `command` is omitted). The caller owns the socket. */
  openExecStream(id: string): WebSocket {
    const wsUrl = this.#base.replace(/^http/, 'ws') + `/sandboxes/${id}/exec/stream`;
    // A NAV that accepts the TCP connection but never answers the upgrade must not leave a terminal hanging.
    return new WebSocket(wsUrl, { headers: { authorization: `Bearer ${this.#token}` }, handshakeTimeout: 15_000 });
  }
}
