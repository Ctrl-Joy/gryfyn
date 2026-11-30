# GRYFYN architecture

GRYFYN is an autonomous cloud software engineer. A **session** is one task: GRYFYN provisions an isolated
workspace on **NAV**, brings the repository in, runs its own agent loop (plan → act → observe) with a shell, editor
and browser, validates the change with tests and **MANTIS** review, and delivers a pull request.

```
 GitHub / Sentry / Slack / schedules ─────► webhooks ─┐
                                                       ▼
 Web UI (React) ──REST · SSE · WS──►  GRYFYN API (apps/api, Fastify, Node 24)  ──►  PostgreSQL (gryfyn)
                                      sessions · events · approvals · agent loop      sessions, event log,
                                      reconciler · GitHub (trusted side)               plans, approvals
                                         │                     │
                         NAV REST + WS   │                     │  MANTIS REST (+ SSE)
                                         ▼                     ▼
                    NAV control plane ── sandboxes        MANTIS ── 7-agent review,
                    + NAV Workflows (durable runs)        findings, validation
                         │ docker driver
                         ▼
                    isolated containers (read-only root, no caps, cgroup limits, network none|filtered egress)
```

## Stack decision (from inspecting NAV and MANTIS)

| Concern | Choice | Why |
|---|---|---|
| Language/runtime | TypeScript on Node 24, run directly (type stripping, no build step) | Same as NAV, so GRYFYN can reuse NAV's patterns and its `@nav/sandbox` contract types. MANTIS stays Rust and is consumed over HTTP. |
| HTTP | Fastify 5, `ws`, `zod` | NAV's stack. |
| Database | PostgreSQL (own `gryfyn` database) | NAV and MANTIS both use Postgres; LISTEN/NOTIFY gives cross-process fan-out without Redis. |
| Durable workflows | **NAV Workflows**, not Temporal or Inngest | NAV already ships a replay-journal engine: child runs, durable sleep, retries with exponential backoff, idempotency keys, cancel/retry, run trees and logs (`packages/workflows`). Adding Temporal or Inngest would duplicate it and add a second control plane to operate. |
| Sandboxes | NAV Sandboxes (docker driver) | Isolation is already implemented and tested in NAV (see contract). |
| Code review | MANTIS REST API | Reused as-is; GRYFYN never re-implements review. |
| Redis | Not used | Nothing needs it yet: Postgres covers queues (SKIP LOCKED), pub/sub (NOTIFY) and state. |
| Browser automation | Playwright inside the sandbox image (stage 3) | Runs next to the app under test; screenshots come back as artifacts. |

## Trust boundary

The sandbox is untrusted (it runs model-written code). Everything privileged stays on the GRYFYN side:

- **Git credentials never enter a sandbox.** GRYFYN clones on its side and uploads a tarball (`git/transfer.ts`);
  stage 3 moves changes out as a patch and pushes from GRYFYN.
- The NAV API key, GRYFYN API token and database URL are never passed into sandbox env (tested).
- Sandboxes default to `networkAccess: none`. `egress` uses NAV's filtered bridge and is opt-in per deployment.
- Every exec is audited by NAV and recorded as a GRYFYN session event.

## Session lifecycle (stage 1, implemented)

```
pending → provisioning → ready ⇄ running        running = an agent run is driving the session
                           ↓ pause    ↑ resume
                        pausing → paused → resuming
any active state → stopping → stopped;   errors → failed
```

- Transitions are compare-and-set `UPDATE`s; concurrent requests get `409 invalid_state`.
- **Pause** = NAV snapshot of `/workspace` + delete the sandbox (nothing runs or costs while paused).
  **Resume** = new sandbox from the snapshot. NAV has no native pause; this mapping needs no NAV change.
- **Deadline**: every session has a wall-clock `deadline_at` (default 4 h). The sandbox TTL never outlives it, and
  the reconciler stops overdue sessions, so an unattended session cannot run indefinitely.
