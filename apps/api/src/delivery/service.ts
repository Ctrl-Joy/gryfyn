// Delivery: turns a finished agent run into a reviewed pull request.
//
//   agent finishes ─► exporting (bundle out of the sandbox, verified on GRYFYN's side)
//                  ─► pushing   (branch gryfyn/<session>, draft PR opened or updated)
//                  ─► reviewing (MANTIS)
//                        ├─ no blocking findings ──────────────► ready        (PR marked ready for review)
//                        ├─ blocking findings, rounds left ────► fixing       (findings sent to the agent; its next
//                        │                                                     finish starts the next round)
//                        └─ otherwise ─────────────────────────► needs_human  (PR stays a draft, reason recorded)
//   no commits ► no_changes;  errors ► failed
//
// A finding blocks when it is open, at or above GRYFYN_REVIEW_BLOCKING_SEVERITY, and not rejected by MANTIS's own
// validation. Findings from a mock (non-AI) MANTIS review are reported but only auto-fixed when the operator opts
// in. Changes to protected paths (CI workflows by default) are never marked ready without a human.
import path from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { AgentEngine, AgentRun } from '../agent/engine.ts';
import type { NavClient } from '../nav/client.ts';
import { appendEvent } from '../sessions/events.ts';
import { SessionError, type Session, type SessionService } from '../sessions/service.ts';
import { GitHubForge, LocalForge, parseGitHubUrl, type Forge } from './forge.ts';
import type { PreviewService } from './preview.ts';
import { DeliveryError, HostRepo, exportFromSandbox } from './git.ts';
import { SEVERITY_RANK, type MantisClient, type MantisFinding, type MantisReview, type Severity } from './mantis.ts';

export type DeliveryStatus = 'exporting' | 'pushing' | 'reviewing' | 'fixing' | 'ready' | 'needs_human' | 'no_changes' | 'failed';
const IN_PROGRESS: DeliveryStatus[] = ['exporting', 'pushing', 'reviewing'];

export interface BlockingFinding { severity: Severity; title: string; body: string; path: string; line: number; rule: string | null; category: string }

export interface ReviewOutcome {
  reviewId: string;
  status: string;
  providers: string[];
  mock: boolean;
  mockLabel: string | null;
  mergeScore: number | null;
  openBySeverity: Record<string, number>;
  blocking: BlockingFinding[];
  error: string | null;
}

