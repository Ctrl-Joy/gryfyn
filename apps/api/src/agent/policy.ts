// Human-approval policy for agent actions. The sandbox already has no credentials and (by default) no network,
// so these rules are a second line of defence: they make intent visible and let a human stop actions that would
// matter if the environment were less locked down (egress enabled, credentials added by a later stage).
import type { ToolName } from './tools.ts';

export interface PolicyRule { id: string; pattern: RegExp; reason: string }

export const DEFAULT_RULES: PolicyRule[] = [
  { id: 'git-push', pattern: /\bgit\s+(?:-\S+\s+)*push\b/, reason: 'pushes code to a remote (GRYFYN delivers branches itself)' },
  { id: 'publish', pattern: /\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/, reason: 'publishes a package' },
  { id: 'deploy', pattern: /\b(?:kubectl|helm|terraform|pulumi|flyctl|vercel|netlify|heroku|aws|gcloud|az)\b/, reason: 'operates on cloud or production infrastructure' },
  { id: 'docker', pattern: /\bdocker\b|\bpodman\b/, reason: 'controls a container engine' },
  { id: 'db-client', pattern: /\b(?:psql|mysql|mongosh|redis-cli)\b[^|;&]*\b(?:-h|--host)\b/, reason: 'connects to a remote database' },
  { id: 'wipe', pattern: /\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/(?:\s|$)|\/\*|~|\$HOME)/, reason: 'deletes outside the workspace' },
  { id: 'exfil', pattern: /\b(?:curl|wget|nc|ncat|scp|rsync)\b[^|;&]*\b(?:-d|--data|--upload-file|-T|-F)\b/, reason: 'uploads data to another host' },
];

export interface PolicyDecision { needsApproval: boolean; ruleId?: string; reason?: string }

export class ApprovalPolicy {
  readonly rules: PolicyRule[];
  constructor(rules: PolicyRule[] = DEFAULT_RULES, extraPatterns: string[] = []) {
    this.rules = [...rules, ...extraPatterns.map((p, n) => ({ id: `custom-${n + 1}`, pattern: new RegExp(p), reason: `matches operator rule /${p}/` }))];
  }

  check(tool: ToolName, input: unknown): PolicyDecision {
    if (tool !== 'shell') return { needsApproval: false };
    const command = typeof (input as { command?: unknown })?.command === 'string' ? (input as { command: string }).command : '';
    for (const r of this.rules) if (r.pattern.test(command)) return { needsApproval: true, ruleId: r.id, reason: r.reason };
    return { needsApproval: false };
  }
}
