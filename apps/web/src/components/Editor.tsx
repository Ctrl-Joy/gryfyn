// Workspace editor: a lazily loaded file tree and CodeMirror. Saving writes through GRYFYN's API, which copies the
// bytes into place inside the sandbox (owner and mode kept). If the agent is working, it notices the change: its
// edit tool refuses to overwrite a file that changed since it last read it.
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { useQuery } from '@tanstack/react-query';
import { EditorView, basicSetup } from 'codemirror';
import { ChevronRight, File, Folder, RefreshCw, Save } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fetchFile, type FileEntry } from '../lib/api.ts';
import { Button, ErrorNote, cx } from './ui.tsx';

const MAX_EDIT_BYTES = 1024 * 1024;

function language(path: string): Extension {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) return javascript({ jsx: true });
  if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) return javascript({ jsx: ext.endsWith('x'), typescript: true });
  if (ext === 'json') return json();
  if (['md', 'markdown'].includes(ext)) return markdown();
  if (['py'].includes(ext)) return python();
  if (['css', 'scss'].includes(ext)) return css();
  if (['html', 'htm', 'vue', 'svelte'].includes(ext)) return html();
  return [];
}

function TreeNode({ sessionId, entry, depth, open, onOpen }: { sessionId: string; entry: FileEntry; depth: number; open: string | null; onOpen: (p: string) => void }) {
  const [expanded, setExpanded] = useState(depth === 0 && entry.name === 'repo');
  const isDir = entry.type === 'dir';
  return (
    <li>
      <button
        onClick={() => (isDir ? setExpanded((v) => !v) : onOpen(entry.path))}
        className={cx('flex w-full items-center gap-1 truncate rounded px-1 py-0.5 text-left text-xs hover:bg-slate-800', open === entry.path ? 'bg-violet-500/20 text-white' : 'text-slate-300')}
        style={{ paddingLeft: 4 + depth * 12 }} data-testid="tree-entry" data-path={entry.path}
      >
        {isDir ? <ChevronRight className={cx('size-3 shrink-0 text-slate-500 transition-transform', expanded && 'rotate-90')} aria-hidden /> : <span className="w-3 shrink-0" />}
        {isDir ? <Folder className="size-3.5 shrink-0 text-sky-400" aria-hidden /> : <File className="size-3.5 shrink-0 text-slate-500" aria-hidden />}
        <span className="truncate">{entry.name}</span>
      </button>
      {isDir && expanded && <Dir sessionId={sessionId} path={entry.path} depth={depth + 1} open={open} onOpen={onOpen} />}
    </li>
  );
}

function Dir({ sessionId, path, depth, open, onOpen }: { sessionId: string; path: string; depth: number; open: string | null; onOpen: (p: string) => void }) {
  const q = useQuery({ queryKey: ['tree', sessionId, path], queryFn: () => api<{ items: FileEntry[] }>('GET', `/api/v1/sessions/${sessionId}/tree?${new URLSearchParams({ path })}`) });
  if (q.isPending) return <p className="px-2 py-0.5 text-xs text-slate-500" style={{ paddingLeft: 4 + depth * 12 }}>…</p>;
  if (q.error) return <p className="px-2 text-xs text-rose-300">{(q.error as Error).message}</p>;
  const items = q.data.items.filter((e) => !(e.type === 'dir' && ['.git', 'node_modules'].includes(e.name)));
  return (
    <ul>
      {items.map((e) => <TreeNode key={e.path} sessionId={sessionId} entry={e} depth={depth} open={open} onOpen={onOpen} />)}
    </ul>
  );
}

export function EditorView_({ sessionId, enabled, openPath }: { sessionId: string; enabled: boolean; openPath?: string | null }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const lang = useRef(new Compartment());
  const [path, setPath] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const [treeKey, setTreeKey] = useState(0);
  const saveRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: '',
        extensions: [
          basicSetup, oneDark, lang.current.of([]),
          keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { saveRef.current(); return true; } }]),
          EditorView.updateListener.of((u) => { if (u.docChanged) setDirty(true); }),
          EditorView.theme({ '&': { height: '100%', fontSize: '13px' }, '.cm-scroller': { fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, monospace' } }),
        ],
      }),
    });
    view.current = v;
    return () => v.destroy();
  }, []);

  const openFile = useCallback(async (p: string) => {
    if (dirty && !confirm('Discard unsaved changes?')) return;
    setBusy(true); setError(null); setNotice('');
    try {
      const blob = await fetchFile(sessionId, p);
      if (blob.size > MAX_EDIT_BYTES) throw new Error(`${p} is too large to edit here (${blob.size} bytes)`);
      const text = await blob.text();
      if (text.includes('\u0000')) throw new Error(`${p} looks binary`);
      const v = view.current!;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, effects: lang.current.reconfigure(language(p)) });
      setPath(p);
      setDirty(false);
    } catch (err) { setError(err); } finally { setBusy(false); }
  }, [dirty, sessionId]);

  const save = useCallback(async () => {
    if (!path || !view.current) return;
    setBusy(true); setError(null);
    try {
      await api('PUT', `/api/v1/sessions/${sessionId}/files?${new URLSearchParams({ path })}`, { content: view.current.state.doc.toString() });
      setDirty(false);
      setNotice(`Saved ${path}`);
    } catch (err) { setError(err); } finally { setBusy(false); }
  }, [path, sessionId]);
  saveRef.current = () => { void save(); };

  // Follow mode / a clicked step: open the file the agent is working on (never over unsaved edits).
  const openRef = useRef(openFile);
  openRef.current = openFile;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (openPath && enabled && !dirtyRef.current) void openRef.current(openPath);
  }, [openPath, enabled]);

  if (!enabled) return <p className="p-4 text-sm text-slate-400">Files are available while the workspace is running.</p>;
  return (
    <div className="grid h-full grid-cols-[minmax(12rem,16rem)_1fr]" data-testid="editor">
      <aside className="overflow-auto border-r border-slate-800 p-2 scroll-thin">
        <div className="mb-1 flex items-center justify-between px-1 text-xs text-slate-500">
          /workspace
          <button onClick={() => setTreeKey((k) => k + 1)} title="Refresh" className="hover:text-white"><RefreshCw className="size-3.5" aria-hidden /><span className="sr-only">Refresh</span></button>
        </div>
        <Dir key={treeKey} sessionId={sessionId} path="/workspace" depth={0} open={path} onOpen={(p) => void openFile(p)} />
      </aside>
      <div className="flex min-w-0 flex-col">
        <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-1.5 text-xs">
          <span className="truncate font-mono text-slate-300" data-testid="editor-path">{path ?? 'Open a file from the tree'}</span>
          {dirty && <span className="text-amber-300" data-testid="editor-dirty">● unsaved</span>}
          {notice && !dirty && <span className="text-emerald-400" data-testid="editor-saved">{notice}</span>}
          <Button variant="primary" className="ml-auto px-2 py-0.5 text-xs" disabled={!path || !dirty} busy={busy} onClick={() => void save()} data-testid="editor-save"><Save className="size-3.5" aria-hidden />Save</Button>
        </div>
        {!!error && <div className="p-2"><ErrorNote error={error} /></div>}
        <div ref={host} className={cx('min-h-0 flex-1', !path && 'opacity-40')} data-testid="code" />
      </div>
    </div>
  );
}
export { EditorView_ as WorkspaceEditor };
