// A live shell in the session's workspace: xterm.js over GRYFYN's terminal WebSocket (a one-time ticket, since
// browsers cannot send headers on WebSockets), which bridges to NAV's exec stream. Frames: the first message starts
// a TTY shell; binary [1|2, ...bytes] is output; binary input is stdin; JSON resize/exit are control messages.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import { RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { Button } from './ui.tsx';

type State = 'connecting' | 'open' | 'closed';

export function TerminalView({ sessionId, enabled }: { sessionId: string; enabled: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<State>('connecting');
  const [why, setWhy] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled || !host.current) return;
    const term = new XTerm({
      cursorBlink: true, fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, monospace', fontSize: 13, scrollback: 5000,
      theme: { background: '#020617', foreground: '#e2e8f0', cursor: '#a78bfa', selectionBackground: '#7c3aed55' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    let ws: WebSocket | null = null;
    let disposed = false;
    const enc = new TextEncoder();
    setState('connecting');

    (async () => {
      try {
        const { ticket } = await api<{ ticket: string }>('POST', `/api/v1/sessions/${sessionId}/terminal-ticket`);
        if (disposed) return;
        const proto = location.protocol === 'https:' ? 'wss' : 'ws';
        ws = new WebSocket(`${proto}://${location.host}/api/v1/sessions/${sessionId}/terminal?ticket=${encodeURIComponent(ticket)}`);
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          setState('open');
          ws!.send(JSON.stringify({ type: 'start', tty: true, cols: term.cols, rows: term.rows, cwd: '/workspace' }));
          term.focus();
        };
        ws.onmessage = (m) => {
          if (typeof m.data === 'string') {
            try { const j = JSON.parse(m.data); if (j.type === 'exit') term.write(`\r\n\x1b[90m[shell exited with ${j.code}]\x1b[0m\r\n`); } catch { /* ignore */ }
            return;
          }
          const bytes = new Uint8Array(m.data as ArrayBuffer);
          if (bytes[0] === 1 || bytes[0] === 2) term.write(bytes.subarray(1));
        };
        ws.onclose = (e) => { if (!disposed) { setState('closed'); setWhy(e.reason || `connection closed (${e.code})`); } };
      } catch (err) {
        if (!disposed) { setState('closed'); setWhy((err as Error).message); }
      }
    })();

    const input = term.onData((d) => { if (ws?.readyState === WebSocket.OPEN) ws.send(enc.encode(d)); });
    const resize = term.onResize(({ cols, rows }) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows })); });
    const ro = new ResizeObserver(() => { try { fit.fit(); } catch { /* hidden */ } });
    ro.observe(host.current);
    return () => { disposed = true; ro.disconnect(); input.dispose(); resize.dispose(); ws?.close(); term.dispose(); };
  }, [sessionId, enabled, attempt]);

  if (!enabled) return <p className="p-4 text-sm text-slate-400">The terminal is available while the workspace is running.</p>;
  return (
    <div className="flex h-full flex-col bg-[#020617]" data-testid="terminal" data-state={state}>
      <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-1.5 text-xs text-slate-400">
        <span className={state === 'open' ? 'text-emerald-400' : state === 'closed' ? 'text-rose-400' : 'text-sky-400'}>●</span>
        {state === 'open' ? 'Connected to /workspace' : state === 'connecting' ? 'Connecting…' : `Disconnected: ${why}`}
        {state === 'closed' && <Button variant="ghost" className="ml-auto px-2 py-0.5 text-xs" onClick={() => setAttempt((n) => n + 1)}><RotateCcw className="size-3.5" aria-hidden />Reconnect</Button>}
      </div>
      <div ref={host} className="min-h-0 flex-1 p-2" />
    </div>
  );
}
