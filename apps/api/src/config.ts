// Runtime configuration, read once from the environment and validated. Secrets are never logged.
import { z } from 'zod';

const schema = z.object({
  GRYFYN_PORT: z.coerce.number().int().default(4100),
  GRYFYN_HOST: z.string().default('127.0.0.1'),
  GRYFYN_DATABASE_URL: z.string().min(1),
  /** Bearer token for the GRYFYN API (stage 1: single operator token; stage 4 adds users and roles). */
  GRYFYN_API_TOKEN: z.string().min(24, 'GRYFYN_API_TOKEN must be at least 24 characters'),
  /** Host-side scratch space for clones. Never mounted into sandboxes. */
  GRYFYN_DATA_DIR: z.string().default('.gryfyn'),

  NAV_URL: z.string().url(),
  NAV_TOKEN: z.string().startsWith('nav_'),
  NAV_WORKSPACE_ID: z.string().startsWith('ws_'),
  /** Workspace image. Must contain git and tar; node:22-bookworm also has python3, make and gcc. */
  GRYFYN_SANDBOX_IMAGE: z.string().default('node:22-bookworm'),
  GRYFYN_SANDBOX_PLAN: z.string().default('medium'),
  /** Git identity for commits made in workspaces (the agent's and a human's in the terminal). Images ship with none. */
  GRYFYN_GIT_AUTHOR_NAME: z.string().default('GRYFYN'),
  GRYFYN_GIT_AUTHOR_EMAIL: z.string().default('gryfyn@users.noreply.github.com'),
  /** Network for agent sandboxes: 'none' (default, safest) or 'egress' (NAV's filtered egress bridge). */
  GRYFYN_SANDBOX_NETWORK: z.enum(['none', 'egress']).default('none'),
  /**
   * Egress allowlist for workspaces (JSON array of hosts, "*.x" for subdomains; needs a NAV with allowed hosts). Set:
   * workspaces reach only these hosts, whatever GRYFYN_SANDBOX_NETWORK says. Unset: GRYFYN_SANDBOX_NETWORK applies.
   */
  GRYFYN_SANDBOX_ALLOWED_HOSTS: z.string().default('[]').transform((s, ctx) => {
    try { const v = JSON.parse(s); if (Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === 'string' && /^(\*\.)?[a-z0-9.-]+$/i.test(x))) return v as string[]; } catch { /* below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of host names (at most 100)' });
    return z.NEVER;
  }),
  /**
   * Ports in each workspace that humans can open as private previews (JSON array, at most 10; needs a NAV with
   * sandbox previews). The agent is told to serve apps on them, listening on 0.0.0.0.
   */
  GRYFYN_SANDBOX_PREVIEW_PORTS: z.string().default('[]').transform((s, ctx) => {
    try { const v = JSON.parse(s); if (Array.isArray(v) && v.length <= 10 && v.every((x) => Number.isInteger(x) && x >= 1 && x <= 65535)) return v as number[]; } catch { /* below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of up to 10 port numbers' });
    return z.NEVER;
  }),
  /** NAV sandbox TTL; GRYFYN renews nothing past GRYFYN_SESSION_MAX_SECONDS. */
  GRYFYN_SANDBOX_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  /** Hard cap on a session's active lifetime. The reconciler stops anything older. */
  GRYFYN_SESSION_MAX_SECONDS: z.coerce.number().int().min(60).default(4 * 3600),
  GRYFYN_EXEC_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
  GRYFYN_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),

  // ---- agent engine (stage 2) ----
  /**
   * Claude API key. Optional: without it GRYFYN still runs as a session platform (workspaces, exec, terminal,
   * events, human messages are stored), and the agent endpoints report `available: false`.
   */
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v || undefined),
  GRYFYN_MODEL: z.string().default('claude-opus-5-5'),
  GRYFYN_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  /** Server-side refusal fallbacks; set to 0 to disable. */
  GRYFYN_MODEL_FALLBACKS: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  /** Input tokens at which the API compacts earlier context server-side. */
  GRYFYN_COMPACT_AT_TOKENS: z.coerce.number().int().min(50_000).default(150_000),
  /** Per-run limits. A run that hits one stops and hands back to the human. */
  GRYFYN_MAX_TURNS: z.coerce.number().int().min(1).default(200),
  GRYFYN_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1000).default(2_000_000),
  /** Start the agent automatically once a new session's workspace is ready. */
  GRYFYN_AGENT_AUTOSTART: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  /** Extra shell patterns (JSON array of regex strings) that need human approval, on top of the defaults. */
  GRYFYN_APPROVAL_PATTERNS: z.string().default('[]').transform((s, ctx) => {
    try {
      const v = JSON.parse(s);
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) { v.forEach((p) => new RegExp(p)); return v as string[]; }
    } catch { /* reported below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of valid regular expressions' });
    return z.NEVER;
  }),

  /**
   * The agent's browser tool needs the GRYFYN workspace image (images/workspace). 'auto' turns it on when
   * GRYFYN_SANDBOX_IMAGE is that image.
   */
  GRYFYN_BROWSER_TOOL: z.enum(['auto', '0', '1']).default('auto'),
  /**
   * PR previews: JSON {"<repository>": "<NAV service id>"}, the repository as owner/name (GitHub) or its URL.
   * Each delivered branch of that repository is deployed as a preview of the service; GRYFYN reports when it is live.
   */
  GRYFYN_PREVIEW_SERVICES: z.string().default('{}').transform((s, ctx) => {
    try {
      const v = JSON.parse(s);
      if (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string' && x)) return v as Record<string, string>;
    } catch { /* below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON object of repository → NAV service' });
    return z.NEVER;
  }),
  /** Child sessions an agent may run at once (0: no child-session tools). Children cannot start children. */
  GRYFYN_MAX_CHILDREN: z.coerce.number().int().min(0).max(20).default(4),

  // ---- delivery and review (stage 3) ----
  /**
   * GitHub token (fine-grained PAT or App installation token) with contents and pull-requests write on the target
   * repositories. Used only on GRYFYN's side: to clone private repos, push gryfyn/<session> branches and open PRs.
   */
  GRYFYN_GITHUB_TOKEN: z.string().optional().transform((v) => v || undefined),
  /** Deliver (push + PR + review) automatically when the agent finishes. */
  GRYFYN_AUTO_DELIVER: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  /** MANTIS base URL. Unset: PRs are delivered as drafts, unreviewed. */
  GRYFYN_MANTIS_URL: z.string().optional().transform((v) => v || undefined),
  /** MANTIS service token (Authorization: Bearer). */
  GRYFYN_MANTIS_TOKEN: z.string().optional().transform((v) => v || undefined),
  /** Development only: authenticate with MANTIS's dev login (MANTIS_AUTH_MODE=dev) instead of a token. */
  GRYFYN_MANTIS_DEV_LOGIN: z.enum(['0', '1']).default('0').transform((v) => v === '1'),
  /** 'github': MANTIS reviews the GitHub PR. 'local': MANTIS reads GRYFYN's mirror clone by path (same host). */
  GRYFYN_MANTIS_MODE: z.enum(['github', 'local']).default('github'),
  /** local mode: where GRYFYN keeps mirror clones; must be inside MANTIS_LOCAL_REPO_ROOTS. */
  GRYFYN_MANTIS_MIRROR_DIR: z.string().default('/tmp/gryfyn-review-mirror'),
  /** Review → fix rounds before handing to a human. */
  GRYFYN_REVIEW_MAX_ROUNDS: z.coerce.number().int().min(1).max(10).default(3),
  /** Lowest severity of an open, validated finding that blocks a PR from being marked ready. */
  GRYFYN_REVIEW_BLOCKING_SEVERITY: z.enum(['critical', 'high', 'medium', 'low', 'info']).default('high'),
  /** Also auto-fix findings from a mock (non-AI) MANTIS review. Off by default: a human decides on those. */
  GRYFYN_REVIEW_FIX_MOCK: z.enum(['0', '1']).default('0').transform((v) => v === '1'),
  GRYFYN_REVIEW_TIMEOUT_SECONDS: z.coerce.number().int().min(30).default(1800),
  /** Path prefixes a delivered change may not touch without a human (JSON array). */
  GRYFYN_PROTECTED_PATHS: z.string().default('[".github/workflows/",".github/actions/"]').transform((s, ctx) => {
    try { const v = JSON.parse(s); if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[]; } catch { /* below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of path prefixes' });
    return z.NEVER;
  }),

  /** The built web UI (apps/web/dist) served at /. Unset: next to the API in this repository. */
  GRYFYN_WEB_DIR: z.string().optional().transform((v) => v || undefined),

  // ---- automations and notifications (stage 4) ----
  /** Secret of the GitHub webhook pointed at POST /api/v1/hooks/github (X-Hub-Signature-256). Unset: endpoint off. */
  GRYFYN_GITHUB_WEBHOOK_SECRET: z.string().optional().transform((v) => v || undefined),
  /** Client secret of the Sentry integration pointed at POST /api/v1/hooks/sentry. Unset: endpoint off. */
  GRYFYN_SENTRY_CLIENT_SECRET: z.string().optional().transform((v) => v || undefined),
  /** Pause an automation's session once its pull request is ready (frees the sandbox; the snapshot keeps it). */
  GRYFYN_AUTOMATION_PAUSE_DONE: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  /** Notification channels: JSON {"name": {"type": "slack"|"discord", "url": "<incoming webhook URL>"}}. Secrets. */
  GRYFYN_NOTIFY_CHANNELS: z.string().default('{}').transform((s, ctx) => {
    const channel = z.object({ type: z.enum(['slack', 'discord']), url: z.string().url().refine((u) => /^https?:/.test(u), 'must be http(s)') }).strict();
    try {
      const v = z.record(z.string().regex(/^[\w.-]{1,40}$/), channel).safeParse(JSON.parse(s));
      if (v.success) return v.data;
      ctx.addIssue({ code: 'custom', message: v.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    } catch { ctx.addIssue({ code: 'custom', message: 'must be a JSON object' }); }
    return z.NEVER;
  }),
  /**
   * The NAV workflow (id or slug) running GRYFYN's pipeline (apps/pipeline): automations with `pipeline: true`
   * hand their events to its `error-to-pr` task. Unset: such automations cannot be created.
   */
  GRYFYN_PIPELINE_WORKFLOW: z.string().optional().transform((v) => v || undefined),
  /** Token the pipeline uses to call GRYFYN; it is accepted only on /api/v1/pipeline/*. */
  GRYFYN_PIPELINE_TOKEN: z.string().optional().transform((v) => v || undefined)
    .refine((v) => v === undefined || v.length >= 24, 'GRYFYN_PIPELINE_TOKEN must be at least 24 characters'),
  /** Channels every session notifies (JSON array of names); automations add their own. */
  GRYFYN_NOTIFY_DEFAULT: z.string().default('[]').transform((s, ctx) => {
    try { const v = JSON.parse(s); if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[]; } catch { /* below */ }
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of channel names' });
    return z.NEVER;
  }),
}).superRefine((c, ctx) => {
  if (c.GRYFYN_PIPELINE_WORKFLOW && !c.GRYFYN_PIPELINE_TOKEN) ctx.addIssue({ code: 'custom', path: ['GRYFYN_PIPELINE_TOKEN'], message: 'required with GRYFYN_PIPELINE_WORKFLOW' });
  const missing = c.GRYFYN_NOTIFY_DEFAULT.filter((n) => !(n in c.GRYFYN_NOTIFY_CHANNELS));
  if (missing.length) ctx.addIssue({ code: 'custom', path: ['GRYFYN_NOTIFY_DEFAULT'], message: `unknown channel(s): ${missing.join(', ')}` });
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty variable counts as unset: deploy platforms (a NAV blueprint's unsynced variables) create them empty,
  // and "" is never a meaningful value here (it would fail JSON settings and URLs instead of taking the default).
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  // Platforms such as NAV tell a web service which port to listen on with PORT.
  const parsed = schema.safeParse({ ...set, GRYFYN_PORT: set.GRYFYN_PORT || set.PORT || undefined });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  return parsed.data;
}
