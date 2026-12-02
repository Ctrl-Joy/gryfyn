import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, type Automation } from '../lib/api.ts';
import { ago, repoName } from '../lib/format.ts';
import { Badge, Button, ErrorNote, Spinner, inputClass } from '../components/ui.tsx';

export const TRIGGER_TEMPLATES: Record<string, object> = {
  github: { type: 'github', repo: 'owner/name', events: ['issues.opened', 'issue_comment.created', 'workflow_run.failed'], labels: [] },
  sentry: { type: 'sentry', projects: [], minLevel: 'error' },
  webhook: { type: 'webhook' },
  schedule: { type: 'schedule', cron: '30 2 * * 1-5', timezone: 'UTC' },
};

export function describeTrigger(t: Automation['trigger']): string {
  switch (t.type) {
    case 'github': return `GitHub ${t.repo}: ${(t.events ?? []).join(', ')}`;
    case 'sentry': return `Sentry ≥ ${t.minLevel}${t.projects?.length ? ` in ${t.projects.join(', ')}` : ''}`;
    case 'webhook': return `Webhook${t.filter ? ` matching /${t.filter}/` : ''}`;
    case 'schedule': return t.cron ? `Schedule ${t.cron} (${t.timezone})` : `Once at ${t.runAt}`;
    default: return t.type;
  }
}

