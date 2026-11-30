// Unit tests for the pipeline: its control flow under NAV's replay protocol (driven with the SDK's execute(), as NAV
// does), the poll limit, and how GRYFYN API errors map to retryable or final failures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe as describeTasks, execute } from '@nav/workflows';
import { MAX_POLLS, gryfyn, pollMs } from '../index.js';

process.env.GRYFYN_PIPELINE_POLL_SECONDS = '30';

const run = (seq, task, output) => ({ seq, kind: 'run', task, status: 'succeeded', output });
const slept = (seq) => ({ seq, kind: 'sleep', status: 'succeeded' });
const pending = { settled: false, outcome: null, delivery: null };
const settled = { settled: true, outcome: { status: 'done', reason: 'delivery ready https://github.com/acme/app/pull/3' }, delivery: { status: 'ready', pullRequestUrl: 'https://github.com/acme/app/pull/3' } };

test('the service describes its four tasks', () => {
  const names = describeTasks().tasks.map((t) => t.name).sort();
  assert.deepEqual(names, ['error-to-pr', 'gryfyn-finish', 'gryfyn-session', 'gryfyn-state']);
});

test('error-to-pr: session, then check and sleep until settled, then finish; replays never repeat a step', async () => {
  const input = { eventId: '42' };
  const exec = (steps) => execute({ task: 'error-to-pr', input, steps });
  assert.deepEqual(await exec([]), { status: 'suspended', steps: [{ seq: 1, kind: 'run', task: 'gryfyn-session', input: { eventId: '42' } }] });
  const s = [run(1, 'gryfyn-session', { sessionId: 'ses_1', created: true })];
  assert.deepEqual((await exec(s)).steps, [{ seq: 2, kind: 'run', task: 'gryfyn-state', input: { eventId: '42' } }]);
  s.push(run(2, 'gryfyn-state', pending));
  assert.deepEqual((await exec(s)).steps, [{ seq: 3, kind: 'sleep', ms: 30_000 }]);
  s.push(slept(3));
  assert.deepEqual((await exec(s)).steps, [{ seq: 4, kind: 'run', task: 'gryfyn-state', input: { eventId: '42' } }]);
  s.push(run(4, 'gryfyn-state', settled));
  assert.deepEqual((await exec(s)).steps, [{ seq: 5, kind: 'run', task: 'gryfyn-finish', input: { eventId: '42', status: 'done', reason: settled.outcome.reason } }]);
  s.push(run(5, 'gryfyn-finish', { event: { status: 'done', reason: settled.outcome.reason } }));
  assert.deepEqual(await exec(s), { status: 'succeeded', output: {
    eventId: '42', sessionId: 'ses_1', status: 'done', reason: settled.outcome.reason, delivery: 'ready', pullRequest: 'https://github.com/acme/app/pull/3',
  } });
});

test('error-to-pr gives up after MAX_POLLS checks and reports a failure; the run stays under NAV\'s 1000 steps', async () => {
  const steps = [run(1, 'gryfyn-session', { sessionId: 'ses_1' })];
  let seq = 2;
  for (let i = 0; i < MAX_POLLS; i++) { steps.push(run(seq++, 'gryfyn-state', pending)); steps.push(slept(seq++)); }
  const r = await execute({ task: 'error-to-pr', input: { eventId: '7' }, steps });
  assert.equal(r.status, 'suspended');
  assert.equal(r.steps[0].task, 'gryfyn-finish');
  assert.equal(r.steps[0].input.status, 'failed');
  assert.match(r.steps[0].input.reason, /no outcome after 490 checks 30s apart/);
  assert.ok(r.steps[0].seq <= 1000);
});