export interface Delivery {
  sessionId: string;
  status: DeliveryStatus;
  statusReason: string | null;
  round: number;
  maxRounds: number;
  forge: string | null;
  baseRef: string | null;
  baseSha: string | null;
  branch: string | null;
  headSha: string | null;
  commits: number | null;
  changedFiles: string[] | null;
  protectedChanges: string[];
  pullRequest: { number: number | null; url: string | null; draft: boolean | null } | null;
  mantis: { repoId: string | null; pullId: string | null; reviewId: string | null };
  review: ReviewOutcome | null;
  summary: string | null;
  /** The branch deployed as a preview of the repository's NAV service (GRYFYN_PREVIEW_SERVICES). */
  preview: { status: 'deploying' | 'live' | 'failed'; url: string | null; serviceId: string | null; head: string | null; detail: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toDelivery(r: any): Delivery {
  return {
    sessionId: r.session_id, status: r.status, statusReason: r.status_reason, round: r.round, maxRounds: r.max_rounds,
    forge: r.forge, baseRef: r.base_ref, baseSha: r.base_sha, branch: r.branch, headSha: r.head_sha, commits: r.commits,
    changedFiles: r.changed_files, protectedChanges: r.protected_changes,
    pullRequest: r.pr_draft === null ? null : { number: r.pr_number, url: r.pr_url, draft: r.pr_draft },
    mantis: { repoId: r.mantis_repo_id, pullId: r.mantis_pull_id, reviewId: r.mantis_review_id },
    review: r.review, summary: r.summary,
    preview: r.preview_status ? { status: r.preview_status, url: r.preview_url, serviceId: r.preview_service_id, head: r.preview_head, detail: r.preview_detail } : null,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  };
}

export function blockingFindings(review: MantisReview, threshold: Severity): BlockingFinding[] {
  return review.findings
    .filter((f) => f.status === 'open' && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[threshold] && f.validation?.passed !== false)
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    .map((f: MantisFinding) => ({
      severity: f.severity, title: f.title, body: f.body, path: f.location.path, line: f.location.lines.start,
      rule: f.rule_id, category: f.category,
    }));
}

/** The message that hands MANTIS findings back to the agent. */
export function findingsMessage(round: number, maxRounds: number, review: ReviewOutcome): string {
  const lines = [
    `MANTIS reviewed your branch (review round ${round} of ${maxRounds}) and found ${review.blocking.length} blocking issue${review.blocking.length === 1 ? '' : 's'}.`,
    'Fix each one at its cause, re-run the relevant tests, commit, and call finish again; GRYFYN will re-review automatically.',
    'If a finding is a false positive, do not change code for it: explain why in your finish summary.',
    '',
  ];
  review.blocking.forEach((f, i) => {
    lines.push(`${i + 1}. [${f.severity.toUpperCase()} ${f.category}] ${f.title} — ${f.path}:${f.line}${f.rule ? ` (${f.rule})` : ''}`);
    if (f.body) lines.push(...f.body.trim().split('\n').slice(0, 12).map((l) => `   ${l}`));
  });
  if (review.mock) lines.push('', `Note: ${review.mockLabel ?? 'this was a mock (non-AI) review'}; its findings come from deterministic static analysis.`);
  return lines.join('\n');
}

export function pullRequestBody(s: Session, d: { summary: string | null; round: number; commits: string[]; protectedChanges: string[]; review: ReviewOutcome | null; note: string | null }): string {
  const out = ['## Summary', d.summary?.trim() || '_The agent did not leave a summary._', ''];
  out.push('## Task', '> ' + s.prompt.trim().split('\n').slice(0, 20).join('\n> '), '');
  if (d.commits.length) out.push('## Commits', ...d.commits.map((c) => `- ${c}`), '');
  out.push('## MANTIS review');
  if (!d.review) out.push(d.note ?? '_Not reviewed yet._');
  else {
    const r = d.review;
    if (r.mock) out.push(`> **${r.mockLabel ?? 'Mock AI — not real model analysis'}**`, '');
    out.push(`Round ${d.round}: review \`${r.reviewId}\` ${r.status}${r.mergeScore !== null ? `, merge score ${r.mergeScore}` : ''}.`);
    const counts = Object.entries(r.openBySeverity).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ');
    out.push(`Open findings: ${counts || 'none'}.`);
    if (r.blocking.length) out.push('', 'Blocking:', ...r.blocking.map((f) => `- **${f.severity}** ${f.title} (\`${f.path}:${f.line}\`)`));
  }
  if (d.protectedChanges.length) out.push('', '## Needs a human', `This change touches protected paths: ${d.protectedChanges.map((p) => `\`${p}\``).join(', ')}.`);
  if (d.note && d.review) out.push('', d.note);
  out.push('', '---', `Opened by GRYFYN session \`${s.id}\`. The code was written in an isolated NAV workspace and delivered from GRYFYN's trusted side.`);
  return out.join('\n');
}

export interface DeliveryDeps {
  db: Db;
  nav: NavClient;
  sessions: SessionService;
  engine: AgentEngine;
  cfg: Config;
  mantis: MantisClient | null;
  allowLocalRepos: boolean;
  /** Overrides the GitHub forge (tests). */
  forgeFor?: (s: Session) => Forge | null;
  previews?: PreviewService | null;
}

export class DeliveryService {
  readonly #d: DeliveryDeps;
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #inflight = new Set<Promise<unknown>>();

