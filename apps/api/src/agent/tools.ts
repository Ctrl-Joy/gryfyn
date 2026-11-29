// GRYFYN's tool surface. Every tool executes inside the session's NAV sandbox; nothing runs on the GRYFYN host.
// Dedicated tools exist where the harness needs a hook (file edits get staleness checks, plans get rendered,
// shell commands get an approval policy); `shell` covers everything else.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { NavClient } from '../nav/client.ts';

type Tool = Anthropic.Beta.BetaTool;

/** Tool results are capped so one noisy command cannot flood the context window. */
export const MAX_RESULT_CHARS = 30_000;
const WORKSPACE = '/workspace';

export const PLAN_STATUSES = ['pending', 'in_progress', 'done', 'blocked'] as const;

export const inputSchemas = {
  shell: z.object({ command: z.string().min(1).max(64 * 1024), cwd: z.string().max(4096).optional(), timeout_seconds: z.number().int().min(1).max(3600).optional() }),
  read_file: z.object({ path: z.string().min(1), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional() }),
  write_file: z.object({ path: z.string().min(1), content: z.string().max(5 * 1024 * 1024) }),
  edit_file: z.object({ path: z.string().min(1), old_str: z.string().min(1), new_str: z.string(), replace_all: z.boolean().optional() }),
  search: z.object({ pattern: z.string().min(1).max(1000), path: z.string().optional(), fixed_strings: z.boolean().optional() }),
  update_plan: z.object({ steps: z.array(z.object({ title: z.string().min(1).max(300), status: z.enum(PLAN_STATUSES), note: z.string().max(1000).optional() })).min(1).max(50) }),
  ask_human: z.object({ question: z.string().min(1).max(4000) }),
  finish: z.object({ outcome: z.enum(['completed', 'blocked']), summary: z.string().min(1).max(20_000) }),
} as const;

export type ToolName = keyof typeof inputSchemas;

const obj = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });

/** Definitions sent to the model. Order and content are fixed so the cached prompt prefix stays stable. */
export const TOOL_DEFINITIONS: Tool[] = [
  {
    name: 'shell',
    description: 'Run a bash command in your workspace (Linux container, /workspace is persistent, the repository is at /workspace/repo). ' +
      'Use it to build, run tests, inspect git state, install dependencies and run programs. Output is truncated to the first and last 15,000 characters. ' +
      'Each call is a fresh shell: cd and exported variables do not persist, so pass cwd instead.',
    input_schema: obj({
      command: { type: 'string', description: 'The bash command to run.' },
      cwd: { type: 'string', description: 'Working directory (default: /workspace/repo when a repository is present, else /workspace).' },
      timeout_seconds: { type: 'integer', description: 'Kill the command after this many seconds (default 300).' },
    }, ['command']),
  },
  {
    name: 'read_file',
    description: 'Read a text file from the workspace with line numbers. Read a file before editing it. Use start_line/end_line for large files.',
    input_schema: obj({
      path: { type: 'string', description: 'Absolute path under /workspace, or relative to /workspace/repo.' },
      start_line: { type: 'integer' },
      end_line: { type: 'integer' },
    }, ['path']),
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file with the given content. Prefer edit_file for changes to existing files.',
    input_schema: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    eager_input_streaming: true,
  },
  {
    name: 'edit_file',
    description: 'Replace an exact string in a file. old_str must match exactly once unless replace_all is true. ' +
      'Fails if the file changed since you last read or wrote it: read it again first.',
    input_schema: obj({
      path: { type: 'string' },
      old_str: { type: 'string', description: 'Exact text to replace, including indentation.' },
      new_str: { type: 'string' },
      replace_all: { type: 'boolean' },
    }, ['path', 'old_str', 'new_str']),
    eager_input_streaming: true,
  },
  {
    name: 'search',
    description: 'Search file contents (regular expression by default) under a directory; skips .git and node_modules. Returns path:line:text, up to 200 matches.',
    input_schema: obj({
      pattern: { type: 'string' },
      path: { type: 'string', description: 'Directory or file to search (default: the repository).' },
      fixed_strings: { type: 'boolean', description: 'Treat pattern as a literal string.' },
    }, ['pattern']),
  },
  {
    name: 'update_plan',
    description: 'Publish your plan as a checklist and keep it current: mark a step in_progress before working on it and done when finished. ' +
      'The human watches this plan to follow your progress. Send the full list every time.',
    input_schema: obj({
      steps: {
        type: 'array',
        items: obj({ title: { type: 'string' }, status: { type: 'string', enum: [...PLAN_STATUSES] }, note: { type: 'string' } }, ['title', 'status']),
      },
    }, ['steps']),
  },
  {
    name: 'ask_human',
    description: 'Ask the human a question you cannot resolve yourself (missing requirements, credentials, a decision only they can make). ' +
      'Your run pauses until they reply. Do not use it for things you can find out by inspecting the workspace.',
    input_schema: obj({ question: { type: 'string' } }, ['question']),
  },
  {
    name: 'finish',
    description: 'End your run. Use outcome "completed" only when the task is done and verified (tests run and passing, or why they cannot run). ' +
      'Use "blocked" when you cannot proceed. The summary is shown to the human: what changed, how it was verified, anything left open.',
    input_schema: obj({ outcome: { type: 'string', enum: ['completed', 'blocked'] }, summary: { type: 'string' } }, ['outcome', 'summary']),
  },
];

