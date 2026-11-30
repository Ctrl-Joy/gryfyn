// A session: the conversation with GRYFYN on the left, its workspace on the right (shell, browser, editor, changes,
// details, child sessions). With "Follow" on, the workspace shows whatever the agent is doing right now.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, CheckCircle2, ChevronDown, Circle, CircleDashed, Code2, Eye, EyeOff, FileDiff, GitPullRequest, Globe, Hand, Info, Moon, OctagonX, Play, Square, SquareTerminal, Sun, Users, XCircle } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, isLive, type AgentState, type Delivery, type Session, type SessionEvent } from '../lib/api.ts';
import { repoName } from '../lib/format.ts';
import { useSessionEvents } from '../lib/stream.ts';
import { ChildrenView } from '../components/Children.tsx';
import { Conversation, type Step } from '../components/Conversation.tsx';
import { AgentCard, DeliveryCard } from '../components/Panels.tsx';
import { ShellView } from '../components/ShellView.tsx';
import { ErrorNote, Spinner, StatusDot, cx } from '../components/ui.tsx';

const WorkspaceEditor = lazy(() => import('../components/Editor.tsx').then((m) => ({ default: m.WorkspaceEditor })));
const BrowserView = lazy(() => import('../components/BrowserView.tsx').then((m) => ({ default: m.BrowserView })));
const DiffView = lazy(() => import('../components/DiffView.tsx').then((m) => ({ default: m.DiffView })));

type Tab = 'shell' | 'browser' | 'editor' | 'changes' | 'details' | 'children';
const TABS: { id: Tab; label: string; icon: typeof Code2 }[] = [
  { id: 'shell', label: 'Shell', icon: SquareTerminal },
  { id: 'browser', label: 'Browser', icon: Globe },
  { id: 'editor', label: 'Editor', icon: Code2 },
  { id: 'changes', label: 'Changes', icon: FileDiff },
  { id: 'details', label: 'Details', icon: Info },
  { id: 'children', label: 'Sessions', icon: Users },
];

/** Where a tool call is best seen in the workspace. */
function tabFor(tool: string): Tab | null {
  if (tool === 'shell') return 'shell';
  if (tool === 'browser') return 'browser';
  if (['read_file', 'write_file', 'edit_file'].includes(tool)) return 'editor';
  if (tool.endsWith('session') || tool.endsWith('sessions')) return 'children';
  return null;
}
const filePath = (input: Record<string, any>) => {
  const p = String(input.path ?? '');
  return !p ? null : p.startsWith('/') ? p : `/workspace/repo/${p}`;
};