export function AutomationsPage() {
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ id: string; secret: string } | null>(null);
  const q = useQuery({ queryKey: ['automations'], queryFn: () => api<{ items: Automation[] }>('GET', '/api/v1/automations') });
  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <div className="flex items-center gap-3">
        <h1 className="text-xl font-semibold text-white">Automations</h1>
        <p className="hidden text-sm text-slate-500 md:block">Triggers that start sessions on their own: GitHub, Sentry, webhooks and schedules.</p>
        <Button variant="primary" className="ml-auto" onClick={() => setCreating((v) => !v)} data-testid="new-automation"><Plus className="size-4" aria-hidden />New automation</Button>
      </div>
      {secret && <SecretNote {...secret} onDone={() => setSecret(null)} />}
      {creating && <NewAutomation onCreated={(a, s) => { setCreating(false); if (s) setSecret({ id: a.id, secret: s }); }} onCancel={() => setCreating(false)} />}
      {q.isPending ? <Spinner label="Loading automations" /> : q.error ? <ErrorNote error={q.error} /> : (
        <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg border border-slate-800" data-testid="automation-list">
          {q.data.items.length === 0 && <li className="p-6 text-center text-sm text-slate-400">No automations yet.</li>}
          {q.data.items.map((a) => (
            <li key={a.id}>
              <Link to={`/automations/${a.id}`} className="flex items-center gap-4 px-4 py-3 hover:bg-slate-900">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-slate-100">{a.name}</p>
                  <p className="truncate text-xs text-slate-500">{describeTrigger(a.trigger)} · {repoName(a.repoUrl)}{a.pipeline ? ' · NAV pipeline' : ''}</p>
                </div>
                {a.nextRunAt && <span className="text-xs text-slate-500">next {new Date(a.nextRunAt).toLocaleString()}</span>}
                <Badge tone={a.enabled ? 'green' : 'slate'}>{a.enabled ? 'enabled' : 'disabled'}</Badge>
                <span className="hidden text-xs text-slate-600 sm:block">{ago(a.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SecretNote({ id, secret, onDone }: { id: string; secret: string; onDone: () => void }) {
  return (
    <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm" data-testid="webhook-secret">
      <p className="font-medium text-amber-100">Webhook secret: copy it now, it is not shown again.</p>
      <code className="block break-all rounded bg-slate-950 p-2 font-mono text-xs text-amber-50">{secret}</code>
      <p className="text-amber-100/80">POST events to <code className="font-mono">{location.origin}/api/v1/hooks/automations/{id}</code> with <code className="font-mono">Authorization: Bearer &lt;secret&gt;</code>.</p>
      <Button onClick={onDone}>Done</Button>
    </div>
  );
}

function NewAutomation({ onCreated, onCancel }: { onCreated: (a: Automation, secret: string | null) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [type, setType] = useState('github');
  const [trigger, setTrigger] = useState(JSON.stringify(TRIGGER_TEMPLATES.github, null, 2));
  const [prompt, setPrompt] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [notify, setNotify] = useState('');
  const [pipeline, setPipeline] = useState(false);
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [parseError, setParseError] = useState('');
  const create = useMutation({
    mutationFn: (body: unknown) => api<{ automation: Automation; secret: string | null }>('POST', '/api/v1/automations', body),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['automations'] }); onCreated(r.automation, r.secret); },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    let t: unknown;
    try { t = JSON.parse(trigger); setParseError(''); } catch (err) { setParseError(`Trigger is not valid JSON: ${(err as Error).message}`); return; }
    create.mutate({
      name, prompt, trigger: t, repoUrl: repoUrl.trim() || undefined, pipeline, maxConcurrent,
      notify: notify.split(',').map((x) => x.trim()).filter(Boolean),
    });
  };
  return (
    <form onSubmit={submit} className="grid gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-4 md:grid-cols-2" data-testid="new-automation-form">
      <label className="space-y-1.5"><span className="text-sm text-slate-300">Name</span>
        <input required value={name} onChange={(e) => setName(e.target.value)} className={inputClass} data-testid="automation-name" /></label>
      <label className="space-y-1.5"><span className="text-sm text-slate-300">Trigger</span>
        <select value={type} onChange={(e) => { setType(e.target.value); setTrigger(JSON.stringify(TRIGGER_TEMPLATES[e.target.value], null, 2)); }} className={inputClass} data-testid="automation-type">
          {Object.keys(TRIGGER_TEMPLATES).map((k) => <option key={k} value={k}>{k}</option>)}
        </select></label>
      <label className="space-y-1.5 md:col-span-2"><span className="text-sm text-slate-300">Instruction for the agent</span>
        <textarea required rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={inputClass} placeholder="Find the root cause of this error, fix it with a test, and open a pull request." data-testid="automation-prompt" /></label>
      <label className="space-y-1.5"><span className="text-sm text-slate-300">Trigger settings (JSON)</span>
        <textarea rows={7} value={trigger} onChange={(e) => setTrigger(e.target.value)} className={`${inputClass} font-mono text-xs`} spellCheck={false} data-testid="automation-trigger" /></label>
      <div className="space-y-3">
        <label className="block space-y-1.5"><span className="text-sm text-slate-300">Repository {type === 'github' && <span className="text-slate-500">(default: the event's)</span>}</span>
          <input value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} className={inputClass} placeholder="https://github.com/owner/repo" data-testid="automation-repo" /></label>
        <label className="block space-y-1.5"><span className="text-sm text-slate-300">Notify channels <span className="text-slate-500">(comma-separated names)</span></span>
          <input value={notify} onChange={(e) => setNotify(e.target.value)} className={inputClass} placeholder="ops" /></label>
        <div className="flex flex-wrap items-center gap-4 text-sm text-slate-300">
          <label className="flex items-center gap-2">Max running <input type="number" min={1} max={50} value={maxConcurrent} onChange={(e) => setMaxConcurrent(Number(e.target.value))} className={`${inputClass} w-20`} /></label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={pipeline} onChange={(e) => setPipeline(e.target.checked)} className="accent-violet-500" />Run through the NAV pipeline</label>
        </div>
      </div>
      <div className="space-y-2 md:col-span-2">
        {parseError && <p role="alert" className="text-sm text-rose-300">{parseError}</p>}
        <ErrorNote error={create.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" busy={create.isPending} data-testid="create-automation">Create automation</Button>
        </div>
      </div>
    </form>
  );
}
