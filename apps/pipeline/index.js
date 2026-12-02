// GRYFYN's error-to-PR pipeline, run as a NAV workflow service (create a NAV service of type `workflow` with root
// directory apps/pipeline). GRYFYN starts one `error-to-pr` run per automation event (automations with
// `pipeline: true`, typically Sentry), with the idempotency key `gryfyn-event-<id>`.
//
//   gryfyn-session ─► (gryfyn-state ─► durable sleep)* until settled ─► gryfyn-finish
//
// Every step is a subtask, so NAV records its result: after a crash or redeploy the run resumes from the last
// recorded step and never starts a second session or reports twice. The parent only branches on recorded results,
// which keeps its replays deterministic.
//
// Configuration (service environment only, never run input: anyone who can start a run chooses the input):
//   GRYFYN_URL                   GRYFYN's base URL as this service reaches it (on NAV: gryfyn:10000, from the blueprint)
//   GRYFYN_PIPELINE_TOKEN        the same value as GRYFYN's GRYFYN_PIPELINE_TOKEN (accepted only on /api/v1/pipeline)
//   GRYFYN_PIPELINE_POLL_SECONDS how long to sleep between checks (default 60)
//   GRYFYN_PIPELINE_SIGNALS      "1" (on a NAV with workflow signals): wait for GRYFYN's "gryfyn-state" signal between
//                                checks instead of sleeping; a check still happens at least every 30 minutes
import { NonRetryableError, SignalTimeoutError, task } from '@nav/workflows';

/** 1 + 2 × polls + 1 steps must stay under NAV's 1000 recorded steps per run. */
export const MAX_POLLS = 490;
/** The signal GRYFYN sends when an event's session may have an outcome. */
export const STATE_SIGNAL = 'gryfyn-state';
/** With signals, the longest wait before checking anyway (a lost signal costs at most this). */
export const SIGNAL_WAIT_MS = 30 * 60_000;

export const useSignals = (env = process.env) => env.GRYFYN_PIPELINE_SIGNALS === '1';

export function pollMs(env = process.env) {
  const n = Number(env.GRYFYN_PIPELINE_POLL_SECONDS ?? 60);
  return Math.round(Math.min(Math.max(Number.isFinite(n) ? n : 60, 1), 3600) * 1000);
}

function settings(env = process.env) {
  const url = env.GRYFYN_URL?.trim();
  const token = env.GRYFYN_PIPELINE_TOKEN?.trim();
  if (!url || !token) throw new NonRetryableError('set GRYFYN_URL and GRYFYN_PIPELINE_TOKEN on this workflow service');
  // A NAV blueprint's fromService gives host:port; inside the workspace network that is plain HTTP.
  return { url: (/^https?:\/\//.test(url) ? url : `http://${url}`).replace(/\/+$/, ''), token };
}

/** Calls GRYFYN's pipeline API. Client errors are final; network errors, 5xx, 408 and 429 are retried by NAV. */
export async function gryfyn(method, path, body, env = process.env, fetchImpl = fetch) {
  const { url, token } = settings(env);
  let res;
  try {
    res = await fetchImpl(`${url}/api/v1/pipeline/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new Error(`${method} ${path}: ${err.message}`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (res.ok) return data;
  const message = `${method} ${path}: HTTP ${res.status} ${data?.error?.message ?? text.slice(0, 300)}`;
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new NonRetryableError(message);
  throw new Error(message);
}

function eventIdOf(input) {
  const id = String(input?.eventId ?? '');
  if (!/^\d+$/.test(id)) throw new NonRetryableError('input.eventId (a GRYFYN automation event id) is required');
  return id;
}

const step = { retries: 6, backoffSeconds: 5, maxBackoffSeconds: 120, timeoutSeconds: 120 };

export const createSession = task('gryfyn-session', { ...step, description: 'Creates (once) the GRYFYN session for an event' },
  async (input) => gryfyn('POST', `events/${eventIdOf(input)}/session`));

export const checkState = task('gryfyn-state', { ...step, description: "Reads where the event's session stands" },
  async (input) => gryfyn('GET', `events/${eventIdOf(input)}/state`));

export const finish = task('gryfyn-finish', { ...step, description: "Reports the event's outcome to GRYFYN" },
  async (input) => gryfyn('POST', `events/${eventIdOf(input)}/finish`, { status: input.status, reason: String(input.reason).slice(0, 1000) }));

export const errorToPr = task('error-to-pr', {
  retries: 2, timeoutSeconds: 300,
  description: 'Drives a GRYFYN automation event to a reviewed pull request: session, agent, delivery, MANTIS review, report',
}, async (input, ctx) => {
  const eventId = eventIdOf(input);
  const wait = pollMs();
  const signals = useSignals();
  const { sessionId } = await ctx.run(createSession, { eventId });
  let state = null;
  for (let i = 0; i < MAX_POLLS; i++) {
    state = await ctx.run(checkState, { eventId });
    if (state.settled) break;
    if (signals) {
      // No process and no concurrency slot while waiting; GRYFYN signals when the outcome may be ready.
      try { await ctx.waitForSignal(STATE_SIGNAL, { timeoutMs: SIGNAL_WAIT_MS }); }
      catch (err) { if (!(err instanceof SignalTimeoutError)) throw err; }
    } else {
      await ctx.sleep(wait);
    }
  }
  const outcome = state?.settled ? state.outcome
    : { status: 'failed', reason: signals ? `no outcome after ${MAX_POLLS} checks` : `no outcome after ${MAX_POLLS} checks ${wait / 1000}s apart` };
  const { event } = await ctx.run(finish, { eventId, status: outcome.status, reason: outcome.reason });
  return {
    eventId, sessionId, status: event.status, reason: event.reason,
    delivery: state?.delivery?.status ?? null, pullRequest: state?.delivery?.pullRequestUrl ?? null,
  };
});