export function SessionPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('shell');
  const [visited, setVisited] = useState<Set<Tab>>(new Set(['shell']));
  const [follow, setFollow] = useState(true);
  const [editorPath, setEditorPath] = useState<string | null>(null);
  const [shellFocus, setShellFocus] = useState<string | null>(null);
  const [diffVersion, setDiffVersion] = useState(0);
  const [split, setSplit] = useState(() => { try { return Number(localStorage.getItem('gryfyn.split')) || 44; } catch { return 44; } });
  const followRef = useRef(follow);
  followRef.current = follow;

  const show = useCallback((t: Tab) => { setTab(t); setVisited((v) => (v.has(t) ? v : new Set(v).add(t))); }, []);
  useEffect(() => { setTab('shell'); setVisited(new Set(['shell'])); setEditorPath(null); setShellFocus(null); }, [id]);

  const session = useQuery({ queryKey: ['session', id], queryFn: () => api<Session>('GET', `/api/v1/sessions/${id}`) });
  const agent = useQuery({ queryKey: ['agent', id], queryFn: () => api<AgentState>('GET', `/api/v1/sessions/${id}/agent`), enabled: session.isSuccess });
  const delivery = useQuery({ queryKey: ['delivery', id], queryFn: () => api<{ delivery: Delivery | null }>('GET', `/api/v1/sessions/${id}/delivery`).then((r) => r.delivery), enabled: session.isSuccess });
  const children = useQuery({ queryKey: ['children', id], queryFn: () => api<{ items: Session[] }>('GET', `/api/v1/sessions?parent=${id}&limit=100`), enabled: session.isSuccess });

  const onEvent = useCallback((e: SessionEvent) => {
    if (e.type === 'status') { qc.invalidateQueries({ queryKey: ['session', id] }); qc.invalidateQueries({ queryKey: ['sessions'] }); }
    if (e.type.startsWith('agent.') && e.type !== 'agent.message' && e.type !== 'agent.tool.started') qc.invalidateQueries({ queryKey: ['agent', id] });
    if (e.type.startsWith('delivery.')) qc.invalidateQueries({ queryKey: ['delivery', id] });
    if (e.type.startsWith('session.child')) qc.invalidateQueries({ queryKey: ['children', id] });
    const changes = (e.type === 'agent.tool.finished' && ['write_file', 'edit_file', 'shell'].includes(e.payload.tool)) || e.type === 'file.written';
    if (changes) { qc.invalidateQueries({ queryKey: ['tree', id] }); setDiffVersion((v) => v + 1); }
    if (e.type === 'agent.tool.started' && followRef.current) {
      const t = tabFor(e.payload.tool);
      if (t) show(t);
      if (t === 'editor') setEditorPath(filePath(e.payload.input ?? {}));
      if (t === 'shell') setShellFocus(null);
    }
  }, [id, qc, show]);
  const { events, state } = useSessionEvents(id, onEvent);

  const select = (s: Step) => {
    setFollow(false);
    const t = tabFor(s.tool);
    if (!t) return;
    show(t);
    if (t === 'editor') setEditorPath(filePath(s.input));
    if (t === 'shell') setShellFocus(`t${events.find((e) => e.id === s.id)?.payload.toolUseId ?? ''}`);
  };

  const dragging = useRef(false);
  const onDrag = (e: RPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    const pct = Math.min(70, Math.max(28, ((e.clientX - box.left) / box.width) * 100));
    setSplit(pct);
  };

  if (session.isPending) return <div className="p-6"><Spinner label="Loading session" /></div>;
  if (session.error) return <div className="space-y-3 p-6"><ErrorNote error={session.error} /><Link to="/" className="text-sm text-violet-300">Start a new session</Link></div>;
  const s = session.data;
  const live = isLive(s);
  const working = !!agent.data?.activeRun && agent.data.activeRun.status !== 'waiting_approval';
  const hasChildren = (children.data?.items.length ?? 0) > 0;
  const tabs = TABS.filter((t) => t.id !== 'children' || hasChildren);

  return (
    <div className="flex h-full flex-col">
      <Header session={s} agent={agent.data} delivery={delivery.data} stream={state} />
      <div className="relative flex min-h-0 flex-1"
        onPointerMove={onDrag}
        onPointerUp={() => { if (dragging.current) { dragging.current = false; try { localStorage.setItem('gryfyn.split', String(Math.round(split))); } catch { /* ignore */ } } }}>
        <section className="flex min-w-0 flex-col" style={{ width: `${split}%` }}>
          <PlanProgress agent={agent.data} />
          <div className="min-h-0 flex-1"><Conversation sessionId={s.id} prompt={s.prompt} events={events} agent={agent.data} working={working} onSelect={select} /></div>
          <Composer session={s} agent={agent.data} />
        </section>
        <div role="separator" aria-orientation="vertical" aria-label="Resize" tabIndex={0}
          onPointerDown={(e) => { dragging.current = true; (e.target as HTMLElement).setPointerCapture(e.pointerId); }}
          onKeyDown={(e) => { if (e.key === 'ArrowLeft') setSplit((v) => Math.max(28, v - 2)); if (e.key === 'ArrowRight') setSplit((v) => Math.min(70, v + 2)); }}
          className="w-1 shrink-0 cursor-col-resize bg-white/5 transition-colors hover:bg-violet-500/50 focus:bg-violet-500/50 focus:outline-none" />
        <section className="flex min-w-0 flex-1 flex-col bg-slate-950/60" aria-label="Workspace">
          <div className="flex items-center gap-1 border-b border-white/5 px-2" role="tablist">
            {tabs.map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => show(t.id)} data-testid={`tab-${t.id}`}
                className={cx('flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-sm', tab === t.id ? 'border-violet-500 text-white' : 'border-transparent text-slate-400 hover:text-white')}>
                <t.icon className="size-4" aria-hidden />{t.label}
              </button>
            ))}
            <button onClick={() => setFollow((f) => !f)} data-testid="follow" aria-pressed={follow}
              title={follow ? 'Showing what GRYFYN is doing; click to stop following' : 'Follow GRYFYN: show what it is doing'}
              className={cx('ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-xs', follow ? 'bg-violet-500/15 text-violet-200' : 'text-slate-500 hover:text-white')}>
              {follow ? <Eye className="size-3.5" aria-hidden /> : <EyeOff className="size-3.5" aria-hidden />}Follow
            </button>
          </div>
          <div className="relative min-h-0 flex-1">
            <Suspense fallback={<div className="p-4"><Spinner label="Loading" /></div>}>
              {tab === 'shell' && <ShellView sessionId={s.id} events={events} live={live} focusKey={shellFocus} follow={follow} />}
              {tab === 'browser' && <BrowserView sessionId={s.id} events={events} enabled={live} />}
              {visited.has('editor') && <div className={cx('h-full', tab !== 'editor' && 'hidden')}><WorkspaceEditor sessionId={s.id} enabled={live} openPath={editorPath} /></div>}
              {tab === 'changes' && <DiffView sessionId={s.id} live={live} version={diffVersion} />}
              {tab === 'details' && (
                <div className="space-y-3 overflow-y-auto p-4 scroll-thin">
                  <AgentCard session={s} agent={agent.data} />
                  <DeliveryCard session={s} delivery={delivery.data} />
                  <details className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-sm" open>
                    <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-slate-400">Session</summary>
                    <dl className="mt-2 space-y-1 text-xs">
                      {[['Id', s.id], ['Repository', s.repoUrl ?? '—'], ['Branch', s.repoRef ?? 'default'], ['Status', `${s.status}${s.statusReason ? ` (${s.statusReason})` : ''}`],
                        ['Workspace', s.sandboxId ?? '—'], ['Deadline', new Date(s.deadlineAt).toLocaleString()]].map(([k, v]) => (
                        <div key={k} className="flex justify-between gap-3"><dt className="text-slate-500">{k}</dt><dd className="truncate text-right font-mono text-slate-300">{v}</dd></div>
                      ))}
                    </dl>
                  </details>
                </div>
              )}
              {tab === 'children' && <ChildrenView sessionId={s.id} />}
            </Suspense>
          </div>
        </section>
      </div>
    </div>
  );
}