  constructor(deps: DeliveryDeps) { this.#d = deps; }

  async settle(): Promise<void> {
    while (this.#inflight.size) await Promise.all([...this.#inflight]);
  }

  #background(p: Promise<unknown>): void {
    const t = p.catch(() => { /* recorded on the delivery */ }).finally(() => this.#inflight.delete(t));
    this.#inflight.add(t);
  }

  /** Engine hook: a run that finished its task (not blocked, not stopped) is delivered. */
  onRunEnded(run: AgentRun): void {
    if (!this.#d.cfg.GRYFYN_AUTO_DELIVER) return;
    if (run.status !== 'completed' || run.stopReason !== 'finished') return;
    // Child sessions never open pull requests: their parent collects their commits.
    this.#background((async () => {
      if ((await this.#d.sessions.get(run.sessionId)).parentId) return;
      await this.deliver(run.sessionId, { summary: run.summary });
    })().catch(() => {}));
  }

  async get(sessionId: string): Promise<Delivery | null> {
    await this.#d.sessions.get(sessionId);
    const { rows } = await this.#d.db.query('SELECT * FROM deliveries WHERE session_id = $1', [sessionId]);
    return rows[0] ? toDelivery(rows[0]) : null;
  }

  /** Starts delivery in the background (API). Validates first so the caller gets a clear error. */
  async start(sessionId: string): Promise<Delivery | null> {
    const s = await this.#d.sessions.get(sessionId);
    this.#check(s);
    const { rows } = await this.#d.db.query('SELECT summary FROM deliveries WHERE session_id = $1', [sessionId]);
    const last = await this.#d.db.query(`SELECT summary FROM agent_runs WHERE session_id = $1 AND stop_reason = 'finished' ORDER BY created_at DESC LIMIT 1`, [sessionId]);
    this.#background(this.deliver(sessionId, { summary: last.rows[0]?.summary ?? rows[0]?.summary ?? null }).catch(() => {}));
    return this.get(sessionId);
  }

  #check(s: Session): void {
    if (!s.repoUrl) throw new SessionError(409, 'no_repository', 'this session has no repository to deliver to');
    if ((s.status !== 'ready' && s.status !== 'running') || !s.sandboxId) {
      throw new SessionError(409, 'invalid_state', `session ${s.id} is ${s.status}; delivery reads the workspace, so it must be ready (resume it first)`);
    }
  }

  /** Runs one delivery round for the session (serialised per session). */
  deliver(sessionId: string, opts: { summary?: string | null; resume?: boolean } = {}): Promise<Delivery> {
    const prev = this.#locks.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.#deliver(sessionId, opts));
    this.#locks.set(sessionId, next);
    return next.finally(() => { if (this.#locks.get(sessionId) === next) this.#locks.delete(sessionId); });
  }

  async #set(sessionId: string, fields: Record<string, unknown>): Promise<Delivery> {
    const cols = Object.keys(fields);
    const json = new Set(['changed_files', 'protected_changes', 'review']);
    const { rows } = await this.#d.db.query(
      `UPDATE deliveries SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE session_id = $1 RETURNING *`,
      [sessionId, ...cols.map((c) => (json.has(c) && fields[c] !== null ? JSON.stringify(fields[c]) : fields[c]))]);
    return toDelivery(rows[0]);
  }

  async #deliver(sessionId: string, opts: { summary?: string | null; resume?: boolean }): Promise<Delivery> {
    const { db, cfg } = this.#d;
    const s = await this.#d.sessions.get(sessionId);
    this.#check(s);

    // A new round follows a 'fixing' round; anything else starts the count again.
    const { rows: [prev] } = await db.query('SELECT * FROM deliveries WHERE session_id = $1', [sessionId]);
    const round = !prev ? 1 : opts.resume ? prev.round : prev.status === 'fixing' ? prev.round + 1 : 1;
    const summary = opts.summary ?? prev?.summary ?? null;
    await db.query(
      `INSERT INTO deliveries (session_id, status, round, max_rounds, summary) VALUES ($1, 'exporting', $2, $3, $4)
       ON CONFLICT (session_id) DO UPDATE SET status = 'exporting', status_reason = NULL, round = $2, max_rounds = $3, summary = $4, updated_at = now()`,
      [sessionId, round, cfg.GRYFYN_REVIEW_MAX_ROUNDS, summary]);
    await appendEvent(db, sessionId, 'delivery.started', { round });

    let host: HostRepo | null = null;
    try {
      const { rows: [ready] } = await db.query(
        `SELECT payload->>'head' AS head FROM session_events WHERE session_id = $1 AND type = 'repo.ready' ORDER BY id DESC LIMIT 1`, [sessionId]);
      if (!ready?.head) throw new DeliveryError('the session has no recorded base commit');
      const baseSha: string = ready.head;

      // 1. Export from the sandbox.
      const ex = await exportFromSandbox(this.#d.nav, s.sandboxId!, baseSha);
      await appendEvent(db, sessionId, 'delivery.exported', { head: ex.head, commits: ex.commits, autoCommitted: ex.autoCommitted, files: ex.changedFiles.length });
      if (!ex.commits) return await this.#finish(sessionId, 'no_changes', 'the agent made no commits on top of the base commit', { base_sha: baseSha, head_sha: ex.head, commits: 0 });

      // 2. Apply on GRYFYN's side and push.
      const forge = this.#forge(s);
      const branch = `gryfyn/${sessionId}`;
      const token = forge.kind === 'github' ? cfg.GRYFYN_GITHUB_TOKEN ?? null : null;
      const mirror = this.#d.mantis && cfg.GRYFYN_MANTIS_MODE === 'local' ? path.join(path.resolve(cfg.GRYFYN_MANTIS_MIRROR_DIR), sessionId, 'repo') : undefined;
      host = await HostRepo.open({ url: s.repoUrl!, ref: s.repoRef, token, dir: mirror, dataDir: cfg.GRYFYN_DATA_DIR });
      await host.ensureCommit(baseSha);
      await host.applyBundle(ex.bundle!, branch, ex.head);
      const protectedChanges = ex.changedFiles.filter((f) => cfg.GRYFYN_PROTECTED_PATHS.some((p) => f === p || f.startsWith(p)));
      await this.#set(sessionId, {
        status: 'pushing', forge: forge.kind, base_ref: host.baseRef, base_sha: baseSha, branch, head_sha: ex.head, commits: ex.commits,
        changed_files: ex.changedFiles, protected_changes: protectedChanges,
      });
      await host.push(forge.pushUrl, branch);
      await appendEvent(db, sessionId, 'delivery.pushed', { forge: forge.kind, branch, head: ex.head });

      const commits = await host.log(baseSha, ex.head);
      let d = (await this.get(sessionId))!;
      const body = (review: ReviewOutcome | null, note: string | null) => pullRequestBody(s, { summary, round, commits, protectedChanges, review, note });

      // 3. Draft pull request (opened once, updated afterwards).
      if (!d.pullRequest) {
        const pr = await forge.openPullRequest({ title: s.title, body: body(null, null), base: host.baseRef, head: branch, draft: true });
        d = await this.#set(sessionId, { pr_number: pr.number, pr_url: pr.url, pr_draft: pr.draft });
        await appendEvent(db, sessionId, 'delivery.pull_request', { number: pr.number, url: pr.url, draft: pr.draft, forge: forge.kind });
      } else if (d.pullRequest.number !== null) {
        await forge.updatePullRequest(d.pullRequest.number, { body: body(null, null) });
      }
      // Preview of the pushed head (never fails the delivery; its status is followed by the reconciler).
      await this.#d.previews?.request(sessionId, s.repoUrl);

      // 4. Review.
      const mantis = this.#d.mantis;
      if (!mantis) {
        const note = '_Not reviewed: MANTIS is not configured for this GRYFYN._';
        if (d.pullRequest?.number) await forge.updatePullRequest(d.pullRequest.number, { body: body(null, note) });
        return await this.#finish(sessionId, 'needs_human', 'MANTIS is not configured, so the pull request was not reviewed');
      }
      await this.#set(sessionId, { status: 'reviewing' });
      let repoId = d.mantis.repoId;
      let pullId = d.mantis.pullId;
      let reviewId: string;
      if (cfg.GRYFYN_MANTIS_MODE === 'local') {
        repoId ??= await mantis.ensureRepo({ provider: 'local', path: host.dir });
        if (!pullId) ({ pullId, reviewId } = await mantis.openLocalPull(repoId, { base: host.baseRef, head: branch, title: s.title, body: body(null, null) }));
        else reviewId = await mantis.review(pullId);
      } else {
        const gh = forge instanceof GitHubForge ? forge : null;
        if (!gh || !d.pullRequest?.number) throw new DeliveryError('MANTIS github mode needs a GitHub pull request');
        repoId ??= await mantis.ensureRepo({ provider: 'github', owner: gh.owner, name: gh.repo });
        ({ pullId, reviewId } = await mantis.reviewGitHubPull(repoId, d.pullRequest.number, ex.head, 10 * 60_000));
      }
      await this.#set(sessionId, { mantis_repo_id: repoId, mantis_pull_id: pullId, mantis_review_id: reviewId });
      await appendEvent(db, sessionId, 'delivery.review.started', { reviewId, round });
      const rev = await mantis.waitForReview(reviewId, cfg.GRYFYN_REVIEW_TIMEOUT_SECONDS * 1000);

      const openBySeverity: Record<string, number> = {};
      for (const f of rev.findings) if (f.status === 'open') openBySeverity[f.severity] = (openBySeverity[f.severity] ?? 0) + 1;
      const outcome: ReviewOutcome = {
        reviewId, status: rev.status, providers: rev.providers, mock: rev.is_mock, mockLabel: rev.mock_label, mergeScore: rev.merge_score,
        openBySeverity, blocking: rev.status === 'succeeded' ? blockingFindings(rev, cfg.GRYFYN_REVIEW_BLOCKING_SEVERITY) : [], error: rev.error,
      };
      await this.#set(sessionId, { review: outcome });
      await appendEvent(db, sessionId, 'delivery.review.finished', { reviewId, status: rev.status, mock: rev.is_mock, providers: rev.providers, blocking: outcome.blocking.length });

      // 5. Decide.
      let status: DeliveryStatus;
      let reason: string;
      if (rev.status !== 'succeeded') { status = 'needs_human'; reason = `MANTIS review ${rev.status}${rev.error ? `: ${rev.error}` : ''}`; }
      else if (!outcome.blocking.length && protectedChanges.length) { status = 'needs_human'; reason = `review passed, but the change touches protected paths (${protectedChanges.join(', ')})`; }
      else if (!outcome.blocking.length) { status = 'ready'; reason = outcome.mock ? 'no blocking findings (mock MANTIS review)' : 'no blocking findings'; }
      else if (outcome.mock && !cfg.GRYFYN_REVIEW_FIX_MOCK) { status = 'needs_human'; reason = 'blocking findings from a mock MANTIS review are not auto-fixed'; }
      else if (round >= cfg.GRYFYN_REVIEW_MAX_ROUNDS) { status = 'needs_human'; reason = `blocking findings remain after ${round} review round${round === 1 ? '' : 's'}`; }
      else { status = 'fixing'; reason = `${outcome.blocking.length} blocking finding${outcome.blocking.length === 1 ? '' : 's'} sent to the agent`; }

      const note = status === 'ready' ? null : `**Status:** ${reason}.`;
      if (d.pullRequest?.number) await forge.updatePullRequest(d.pullRequest.number, { body: body(outcome, note) });
      if (status === 'ready') {
        if (d.pullRequest?.number) await forge.markReady(d.pullRequest.number);
        await this.#set(sessionId, { pr_draft: false });
      }
      const done = await this.#finish(sessionId, status, reason);
      if (status === 'fixing') await this.#d.engine.postMessage(sessionId, 'mantis', findingsMessage(round, cfg.GRYFYN_REVIEW_MAX_ROUNDS, outcome));
      return done;
    } catch (err) {
      return await this.#finish(sessionId, 'failed', (err as Error).message.slice(0, 2000));
    } finally {
      await host?.close();
    }
  }

