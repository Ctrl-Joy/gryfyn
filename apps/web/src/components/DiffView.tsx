// The change so far: files changed since the session's base commit and their diff, refreshed as the agent works.
import { useQuery } from '@tanstack/react-query';
import { FileDiff, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '../lib/api.ts';
import { ErrorNote, Spinner, cx } from './ui.tsx';

interface Diff { base: string | null; files: { status: string; path: string }[]; patch: string; truncated: boolean }

/** Splits a unified diff into per-file sections keyed by the b/ path. */
export function splitPatch(patch: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string[] | null = null;
  for (const line of patch.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = []; out.set(m[2], cur); continue; }
    cur?.push(line);
  }
  return out;
}

const STATUS: Record<string, string> = { A: 'text-emerald-400', M: 'text-amber-300', D: 'text-rose-400', R: 'text-sky-300' };

export function DiffView({ sessionId, live, version }: { sessionId: string; live: boolean; version: number }) {
  const q = useQuery({ queryKey: ['diff', sessionId, version], queryFn: () => api<Diff>('GET', `/api/v1/sessions/${sessionId}/diff`), enabled: live, placeholderData: (prev) => prev });
  const sections = useMemo(() => splitPatch(q.data?.patch ?? ''), [q.data]);
  const [sel, setSel] = useState<string | null>(null);
  if (!live) return <p className="p-4 text-sm text-slate-400">Changes are available while the workspace is running; the delivered branch has them too.</p>;
  if (q.isPending) return <div className="p-4"><Spinner label="Reading changes" /></div>;
  if (q.error) return <div className="p-4"><ErrorNote error={q.error} /></div>;
  const d = q.data!;
  const shown = sel && sections.has(sel) ? [sel] : [...sections.keys()];
  return (
    <div className="grid h-full grid-cols-[minmax(12rem,16rem)_1fr]" data-testid="diff-view">
      <aside className="overflow-y-auto border-r border-white/5 p-2 scroll-thin">
        <div className="mb-1 flex items-center justify-between px-1 text-xs text-slate-500">
          <span>{d.files.length} file{d.files.length === 1 ? '' : 's'} changed{d.base ? ` since ${d.base.slice(0, 7)}` : ''}</span>
          <button onClick={() => q.refetch()} className="hover:text-white" title="Refresh"><RefreshCw className={cx('size-3.5', q.isFetching && 'animate-spin')} aria-hidden /><span className="sr-only">Refresh</span></button>
        </div>
        <button onClick={() => setSel(null)} className={cx('w-full rounded px-1.5 py-0.5 text-left text-xs', !sel ? 'bg-white/10 text-white' : 'text-slate-400 hover:bg-white/5')}>All files</button>
        {d.files.map((f) => (
          <button key={f.path} onClick={() => setSel(f.path)} className={cx('flex w-full items-center gap-1.5 truncate rounded px-1.5 py-0.5 text-left text-xs', sel === f.path ? 'bg-white/10 text-white' : 'text-slate-300 hover:bg-white/5')} data-testid="diff-file">
            <span className={cx('w-3 shrink-0 font-mono', STATUS[f.status] ?? 'text-slate-400')}>{f.status}</span><span className="truncate">{f.path}</span>
          </button>
        ))}
      </aside>
      <div className="overflow-auto p-3 font-mono text-xs scroll-thin">
        {d.files.length === 0 && <div className="grid h-full place-items-center font-sans text-sm text-slate-500"><div className="text-center"><FileDiff className="mx-auto mb-2 size-8 text-slate-700" aria-hidden />No changes yet.</div></div>}
        {shown.map((path) => (
          <section key={path} className="mb-4 overflow-hidden rounded-md border border-white/5">
            <h3 className="sticky top-0 bg-slate-900 px-2 py-1 text-slate-300">{path}</h3>
            <pre className="leading-5">
              {(sections.get(path) ?? []).filter((l) => !/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index)/.test(l)).map((l, i) => (
                <div key={i} className={cx('px-2', l.startsWith('+') ? 'bg-emerald-500/10 text-emerald-200' : l.startsWith('-') ? 'bg-rose-500/10 text-rose-200' : l.startsWith('@@') ? 'text-sky-400/80' : 'text-slate-400')}>{l || ' '}</div>
              ))}
            </pre>
          </section>
        ))}
        {d.truncated && <p className="font-sans text-amber-300">The diff is too large to show in full.</p>}
      </div>
    </div>
  );
}