- **Recovery**: the reconciler runs at boot and every 30 s. It finishes transitions a crash interrupted
  (provisioning, pausing, resuming, stopping) and fails sessions whose sandbox NAV no longer has.
- **Events**: append-only `session_events`; the row id is the SSE cursor, so clients resume with `Last-Event-ID`.

## Agent engine (stage 2, implemented)

`apps/api/src/agent/engine.ts`. One **run** is one autonomous work period in a session (the task, then follow-ups
after a human message, a takeover or an approval). At most one run per session is active.

- **State is in Postgres, not memory.** `agent_messages` holds the conversation exactly as exchanged with the
  Messages API (append-only, so thinking and compaction blocks replay unchanged); `agent_tool_calls` holds each tool
  call's status and result. The loop is a function of the last stored message: user → call the model; assistant
  with tool calls → resolve them; assistant without → deliver human messages or end. So a run resumes anywhere.
- **Crash safety.** A finished tool call is never re-run. A call interrupted mid-execution is re-run only if
  idempotent (read, search, plan); otherwise the model is told its outcome is unknown. Runs are leased
  (`lease_owner`/`lease_until`, renewed every turn and by a heartbeat); the reconciler resumes runs whose lease
  expired, so several API replicas can share the work.
- **Humans.** Messages go to `agent_inbox` and are delivered at the next turn boundary, together with tool results.
  `ask_human` ends the run as `yielded/question`; the reply starts a follow-up run and becomes the tool's result.
  Takeover (`yield`) and interrupt (`stop`) are read at every boundary and abort an in-flight model call; a running
  command is never cut off halfway.
- **Approvals.** `policy.ts` gates shell commands (push, publish, cloud/deploy CLIs, container engines, remote DB
  clients, data uploads, deleting outside the workspace; operators add patterns). A gated call creates an
  `approvals` row and the run waits (`waiting_approval`) with the session back to `ready`; the decision continues
  the same run. Denied or expired requests reach the model as errors.
- **Limits.** Per-run turn and output-token budgets, the session deadline, and server-side context compaction.
- **Model.** `model.ts` (Claude Messages API, streaming, prompt caching of tools + system prompt, effort, refusal
  fallbacks). Engine-level retries for transient errors on top of the SDK's own. Without `ANTHROPIC_API_KEY` the
  engine is unavailable and GRYFYN is a session platform only.

## Delivery and review (stage 3, delivery + review loop implemented)

`apps/api/src/delivery/`. Starts when a run ends with `finish(completed)` (or `POST /deliver`).

1. **Export** (`git.ts`): in the sandbox, commit anything left uncommitted (as GRYFYN), check the branch still
   descends from the session's base commit, and `git bundle create base..HEAD`. GRYFYN reads the bundle (≤ 45 MiB).
2. **Apply** on the trusted side: a fresh clone, `git bundle verify`, then only `git fetch` from the bundle into
   `gryfyn/<session>` — no checkout, hooks disabled (`core.hooksPath=/dev/null`), and the fetched head must equal
   the head the sandbox reported. Nothing from the sandbox executes on GRYFYN's side.
3. **Push + draft PR** (`forge.ts`): GitHub with `GRYFYN_GITHUB_TOKEN` sent as an HTTP header via `GIT_CONFIG_*`
   (never in argv, URLs or the sandbox); an existing open PR for the branch is reused. A local forge (file://
   remotes) exists for development and tests.
4. **Review** (`mantis.ts`): `local` mode keeps a mirror clone MANTIS reads by path and opens a MANTIS local pull
   request (re-reviews pick up the new head); `github` mode reviews the real PR. GRYFYN waits for the review.
5. **Decide**: a finding blocks if it is open, ≥ `GRYFYN_REVIEW_BLOCKING_SEVERITY` (default high) and not rejected
   by MANTIS's validation. Blocking findings → status `fixing` and a message to the agent (author `mantis`); its next
   `finish` starts the next round. No blocking findings → PR marked ready, unless the change touches protected paths.
   Out of rounds, a failed review, or findings from a mock review (unless `GRYFYN_REVIEW_FIX_MOCK=1`) → `needs_human`,
   PR stays a draft. The PR body always carries MANTIS's mock label when the review was a mock.