  async #finish(sessionId: string, status: DeliveryStatus, reason: string, extra: Record<string, unknown> = {}): Promise<Delivery> {
    const d = await this.#set(sessionId, { status, status_reason: reason, ...extra });
    await appendEvent(this.#d.db, sessionId, 'delivery.finished', { status, reason, round: d.round, pullRequest: d.pullRequest });
    return d;
  }

  #forge(s: Session): Forge {
    const custom = this.#d.forgeFor?.(s);
    if (custom) return custom;
    const url = s.repoUrl!;
    const gh = parseGitHubUrl(url);
    if (gh) {
      if (!this.#d.cfg.GRYFYN_GITHUB_TOKEN) throw new DeliveryError('GRYFYN_GITHUB_TOKEN is not set, so GRYFYN cannot push to GitHub');
      return new GitHubForge({ ...gh, token: this.#d.cfg.GRYFYN_GITHUB_TOKEN });
    }
    if (url.startsWith('file://') && this.#d.allowLocalRepos) return new LocalForge(url);
    throw new DeliveryError(`delivery to ${new URL(url).host || url} is not supported (GitHub only)`);
  }

  /** Resumes deliveries a crash interrupted (in progress, untouched for 2 minutes, not running here). */
  async reconcile(): Promise<{ actions: string[] }> {
    const actions: string[] = [];
    const { rows } = await this.#d.db.query(
      `SELECT d.session_id FROM deliveries d JOIN sessions s ON s.id = d.session_id
       WHERE d.status = ANY($1) AND d.updated_at < now() - interval '2 minutes' AND s.status IN ('ready','running')`, [IN_PROGRESS]);
    for (const { session_id } of rows) {
      if (this.#locks.has(session_id)) continue;
      this.#background(this.deliver(session_id, { resume: true }));
      actions.push(`${session_id}: resuming delivery`);
    }
    return { actions };
  }
}
