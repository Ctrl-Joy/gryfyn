// The session as a conversation with the agent: its messages, your messages, and between them the work it did,
// folded into compact work logs (expand to see each step; click a step to open it in the workspace). Questions and
// approvals are cards you act on right there; a run ends with its summary and, once delivered, the pull request.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Eye, FileCode2, FilePen, GitPullRequest, Globe, HelpCircle, Loader2, Search, Shield, SquareTerminal, Users, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type AgentState, type SessionEvent } from '../lib/api.ts';
import { time } from '../lib/format.ts';
import { Button, cx } from './ui.tsx';

export interface Step { id: string; at: string; tool: string; input: Record<string, any>; done: boolean; isError: boolean; output: string | null; meta?: Record<string, any> }
type Block =
  | { kind: 'agent'; id: string; at: string; text: string }
  | { kind: 'human'; id: string; at: string; author: string; text: string }
  | { kind: 'work'; id: string; steps: Step[] }
  | { kind: 'question'; id: string; at: string; question: string }
  | { kind: 'approval'; id: string; at: string; approvalId: string; command: string; reason: string }
  | { kind: 'decided'; id: string; at: string; status: string; by: string; note: string | null }
  | { kind: 'ended'; id: string; at: string; status: string; stopReason: string; summary: string | null; turns: number }
  | { kind: 'delivery'; id: string; at: string; status: string; reason: string | null; url: string | null }
  | { kind: 'pr'; id: string; at: string; url: string | null }
  | { kind: 'note'; id: string; at: string; text: string; tone?: 'warn' | 'bad' | 'good' };

export function buildBlocks(events: SessionEvent[]): Block[] {
  const out: Block[] = [];
  const steps = new Map<string, Step>();
  const work = () => {
    const last = out[out.length - 1];
    if (last?.kind === 'work') return last;
    const w: Block = { kind: 'work', id: `w${out.length}`, steps: [] };
    out.push(w);
    return w;
  };
  for (const ev of events) {
    const p = ev.payload;
    switch (ev.type) {
      case 'agent.message': out.push({ kind: 'agent', id: ev.id, at: ev.createdAt, text: p.text }); break;
      case 'agent.human_message': out.push({ kind: 'human', id: ev.id, at: ev.createdAt, author: p.author, text: p.body }); break;
      case 'agent.question': out.push({ kind: 'question', id: ev.id, at: ev.createdAt, question: p.question }); break;
      case 'agent.approval.requested':
        out.push({ kind: 'approval', id: ev.id, at: ev.createdAt, approvalId: p.approvalId, command: p.input?.command ?? JSON.stringify(p.input ?? {}), reason: p.reason ?? p.rule });
        break;
      case 'agent.approval.decided': out.push({ kind: 'decided', id: ev.id, at: ev.createdAt, status: p.status, by: p.by, note: p.note }); break;
      case 'agent.run.ended':
        out.push({ kind: 'ended', id: ev.id, at: ev.createdAt, status: p.status, stopReason: p.stopReason, summary: p.summary, turns: p.turns });
        break;
      case 'agent.tool.started': {
        if (p.tool === 'update_plan') break;
        const s: Step = { id: ev.id, at: ev.createdAt, tool: p.tool, input: p.input ?? {}, done: false, isError: false, output: null };
        steps.set(p.toolUseId, s);
        (work() as Extract<Block, { kind: 'work' }>).steps.push(s);
        break;
      }
      case 'agent.tool.finished': {
        const s = steps.get(p.toolUseId);
        if (s) Object.assign(s, { done: true, isError: !!p.isError, output: p.output ?? '', meta: p.meta });
        break;
      }
      case 'delivery.pull_request': out.push({ kind: 'pr', id: ev.id, at: ev.createdAt, url: p.url }); break;
      case 'delivery.finished': out.push({ kind: 'delivery', id: ev.id, at: ev.createdAt, status: p.status, reason: p.reason, url: p.pullRequest?.url ?? null }); break;
      case 'delivery.preview':
        if (p.status !== 'deploying') out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: `Preview ${p.status}${p.url ? `: ${p.url}` : ''}${p.detail ? ` — ${p.detail}` : ''}`, tone: p.status === 'live' ? 'good' : 'bad' });
        break;
      case 'file.written': out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: `You saved ${p.path}` }); break;
      case 'session.child_started': out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: `Started child session “${p.title}”` }); break;
      case 'session.child_collected': out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: `Collected ${p.childId} into ${p.branch}` }); break;
      case 'status':
        // Other transitions (ready, running…) show in the header.
        if (['failed', 'paused', 'stopped'].includes(p.status)) out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: `Session ${p.status === 'paused' ? 'is asleep (paused)' : p.status}${p.reason ? ` — ${p.reason}` : ''}`, tone: p.status === 'failed' ? 'bad' : 'warn' });
        break;
      case 'repo.ready': out.push({ kind: 'note', id: ev.id, at: ev.createdAt, text: 'Workspace ready: repository cloned' }); break;
      default: break;
    }
  }
  return out;
}

