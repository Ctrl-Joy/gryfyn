import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, type Session } from '../lib/api.ts';
import { ago } from '../lib/format.ts';
import { Spinner, StatusBadge } from './ui.tsx';

export function ChildrenView({ sessionId }: { sessionId: string }) {
  const q = useQuery({
    queryKey: ['children', sessionId],
    queryFn: () => api<{ items: Session[] }>('GET', `/api/v1/sessions?parent=${sessionId}&limit=100`),
    refetchInterval: 4000,
  });
  if (q.isPending) return <div className="p-4"><Spinner label="Loading child sessions" /></div>;
  const items = q.data?.items ?? [];
  if (!items.length) {
    return (
      <div className="grid h-full place-items-center p-6 text-center text-sm text-slate-400">
        <div><Users className="mx-auto mb-2 size-8 text-slate-600" aria-hidden />No child sessions. For large tasks the agent can split work between parallel child sessions.</div>
      </div>
    );
  }
  return (
    <ul className="divide-y divide-slate-800 p-2" data-testid="children">
      {items.map((c) => (
        <li key={c.id}>
          <Link to={`/sessions/${c.id}`} className="flex items-center gap-3 rounded px-3 py-2 hover:bg-slate-900">
            <span className="min-w-0 flex-1 truncate text-sm text-slate-200">{c.title}</span>
            <span className="text-xs text-slate-500">{c.id} · {ago(c.updatedAt)}</span>
            <StatusBadge status={c.status} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
