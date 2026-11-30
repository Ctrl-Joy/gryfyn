// What the agent saw in its browser: every browser tool call with its URL, status, console and page errors, and the
// screenshot (fetched with the API token and shown from a blob URL).
import { AlertTriangle, Globe } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { fetchFile, type SessionEvent } from '../lib/api.ts';
import { time } from '../lib/format.ts';
import { cx } from './ui.tsx';

interface Shot { id: string; at: string; url: string; status: number | null; screenshot: string | null; consoleErrors: number; pageErrors: number; isError: boolean; output: string }

export function browserShots(events: SessionEvent[]): Shot[] {
  return events
    .filter((e) => e.type === 'agent.tool.finished' && e.payload.tool === 'browser')
    .map((e) => {
      const m = e.payload.meta ?? {};
      return { id: e.id, at: e.createdAt, url: m.url ?? '', status: m.status ?? null, screenshot: m.screenshot ?? null, consoleErrors: m.consoleErrors ?? 0, pageErrors: m.pageErrors ?? 0, isError: !!e.payload.isError, output: e.payload.output ?? '' };
    })
    .reverse();
}

function Screenshot({ sessionId, path }: { sessionId: string; path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    fetchFile(sessionId, path).then((b) => { if (!live) return; url = URL.createObjectURL(b); setSrc(url); }).catch((e) => live && setErr((e as Error).message));
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [sessionId, path]);
  if (err) return <p className="p-4 text-xs text-slate-500">Screenshot unavailable: {err}</p>;
  if (!src) return <div className="aspect-video animate-pulse bg-slate-900" />;
  return <img src={src} alt={`Screenshot of ${path}`} className="w-full rounded border border-slate-800" data-testid="screenshot" />;
}

export function BrowserView({ sessionId, events, enabled }: { sessionId: string; events: SessionEvent[]; enabled: boolean }) {
  const shots = useMemo(() => browserShots(events), [events]);
  const [selected, setSelected] = useState<string | null>(null);
  const current = shots.find((s) => s.id === selected) ?? shots[0];
  if (!shots.length) {
    return (
      <div className="grid h-full place-items-center p-6 text-center text-sm text-slate-400" data-testid="browser-view">
        <div><Globe className="mx-auto mb-2 size-8 text-slate-600" aria-hidden />The agent has not used its browser in this session yet.<br />
          <span className="text-slate-500">With the GRYFYN workspace image, it runs the app and checks it in headless Chromium.</span></div>
      </div>
    );
  }
  return (
    <div className="grid h-full grid-cols-[minmax(14rem,18rem)_1fr]" data-testid="browser-view">
      <ul className="overflow-auto border-r border-slate-800 scroll-thin">
        {shots.map((s) => (
          <li key={s.id}>
            <button onClick={() => setSelected(s.id)} className={cx('w-full border-b border-slate-800/60 px-3 py-2 text-left text-xs hover:bg-slate-900', current?.id === s.id && 'bg-slate-900')} data-testid="browser-visit">
              <p className="truncate font-mono text-slate-200">{s.url}</p>
              <p className="mt-0.5 flex items-center gap-2 text-slate-500">
                {time(s.at)} · {s.status ?? 'no response'}
                {(s.consoleErrors > 0 || s.pageErrors > 0 || s.isError) && <span className="flex items-center gap-0.5 text-amber-300"><AlertTriangle className="size-3" aria-hidden />{s.consoleErrors + s.pageErrors} errors</span>}
              </p>
            </button>
          </li>
        ))}
      </ul>
      {current && (
        <div className="space-y-3 overflow-auto p-4 scroll-thin">
          <div className="flex items-center gap-2 rounded-md border border-slate-800 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-300">
            <Globe className="size-3.5 text-slate-500" aria-hidden />{current.url}
          </div>
          {current.screenshot && enabled ? <Screenshot sessionId={sessionId} path={current.screenshot} /> : <p className="text-xs text-slate-500">{enabled ? 'No screenshot.' : 'Screenshots can be viewed while the workspace is running.'}</p>}
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-2 font-mono text-xs text-slate-400 scroll-thin">{current.output}</pre>
        </div>
      )}
    </div>
  );
}