const STEP_ICON: Record<string, typeof SquareTerminal> = {
  shell: SquareTerminal, read_file: Eye, write_file: FileCode2, edit_file: FilePen, search: Search, browser: Globe,
  spawn_session: Users, list_sessions: Users, wait_sessions: Users, message_session: Users, collect_session: Users,
};

export function stepLabel(s: Step): string {
  const i = s.input;
  switch (s.tool) {
    case 'shell': return i.command ?? '';
    case 'read_file': return `Read ${i.path}`;
    case 'write_file': return `Created ${i.path}`;
    case 'edit_file': return `Edited ${i.path}`;
    case 'search': return `Searched for “${i.pattern}”`;
    case 'browser': return `Opened ${i.url}`;
    case 'ask_human': return 'Asked a question';
    case 'finish': return 'Finished';
    case 'spawn_session': return `Started child: ${i.title ?? String(i.task ?? '').slice(0, 60)}`;
    case 'wait_sessions': return 'Waited for child sessions';
    case 'collect_session': return `Collected ${i.id}`;
    case 'message_session': return `Messaged ${i.id}`;
    default: return s.tool;
  }
}

function summarize(steps: Step[]): string {
  const n = (f: (s: Step) => boolean) => steps.filter(f).length;
  const parts: [number, string, string][] = [
    [n((s) => s.tool === 'shell'), 'command', 'commands'],
    [n((s) => s.tool === 'edit_file' || s.tool === 'write_file'), 'file changed', 'files changed'],
    [n((s) => s.tool === 'read_file' || s.tool === 'search'), 'lookup', 'lookups'],
    [n((s) => s.tool === 'browser'), 'browser check', 'browser checks'],
    [n((s) => s.tool.endsWith('session') || s.tool.endsWith('sessions')), 'child-session step', 'child-session steps'],
  ];
  return parts.filter(([c]) => c > 0).map(([c, one, many]) => `${c} ${c === 1 ? one : many}`).join(' · ') || `${steps.length} steps`;
}

function Avatar() {
  return <img src="/favicon.svg" alt="GRYFYN" className="size-7 shrink-0 rounded-lg ring-1 ring-white/10" />;
}

