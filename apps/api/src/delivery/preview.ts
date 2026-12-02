// PR previews on NAV. When a repository has a NAV service (GRYFYN_PREVIEW_SERVICES), every delivery round deploys
// the pushed branch as a preview of that service:
//
//   round pushed ─► first round: POST /services/:id/previews {branch, prNumber} (NAV clones the service's settings)
//                   later rounds: POST /services/:preview/deploys {commitSha}   (the same preview, the new head)
//   tick ─► GET /deploys/:id until live (NAV's own health check passed) or failed ─► delivery.preview event
//
// NAV marks a deploy live only after the service's health check passes, so "live" means up and healthy. NAV deletes
// previews itself when their pull request closes or after the service's preview expiry. Preview failures never fail
// a delivery: the PR stands on its own and the preview status is reported alongside.
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { NavClient, NavDeploy } from '../nav/client.ts';
import { appendEvent } from '../sessions/events.ts';

const PREVIEW_TIMEOUT_MS = 30 * 60_000;

/** The NAV service that previews this repository, if one is configured. */
export function previewServiceFor(map: Record<string, string>, repoUrl: string | null): string | null {
  if (!repoUrl) return null;
  const norm = (u: string) => u.trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '');
  const url = norm(repoUrl);
  const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(url)?.[1] ?? null;
  for (const [key, service] of Object.entries(map)) {
    const k = norm(key);
    if (k === url || (gh && k === gh)) return service;
  }
  return null;
}

const live = (d: NavDeploy) => d.status === 'live';
const failed = (d: NavDeploy) => /fail|cancel/.test(d.status);

export class PreviewService {
  #db: Db;
  #nav: NavClient;
  #cfg: Config;

  constructor(opts: { db: Db; nav: NavClient; cfg: Config }) {
    this.#db = opts.db;
    this.#nav = opts.nav;
    this.#cfg = opts.cfg;
  }

  /** Deploys the delivered head as the session's preview. Never throws: a failure is recorded on the delivery. */
  async request(sessionId: string, repoUrl: string | null): Promise<void> {
    const service = previewServiceFor(this.#cfg.GRYFYN_PREVIEW_SERVICES, repoUrl);
    if (!service) return;
    const { rows: [d] } = await this.#db.query('SELECT branch, head_sha, pr_number, preview_service_id, preview_head FROM deliveries WHERE session_id = $1', [sessionId]);
    if (!d?.branch || !d.head_sha || d.preview_head === d.head_sha) return;
    try {
      let previewId: string = d.preview_service_id;
      let url: string | null = null;
      let deploy: NavDeploy | null;
      if (!previewId) {
        const r = await this.#nav.createPreview(service, { branch: d.branch, ...(d.pr_number ? { prNumber: d.pr_number } : {}) });
        previewId = r.service.id;
        url = r.service.url;
        deploy = r.deploy;
      } else {
        deploy = await this.#nav.deployService(previewId, { commitSha: d.head_sha });
      }
      if (!deploy) throw new Error('NAV did not start a preview deploy');
      await this.#db.query(
        `UPDATE deliveries SET preview_service_id = $2, preview_deploy_id = $3, preview_url = COALESCE($4, preview_url), preview_status = 'deploying',
           preview_detail = NULL, preview_head = $5, preview_updated_at = now() WHERE session_id = $1`,
        [sessionId, previewId, deploy.id, url, d.head_sha]);
      await appendEvent(this.#db, sessionId, 'delivery.preview', { status: 'deploying', serviceId: previewId, deployId: deploy.id, url, head: d.head_sha });
    } catch (err) {
      await this.#settle(sessionId, 'failed', `could not start the preview: ${(err as Error).message}`, d.head_sha);
    }
  }

  /** Follows deploying previews to live or failed. */
  async tick(): Promise<string[]> {
    const { rows } = await this.#db.query(
      `SELECT session_id, preview_deploy_id, preview_head, preview_updated_at FROM deliveries WHERE preview_status = 'deploying'`);
    const changed: string[] = [];
    for (const r of rows) {
      const dep = await this.#nav.getDeploy(r.preview_deploy_id).catch(() => null);
      if (dep && live(dep)) { await this.#settle(r.session_id, 'live', null, r.preview_head, r.preview_deploy_id); changed.push(r.session_id); }
      else if (dep && failed(dep)) { await this.#settle(r.session_id, 'failed', `preview deploy ${dep.status}${dep.error ? `: ${dep.error}` : ''}`, r.preview_head, r.preview_deploy_id); changed.push(r.session_id); }
      else if (Date.now() - r.preview_updated_at.getTime() > PREVIEW_TIMEOUT_MS) {
        await this.#settle(r.session_id, 'failed', 'the preview did not go live within 30 minutes', r.preview_head, r.preview_deploy_id);
        changed.push(r.session_id);
      }
    }
    return changed;
  }

  /** Records the outcome once per deploy (a newer round's deploy is not overwritten by an older one). */
  async #settle(sessionId: string, status: 'live' | 'failed', detail: string | null, head: string | null, deployId: string | null = null): Promise<void> {
    const { rows } = await this.#db.query(
      `UPDATE deliveries SET preview_status = $2, preview_detail = $3, preview_updated_at = now()
       WHERE session_id = $1 AND ($4::text IS NULL OR preview_deploy_id = $4) AND preview_status IS DISTINCT FROM $2 RETURNING preview_url, preview_service_id`,
      [sessionId, status, detail?.slice(0, 1000) ?? null, deployId]);
    if (!rows[0]) return;
    await appendEvent(this.#db, sessionId, 'delivery.preview', { status, url: rows[0].preview_url, serviceId: rows[0].preview_service_id, head, detail });
  }
}