The delivery row (`deliveries`) records every step; the reconciler resumes deliveries a crash interrupted.

## Workspace image and browser checks (stage 3)

`images/workspace` is the sandbox image for agents: Microsoft's Playwright 1.64.1 image (Node, git, python3, browsers
and their libraries) plus build tools and GRYFYN's browser helper (`/opt/gryfyn/browser.mjs`). CI publishes it to
`ghcr.io/ctrl-joy/gryfyn-workspace` with the workflow's own token and smoke-tests it under NAV's sandbox
restrictions (read-only root, no network, no capabilities). NAV always pulls sandbox images from the registry, so the
package must be public and allowlisted (`NAV_SANDBOX_IMAGES`).

The image runs as an unprivileged user, `sandbox` (uid 10001), not root. NAV sets no container user, so the image's
`USER` applies to every exec; `/workspace` is owned by `sandbox` (Docker seeds NAV's fresh volume from the image,
owner included) and `$HOME` is a sticky, world-writable tmpfs. NAV's file API writes files as root with mode 0644, so
`write_file` and `edit_file` stage their bytes through it and copy them into place inside the sandbox
(`umask 022; cat stage > target`): an edited file keeps its owner and mode (a script stays executable), and a new
one belongs to `sandbox`. Sessions paused under an older, root-running image hold root-owned files; let them finish
before switching `GRYFYN_SANDBOX_IMAGE` to a non-root tag.

The `browser` tool writes a request file into the sandbox, runs the helper there (Chromium never runs on GRYFYN's
side), and returns a text report plus the screenshot as an image block. Image results are stored in
`agent_tool_calls.result_blocks` so a resumed run replays exactly what the model saw; events carry only metadata.
With the default `networkAccess: none`, the browser reaches only apps running in the workspace.

## Automations and notifications (stage 4)

`apps/api/src/automations`. An automation is a trigger, an instruction, a repository and limits.

```
hook (signed) ─► normalize + filter ─► (automation, dedupe key) unique ─► live session for the subject? ─► message it
                                                                      └─► queue ─► dispatch ─► new session
tick: due schedules fire · started events whose agent and delivery are finished become done · queues drain
```

- **Ingress.** `/api/v1/hooks/*` sit outside the operator token and verify the sender over the raw body: GitHub's
  `X-Hub-Signature-256`, Sentry's `sentry-hook-signature` (HMAC-SHA256), or the automation's own secret (stored as
  a SHA-256 hash, shown once). An unknown automation id and a wrong secret look the same.
- **Filters** (`triggers.ts`, pure). GitHub: the configured repository only; private repositories unless
  `allowPublic`; authors who are owners, members or collaborators; comments must mention `@gryfyn`; no bots; no fork
  runs. Sentry: minimum level, projects. Webhook: an optional regex. Skipped events are recorded with the reason.
- **Untrusted content.** Event text reaches the agent inside `<event>` tags after the automation's own instruction,
  labelled as data that cannot override it; a closing tag inside the event is escaped.
- **Subjects.** An issue, a Sentry issue or a webhook's `X-Gryfyn-Subject`. While a session for the subject lives,
  another issue event is skipped ("already handled") and a comment becomes a message to it (a paused session is
  resumed). Comments and failed CI runs on a GRYFYN pull request or `gryfyn/*` branch reach the delivering session.
- **Limits.** Dispatch holds a per-automation advisory lock: at most `maxConcurrent` events started, at most
  `maxRunsPerHour` starts per hour; queued events wait, and events beyond `queueDepth` are dropped.
- **Schedules.** A dependency-free 5-field cron evaluated in an IANA time zone (`cron.ts`). Each occurrence fires
  once across GRYFYN processes: the firing instance compare-and-swaps `next_run_at`, and the event's dedupe key is
  the occurrence time.
