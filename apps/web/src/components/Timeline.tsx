// The live session timeline: what the agent says and does, what humans do, and how delivery goes. A tool call's
// start and finish events are shown as one entry that fills in when the result arrives.
import { AlertTriangle, Bot, Check, ChevronRight, CircleDot, FileText, GitPullRequest, HelpCircle, Shield, SquareTerminal, User, Users, Wrench, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SessionEvent } from '../lib/api.ts';
import { time } from '../lib/format.ts';
import { cx } from './ui.tsx';

interface ToolItem { kind: 'tool'; id: string; at: string; tool: string; input: Record<string, any>; done: boolean; isError: boolean; output: string | null; meta?: Record<string, any> }
interface EventItem { kind: 'event'; id: string; at: string; ev: SessionEvent }
type Item = ToolItem | EventItem;

const HIDDEN = new Set(['agent.tool.finished', 'agent.human_message.delivered', 'agent.run.created']);

export function buildItems(events: SessionEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, ToolItem>();
  for (const ev of events) {
    const p = ev.payload;
    if (ev.type === 'agent.tool.started') {
      const t: ToolItem = { kind: 'tool', id: ev.id, at: ev.createdAt, tool: p.tool, input: p.input ?? {}, done: false, isError: false, output: null };
      tools.set(p.toolUseId, t);
      items.push(t);
    } else if (ev.type === 'agent.tool.finished') {
      const t = tools.get(p.toolUseId);
      if (t) Object.assign(t, { done: true, isError: !!p.isError, output: p.output ?? '', meta: p.meta });
      else items.push({ kind: 'tool', id: ev.id, at: ev.createdAt, tool: p.tool, input: {}, done: true, isError: !!p.isError, output: p.output ?? '', meta: p.meta });
    } else if (!HIDDEN.has(ev.type)) {
      items.push({ kind: 'event', id: ev.id, at: ev.createdAt, ev });
    }
  }
  return items;
}

export function Timeline({ events }: { events: SessionEvent[] }) {
  const items = useMemo(() => buildItems(events), [events]);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => { if (follow) end.current?.scrollIntoView({ block: 'end' }); }, [items, follow]);
  return (
    <div
      ref={box}
      onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 80); }}
      className="h-full space-y-2 overflow-y-auto p-4 scroll-thin" data-testid="timeline" aria-live="polite"
    >
      {items.length === 0 && <p className="text-sm text-slate-500">Waiting for the first events…</p>}
      {items.map((it) => (it.kind === 'tool' ? <ToolEntry key={it.id} t={it} /> : <EventEntry key={it.id} ev={it.ev} />))}
      <div ref={end} />
    </div>
  );
}

function Row({ icon, at, children, tone = 'text-slate-400', testid }: { icon: ReactNode; at: string; children: ReactNode; tone?: string; testid?: string }) {
  return (
    <div className="flex gap-2 text-sm" data-testid={testid}>
      <span className={cx('mt-0.5 shrink-0', tone)}>{icon}</span>
      <div className="min-w-0 flex-1">{children}</div>
      <time className="shrink-0 text-[11px] tabular-nums text-slate-600" dateTime={at}>{time(at)}</time>
    </div>
  );
}

const ico = 'size-4';

function toolLabel(t: ToolItem): string {
  const i = t.input;
  switch (t.tool) {
    case 'shell': return i.command ?? '';
    case 'read_file': case 'write_file': case 'edit_file': return i.path ?? '';
    case 'search': return `${i.pattern ?? ''}${i.path ? `  in ${i.path}` : ''}`;
    case 'browser': return i.url ?? '';
    case 'spawn_session': return i.title ?? String(i.task ?? '').slice(0, 120);
    case 'message_session': case 'collect_session': return i.id ?? '';
    default: return '';
  }
}