function WorkLog({ steps, onSelect, live }: { steps: Step[]; onSelect: (s: Step) => void; live: boolean }) {
  const running = steps.find((s) => !s.done);
  const [open, setOpen] = useState(false);
  const failed = steps.filter((s) => s.isError).length;
  return (
    <div className="ml-9 rounded-lg border border-white/5 bg-white/[0.02]" data-testid="work-log">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-400 hover:text-slate-200" aria-expanded={open}>
        <ChevronRight className={cx('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
        {running && live ? <Loader2 className="size-3.5 shrink-0 animate-spin text-violet-400" aria-hidden /> : <Check className="size-3.5 shrink-0 text-emerald-400" aria-hidden />}
        <span className="min-w-0 flex-1 truncate">
          {running && live ? <span className="text-slate-200">{stepLabel(running)}</span> : summarize(steps)}
          {failed > 0 && <span className="ml-2 text-rose-300">{failed} failed</span>}
        </span>
      </button>
      {open && (
        <ol className="space-y-0.5 border-t border-white/5 p-1.5">
          {steps.map((s) => {
            const Icon = STEP_ICON[s.tool] ?? SquareTerminal;
            return (
              <li key={s.id}>
                <button onClick={() => onSelect(s)} className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-white/5"
                  data-testid="tool-entry" data-tool={s.tool} data-status={!s.done ? 'running' : s.isError ? 'error' : 'ok'}>
                  <Icon className={cx('size-3.5 shrink-0', s.isError ? 'text-rose-400' : 'text-slate-500')} aria-hidden />
                  <span className={cx('min-w-0 flex-1 truncate', s.tool === 'shell' ? 'font-mono text-slate-300' : 'text-slate-300')}>{stepLabel(s)}</span>
                  {!s.done ? <Loader2 className="size-3 animate-spin text-violet-400" aria-label="running" /> : s.isError ? <X className="size-3 text-rose-400" aria-label="failed" /> : null}
                  <time className="text-[10px] tabular-nums text-slate-600">{time(s.at)}</time>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function ApprovalCard({ sessionId, block, pending }: { sessionId: string; block: Extract<Block, { kind: 'approval' }>; pending: boolean }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'deny') => api('POST', `/api/v1/sessions/${sessionId}/approvals/${block.approvalId}`, { decision, note: note || undefined, by: 'web' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent', sessionId] }),
  });
  return (
    <div className={cx('ml-9 space-y-2 rounded-lg border p-3', pending ? 'border-amber-500/40 bg-amber-500/[0.07]' : 'border-white/5 bg-white/[0.02]')} data-testid={pending ? 'approvals-card' : 'approval-past'}>
      <p className="flex items-center gap-1.5 text-xs font-medium text-amber-200"><Shield className="size-3.5" aria-hidden />{pending ? 'GRYFYN wants to run a command that needs your approval' : 'Approval requested'}</p>
      <pre className="whitespace-pre-wrap break-all rounded-md bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-amber-50">{block.command}</pre>
      <p className="text-xs text-slate-400">{block.reason}</p>
      {pending && (
        <div className="flex flex-wrap items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the agent (optional)"
            className="min-w-0 flex-1 rounded-md border border-white/10 bg-slate-950 px-2 py-1 text-xs text-slate-100 focus:border-violet-500 focus:outline-none" />
          <Button variant="primary" className="px-2.5 py-1 text-xs" onClick={() => decide.mutate('approve')} busy={decide.isPending} data-testid="approve">Approve</Button>
          <Button variant="danger" className="px-2.5 py-1 text-xs" onClick={() => decide.mutate('deny')} disabled={decide.isPending} data-testid="deny">Deny</Button>
        </div>
      )}
      {decide.error && <p role="alert" className="text-xs text-rose-300">{(decide.error as Error).message}</p>}
    </div>
  );
}

const Note = ({ children, tone }: { children: ReactNode; tone?: 'warn' | 'bad' | 'good' }) => (
  <p className={cx('mx-auto w-fit rounded-full px-3 py-0.5 text-center text-[11px]', tone === 'bad' ? 'bg-rose-500/10 text-rose-300' : tone === 'warn' ? 'bg-amber-500/10 text-amber-300' : tone === 'good' ? 'bg-emerald-500/10 text-emerald-300' : 'text-slate-500')}>{children}</p>
);

export function Conversation({ sessionId, prompt, events, agent, working, onSelect }: {
  sessionId: string; prompt: string; events: SessionEvent[]; agent: AgentState | undefined; working: boolean; onSelect: (s: Step) => void;
}) {
  const blocks = useMemo(() => buildBlocks(events), [events]);
  const pendingIds = new Set((agent?.approvals ?? []).filter((a) => a.status === 'pending').map((a) => a.id));
  const end = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => { if (follow) end.current?.scrollIntoView({ block: 'end' }); }, [blocks, follow, events.length]);
  const lastWork = [...blocks].reverse().find((b) => b.kind === 'work')?.id;

  return (
    <div className="h-full overflow-y-auto scroll-thin" onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 120); }} data-testid="timeline">
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-5">
        <div className="flex justify-end">
          <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-violet-600/20 px-3.5 py-2 text-sm text-slate-100 ring-1 ring-violet-500/20">{prompt}</div>
        </div>
        {blocks.map((b) => {
          switch (b.kind) {
            case 'agent':
              return (
                <div key={b.id} className="flex gap-2" data-testid="agent-message">
                  <Avatar />
                  <div className="min-w-0 flex-1 whitespace-pre-wrap pt-0.5 text-sm leading-relaxed text-slate-100">{b.text}</div>
                </div>
              );
            case 'human':
              return (
                <div key={b.id} className="flex flex-col items-end" data-testid="human-message">
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-slate-800 px-3.5 py-2 text-sm text-slate-100">{b.text}</div>
                  <span className="mt-0.5 text-[10px] text-slate-600">{b.author} · {time(b.at)}</span>
                </div>
              );
            case 'work': return <WorkLog key={b.id} steps={b.steps} onSelect={onSelect} live={working && b.id === lastWork} />;
            case 'question':
              return (
                <div key={b.id} className="flex gap-2" data-testid="agent-question">
                  <Avatar />
                  <div className="min-w-0 flex-1 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-sm text-amber-50">
                    <p className="mb-0.5 flex items-center gap-1 text-xs font-medium text-amber-300"><HelpCircle className="size-3.5" aria-hidden />Question for you</p>
                    {b.question}
                  </div>
                </div>
              );
            case 'approval': return <ApprovalCard key={b.id} sessionId={sessionId} block={b} pending={pendingIds.has(b.approvalId)} />;
            case 'decided': return <Note key={b.id}>Approval {b.status} by {b.by}{b.note ? `: ${b.note}` : ''}</Note>;
            case 'ended':
              if (b.stopReason === 'question' || b.status === 'waiting_approval') return null;
              return (
                <div key={b.id} className="flex gap-2" data-testid="run-ended">
                  <Avatar />
                  <div className={cx('min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm', b.status === 'completed' && b.stopReason === 'finished' ? 'border-emerald-500/20 bg-emerald-500/[0.06]' : 'border-white/10 bg-white/[0.03]')}>
                    <p className="mb-1 text-xs font-medium text-slate-400">{b.status === 'completed' ? (b.stopReason === 'blocked' ? 'Blocked' : 'Done') : `Stopped (${b.stopReason})`} · {b.turns} turns</p>
                    {b.summary && <p className="whitespace-pre-wrap text-slate-100">{b.summary}</p>}
                  </div>
                </div>
              );
            case 'pr':
              return b.url ? (
                <a key={b.id} href={b.url} target="_blank" rel="noreferrer noopener" className="ml-9 flex items-center gap-2 rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-sm text-violet-100 hover:bg-violet-500/15">
                  <GitPullRequest className="size-4" aria-hidden />Pull request opened (draft)<span className="ml-auto truncate text-xs text-violet-300">{b.url}</span>
                </a>
              ) : <Note key={b.id}>Branch pushed for review</Note>;
            case 'delivery':
              return (
                <Note key={b.id} tone={b.status === 'ready' ? 'good' : b.status === 'failed' ? 'bad' : b.status === 'no_changes' ? undefined : 'warn'}>
                  <span data-testid="delivery-finished">{b.status === 'ready' ? 'Pull request ready for review' : b.status === 'needs_human' ? 'Pull request needs your attention' : b.status === 'no_changes' ? 'No changes to deliver' : `Delivery ${b.status}`}{b.reason && b.status !== 'ready' ? ` — ${b.reason}` : ''}</span>
                </Note>
              );
            case 'note': return <Note key={b.id} tone={b.tone}>{b.text}</Note>;
          }
        })}
        {working && (
          <div className="flex items-center gap-2 pl-9 text-xs text-slate-500" data-testid="agent-working">
            <span className="flex gap-0.5"><span className="size-1 animate-bounce rounded-full bg-violet-400" /><span className="size-1 animate-bounce rounded-full bg-violet-400 [animation-delay:120ms]" /><span className="size-1 animate-bounce rounded-full bg-violet-400 [animation-delay:240ms]" /></span>
            GRYFYN is working
          </div>
        )}
        <div ref={end} />
      </div>
    </div>
  );
}