test('bad input and missing configuration are final, not retried', async () => {
  const noId = await execute({ task: 'error-to-pr', input: {} });
  assert.equal(noId.status, 'failed');
  assert.equal(noId.retryable, false);
  const saved = process.env.GRYFYN_URL;
  delete process.env.GRYFYN_URL;
  const unconfigured = await execute({ task: 'gryfyn-session', input: { eventId: '1' } });
  assert.equal(unconfigured.retryable, false);
  assert.match(unconfigured.error.message, /set GRYFYN_URL and GRYFYN_PIPELINE_TOKEN/);
  if (saved !== undefined) process.env.GRYFYN_URL = saved;
});

test('GRYFYN API calls: token header, client errors final, server errors and throttling retried', async () => {
  const env = { GRYFYN_URL: 'http://gryfyn:10000/', GRYFYN_PIPELINE_TOKEN: 't'.repeat(24) };
  const seen = [];
  const reply = (status, body) => async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(body), { status }); };
  assert.deepEqual(await gryfyn('GET', 'events/1/state', undefined, env, reply(200, { settled: false })), { settled: false });
  assert.equal(seen[0].url, 'http://gryfyn:10000/api/v1/pipeline/events/1/state');
  assert.equal(seen[0].init.headers.authorization, `Bearer ${'t'.repeat(24)}`);
  const err = async (status) => gryfyn('POST', 'events/1/finish', { status: 'done' }, env, reply(status, { error: { message: 'nope' } })).catch((e) => e);
  assert.equal((await err(404)).name, 'NonRetryableError');
  assert.equal((await err(401)).name, 'NonRetryableError');
  assert.equal((await err(500)).name, 'Error');
  assert.equal((await err(429)).name, 'Error');
  await gryfyn('GET', 'events/1/state', undefined, { ...env, GRYFYN_URL: 'gryfyn:10000' }, reply(200, {}));
  assert.equal(seen.at(-1).url, 'http://gryfyn:10000/api/v1/pipeline/events/1/state', 'host:port from a NAV blueprint');
  const down = await gryfyn('GET', 'x', undefined, env, async () => { throw new TypeError('fetch failed'); }).catch((e) => e);
  assert.equal(down.name, 'Error');
  assert.match(down.message, /GET x: fetch failed/);
});

test('poll interval is clamped', () => {
  assert.equal(pollMs({}), 60_000);
  assert.equal(pollMs({ GRYFYN_PIPELINE_POLL_SECONDS: '0' }), 1000);
  assert.equal(pollMs({ GRYFYN_PIPELINE_POLL_SECONDS: 'abc' }), 60_000);
  assert.equal(pollMs({ GRYFYN_PIPELINE_POLL_SECONDS: '99999' }), 3_600_000);
});

test('with signals: between checks the run waits for GRYFYN\'s "gryfyn-state" signal; a timeout just checks again', async () => {
  process.env.GRYFYN_PIPELINE_SIGNALS = '1';
  try {
    const input = { eventId: '9' };
    const exec = (steps) => execute({ task: 'error-to-pr', input, steps });
    const s = [run(1, 'gryfyn-session', { sessionId: 'ses_9' }), run(2, 'gryfyn-state', pending)];
    assert.deepEqual((await exec(s)).steps, [{ seq: 3, kind: 'signal', name: 'gryfyn-state', timeoutMs: 30 * 60_000 }]);
    // The wait timed out (no signal in 30 minutes): it checks again rather than failing.
    s.push({ seq: 3, kind: 'signal', name: 'gryfyn-state', status: 'timed_out' });
    assert.deepEqual((await exec(s)).steps, [{ seq: 4, kind: 'run', task: 'gryfyn-state', input: { eventId: '9' } }]);
    s.push(run(4, 'gryfyn-state', pending));
    // This time GRYFYN signals; the next check sees the outcome.
    s.push({ seq: 5, kind: 'signal', name: 'gryfyn-state', status: 'succeeded', output: { settled: true } });
    s.push(run(6, 'gryfyn-state', settled));
    assert.deepEqual((await exec(s)).steps.map((x) => x.task), ['gryfyn-finish']);
  } finally {
    delete process.env.GRYFYN_PIPELINE_SIGNALS;
  }
});
