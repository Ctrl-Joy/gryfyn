// Human-approval policy for agent actions. The sandbox already has no credentials and (by default) no network,
// so these rules are a second line of defence: they make intent visible and let a human stop actions that would
// matter if the environment were less locked down (egress enabled, credentials added by a later stage).
import type { ToolName } from './tools.ts';

export interface PolicyRule { id: string; test: (command: string) => boolean; reason: string }

const rx = (pattern: RegExp) => (command: string) => pattern.test(command);

/** Git options that take a separate argument and come before the subcommand. */
const GIT_GLOBAL_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

/** The git subcommands invoked by a shell command line, e.g. "cd x && git -C repo push" → ["push"]. */
export function gitSubcommands(command: string): string[] {
  const out: string[] = [];
  for (const segment of command.split(/&&|\|\||;|\||\n|\$\(|`/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const at = tokens.findIndex((t) => t === 'git' || t.endsWith('/git'));
    if (at < 0) continue;
    for (let i = at + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (GIT_GLOBAL_WITH_ARG.has(t)) { i++; continue; }
      if (t.startsWith('-')) continue;
      out.push(t.replace(/^['"]|['"]$/g, ''));
      break;
    }
  }
  return out;
}

const WRAPPERS = new Set(['sudo', 'env', 'exec', 'time', 'nohup', 'nice', 'timeout', 'xargs', 'command']);

/** The programs a shell command line runs, e.g. "FOO=1 sudo kubectl apply && echo ok" → ["kubectl", "echo"]. */
export function commandNames(command: string): string[] {
  const out: string[] = [];
  for (const segment of command.split(/&&|\|\||;|\||\n|\$\(|`/)) {
    for (const raw of segment.trim().split(/\s+/)) {
      const t = raw.replace(/^['"(]+|['")]+$/g, '');
      if (!t || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t.startsWith('-') || /^\d+[smh]?$/.test(t)) continue;
      const name = t.split('/').pop()!;
      if (WRAPPERS.has(name)) continue;
      out.push(name);
      break;
    }
  }
  return out;
}

const runs = (...names: string[]) => (command: string) => commandNames(command).some((n) => names.includes(n));

export const DEFAULT_RULES: PolicyRule[] = [
  { id: 'git-push', test: (c) => gitSubcommands(c).includes('push'), reason: 'pushes code to a remote (GRYFYN delivers branches itself)' },
  { id: 'publish', test: rx(/\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/), reason: 'publishes a package' },
  { id: 'deploy', test: runs('kubectl', 'helm', 'terraform', 'pulumi', 'flyctl', 'fly', 'vercel', 'netlify', 'heroku', 'aws', 'gcloud', 'az', 'nav'), reason: 'operates on cloud or production infrastructure' },
  { id: 'docker', test: runs('docker', 'podman', 'nerdctl'), reason: 'controls a container engine' },
  { id: 'db-client', test: rx(/\b(?:psql|mysql|mongosh|redis-cli)\b[^|;&]*\s(?:-h|--host)(?:\s|=|$)/), reason: 'connects to a remote database' },
  { id: 'wipe', test: rx(/\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/(?:\s|$)|\/\*|~|\$HOME)/), reason: 'deletes outside the workspace' },
  { id: 'exfil', test: rx(/\b(?:curl|wget|nc|ncat|scp|rsync)\b[^|;&]*\s(?:-d|--data(?:-\w+)?|--upload-file|-T|-F|--form)(?:\s|=|$)/), reason: 'uploads data to another host' },
];

export interface PolicyDecision { needsApproval: boolean; ruleId?: string; reason?: string }

export class ApprovalPolicy {
  readonly rules: PolicyRule[];
  constructor(rules: PolicyRule[] = DEFAULT_RULES, extraPatterns: string[] = []) {
    this.rules = [...rules, ...extraPatterns.map((p, n) => ({ id: `custom-${n + 1}`, test: rx(new RegExp(p)), reason: `matches operator rule /${p}/` }))];
  }

  check(tool: ToolName, input: unknown): PolicyDecision {
    if (tool !== 'shell') return { needsApproval: false };
    const command = typeof (input as { command?: unknown })?.command === 'string' ? (input as { command: string }).command : '';
    for (const r of this.rules) if (r.test(command)) return { needsApproval: true, ruleId: r.id, reason: r.reason };
    return { needsApproval: false };
  }
}
