// One session: live timeline (with the message composer), terminal, editor, browser view and child sessions, beside
// the agent, plan, approvals and delivery panels. The event stream drives refreshes of the panels.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Code2, Globe, ListTree, SquareTerminal, Users } from 'lucide-react';
import { Suspense, lazy, useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, isLive, type AgentState, type Delivery, type Session, type SessionEvent } from '../lib/api.ts';
import { repoName } from '../lib/format.ts';
import { useSessionEvents } from '../lib/stream.ts';
import { ChildrenView } from '../components/Children.tsx';
import { AgentCard, ApprovalsCard, Composer, DeliveryCard, PlanCard, SessionControls } from '../components/Panels.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { ErrorNote, Spinner, StatusBadge, cx } from '../components/ui.tsx';

// Heavy views (CodeMirror, xterm) load on first use.
const WorkspaceEditor = lazy(() => import('../components/Editor.tsx').then((m) => ({ default: m.WorkspaceEditor })));
const TerminalView = lazy(() => import('../components/Terminal.tsx').then((m) => ({ default: m.TerminalView })));
const BrowserView = lazy(() => import('../components/BrowserView.tsx').then((m) => ({ default: m.BrowserView })));

const TABS = [
  { id: 'timeline', label: 'Timeline', icon: ListTree },
  { id: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { id: 'editor', label: 'Editor', icon: Code2 },
  { id: 'browser', label: 'Browser', icon: Globe },
  { id: 'children', label: 'Child sessions', icon: Users },
] as const;
type Tab = (typeof TABS)[number]['id'];

export function SessionPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const [tab, setTabState] = useState<Tab>('timeline');
  const [editorOpened, setEditorOpened] = useState(false);
  const setTab = (t: Tab) => { if (t === 'editor') setEditorOpened(true); setTabState(t); };
  const session = useQuery({ queryKey: ['session', id], queryFn: () => api<Session>('GET', `/api/v1/sessions/${id}`) });
  const agent = useQuery({ queryKey: ['agent', id], queryFn: () => api<AgentState>('GET', `/api/v1/sessions/${id}/agent`), enabled: session.isSuccess });
  const delivery = useQuery({ queryKey: ['delivery', id], queryFn: () => api<{ delivery: Delivery | null }>('GET', `/api/v1/sessions/${id}/delivery`).then((r) => r.delivery), enabled: session.isSuccess });

  // Refresh the panels when the stream says something relevant changed.
  const onEvent = useCallback((e: SessionEvent) => {
    if (e.type === 'status') qc.invalidateQueries({ queryKey: ['session', id] });
    if (e.type.startsWith('agent.') && e.type !== 'agent.message' && e.type !== 'agent.tool.started') qc.invalidateQueries({ queryKey: ['agent', id] });
    if (e.type.startsWith('delivery.')) qc.invalidateQueries({ queryKey: ['delivery', id] });
    if (e.type.startsWith('session.child')) qc.invalidateQueries({ queryKey: ['children', id] });
    if (e.type === 'agent.tool.finished' && ['write_file', 'edit_file', 'shell'].includes(e.payload.tool)) qc.invalidateQueries({ queryKey: ['tree', id] });
  }, [id, qc]);
  const { events, state } = useSessionEvents(id, onEvent);

  if (session.isPending) return <div className="p-6"><Spinner label="Loading session" /></div>;
  if (session.error) return <div className="space-y-3 p-6"><ErrorNote error={session.error} /><Link to="/" className="text-sm text-violet-300">Back to sessions</Link></div>;
  const s = session.data;
  const live = isLive(s);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-800 px-4 py-2.5">
        <Link to={s.parentId ? `/sessions/${s.parentId}` : '/'} className="text-slate-400 hover:text-white" aria-label="Back"><ArrowLeft className="size-4" /></Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-semibold text-white" data-testid="session-title">{s.title}</h1>
          <p className="truncate text-xs text-slate-500">{repoName(s.repoUrl)}{s.repoRef ? `@${s.repoRef}` : ''} · {s.id}{s.parentId ? ` · child of ${s.parentId}` : ''}{s.statusReason ? ` · ${s.statusReason}` : ''}</p>
        </div>
        <span className={cx('text-xs', state === 'live' ? 'text-emerald-400' : 'text-amber-300')} data-testid="stream-state" title="Live event stream">● {state}</span>
        <StatusBadge status={s.status} />
        <SessionControls session={s} />
      </div>
      <div className="grid min-h-0 flex-1 lg:grid-cols-[1fr_22rem]">
        <div className="flex min-h-0 min-w-0 flex-col">
          <div className="flex gap-1 border-b border-slate-800 px-3" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} data-testid={`tab-${t.id}`}
                className={cx('flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-sm', tab === t.id ? 'border-violet-500 text-white' : 'border-transparent text-slate-400 hover:text-white')}>
                <t.icon className="size-4" aria-hidden />{t.label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1">
            <Suspense fallback={<div className="p-4"><Spinner label="Loading" /></div>}>
            {tab === 'timeline' && (
              <div className="flex h-full flex-col">
                <div className="min-h-0 flex-1"><Timeline events={events} /></div>
                <Composer session={s} agent={agent.data} />
              </div>
            )}
            {tab === 'terminal' && <TerminalView sessionId={s.id} enabled={live} />}
            {/* The editor keeps its state while you switch tabs. */}
            {editorOpened && <div className={cx('h-full', tab !== 'editor' && 'hidden')}><WorkspaceEditor sessionId={s.id} enabled={live} /></div>}
            {tab === 'browser' && <BrowserView sessionId={s.id} events={events} enabled={live} />}
            {tab === 'children' && <ChildrenView sessionId={s.id} />}
            </Suspense>
          </div>
        </div>
        <aside className="space-y-3 overflow-y-auto border-l border-slate-800 p-3 scroll-thin">
          <ApprovalsCard session={s} agent={agent.data} />
          <AgentCard session={s} agent={agent.data} />
          <PlanCard agent={agent.data} />
          <DeliveryCard session={s} delivery={delivery.data} />
          <details className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-sm">
            <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-slate-400">Task</summary>
            <p className="mt-2 whitespace-pre-wrap text-slate-300">{s.prompt}</p>
          </details>
        </aside>
      </div>
    </div>
  );
}