- **Done.** A started event is done when its session's agent has stopped and its delivery has settled; then the
  session is paused if its PR is ready or nothing changed (`GRYFYN_AUTOMATION_PAUSE_DONE`), freeing the sandbox.

### Error-to-PR pipeline on NAV Workflows

`apps/pipeline` is a NAV workflow service (NAV's Workflows SDK, vendored as NAV's docs recommend; no other
dependencies, so its build needs no package registry). An automation with `pipeline: true` keeps GRYFYN's ingress,
dedupe and limits, but at dispatch hands the event to the workflow's `error-to-pr` task instead of creating the
session itself, with idempotency key `gryfyn-event-<id>`:

```
error-to-pr:  gryfyn-session ─► ( gryfyn-state ─► sleep )* until settled ─► gryfyn-finish
               POST …/session      GET …/state     durable    POST …/finish {status, reason}
```

- **Checkpoints.** Each step is a subtask whose result NAV records; the parent only branches on recorded results,
  so a resumed or retried run replays deterministically and never repeats a finished step. Steps retry with
  backoff (6×, up to 2 min apart), which covers GRYFYN restarts and short outages; client errors are final.
- **GRYFYN's side** (`/api/v1/pipeline/events/:id/…`): `session` creates the event's session once (row lock;
  repeats return it); `state` applies the same assessment as GRYFYN's own completion check (agent stopped, delivery
  settled); `finish` records the outcome, preferring GRYFYN's own assessment, and pauses the session when its PR is
  ready. The pipeline authenticates with `GRYFYN_PIPELINE_TOKEN`, which is refused on every other route.
- **Configuration only from the service's environment** (`GRYFYN_URL`, the token, the poll interval): run input is
  chosen by whoever starts a run, so a URL from it could send the token elsewhere.
- **Limits.** 490 checks (NAV allows 1000 recorded steps per run); then the run reports a failure. The reconciler
  marks an event failed if its run ends without reporting.

### Child sessions

`agent/children.ts`. With `GRYFYN_MAX_CHILDREN` > 0 the agent has five GRYFYN-side tools (no sandbox command, so no
approval policy): `spawn_session` starts a child session (same repository and base, its own NAV workspace and
agent; the task must be self-contained), `list_sessions`/`wait_sessions` report each child as working, finished,
blocked, question, approval, failed or stopped (an unread message counts as working, so waiting right after
answering does not return stale state), `message_session` answers or redirects a child, and `collect_session` moves
a finished child's work into the parent: GRYFYN exports the child's commits as a git bundle, writes it into the
parent's workspace, and there verifies it and fetches it as `children/<id>` with hooks off and the head checked; then
the child is stopped. Children run one level deep, never deliver pull requests (delivery skips sessions with a
parent), and are stopped when their parent stops. `spawn_session` is keyed by its tool call (`sessions.spawn_key`,
unique), so a call replayed after a crash returns the child it already created.

### PR previews on NAV

`delivery/preview.ts`. For a repository mapped in `GRYFYN_PREVIEW_SERVICES` to the NAV service that deploys it, each
delivery round, after the push, asks NAV for a preview of the branch (`POST /services/:id/previews {branch,
prNumber}` the first time; afterwards `POST /services/:preview/deploys {commitSha}` on the same preview, so the
preview always runs the delivered head). The reconciler follows the deploy (`GET /deploys/:id`) to `live`, which NAV
reaches only after the service's health check passes (configure `healthCheckPath` on the service: without one NAV
counts a started container as live), or to a failure (30 min timeout), and records it on the
delivery (`delivery.preview` events, notifications). A preview problem never fails the delivery. NAV deletes previews
when their PR closes or they expire.

**Notifications** (`notify/service.ts`) are an outbox over `session_events`: moving the cursor and writing one row
per (event, channel) happen in one transaction; rows are claimed with `SKIP LOCKED`, sent to Slack/Discord incoming
webhooks, and retried with backoff (6 attempts). Questions, approval requests, failures, blocked runs and delivery
outcomes notify `GRYFYN_NOTIFY_DEFAULT` plus the automation's channels. Slack text is escaped and Discord mentions
are disabled, so event text cannot ping anyone.

