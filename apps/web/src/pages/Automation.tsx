import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, KeyRound, Play, Power, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type Automation, type AutomationEvent } from '../lib/api.ts';
import { ago, repoName } from '../lib/format.ts';
import { Badge, Button, Card, ErrorNote, Spinner } from '../components/ui.tsx';
import { SecretNote, describeTrigger } from './Automations.tsx';

const EVENT_TONE: Record<string, 'green' | 'blue' | 'amber' | 'red' | 'slate' | 'violet'> = {
  queued: 'blue', started: 'violet', messaged: 'violet', done: 'green', skipped: 'slate', dropped: 'amber', failed: 'red',
};

export function AutomationPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [secret, setSecret] = useState<string | null>(null);
  const a = useQuery({ queryKey: ['automation', id], queryFn: () => api<Automation>('GET', `/api/v1/automations/${id}`) });
  const events = useQuery({ queryKey: ['automation-events', id], queryFn: () => api<{ items: AutomationEvent[] }>('GET', `/api/v1/automations/${id}/events?limit=100`), refetchInterval: 5000 });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['automation', id] }); qc.invalidateQueries({ queryKey: ['automation-events', id] }); qc.invalidateQueries({ queryKey: ['automations'] }); };
  const toggle = useMutation({ mutationFn: (enabled: boolean) => api('PATCH', `/api/v1/automations/${id}`, { enabled }), onSuccess: refresh });
  const run = useMutation({ mutationFn: () => api('POST', `/api/v1/automations/${id}/run`), onSuccess: refresh });
  const rotate = useMutation({ mutationFn: () => api<{ secret: string }>('POST', `/api/v1/automations/${id}/rotate-secret`), onSuccess: (r) => setSecret(r.secret) });
  const remove = useMutation({ mutationFn: () => api('DELETE', `/api/v1/automations/${id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['automations'] }); navigate('/automations'); } });

  if (a.isPending) return <div className="p-6"><Spinner label="Loading automation" /></div>;
  if (a.error) return <div className="p-6"><ErrorNote error={a.error} /></div>;
  const x = a.data;
  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/automations" className="text-slate-400 hover:text-white" aria-label="Back"><ArrowLeft className="size-4" /></Link>
        <h1 className="text-xl font-semibold text-white" data-testid="automation-title">{x.name}</h1>
        <Badge tone={x.enabled ? 'green' : 'slate'} data-testid="automation-enabled">{x.enabled ? 'enabled' : 'disabled'}</Badge>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button onClick={() => run.mutate()} busy={run.isPending} data-testid="run-now"><Play className="size-4" aria-hidden />Run now</Button>
          <Button onClick={() => toggle.mutate(!x.enabled)} busy={toggle.isPending} data-testid="toggle-enabled"><Power className="size-4" aria-hidden />{x.enabled ? 'Disable' : 'Enable'}</Button>
          {x.trigger.type === 'webhook' && <Button onClick={() => { if (confirm('Replace the webhook secret? The old one stops working.')) rotate.mutate(); }}><KeyRound className="size-4" aria-hidden />New secret</Button>}
          <Button variant="danger" onClick={() => { if (confirm(`Delete "${x.name}"?`)) remove.mutate(); }}><Trash2 className="size-4" aria-hidden />Delete</Button>
        </div>
      </div>
      {secret && <SecretNote id={x.id} secret={secret} onDone={() => setSecret(null)} />}
      <ErrorNote error={run.error ?? toggle.error ?? rotate.error ?? remove.error} />
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Trigger" className="md:col-span-2">
          <p className="text-sm text-slate-200">{describeTrigger(x.trigger)}</p>
          <pre className="mt-2 overflow-auto rounded bg-slate-950 p-2 font-mono text-xs text-slate-400">{JSON.stringify(x.trigger, null, 2)}</pre>
          <p className="mt-3 text-xs uppercase tracking-wide text-slate-500">Instruction</p>
          <p className="whitespace-pre-wrap text-sm text-slate-300">{x.prompt}</p>
        </Card>
        <Card title="Settings">
          <dl className="space-y-1.5 text-sm">
            {[
              ['Repository', repoName(x.repoUrl)], ['Branch', x.repoRef ?? 'default'], ['Max running', x.maxConcurrent], ['Max per hour', x.maxRunsPerHour],
              ['Queue depth', x.queueDepth], ['Notify', x.notify.join(', ') || '—'], ['NAV pipeline', x.pipeline ? 'yes' : 'no'],
              ['Next run', x.nextRunAt ? new Date(x.nextRunAt).toLocaleString() : '—'], ['Last run', x.lastRunAt ? ago(x.lastRunAt) : '—'],
            ].map(([k, v]) => <div key={String(k)} className="flex justify-between gap-2"><dt className="text-slate-500">{k}</dt><dd className="truncate text-right text-slate-200">{String(v)}</dd></div>)}
          </dl>
        </Card>
      </div>
      <Card title="Events">
        {events.isPending ? <Spinner /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm" data-testid="automation-events">
              <thead className="text-xs uppercase text-slate-500"><tr><th className="py-1 pr-3">When</th><th className="pr-3">Event</th><th className="pr-3">Status</th><th className="pr-3">Session</th><th>Why</th></tr></thead>
              <tbody className="divide-y divide-slate-800">
                {(events.data?.items ?? []).map((e) => (
                  <tr key={e.id} data-testid="automation-event" data-status={e.status}>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-xs text-slate-500">{ago(e.createdAt)}</td>
                    <td className="max-w-xs truncate pr-3 text-slate-200" title={e.title}>{e.title}<span className="block text-xs text-slate-500">{e.source} · {e.kind}</span></td>
                    <td className="pr-3"><Badge tone={EVENT_TONE[e.status] ?? 'slate'}>{e.status}</Badge></td>
                    <td className="pr-3 text-xs">{e.sessionId ? <Link className="text-violet-300 hover:underline" to={`/sessions/${e.sessionId}`}>{e.sessionId}</Link> : '—'}</td>
                    <td className="max-w-sm truncate text-xs text-slate-400" title={e.reason ?? ''}>{e.reason ?? ''}</td>
                  </tr>
                ))}
                {!events.data?.items.length && <tr><td colSpan={5} className="py-4 text-center text-slate-500">No events yet.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
