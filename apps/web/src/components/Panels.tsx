import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, CircleDashed, ExternalLink, Hand, OctagonX, Pause, Play, Send, Square, XCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, isLive, type AgentState, type Delivery, type Session } from '../lib/api.ts';
import { Badge, Button, Card, ErrorNote, cx, inputClass } from './ui.tsx';

function useAction(sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api('POST', `/api/v1/sessions/${sessionId}${path}`, body),
    onSettled: () => {
      for (const k of ['session', 'agent', 'delivery']) qc.invalidateQueries({ queryKey: [k, sessionId] });
    },
  });
}

export function SessionControls({ session }: { session: Session }) {
  const act = useAction(session.id);
  const run = (path: string) => () => act.mutate({ path });
  const s = session.status;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {isLive(session) && <Button onClick={run('/pause')} busy={act.isPending && act.variables?.path === '/pause'} data-testid="pause"><Pause className="size-4" aria-hidden />Pause</Button>}
      {s === 'paused' && <Button onClick={run('/resume')} busy={act.isPending && act.variables?.path === '/resume'} data-testid="resume"><Play className="size-4" aria-hidden />Resume</Button>}
      {!['stopped', 'failed', 'stopping'].includes(s) && (
        <Button variant="danger" onClick={() => { if (confirm('Stop this session? Its workspace is deleted.')) act.mutate({ path: '/stop' }); }} data-testid="stop"><Square className="size-4" aria-hidden />Stop</Button>
      )}
      {act.error && <span className="text-sm text-rose-300" role="alert">{(act.error as Error).message}</span>}
    </div>
  );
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

const STEP_ICON = {
  done: <CheckCircle2 className="size-4 text-emerald-400" aria-label="done" />,
  in_progress: <CircleDashed className="size-4 animate-spin text-violet-400 [animation-duration:3s]" aria-label="in progress" />,
  blocked: <XCircle className="size-4 text-rose-400" aria-label="blocked" />,
  pending: <Circle className="size-4 text-slate-600" aria-label="pending" />,
};

export function PlanCard({ agent }: { agent: AgentState | undefined }) {
  const steps = agent?.plan?.steps ?? [];
  return (
    <Card title="Plan" data-testid="plan-card">
      {steps.length === 0 ? <p className="text-sm text-slate-500">The agent has not published a plan yet.</p> : (
        <ol className="space-y-1.5">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-2 text-sm" data-testid="plan-step" data-status={s.status}>
              <span className="mt-0.5 shrink-0">{STEP_ICON[s.status]}</span>
              <div className={cx(s.status === 'done' ? 'text-slate-400' : 'text-slate-200')}>
                {s.title}
                {s.note && <p className="text-xs text-slate-500">{s.note}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

export function ApprovalsCard({ session, agent }: { session: Session; agent: AgentState | undefined }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'deny' }) =>
      api('POST', `/api/v1/sessions/${session.id}/approvals/${id}`, { decision, note: note || undefined, by: 'web' }),
    onSuccess: () => { setNote(''); qc.invalidateQueries({ queryKey: ['agent', session.id] }); },
  });
  const pending = (agent?.approvals ?? []).filter((a) => a.status === 'pending');
  if (!pending.length) return null;
  return (
    <Card title={<span className="text-amber-300">Needs your approval</span>} className="border-amber-500/40" data-testid="approvals-card">
      <div className="space-y-3">
        {pending.map((a) => (
          <div key={a.id} className="space-y-2" data-testid="approval">
            <pre className="whitespace-pre-wrap break-all rounded bg-slate-950 p-2 font-mono text-xs text-amber-100">{a.request.input.command ?? JSON.stringify(a.request.input, null, 2)}</pre>
            <p className="text-xs text-slate-400">{a.reason}</p>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the agent (optional)" className={inputClass} />
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => decide.mutate({ id: a.id, decision: 'approve' })} busy={decide.isPending} data-testid="approve">Approve</Button>
              <Button variant="danger" onClick={() => decide.mutate({ id: a.id, decision: 'deny' })} disabled={decide.isPending} data-testid="deny">Deny</Button>
            </div>
          </div>
        ))}
        <ErrorNote error={decide.error} />
      </div>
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

export function Composer({ session, agent }: { session: Session; agent: AgentState | undefined }) {
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const send = useMutation({
    mutationFn: () => api('POST', `/api/v1/sessions/${session.id}/messages`, { body, author: 'web' }),
    onSuccess: () => { setBody(''); qc.invalidateQueries({ queryKey: ['agent', session.id] }); },
  });
  const disabled = session.status === 'stopped' || session.status === 'failed';
  const submit = (e: FormEvent) => { e.preventDefault(); if (body.trim()) send.mutate(); };
  return (
    <form onSubmit={submit} className="border-t border-slate-800 bg-slate-950 p-3">
      {agent?.pendingQuestion && (
        <p className="mb-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-sm text-amber-100" data-testid="pending-question">
          <span className="font-medium">The agent asks:</span> {agent.pendingQuestion}
        </p>
      )}
      <div className="flex gap-2">
        <textarea
          rows={2} value={body} disabled={disabled} onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e); }}
          placeholder={disabled ? 'This session has ended.' : agent?.pendingQuestion ? 'Answer the agent…' : 'Message the agent (it reads it at its next step)… Ctrl+Enter to send'}
          className={cx(inputClass, 'resize-none')} data-testid="message-input"
        />
        <Button type="submit" variant="primary" disabled={disabled || !body.trim()} busy={send.isPending} className="self-end" data-testid="send-message"><Send className="size-4" aria-hidden />Send</Button>
      </div>
      <ErrorNote error={send.error} />
    </form>
  );
}