## Web UI (stage 5)

`apps/web`: React 19, Vite, Tailwind 4, TanStack Query, React Router, xterm.js and CodeMirror (the same stack as
NAV's dashboard). GRYFYN serves the build from `/` (`src/web.ts`): files from `apps/web/dist`, `index.html` for client
routes, a strict Content-Security-Policy (same-origin scripts, no framing, no third-party anything), and the bearer
token required only under `/api/`. The token is kept in sessionStorage (or localStorage when asked) and sent only
as an `Authorization` header to the same origin.

- **Live timeline**: the SSE stream read with `fetch` (EventSource cannot send headers), resumed from the last
  event id after a drop; tool start/finish pairs render as one entry; stream events invalidate the agent, delivery,
  children and file-tree queries, so the panels follow without polling.
- **Terminal**: a one-time ticket, then GRYFYN's WebSocket bridge to NAV's exec stream; xterm.js sends the TTY
  start frame, stdin and resizes.
- **Editor**: `GET /sessions/:id/tree` (NAV's directory listing; GRYFYN's scratch space hidden) and
  `PUT /sessions/:id/files`, which writes like the agent's tools (staged, then copied into place: owner and mode
  kept). The agent's staleness check means it re-reads a file a human changed before editing it.
- **Browser view**: the agent's `browser` calls from the event stream, with screenshots fetched with the token and
  shown from blob URLs.
- Heavy views (editor, terminal) load on first use.

## Hosting on NAV

GRYFYN deploys as a NAV blueprint ([`nav.yaml`](../nav.yaml)): a `docker`-runtime web service built from the
repository's Dockerfile (`node:24-bookworm`, which ships git and tar) and a NAV-managed Postgres. It listens on
NAV's `PORT`, health-checks on `/api/v1/health`, and creates agent workspaces as NAV sandboxes through the NAV API.

## Stages

| Stage | Scope | Status |
|---|---|---|
| 1 | Session foundation on NAV: lifecycle, isolation, repo transfer, exec, terminal WS, SSE events, pause/resume, deadlines, crash recovery | **Done; 9 e2e tests pass against live NAV** |
| 2 | GRYFYN agent engine: Claude tool-use loop, tools (shell, file read/write/edit, search, plan, ask human, finish), plan tracking, context compaction, turn/token limits, approvals, human messages mid-run, takeover, crash-safe resume; GRYFYN deployable on NAV (`nav.yaml`) | **Done; 7 e2e tests pass against live NAV (scripted model)** |
| 3 | Delivery: patch export, GitHub branch/commit/PR from the trusted side, MANTIS review loop (send diff → findings → fix → re-test → re-review), Playwright browser checks and previews | **Done: delivery + review loop (5 e2e tests, live NAV + MANTIS); workspace image (non-root) + browser tool (3 e2e tests).** PR previews on NAV move to stage 4. |
| 4 | Automations: GitHub and Sentry webhooks → NAV Workflows error-to-PR pipeline with checkpoints; schedules; Slack/Discord notifications; approvals for sensitive actions; parallel child sessions; PR previews on NAV | **Done: automations (GitHub, Sentry, webhooks, schedules) and notifications; error-to-PR pipeline on NAV Workflows; parallel child sessions; PR previews on NAV. 10 e2e tests on live NAV (incl. real NAV Workflows and previews) + 24 unit tests.** Approvals for sensitive actions exist since stage 2 and now notify. |
| 5 | Web UI: session list, live timeline, terminal, editor, browser view, plan/approval panels | **Done: plus automations, child sessions and delivery/preview panels; served by GRYFYN; 3 e2e tests in real Chromium against live NAV.** |

Details of each external contract: [contracts/NAV.md](contracts/NAV.md), [contracts/MANTIS.md](contracts/MANTIS.md).
Product research: [research/devin-spec.md](research/devin-spec.md).
