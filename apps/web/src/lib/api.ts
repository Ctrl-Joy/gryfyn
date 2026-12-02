// GRYFYN API client. The operator token is kept in sessionStorage (this tab only), or in localStorage when the user
// asks to stay signed in on this device. It is sent only as an Authorization header, to this origin.

const KEY = 'gryfyn.token';

export function getToken(): string | null {
  try { return sessionStorage.getItem(KEY) ?? localStorage.getItem(KEY); } catch { return null; }
}
export function setToken(token: string, remember: boolean): void {
  try {
    sessionStorage.setItem(KEY, token);
    if (remember) localStorage.setItem(KEY, token); else localStorage.removeItem(KEY);
  } catch { /* storage unavailable: the token lives for this page only */ memoryToken = token; }
}
export function clearToken(): void {
  memoryToken = null;
  try { sessionStorage.removeItem(KEY); localStorage.removeItem(KEY); } catch { /* ignore */ }
}
let memoryToken: string | null = null;
const token = () => getToken() ?? memoryToken;

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export async function api<T>(method: string, path: string, body?: unknown, init: { signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${token() ?? ''}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: init.signal,
  });
  const text = await res.text();
  let data: unknown = undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string } } | undefined)?.error;
    if (res.status === 401) window.dispatchEvent(new Event('gryfyn:unauthorized'));
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `${res.status} ${res.statusText}`);
  }
  return data as T;
}

/** Raw bytes of a workspace file (screenshots, sources), with the token. */
export async function fetchFile(sessionId: string, path: string): Promise<Blob> {
  const res = await fetch(`/api/v1/sessions/${sessionId}/files?${new URLSearchParams({ path })}`, { headers: { authorization: `Bearer ${token() ?? ''}` } });
  if (!res.ok) throw new ApiError(res.status, 'http_error', `${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.blob();
}

export const authHeader = () => ({ authorization: `Bearer ${token() ?? ''}` });

// ---- types (mirroring apps/api) ----------------------------------------------------------------------------

export type SessionStatus = 'pending' | 'provisioning' | 'ready' | 'running' | 'pausing' | 'paused' | 'resuming' | 'stopping' | 'stopped' | 'failed';
export interface Session {
  id: string; title: string; prompt: string; repoUrl: string | null; repoRef: string | null; status: SessionStatus; statusReason: string | null;
  sandboxId: string | null; parentId: string | null; createdAt: string; updatedAt: string; startedAt: string | null; endedAt: string | null; deadlineAt: string;
}
export interface SessionEvent { id: string; sessionId: string; type: string; payload: Record<string, any>; createdAt: string }
export interface AgentRun { id: string; status: string; stopReason: string | null; summary: string | null; turns: number; outputTokens: number; createdAt: string }
export interface PlanStep { title: string; status: 'pending' | 'in_progress' | 'done' | 'blocked'; note?: string }
export interface Approval { id: string; status: 'pending' | 'approved' | 'denied' | 'expired'; kind: string; request: { tool: string; input: Record<string, any> }; reason: string; createdAt: string }
export interface AgentState {
  available: boolean; model: string | null; activeRun: AgentRun | null; runs: AgentRun[];
  plan: { steps: PlanStep[]; updatedAt: string } | null; approvals: Approval[]; pendingQuestion: string | null;
}
export interface Delivery {
  sessionId: string; status: string; statusReason: string | null; round: number; maxRounds: number; branch: string | null; headSha: string | null;
  commits: number | null; changedFiles: string[] | null; protectedChanges: string[];
  pullRequest: { number: number | null; url: string | null; draft: boolean | null } | null;
  review: { status: string; mock?: boolean; counts?: Record<string, number>; blocking?: { severity: string; title: string; path: string; line: number }[] } | null;
  preview: { status: 'deploying' | 'live' | 'failed'; url: string | null; detail: string | null; head: string | null } | null;
}
export interface FileEntry { name: string; path: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number; modifiedAt: string }
export interface Automation {
  id: string; name: string; enabled: boolean; trigger: Record<string, any> & { type: string }; prompt: string; repoUrl: string | null; repoRef: string | null;
  notify: string[]; pipeline: boolean; maxRunsPerHour: number; maxConcurrent: number; queueDepth: number; hasSecret: boolean; nextRunAt: string | null; lastRunAt: string | null; createdAt: string;
}
export interface AutomationEvent {
  id: string; source: string; kind: string; subject: string | null; status: string; reason: string | null; title: string; sessionId: string | null;
  workflowRunId: string | null; createdAt: string; finishedAt: string | null;
}

export const ACTIVE: SessionStatus[] = ['pending', 'provisioning', 'ready', 'running', 'pausing', 'resuming'];
export const isLive = (s: Pick<Session, 'status'>) => s.status === 'ready' || s.status === 'running';