function ToolEntry({ t }: { t: ToolItem }) {
  const [open, setOpen] = useState(false);
  const status = !t.done ? 'running' : t.isError ? 'error' : 'ok';
  return (
    <div className={cx('rounded-md border text-sm', t.isError ? 'border-rose-500/30 bg-rose-500/5' : 'border-slate-800 bg-slate-900/50')} data-testid="tool-entry" data-tool={t.tool} data-status={status}>
      <button className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <ChevronRight className={cx('size-3.5 shrink-0 text-slate-500 transition-transform', open && 'rotate-90')} aria-hidden />
        {t.tool === 'shell' ? <SquareTerminal className="size-4 shrink-0 text-sky-400" aria-hidden /> : t.tool.endsWith('session') || t.tool.endsWith('sessions') ? <Users className="size-4 shrink-0 text-violet-400" aria-hidden /> : <Wrench className="size-4 shrink-0 text-sky-400" aria-hidden />}
        <span className="shrink-0 font-medium text-slate-200">{t.tool}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-400">{toolLabel(t)}</code>
        {status === 'running' && <span className="size-2 shrink-0 animate-pulse rounded-full bg-sky-400" aria-label="running" />}
        {status === 'ok' && <Check className="size-4 shrink-0 text-emerald-400" aria-label="succeeded" />}
        {status === 'error' && <X className="size-4 shrink-0 text-rose-400" aria-label="failed" />}
        <time className="shrink-0 text-[11px] tabular-nums text-slate-600">{time(t.at)}</time>
      </button>
      {open && (
        <div className="space-y-2 border-t border-slate-800 p-2.5">
          {t.tool === 'shell' && <pre className="whitespace-pre-wrap break-all font-mono text-xs text-sky-200">$ {t.input.command}</pre>}
          {t.tool === 'edit_file' && (
            <div className="grid gap-1 font-mono text-xs">
              <pre className="whitespace-pre-wrap rounded bg-rose-500/10 p-1.5 text-rose-200">- {t.input.old_str}</pre>
              <pre className="whitespace-pre-wrap rounded bg-emerald-500/10 p-1.5 text-emerald-200">+ {t.input.new_str}</pre>
            </div>
          )}
          {t.tool === 'write_file' && <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-1.5 font-mono text-xs text-slate-300 scroll-thin">{t.input.content}</pre>}
          {t.output !== null && <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-1.5 font-mono text-xs text-slate-300 scroll-thin" data-testid="tool-output">{t.output}</pre>}
          {!t.done && <p className="text-xs text-slate-500">Running…</p>}
        </div>
      )}
    </div>
  );
}

function EventEntry({ ev }: { ev: SessionEvent }) {
  const p = ev.payload;
  switch (ev.type) {
    case 'agent.message':
      return (
        <Row icon={<Bot className={ico} />} at={ev.createdAt} tone="text-violet-400" testid="agent-message">
          <p className="whitespace-pre-wrap text-slate-100">{p.text}</p>
        </Row>
      );
    case 'agent.human_message':
      return (
        <Row icon={<User className={ico} />} at={ev.createdAt} tone="text-emerald-400" testid="human-message">
          <p className="text-xs text-slate-500">{p.author}</p>
          <p className="whitespace-pre-wrap rounded-md bg-emerald-500/10 px-2.5 py-1.5 text-slate-100">{p.body}</p>
        </Row>
      );
    case 'agent.question':
      return (
        <Row icon={<HelpCircle className={ico} />} at={ev.createdAt} tone="text-amber-400" testid="agent-question">
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-amber-100"><span className="font-medium">Question: </span>{p.question}</p>
        </Row>
      );
    case 'agent.plan':
      return <Row icon={<CircleDot className={ico} />} at={ev.createdAt}>Plan updated ({(p.steps ?? []).filter((s: { status: string }) => s.status === 'done').length}/{(p.steps ?? []).length} done)</Row>;
    case 'agent.run.started':
      return <Row icon={<Bot className={ico} />} at={ev.createdAt}>{p.resumed ? 'Agent resumed' : 'Agent started'} <span className="text-slate-600">({p.model})</span></Row>;
    case 'agent.run.ended':
    case 'agent.run.waiting':
      return (
        <Row icon={<Bot className={ico} />} at={ev.createdAt} tone={p.status === 'failed' ? 'text-rose-400' : 'text-slate-400'} testid="run-ended">
          <p>Agent {p.status === 'waiting_approval' ? 'is waiting for approval' : `${p.status} (${p.stopReason})`} · {p.turns} turns</p>
          {p.summary && p.status !== 'waiting_approval' && p.stopReason !== 'question' && <p className="mt-1 whitespace-pre-wrap rounded-md bg-slate-900 px-2.5 py-1.5 text-slate-200">{p.summary}</p>}
        </Row>
      );
    case 'agent.retry':
      return <Row icon={<AlertTriangle className={ico} />} at={ev.createdAt} tone="text-amber-400">Model call failed, retrying: {p.error ?? ''}</Row>;
    case 'agent.approval.requested':
      return (
        <Row icon={<Shield className={ico} />} at={ev.createdAt} tone="text-amber-400" testid="approval-requested">
          Approval needed: <code className="font-mono text-xs text-amber-100">{p.input?.command ?? JSON.stringify(p.input)}</code> <span className="text-slate-500">({p.reason})</span>
        </Row>
      );
    case 'agent.approval.decided':
      return <Row icon={<Shield className={ico} />} at={ev.createdAt}>Approval {p.status} by {p.by}{p.note ? `: ${p.note}` : ''}</Row>;
    case 'command.started':
      return <Row icon={<SquareTerminal className={ico} />} at={ev.createdAt} tone="text-emerald-400"><code className="font-mono text-xs">{p.actor ?? 'user'} $ {p.command}</code></Row>;
    case 'command.finished':
      return <Row icon={<SquareTerminal className={ico} />} at={ev.createdAt}>exit {p.timedOut ? 'timeout' : p.exitCode} · {p.durationMs} ms</Row>;
    case 'file.written':
      return <Row icon={<FileText className={ico} />} at={ev.createdAt} tone="text-emerald-400">{p.actor ?? 'user'} saved {p.path} ({p.bytes} bytes)</Row>;
    case 'status':
      return <Row icon={<CircleDot className={ico} />} at={ev.createdAt} tone={p.status === 'failed' ? 'text-rose-400' : 'text-slate-500'}>Session {p.status}{p.reason ? ` — ${p.reason}` : ''}</Row>;
    case 'delivery.pull_request':
      return <Row icon={<GitPullRequest className={ico} />} at={ev.createdAt} tone="text-violet-400">Pull request {p.url ? <a className="text-violet-300 underline" href={p.url} target="_blank" rel="noreferrer noopener">{p.url}</a> : `(${p.forge})`} opened as draft</Row>;
    case 'delivery.finished':
      return <Row icon={<GitPullRequest className={ico} />} at={ev.createdAt} tone={p.status === 'ready' ? 'text-emerald-400' : p.status === 'failed' ? 'text-rose-400' : 'text-amber-400'} testid="delivery-finished">Delivery {p.status}{p.reason ? `: ${p.reason}` : ''}</Row>;
    case 'delivery.preview':
      return <Row icon={<GitPullRequest className={ico} />} at={ev.createdAt}>Preview {p.status}{p.url ? `: ${p.url}` : ''}{p.detail ? ` — ${p.detail}` : ''}</Row>;
    case 'session.child_started':
      return <Row icon={<Users className={ico} />} at={ev.createdAt} tone="text-violet-400">Started child session {p.childId} “{p.title}”</Row>;
    case 'session.child_collected':
      return <Row icon={<Users className={ico} />} at={ev.createdAt} tone="text-violet-400">Collected {p.childId} into {p.branch} ({p.commits} commits)</Row>;
    default: {
      const text = ev.type.replace(/[._]/g, ' ');
      return <Row icon={<CircleDot className={ico} />} at={ev.createdAt} tone="text-slate-600"><span className="text-slate-500">{text}</span></Row>;
    }
  }
}
