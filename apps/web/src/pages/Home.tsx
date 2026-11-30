// Home: one prompt box. Describe the task, pick the repository, press Enter.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, GitBranch, FolderGit2 } from 'lucide-react';
import { useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Session } from '../lib/api.ts';
import { ago, repoName } from '../lib/format.ts';
import { ErrorNote, StatusDot, cx } from '../components/ui.tsx';

const IDEAS = [
  'Fix the failing tests and explain the root cause',
  'Add input validation to the signup endpoint, with tests',
  'Upgrade the outdated dependencies and make sure the build passes',
  'Find and fix the bug reported in the latest issue',
];

export function HomePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState('');
  const [repoUrl, setRepoUrl] = useState(() => { try { return localStorage.getItem('gryfyn.lastRepo') ?? ''; } catch { return ''; } });
  const [repoRef, setRepoRef] = useState('');
  const recent = useQuery({ queryKey: ['sessions', 'sidebar'], queryFn: () => api<{ items: Session[] }>('GET', '/api/v1/sessions?top=1&limit=100') });
  const repos = useMemo(() => [...new Set((recent.data?.items ?? []).map((s) => s.repoUrl).filter(Boolean) as string[])].slice(0, 12), [recent.data]);
  const create = useMutation({
    mutationFn: () => api<Session>('POST', '/api/v1/sessions', { prompt, repoUrl: repoUrl.trim() || undefined, repoRef: repoRef.trim() || undefined }),
    onSuccess: (s) => {
      try { if (repoUrl.trim()) localStorage.setItem('gryfyn.lastRepo', repoUrl.trim()); } catch { /* ignore */ }
      qc.invalidateQueries({ queryKey: ['sessions'] });
      navigate(`/sessions/${s.id}`);
    },
  });
  const submit = (e?: FormEvent) => { e?.preventDefault(); if (prompt.trim() && !create.isPending) create.mutate(); };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } };

  return (
    <div className="relative min-h-full overflow-hidden">
      <div className="pointer-events-none absolute inset-x-0 -top-40 h-96 bg-[radial-gradient(ellipse_at_center,rgba(139,92,246,0.18),transparent_65%)]" aria-hidden />
      <div className="relative mx-auto flex max-w-3xl flex-col px-6 pb-16 pt-[14vh]">
        <h1 className="text-center text-3xl font-semibold tracking-tight text-white">What should GRYFYN work on?</h1>
        <p className="mt-2 text-center text-sm text-slate-400">It plans, codes and tests in its own workspace, then opens a reviewed pull request.</p>

        <form onSubmit={submit} className="mt-8 rounded-2xl border border-white/10 bg-slate-900/80 shadow-2xl shadow-violet-950/30 focus-within:border-violet-500/50" data-testid="new-session-form">
          <textarea
            autoFocus rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={onKey}
            placeholder="Describe a task: a bug to fix, a feature to build, tests to write…"
            className="w-full resize-none bg-transparent px-4 pt-4 text-[15px] text-slate-100 placeholder:text-slate-500 focus:outline-none" data-testid="prompt-input"
          />
          <div className="flex flex-wrap items-center gap-2 border-t border-white/5 px-3 py-2">
            <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1.5 text-sm">
              <FolderGit2 className="size-4 shrink-0 text-slate-500" aria-hidden />
              <input list="gryfyn-repos" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="Repository URL (optional)"
                className="min-w-0 flex-1 bg-transparent text-slate-200 placeholder:text-slate-500 focus:outline-none" data-testid="repo-input" />
              <datalist id="gryfyn-repos">{repos.map((r) => <option key={r} value={r} />)}</datalist>
            </label>
            <label className="flex w-36 items-center gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1.5 text-sm">
              <GitBranch className="size-4 shrink-0 text-slate-500" aria-hidden />
              <input value={repoRef} onChange={(e) => setRepoRef(e.target.value)} placeholder="branch" className="min-w-0 flex-1 bg-transparent text-slate-200 placeholder:text-slate-500 focus:outline-none" />
            </label>
            <button type="submit" disabled={!prompt.trim() || create.isPending} aria-label="Start session"
              className="grid size-9 place-items-center rounded-full bg-violet-600 text-white transition hover:bg-violet-500 disabled:bg-slate-700 disabled:text-slate-500" data-testid="create-session">
              <ArrowUp className={cx('size-4', create.isPending && 'animate-bounce')} />
            </button>
          </div>
        </form>
        <div className="mt-3"><ErrorNote error={create.error} /></div>

        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {IDEAS.map((i) => (
            <button key={i} onClick={() => setPrompt(i)} className="rounded-full border border-white/10 px-3 py-1 text-xs text-slate-400 hover:border-violet-500/40 hover:text-slate-200">{i}</button>
          ))}
        </div>

        {(recent.data?.items.length ?? 0) > 0 && (
          <section className="mt-14">
            <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-500">Recent sessions</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {recent.data!.items.slice(0, 6).map((s) => (
                <Link key={s.id} to={`/sessions/${s.id}`} className="rounded-xl border border-white/5 bg-white/[0.02] p-3 hover:border-white/10 hover:bg-white/[0.04]">
                  <div className="flex items-center gap-2"><StatusDot status={s.status} /><span className="truncate text-sm font-medium text-slate-200">{s.title}</span></div>
                  <p className="mt-1 truncate text-xs text-slate-500">{repoName(s.repoUrl)} · {s.status} · {ago(s.updatedAt)}</p>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
