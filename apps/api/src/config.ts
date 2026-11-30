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
  /** Network for agent sandboxes: 'none' (default, safest) or 'egress' (NAV's filtered egress bridge). */
  GRYFYN_SANDBOX_NETWORK: z.enum(['none', 'egress']).default('none'),
  /** NAV sandbox TTL; GRYFYN renews nothing past GRYFYN_SESSION_MAX_SECONDS. */
  GRYFYN_SANDBOX_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  /** Hard cap on a session's active lifetime. The reconciler stops anything older. */
  GRYFYN_SESSION_MAX_SECONDS: z.coerce.number().int().min(60).default(4 * 3600),
  GRYFYN_EXEC_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
  GRYFYN_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),

  // Agent engine (stage 2). The model credential comes from ANTHROPIC_API_KEY, read by the Anthropic SDK.
  GRYFYN_AGENT_MODEL: z.string().default('claude-opus-5-5'),
  GRYFYN_AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  /** Server-side refusal fallbacks ("default" routing); set to off to disable. */
  GRYFYN_AGENT_FALLBACKS: z.enum(['on', 'off']).default('on'),
  GRYFYN_AGENT_COMPACT_AT_TOKENS: z.coerce.number().int().min(50_000).default(150_000),
  GRYFYN_AGENT_MAX_TURNS: z.coerce.number().int().min(1).max(1000).default(150),
  GRYFYN_AGENT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(10_000).default(2_000_000),
  GRYFYN_AGENT_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
  /** Start the agent automatically when a new session's workspace is ready. */
  GRYFYN_AGENT_AUTOSTART: z.enum(['true', 'false']).default('true'),
  /** Extra shell-command regexes that require human approval, separated by newlines. */
  GRYFYN_APPROVAL_PATTERNS: z.string().default(''),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Platforms such as NAV inject PORT; GRYFYN_PORT, when set, wins.
  const parsed = schema.safeParse(!env.GRYFYN_PORT && env.PORT ? { ...env, GRYFYN_PORT: env.PORT } : env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  return parsed.data;
}
