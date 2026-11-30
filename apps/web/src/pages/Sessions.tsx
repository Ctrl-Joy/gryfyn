import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Session } from '../lib/api.ts';
import { ago, repoName } from '../lib/format.ts';
import { Button, ErrorNote, Spinner, StatusBadge, cx, inputClass } from '../components/ui.tsx';

const FILTERS: { label: string; status?: string }[] = [
  { label: 'All' },
  { label: 'Active', status: 'pending,provisioning,ready,running,pausing,resuming' },
  { label: 'Paused', status: 'paused' },
  { label: 'Ended', status: 'stopped,failed' },
];

export function SessionsPage() {
  const [filter, setFilter] = useState(0);
  const [creating, setCreating] = useState(false);
  const status = FILTERS[filter].status;
  const q = useQuery({
    queryKey: ['sessions', status],
    queryFn: () => api<{ items: Session[] }>('GET', `/api/v1/sessions?top=1&limit=100${status ? `&status=${status}` : ''}`),
    refetchInterval: 5000,
  });

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold text-white">Sessions</h1>
        <div className="flex gap-1 rounded-lg bg-slate-900 p-1" role="tablist">
          {FILTERS.map((f, i) => (
            <button key={f.label} role="tab" aria-selected={i === filter} onClick={() => setFilter(i)}
              className={cx('rounded-md px-2.5 py-1 text-sm', i === filter ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white')}>
              {f.label}
            </button>
          ))}
        </div>
        <Button variant="primary" className="ml-auto" onClick={() => setCreating((v) => !v)} data-testid="new-session"><Plus className="size-4" aria-hidden />New session</Button>
      </div>
      {creating && <NewSession onClose={() => setCreating(false)} />}
      {q.isPending ? <Spinner label="Loading sessions" /> : q.error ? <ErrorNote error={q.error} /> : (
        <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg border border-slate-800" data-testid="session-list">
          {q.data.items.length === 0 && <li className="p-6 text-center text-sm text-slate-400">No sessions yet. Start one with a task and a repository.</li>}
          {q.data.items.map((s) => (
            <li key={s.id}>
              <Link to={`/sessions/${s.id}`} className="flex items-center gap-4 px-4 py-3 hover:bg-slate-900">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-slate-100">{s.title}</p>
                  <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-slate-500">
                    <GitBranch className="size-3" aria-hidden />{repoName(s.repoUrl)}{s.repoRef ? `@${s.repoRef}` : ''} · {s.id}
                  </p>
                </div>
                <span className="hidden text-xs text-slate-500 sm:block">{ago(s.updatedAt)}</span>
                <StatusBadge status={s.status} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function NewSession({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [repoRef, setRepoRef] = useState('');
  const create = useMutation({
    mutationFn: () => api<Session>('POST', '/api/v1/sessions', { prompt, repoUrl: repoUrl.trim() || undefined, repoRef: repoRef.trim() || undefined }),
    onSuccess: (s) => { qc.invalidateQueries({ queryKey: ['sessions'] }); navigate(`/sessions/${s.id}`); },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); create.mutate(); };
  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-slate-800 bg-slate-900/60 p-4" data-testid="new-session-form">
      <label className="block space-y-1.5">
        <span className="text-sm text-slate-300">Task</span>
        <textarea required rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={inputClass}
          placeholder="Describe the change: what is wrong or wanted, and how to verify it." data-testid="prompt-input" />
      </label>
      <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
        <label className="block space-y-1.5">
          <span className="text-sm text-slate-300">Repository</span>
          <input value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} className={inputClass} placeholder="https://github.com/owner/repo" data-testid="repo-input" />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm text-slate-300">Branch</span>
          <input value={repoRef} onChange={(e) => setRepoRef(e.target.value)} className={inputClass} placeholder="default" />
        </label>
      </div>
      <ErrorNote error={create.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" busy={create.isPending} data-testid="create-session">Start session</Button>
      </div>
    </form>
  );
}
