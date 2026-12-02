// Where delivered branches and pull requests go. GitHub in production; a local forge for development and tests
// (file:// repositories, only when local repos are allowed) that pushes the branch and records the pull request in
// GRYFYN only. Both are used from the trusted side; the sandbox never sees a token.

export interface PullRequestInput { title: string; body: string; base: string; head: string; draft: boolean }
export interface PullRequestRef { number: number | null; url: string | null; draft: boolean }

export interface Forge {
  readonly kind: 'github' | 'local';
  /** URL GRYFYN pushes the branch to (authenticated by HostRepo's token header, never by URL). */
  readonly pushUrl: string;
  openPullRequest(input: PullRequestInput): Promise<PullRequestRef>;
  updatePullRequest(number: number, patch: { title?: string; body?: string }): Promise<void>;
  markReady(number: number): Promise<void>;
}

export class ForgeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function parseGitHubUrl(url: string): { owner: string; repo: string } | null {
  const m = url.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

export class GitHubForge implements Forge {
  readonly kind = 'github' as const;
  readonly pushUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly #token: string;
  readonly #api: string;

  constructor(opts: { owner: string; repo: string; token: string; apiUrl?: string }) {
    this.owner = opts.owner; this.repo = opts.repo; this.#token = opts.token;
    this.#api = (opts.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.pushUrl = `https://github.com/${opts.owner}/${opts.repo}.git`;
  }

  async #request<T>(method: string, p: string, body?: unknown): Promise<T> {
    const res = await fetch(this.#api + p, {
      method,
      headers: {
        authorization: `Bearer ${this.#token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        'user-agent': 'gryfyn', ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ForgeError(res.status, `GitHub ${method} ${p} → ${res.status}: ${text.slice(0, 500)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async openPullRequest(input: PullRequestInput): Promise<PullRequestRef> {
    // Reuse an open PR for the branch (a delivery retried after a crash must not open a second one).
    const existing = await this.#request<{ number: number; html_url: string; draft: boolean }[]>(
      'GET', `/repos/${this.owner}/${this.repo}/pulls?state=open&head=${encodeURIComponent(`${this.owner}:${input.head}`)}`);
    if (existing[0]) return { number: existing[0].number, url: existing[0].html_url, draft: existing[0].draft };
    const pr = await this.#request<{ number: number; html_url: string; draft: boolean }>('POST', `/repos/${this.owner}/${this.repo}/pulls`, input);
    return { number: pr.number, url: pr.html_url, draft: pr.draft };
  }

  async updatePullRequest(number: number, patch: { title?: string; body?: string }): Promise<void> {
    await this.#request('PATCH', `/repos/${this.owner}/${this.repo}/pulls/${number}`, patch);
  }

  async markReady(number: number): Promise<void> {
    // REST cannot leave draft state; GraphQL can.
    const pr = await this.#request<{ node_id: string; draft: boolean }>('GET', `/repos/${this.owner}/${this.repo}/pulls/${number}`);
    if (!pr.draft) return;
    const r = await this.#request<{ errors?: { message: string }[] }>('POST', '/graphql', {
      query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }',
      variables: { id: pr.node_id },
    });
    if (r.errors?.length) throw new ForgeError(422, `GitHub markPullRequestReadyForReview: ${r.errors.map((e) => e.message).join('; ')}`);
  }
}

/** Development/test forge: pushes to a file:// remote; pull requests exist only in GRYFYN's own records. */
export class LocalForge implements Forge {
  readonly kind = 'local' as const;
  readonly pushUrl: string;
  constructor(url: string) { this.pushUrl = url; }
  async openPullRequest(input: PullRequestInput): Promise<PullRequestRef> { return { number: null, url: null, draft: input.draft }; }
  async updatePullRequest(): Promise<void> {}
  async markReady(): Promise<void> {}
}