function Header({ session: s, agent, delivery, stream }: { session: Session; agent: AgentState | undefined; delivery: Delivery | null | undefined; stream: string }) {
  const qc = useQueryClient();
  const [menu, setMenu] = useState(false);
  const act = useMutation({
    mutationFn: (path: string) => api('POST', `/api/v1/sessions/${s.id}${path}`),
    onSettled: () => { for (const k of ['session', 'agent', 'delivery', 'sessions']) qc.invalidateQueries({ queryKey: [k] }); setMenu(false); },
  });
  const pr = delivery?.pullRequest?.url;
  const running = agent?.activeRun;
  return (
    <header className="flex items-center gap-3 border-b border-white/5 px-4 py-2">
      <StatusDot status={s.status} />
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-sm font-semibold text-white" data-testid="session-title">{s.title}</h1>
        <p className="truncate text-[11px] text-slate-500">
          {repoName(s.repoUrl)}{s.repoRef ? `@${s.repoRef}` : ''} · <span data-testid="session-status">{s.status}</span>
          {s.parentId && <> · child of <Link to={`/sessions/${s.parentId}`} className="text-violet-300 hover:underline">{s.parentId}</Link></>}
          {' · '}<span className={stream === 'live' ? 'text-emerald-500' : 'text-amber-400'} data-testid="stream-state">{stream}</span>
        </p>
      </div>
      {delivery && (
        <span className="hidden text-xs text-slate-400 md:inline" data-testid="delivery-status">{delivery.status.replace('_', ' ')}</span>
      )}
      {pr && (
        <a href={pr} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1.5 rounded-md bg-violet-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-violet-500">
          <GitPullRequest className="size-3.5" aria-hidden />View PR
        </a>
      )}
      <div className="relative">
        <button onClick={() => setMenu((m) => !m)} className="flex items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-xs text-slate-300 hover:bg-white/5" aria-haspopup="menu" aria-expanded={menu} data-testid="session-menu">
          Session<ChevronDown className="size-3.5" aria-hidden />
        </button>
        {menu && (
          <div role="menu" className="absolute right-0 z-20 mt-1 w-52 overflow-hidden rounded-lg border border-white/10 bg-slate-900 py-1 text-sm shadow-xl">
            {isLive(s) && <MenuItem icon={Moon} onClick={() => act.mutate('/pause')} testid="pause">Sleep (pause workspace)</MenuItem>}
            {s.status === 'paused' && <MenuItem icon={Sun} onClick={() => act.mutate('/resume')} testid="resume">Wake up (resume)</MenuItem>}
            {!running && isLive(s) && agent?.available && <MenuItem icon={Play} onClick={() => act.mutate('/agent/start')} testid="agent-start">Start agent</MenuItem>}
            {running && <MenuItem icon={OctagonX} onClick={() => act.mutate('/agent/stop')} testid="agent-stop">Stop agent</MenuItem>}
            {isLive(s) && <MenuItem icon={GitPullRequest} onClick={() => act.mutate('/deliver')} testid="deliver">Deliver now</MenuItem>}
            {!['stopped', 'failed', 'stopping'].includes(s.status) && (
              <MenuItem icon={Square} danger onClick={() => { if (confirm('End this session? Its workspace is deleted.')) act.mutate('/stop'); }} testid="stop">End session</MenuItem>
            )}
          </div>
        )}
      </div>
      {act.error && <span role="alert" className="text-xs text-rose-300">{(act.error as Error).message}</span>}
    </header>
  );
}

