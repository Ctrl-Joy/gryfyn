// MANTIS client (contract: docs/contracts/MANTIS.md). Two ways to review GRYFYN's branch:
// - local: GRYFYN keeps a mirror clone in a directory MANTIS can read (MANTIS_LOCAL_REPO_ROOTS) and opens a MANTIS
//   "local pull request" for base..branch; re-reviews pick up new commits on the branch.
// - github: MANTIS reviews the real GitHub pull request (its GitHub App reviews on open/synchronize; GRYFYN also
//   asks explicitly) and GRYFYN reads the review for the PR's head commit.
// Auth: a service token (Authorization: Bearer) when MANTIS has one, else MANTIS's dev login (development only).

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export interface MantisFinding {
  id: string;
  title: string;
  body: string;
  category: string;
  severity: Severity;
  status: 'open' | 'resolved' | 'dismissed' | 'rejected';
  rule_id: string | null;
  location: { path: string; lines: { start: number; end: number } };
  validation: { passed: boolean } | null;
  suggested_fix: unknown;
  provider: string | null;
}

export interface MantisReview {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | string;
  head_sha: string;
  providers: string[];
  is_mock: boolean;
  mock_label: string | null;
  merge_score: number | null;
  summary: string | null;
  error: string | null;
  findings: MantisFinding[];
}

export class MantisError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const DONE = ['succeeded', 'failed', 'cancelled'];

/** MANTIS list endpoints return a bare array; accept a {items} page too. */
const listOf = <T>(r: T[] | { items: T[] }): T[] => (Array.isArray(r) ? r : r.items);

export class MantisClient {
  readonly #base: string;
  readonly #token: string | null;
  readonly #devLogin: boolean;
  #cookie: string | null = null;

  constructor(opts: { url: string; token?: string | null; devLogin?: boolean }) {
    this.#base = opts.url.replace(/\/+$/, '') + '/api';
    this.#token = opts.token ?? null;
    this.#devLogin = opts.devLogin ?? false;
    if (!this.#token && !this.#devLogin) throw new Error('MANTIS needs a service token, or dev login enabled for development');
  }

  async #login(): Promise<void> {
    const res = await fetch(`${this.#base}/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new MantisError(res.status, `MANTIS dev login failed: ${res.status}`);
    this.#cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  }

  async #request<T>(method: string, p: string, body?: unknown, retried = false): Promise<T> {
    if (!this.#token && !this.#cookie) await this.#login();
    const headers: Record<string, string> = { 'x-requested-with': 'gryfyn' };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`; else headers.cookie = this.#cookie!;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(this.#base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    if (res.status === 401 && !this.#token && !retried) { this.#cookie = null; return this.#request(method, p, body, true); }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 500);
      try { msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? msg; } catch { /* not JSON */ }
      throw new MantisError(res.status, `MANTIS ${method} ${p} → ${res.status}: ${msg}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Registers a repository (local path or GitHub owner/name), reusing an existing registration. */
  async ensureRepo(spec: { provider: 'local'; path: string } | { provider: 'github'; owner: string; name: string }): Promise<string> {
    type Repo = { id: string; provider: string; clone_url: string; owner: string; name: string };
    const items = listOf(await this.#request<Repo[] | { items: Repo[] }>('GET', '/repos'));
    const found = items.find((r) => spec.provider === 'local'
      ? r.provider === 'local' && r.clone_url === spec.path
      : r.provider === 'github' && r.owner.toLowerCase() === spec.owner.toLowerCase() && r.name.toLowerCase() === spec.name.toLowerCase());
    if (found) return found.id;
    const r = await this.#request<{ id: string }>('POST', '/repos', spec);
    return r.id;
  }

  /** local mode: opens a MANTIS pull request for base..head and starts its first review. */
  async openLocalPull(repoId: string, input: { base: string; head: string; title: string; body: string }): Promise<{ pullId: string; reviewId: string }> {
    const r = await this.#request<{ id: string; review: { id: string } }>('POST', `/repos/${repoId}/pulls/local`, input);
    return { pullId: r.id, reviewId: r.review.id };
  }

  /** Re-reviews a pull request (local pulls pick up new commits on the head branch first). */
  async review(pullId: string): Promise<string> {
    const r = await this.#request<{ id: string }>('POST', `/pulls/${pullId}/reviews`);
    return r.id;
  }

  /** github mode: asks MANTIS to review PR `number`, then finds the review of `headSha`. */
  async reviewGitHubPull(repoId: string, number: number, headSha: string, timeoutMs: number): Promise<{ pullId: string; reviewId: string }> {
    await this.#request('POST', `/repos/${repoId}/pulls/review`, { number });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      type Pull = { id: string; number: number | null; latest_review: { id: string } | null };
      const items = listOf(await this.#request<Pull[] | { items: Pull[] }>('GET', `/pulls?repo=${repoId}&state=all&limit=100`));
      const pr = items.find((p) => p.number === number);
      if (pr?.latest_review) {
        const rev = await this.getReview(pr.latest_review.id);
        if (rev.head_sha === headSha) return { pullId: pr.id, reviewId: rev.id };
      }
      if (Date.now() > deadline) throw new MantisError(504, `MANTIS did not start a review of PR #${number} at ${headSha.slice(0, 12)}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  getReview(id: string): Promise<MantisReview> { return this.#request('GET', `/reviews/${id}`); }

  async waitForReview(id: string, timeoutMs: number, pollMs = 2000): Promise<MantisReview> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.getReview(id);
      if (DONE.includes(r.status)) return r;
      if (Date.now() > deadline) throw new MantisError(504, `MANTIS review ${id} still ${r.status} after ${Math.round(timeoutMs / 1000)}s`);
      await new Promise((res) => setTimeout(res, pollMs));
    }
  }
}
