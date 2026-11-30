// The shell: every command run in the workspace (by the agent or a human) with its output, newest at the bottom,
// and an interactive terminal for taking over.
import { SquareTerminal, TerminalSquare } from 'lucide-react';
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionEvent } from '../lib/api.ts';
import { time } from '../lib/format.ts';
import { Button, Spinner, cx } from './ui.tsx';

const TerminalView = lazy(() => import('./Terminal.tsx').then((m) => ({ default: m.TerminalView })));

interface Cmd { key: string; at: string; who: 'agent' | 'human'; command: string; cwd?: string; done: boolean; exit: number | null; timedOut: boolean; output: string }

export function commandsOf(events: SessionEvent[]): Cmd[] {
  const out: Cmd[] = [];
  const byTool = new Map<string, Cmd>();
  let human: Cmd | null = null;
  for (const e of events) {
    const p = e.payload;
    if (e.type === 'agent.tool.started' && p.tool === 'shell') {
      const c: Cmd = { key: `t${p.toolUseId}`, at: e.createdAt, who: 'agent', command: p.input?.command ?? '', cwd: p.input?.cwd, done: false, exit: null, timedOut: false, output: '' };
      byTool.set(p.toolUseId, c); out.push(c);
    } else if (e.type === 'agent.tool.finished' && p.tool === 'shell') {
      const c = byTool.get(p.toolUseId);
      if (c) Object.assign(c, { done: true, exit: p.meta?.exitCode ?? null, timedOut: !!p.meta?.timedOut, output: String(p.output ?? '').replace(/^exit_code: [^\n]*\n?/, '').replace(/^stdout:\n/, '').replace(/\n?stderr:\n/, '\n') });
    } else if (e.type === 'command.started' && p.actor !== 'agent') {
      human = { key: `h${e.id}`, at: e.createdAt, who: 'human', command: p.command, cwd: p.cwd, done: false, exit: null, timedOut: false, output: '' };
      out.push(human);
    } else if (e.type === 'command.finished' && human && !human.done) {
      Object.assign(human, { done: true, exit: p.exitCode, timedOut: p.timedOut, output: [p.stdout, p.stderr].filter(Boolean).join('\n') });
      human = null;
    }
  }
  return out;
}

export function ShellView({ sessionId, events, live, focusKey, follow }: { sessionId: string; events: SessionEvent[]; live: boolean; focusKey: string | null; follow: boolean }) {
  const cmds = useMemo(() => commandsOf(events), [events]);
  const [terminal, setTerminal] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusKey) box.current?.querySelector(`[data-key="${focusKey}"]`)?.scrollIntoView({ block: 'center' });
    else if (follow) end.current?.scrollIntoView({ block: 'end' });
  }, [cmds, focusKey, follow]);

  return (
    <div className="flex h-full flex-col bg-[#05070d]" data-testid="shell-view">
      <div className="flex items-center gap-2 border-b border-white/5 px-3 py-1.5 text-xs text-slate-400">
        <SquareTerminal className="size-3.5" aria-hidden />{cmds.length} command{cmds.length === 1 ? '' : 's'}
        <Button variant={terminal ? 'primary' : 'secondary'} className="ml-auto px-2 py-0.5 text-xs" disabled={!live} onClick={() => setTerminal((v) => !v)} data-testid="open-terminal"
          title={live ? 'A live shell in the workspace' : 'Available while the workspace is running'}>
          <TerminalSquare className="size-3.5" aria-hidden />{terminal ? 'Close terminal' : 'Open terminal'}
        </Button>
      </div>
      {terminal ? (
        <div className="min-h-0 flex-1"><Suspense fallback={<div className="p-4"><Spinner /></div>}><TerminalView sessionId={sessionId} enabled={live} /></Suspense></div>
      ) : (
        <div ref={box} className="min-h-0 flex-1 overflow-y-auto p-3 font-mono text-xs scroll-thin">
          {cmds.length === 0 && <p className="font-sans text-slate-500">No commands yet.</p>}
          {cmds.map((c) => (
            <div key={c.key} data-key={c.key} className={cx('mb-3 rounded-md', focusKey === c.key && 'ring-1 ring-violet-500/60')}>
              <div className="flex items-baseline gap-2">
                <span className={c.who === 'agent' ? 'text-violet-400' : 'text-emerald-400'}>{c.who === 'agent' ? 'gryfyn' : 'you'}</span>
                <span className="text-slate-500">$</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-sky-200">{c.command}</span>
                <span className="shrink-0 text-[10px] text-slate-600">{time(c.at)}</span>
              </div>
              {c.done ? (
                <>
                  {c.output && <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words pl-4 text-slate-300 scroll-thin">{c.output}</pre>}
                  {(c.exit !== 0 || c.timedOut) && <p className="pl-4 text-rose-400">{c.timedOut ? 'timed out' : `exit ${c.exit}`}</p>}
                </>
              ) : <p className="pl-4 text-slate-500"><span className="inline-block size-2 animate-pulse bg-slate-400" /></p>}
            </div>
          ))}
          <div ref={end} />
        </div>
      )}
    </div>
  );
}
