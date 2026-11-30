import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Hand, OctagonX, Play } from 'lucide-react';
import { api, isLive, type AgentState, type Delivery, type Session } from '../lib/api.ts';
import { Badge, Button, Card, ErrorNote } from './ui.tsx';

function useAction(sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api('POST', `/api/v1/sessions/${sessionId}${path}`, body),
    onSettled: () => {
      for (const k of ['session', 'agent', 'delivery']) qc.invalidateQueries({ queryKey: [k, sessionId] });
    },
  });
}

export function AgentCard({ session, agent }: { session: Session; agent: AgentState | undefined }) {
  const act = useAction(session.id);
  const active = agent?.activeRun;
  const last = agent?.runs[0];
  return (
    <Card title="Agent" data-testid="agent-card">
      {!agent ? <p className="text-sm text-slate-500">Loading…</p> : !agent.available ? (
        <p className="text-sm text-slate-400">No model is configured (ANTHROPIC_API_KEY). The workspace and terminal still work.</p>
      ) : (
        <div className="space-y-2 text-sm">
          <p className="text-slate-300">
            {active ? <>Working · <span className="text-slate-500">{active.status}, {active.turns} turns</span></>
              : last ? <>Idle · last run {last.status} <span className="text-slate-500">({last.stopReason})</span></> : 'Not started'}
          </p>
          <div className="flex flex-wrap gap-2">
            {!active && isLive(session) && <Button variant="primary" onClick={() => act.mutate({ path: '/agent/start' })} busy={act.isPending} data-testid="agent-start"><Play className="size-4" aria-hidden />Start agent</Button>}
            {active && <Button onClick={() => act.mutate({ path: '/takeover' })} busy={act.isPending} title="The agent stops at the next step and hands the workspace to you" data-testid="takeover"><Hand className="size-4" aria-hidden />Take over</Button>}
            {active && <Button variant="ghost" onClick={() => act.mutate({ path: '/agent/stop' })} data-testid="agent-stop"><OctagonX className="size-4" aria-hidden />Stop agent</Button>}
          </div>
          <ErrorNote error={act.error} />
        </div>
      )}
    </Card>
  );
}


const DELIVERY_TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  ready: 'green', needs_human: 'amber', failed: 'red', no_changes: 'slate', exporting: 'blue', pushing: 'blue', reviewing: 'blue', fixing: 'amber',
};

export function DeliveryCard({ session, delivery }: { session: Session; delivery: Delivery | null | undefined }) {
  const act = useAction(session.id);
  return (
    <Card title="Delivery" data-testid="delivery-card"
      actions={isLive(session) && <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={() => act.mutate({ path: '/deliver' })} busy={act.isPending} data-testid="deliver">Deliver now</Button>}>
      {!delivery ? <p className="text-sm text-slate-500">Nothing delivered yet. When the agent finishes, GRYFYN pushes its branch and opens a draft pull request.</p> : (
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <Badge tone={DELIVERY_TONE[delivery.status] ?? 'slate'} data-testid="delivery-status">{delivery.status.replace('_', ' ')}</Badge>
            <span className="text-xs text-slate-500">round {delivery.round}/{delivery.maxRounds}</span>
          </div>
          {delivery.statusReason && <p className="text-xs text-slate-400">{delivery.statusReason}</p>}
          {delivery.branch && <p className="truncate font-mono text-xs text-slate-400">{delivery.branch} · {delivery.commits ?? 0} commits · {delivery.headSha?.slice(0, 8)}</p>}
          {delivery.pullRequest?.url && (
            <a href={delivery.pullRequest.url} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1 text-violet-300 hover:underline">
              Pull request #{delivery.pullRequest.number}{delivery.pullRequest.draft ? ' (draft)' : ''}<ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          {delivery.review && (
            <div className="rounded-md bg-slate-950 p-2 text-xs">
              <p className="text-slate-300">MANTIS review: {delivery.review.status}{delivery.review.mock ? ' (mock)' : ''}</p>
              {(delivery.review.blocking ?? []).map((f, i) => <p key={i} className="text-amber-200">{f.severity}: {f.title} <span className="text-slate-500">{f.path}:{f.line}</span></p>)}
            </div>
          )}
          {delivery.preview && (
            <p className="text-xs" data-testid="preview-status">
              Preview: <span className={delivery.preview.status === 'live' ? 'text-emerald-300' : delivery.preview.status === 'failed' ? 'text-rose-300' : 'text-sky-300'}>{delivery.preview.status}</span>
              {delivery.preview.url && <> · <a className="text-violet-300 hover:underline" href={delivery.preview.url} target="_blank" rel="noreferrer noopener">{delivery.preview.url}</a></>}
              {delivery.preview.detail && <span className="block text-slate-500">{delivery.preview.detail}</span>}
            </p>
          )}
          {!!delivery.protectedChanges.length && <p className="text-xs text-amber-300">Touches protected paths: {delivery.protectedChanges.join(', ')}</p>}
          <ErrorNote error={act.error} />
        </div>
      )}
    </Card>
  );
}