function MenuItem({ icon: Icon, children, onClick, danger, testid }: { icon: typeof Moon; children: string; onClick: () => void; danger?: boolean; testid: string }) {
  return (
    <button role="menuitem" onClick={onClick} data-testid={testid} className={cx('flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/5', danger ? 'text-rose-300' : 'text-slate-200')}>
      <Icon className="size-4" aria-hidden />{children}
    </button>
  );
}

const STEP_ICON = {
  done: <CheckCircle2 className="size-3.5 text-emerald-400" aria-label="done" />,
  in_progress: <CircleDashed className="size-3.5 animate-spin text-violet-400 [animation-duration:3s]" aria-label="in progress" />,
  blocked: <XCircle className="size-3.5 text-rose-400" aria-label="blocked" />,
  pending: <Circle className="size-3.5 text-slate-600" aria-label="pending" />,
};

function PlanProgress({ agent }: { agent: AgentState | undefined }) {
  const [open, setOpen] = useState(false);
  const steps = agent?.plan?.steps ?? [];
  if (!steps.length) return null;
  const done = steps.filter((x) => x.status === 'done').length;
  const current = steps.find((x) => x.status === 'in_progress') ?? steps.find((x) => x.status === 'pending');
  return (
    <div className="border-b border-white/5 bg-slate-950/80 px-4 py-2" data-testid="plan-card">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 text-left text-xs" aria-expanded={open}>
        <span className="font-medium text-slate-300">Plan</span>
        <span className="h-1 flex-1 overflow-hidden rounded-full bg-white/10"><span className="block h-full rounded-full bg-violet-500 transition-all" style={{ width: `${(done / steps.length) * 100}%` }} /></span>
        <span className="tabular-nums text-slate-400">{done}/{steps.length}</span>
        <ChevronDown className={cx('size-3.5 text-slate-500 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {!open && current && <p className="mt-1 truncate text-xs text-slate-500">{current.status === 'in_progress' ? 'Now: ' : 'Next: '}{current.title}</p>}
      <ol className={cx('mt-2 space-y-1', !open && 'sr-only')}>
        {steps.map((x, i) => (
          <li key={i} className="flex gap-2 text-xs" data-testid="plan-step" data-status={x.status}>
            <span className="mt-0.5 shrink-0">{STEP_ICON[x.status]}</span>
            <span className={x.status === 'done' ? 'text-slate-500' : 'text-slate-200'}>{x.title}{x.note && <span className="block text-slate-500">{x.note}</span>}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Composer({ session, agent }: { session: Session; agent: AgentState | undefined }) {
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const send = useMutation({
    mutationFn: () => api('POST', `/api/v1/sessions/${session.id}/messages`, { body, author: 'web' }),
    onSuccess: () => { setBody(''); qc.invalidateQueries({ queryKey: ['agent', session.id] }); },
  });
  const takeover = useMutation({ mutationFn: () => api('POST', `/api/v1/sessions/${session.id}/takeover`), onSettled: () => qc.invalidateQueries({ queryKey: ['agent', session.id] }) });
  const wake = useMutation({ mutationFn: () => api('POST', `/api/v1/sessions/${session.id}/resume`), onSettled: () => qc.invalidateQueries({ queryKey: ['session', session.id] }) });
  const ended = session.status === 'stopped' || session.status === 'failed';
  const submit = (e?: FormEvent) => { e?.preventDefault(); if (body.trim() && !send.isPending) send.mutate(); };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } };
  const question = agent?.pendingQuestion;
  return (
    <form onSubmit={submit} className="border-t border-white/5 p-3">
      {question && (
        <p className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-1.5 text-xs text-amber-100" data-testid="pending-question">
          <span className="font-medium text-amber-300">GRYFYN asks: </span>{question}
        </p>
      )}
      {session.status === 'paused' && (
        <p className="mb-2 flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-1.5 text-xs text-slate-400">
          <Moon className="size-3.5" aria-hidden />This session is asleep. Messages wake it up.
          <button type="button" onClick={() => wake.mutate()} className="ml-auto text-violet-300 hover:underline">Wake now</button>
        </p>
      )}
      <div className={cx('rounded-xl border bg-slate-900/80 focus-within:border-violet-500/50', question ? 'border-amber-500/30' : 'border-white/10')}>
        <textarea rows={2} value={body} disabled={ended} onChange={(e) => setBody(e.target.value)} onKeyDown={onKey}
          placeholder={ended ? 'This session has ended.' : question ? 'Answer GRYFYN…' : 'Message GRYFYN (Enter to send, Shift+Enter for a new line)'}
          className="w-full resize-none bg-transparent px-3 pt-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:cursor-not-allowed" data-testid="message-input" />
        <div className="flex items-center gap-2 px-2 pb-2">
          {agent?.activeRun && (
            <button type="button" onClick={() => takeover.mutate()} className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-white/5 hover:text-white" data-testid="takeover"
              title="GRYFYN stops at its next step and hands you the workspace">
              <Hand className="size-3.5" aria-hidden />Take over
            </button>
          )}
          <button type="submit" disabled={ended || !body.trim() || send.isPending} aria-label="Send" data-testid="send-message"
            className="ml-auto grid size-8 place-items-center rounded-full bg-violet-600 text-white hover:bg-violet-500 disabled:bg-slate-700 disabled:text-slate-500">
            <ArrowUp className="size-4" />
          </button>
        </div>
      </div>
      <ErrorNote error={send.error ?? takeover.error} />
    </form>
  );
}