/** Tools whose effects are safe to repeat; used when resuming a run that crashed mid-turn. */
export const IDEMPOTENT_TOOLS = new Set<ToolName>(['read_file', 'search', 'update_plan']);

export function truncate(s: string, max = MAX_RESULT_CHARS): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n\n…[${s.length - max} characters omitted]…\n\n${s.slice(-half)}`;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

export class ToolError extends Error {}

/** Resolves a model-supplied path and confines it to /workspace. Relative paths are relative to the repo dir. */
export function resolveWorkspacePath(p: string, baseDir: string): string {
  const abs = path.posix.resolve(baseDir, p.replace(/\\/g, '/'));
  if (abs !== WORKSPACE && !abs.startsWith(WORKSPACE + '/')) throw new ToolError(`path ${p} is outside ${WORKSPACE}`);
  return abs;
}

export interface ToolContext {
  nav: NavClient;
  sandboxId: string;
  /** Default working directory: /workspace/repo when a repository was cloned, else /workspace. */
  baseDir: string;
  execTimeoutSeconds: number;
  /** sha256 of each file's content as the agent last saw it (read or written), keyed by absolute path. */
  seen: Map<string, string>;
}

export interface ToolOutput { content: string; isError?: boolean; meta?: Record<string, unknown> }

async function readText(ctx: ToolContext, abs: string): Promise<string> {
  const bytes = await ctx.nav.readFile(ctx.sandboxId, abs);
  if (bytes.includes(0)) throw new ToolError(`${abs} looks binary; inspect it with shell instead`);
  ctx.seen.set(abs, sha(bytes));
  return Buffer.from(bytes).toString('utf8');
}

/** Executes one sandbox tool. update_plan, ask_human and finish are handled by the agent loop, not here. */
export async function runSandboxTool(name: ToolName, rawInput: unknown, ctx: ToolContext): Promise<ToolOutput> {
  try {
    switch (name) {
      case 'shell': {
        const i = inputSchemas.shell.parse(rawInput);
        const cwd = i.cwd ? resolveWorkspacePath(i.cwd, ctx.baseDir) : ctx.baseDir;
        const timeout = Math.min(i.timeout_seconds ?? ctx.execTimeoutSeconds, ctx.execTimeoutSeconds);
        const r = await ctx.nav.exec(ctx.sandboxId, i.command, { cwd, timeoutSeconds: timeout });
        // Any file may have changed: force a re-read before the next edit.
        ctx.seen.clear();
        const parts = [`exit_code: ${r.timedOut ? `timeout after ${timeout}s` : r.exitCode}`];
        if (r.stdout) parts.push(`stdout:\n${r.stdout}${r.stdoutTruncated ? '\n[stdout truncated by the sandbox at 1 MiB]' : ''}`);
        if (r.stderr) parts.push(`stderr:\n${r.stderr}${r.stderrTruncated ? '\n[stderr truncated by the sandbox at 1 MiB]' : ''}`);
        return { content: truncate(parts.join('\n')), isError: r.timedOut || r.exitCode !== 0, meta: { exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs } };
      }
      case 'read_file': {
        const i = inputSchemas.read_file.parse(rawInput);
        const abs = resolveWorkspacePath(i.path, ctx.baseDir);
        const lines = (await readText(ctx, abs)).split('\n');
        const start = i.start_line ?? 1;
        const end = Math.min(i.end_line ?? lines.length, lines.length);
        const body = lines.slice(start - 1, end).map((l, n) => `${String(start + n).padStart(6)}\t${l}`).join('\n');
        return { content: truncate(`${abs} (lines ${start}-${end} of ${lines.length})\n${body}`) };
      }
      case 'write_file': {
        const i = inputSchemas.write_file.parse(rawInput);
        const abs = resolveWorkspacePath(i.path, ctx.baseDir);
        await ctx.nav.exec(ctx.sandboxId, `mkdir -p ${shQuote(path.posix.dirname(abs))}`, { timeoutSeconds: 30 });
        const data = Buffer.from(i.content, 'utf8');
        await ctx.nav.writeFile(ctx.sandboxId, abs, data);
        ctx.seen.set(abs, sha(data));
        return { content: `wrote ${data.length} bytes to ${abs}`, meta: { path: abs, bytes: data.length } };
      }
      case 'edit_file': {
        const i = inputSchemas.edit_file.parse(rawInput);
        const abs = resolveWorkspacePath(i.path, ctx.baseDir);
        const before = ctx.seen.get(abs);
        if (!before) throw new ToolError(`read ${abs} before editing it`);
        const bytes = await ctx.nav.readFile(ctx.sandboxId, abs);
        if (sha(bytes) !== before) { ctx.seen.delete(abs); throw new ToolError(`${abs} changed since you last read it; read it again`); }
        const text = Buffer.from(bytes).toString('utf8');
        const count = text.split(i.old_str).length - 1;
        if (count === 0) throw new ToolError(`old_str not found in ${abs}`);
        if (count > 1 && !i.replace_all) throw new ToolError(`old_str matches ${count} times in ${abs}; add context to make it unique or set replace_all`);
        const next = i.replace_all ? text.split(i.old_str).join(i.new_str) : text.replace(i.old_str, () => i.new_str);
        const data = Buffer.from(next, 'utf8');
        await ctx.nav.writeFile(ctx.sandboxId, abs, data);
        ctx.seen.set(abs, sha(data));
        return { content: `edited ${abs} (${count} replacement${count > 1 ? 's' : ''})`, meta: { path: abs, replacements: count } };
      }
      case 'search': {
        const i = inputSchemas.search.parse(rawInput);
        const target = i.path ? resolveWorkspacePath(i.path, ctx.baseDir) : ctx.baseDir;
        const cmd = `grep -rnI ${i.fixed_strings ? '-F' : '-E'} --exclude-dir=.git --exclude-dir=node_modules -e ${shQuote(i.pattern)} ${shQuote(target)} | head -n 200`;
        const r = await ctx.nav.exec(ctx.sandboxId, cmd, { timeoutSeconds: 60 });
        return { content: truncate(r.stdout.trim() || 'no matches') };
      }
      default:
        throw new ToolError(`${name} is not a sandbox tool`);
    }
  } catch (err) {
    if (err instanceof z.ZodError) return { content: `invalid input: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, isError: true };
    if (err instanceof ToolError) return { content: err.message, isError: true };
    throw err;
  }
}
