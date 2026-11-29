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
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  return parsed.data;
}
