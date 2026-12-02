# GRYFYN

An autonomous cloud software engineer. Give GRYFYN a task and a repository; it works in its own isolated cloud
workspace on **NAV**, writes and tests the change, has it reviewed by **MANTIS**, and delivers a pull request.

> Status: **all 5 stages implemented** — sessions, the agent engine, delivery with the MANTIS review loop, browser
> checks, automations (GitHub, Sentry, webhooks, schedules) with Slack/Discord notifications, the error-to-PR pipeline
> on NAV Workflows, parallel child sessions, PR previews on NAV, and the web UI, tested end to end against a live NAV
> (the UI in real Chromium). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

GRYFYN is hosted on NAV too: [`nav.yaml`](nav.yaml) deploys the API and its Postgres as a NAV blueprint. No other
hosting provider is involved.

## What works today
- Sessions with a persistent lifecycle: create → provision → ready, pause/resume (snapshot-backed), stop.
- Isolated NAV workspaces (docker driver): read-only root, no capabilities, resource limits, no network by default.
- Repository brought in from GRYFYN's trusted side — Git credentials never enter the sandbox.
- Command execution with audit events, an interactive terminal over WebSocket, live event stream over SSE with
  `Last-Event-ID` resume.
- Hard session deadlines and a reconciler that recovers from crashes and stops overdue work.
- **Agent engine** (needs `ANTHROPIC_API_KEY`): a Claude tool-use loop with shell, read/write/edit file (with
  staleness checks), search, plan, ask-human and finish tools, all executed inside the NAV workspace. The whole
  conversation and every tool call are stored in Postgres, so a run resumes after a restart without repeating a
  command. Human messages arrive at the next turn; takeover hands the workspace to a human; risky shell commands
  (push, publish, deploy tools, docker, remote DB clients, data uploads) wait for approval; turn and token limits.

- **Delivery**: when the agent finishes, GRYFYN exports its commits from the sandbox as a git bundle, verifies them
  on its own side (no hooks, no checkout), pushes branch `gryfyn/<session>` and opens a **draft** pull request.
  MANTIS reviews it; blocking findings go back to the agent as a message, it fixes and finishes, and GRYFYN
  re-reviews (up to 3 rounds). The PR is marked ready only when no blocking finding remains and the change does not
  touch protected paths (CI workflows); otherwise it stays a draft with the reason.

- **Browser checks**: with the GRYFYN workspace image (`ghcr.io/ctrl-joy/gryfyn-workspace`, built from
  [images/workspace](images/workspace) by CI), the agent gets a `browser` tool: it runs the app in its workspace and
  drives it in headless Chromium, seeing the HTTP status, visible text, console and page errors, failed requests and
  a screenshot (sent to the model as an image). Screenshots stay in the workspace and download through
  `GET /sessions/:id/files`. The workspace image runs the agent as an unprivileged user (uid 10001), not root.

- **Automations**: triggers that start sessions on their own. **GitHub** (signed webhook): issues opened or labeled,
  comments mentioning `@gryfyn`, failed workflow runs. **Sentry** (signed integration webhook): error alerts, with
  the in-app stack trace. **Generic webhooks** (a per-automation secret). **Schedules** (cron in any time zone, or a
  single run). Redeliveries are deduplicated; a later event about the same issue goes to the session already working
  on it as a message (a comment or CI failure on a GRYFYN pull request reaches the session that opened it); each
  automation has a concurrency cap, an hourly cap and a bounded queue. Event content reaches the agent only as
  fenced, untrusted data, and GitHub triggers ignore public repositories and non-collaborators unless told otherwise.
- **Error-to-PR pipeline on NAV Workflows** ([apps/pipeline](apps/pipeline)): automations with `pipeline: true`
  (typically Sentry) hand each event to a NAV workflow run that creates the session, waits for the agent, delivery
  and MANTIS review with durable sleeps, and reports the outcome. Every step is recorded and retried by NAV, so the
  run survives GRYFYN restarts and outages without starting a second session or reporting twice.
- **Child sessions**: for a large task the agent can split work between parallel child sessions (`spawn_session`),
  each its own agent in its own NAV workspace, wait for them, answer their questions, and collect each child's
  commits into its own repository as a branch (`collect_session`, a verified git bundle; no network in either
  workspace), then merge and verify. Children never open pull requests, cannot start children, and stop with their
  parent; at most `GRYFYN_MAX_CHILDREN` (default 4) at a time.
- **PR previews on NAV**: for a repository NAV deploys (`GRYFYN_PREVIEW_SERVICES`), every delivered branch is
  deployed as a NAV preview of that service, and later rounds redeploy the same preview with the new head. GRYFYN
  reports when the preview is live (NAV's health check passed) or failed, in the delivery and as a notification.
- **Notifications** to Slack and Discord: questions, approval requests, failures and delivery outcomes, from an
  outbox that survives restarts and never sends twice.

- **Web UI** (`apps/web`, served by GRYFYN at `/`): sign in with the API token; sessions list and new session;
  per session a live timeline (agent messages, tool calls with their output, questions, approvals, human actions,
  delivery), plan, approval and question panels, a message composer, agent and session controls, a live terminal
  (xterm.js), a file editor (CodeMirror) whose saves keep file owner and mode, the agent's browser checks with their
  screenshots, and child sessions; automations with their event log, "run now" and webhook secrets.

### Without an Anthropic API key
GRYFYN runs standalone without a key: sessions, NAV workspaces, exec, the terminal, events, pause/resume and the
human message inbox all work, and `GET /sessions/:id/agent` reports `available: false`. Only the autonomous agent
needs a model. Set `ANTHROPIC_API_KEY` and restart to enable it; messages sent before then are delivered.

## Run it

Requirements: Node 24+, PostgreSQL, and a NAV control plane running with `NAV_DRIVER=docker` and
`NAV_SANDBOX_IMAGES=node:22-bookworm` (see [docs/contracts/NAV.md](docs/contracts/NAV.md)).

```bash
npm install
```

```bash
cp .env.example .env    # fill in GRYFYN_DATABASE_URL, GRYFYN_API_TOKEN, NAV_URL, NAV_TOKEN, NAV_WORKSPACE_ID
```

```bash
npm run build           # the web UI (apps/web → apps/web/dist), served by the API at /
```

```bash
npm run dev             # API and UI on http://127.0.0.1:4100 (API under /api/v1)
```

For UI development, `npm run dev:web` serves the UI with hot reload on http://127.0.0.1:5190 and proxies `/api` to the
API (`GRYFYN_DEV_API`, default http://127.0.0.1:4100).

```bash
curl -s -H "Authorization: Bearer $GRYFYN_API_TOKEN" -H 'content-type: application/json' \
  -d '{"prompt":"explore the repo","repoUrl":"https://github.com/<owner>/<repo>"}' \
  http://127.0.0.1:4100/api/v1/sessions
```

## API
All routes take `Authorization: Bearer <GRYFYN_API_TOKEN>`; errors are `{error:{code,message}}`.

| Method | Path | |
|---|---|---|
| POST | `/api/v1/sessions` | `{prompt, title?, repoUrl?, repoRef?}` → 201 `Session` (provisioning starts in the background) |
| GET | `/api/v1/sessions` | `?status=a,b&limit=&before=&parent=<id>&top=1` |
| GET | `/api/v1/sessions/:id` | |
| GET | `/api/v1/sessions/:id/events` | `?after=<eventId>&limit=` |
| GET | `/api/v1/sessions/:id/stream` | SSE; honours `Last-Event-ID` |
| POST | `/api/v1/sessions/:id/exec` | `{command, cwd?, timeoutSeconds?}` → exit code, stdout, stderr |
| POST | `/api/v1/sessions/:id/pause` · `/resume` · `/stop` | |
| POST | `/api/v1/sessions/:id/terminal-ticket` | one-time, 60 s ticket for `WS /api/v1/sessions/:id/terminal?ticket=` |
| GET | `/api/v1/sessions/:id/agent` | `{available, model, activeRun, runs, plan, approvals, pendingQuestion}` |
| POST | `/api/v1/sessions/:id/messages` | `{body, author?}` → 202; delivered at the next turn, or starts a follow-up run |
| POST | `/api/v1/sessions/:id/agent/start` | start the agent (when `GRYFYN_AGENT_AUTOSTART=0`); 503 without a model |
| POST | `/api/v1/sessions/:id/takeover` | agent stops at the next boundary and hands the workspace to you |
| POST | `/api/v1/sessions/:id/agent/stop` | end the agent's run; the session stays up |
| POST | `/api/v1/sessions/:id/approvals/:approvalId` | `{decision: approve\|deny, note?, by?}` |
| GET | `/api/v1/sessions/:id/delivery` | `{delivery}`: status, round, branch, head, pull request, latest MANTIS review, preview |
| POST | `/api/v1/sessions/:id/deliver` | deliver now (e.g. after you committed in the terminal) → 202 |
| GET | `/api/v1/sessions/:id/files?path=` | download a file from `/workspace` (screenshots, logs), served as data |
| GET · PUT | `/api/v1/sessions/:id/tree?path=` · `/files?path=` | list a workspace directory · save a file `{content}` (owner and mode kept) |
| GET · POST | `/api/v1/automations` | list · create `{name, trigger, prompt, repoUrl?, repoRef?, notify?, maxConcurrent?, maxRunsPerHour?, queueDepth?}` → `{automation, secret}` (a webhook's secret is shown once) |
| GET · PATCH · DELETE | `/api/v1/automations/:id` | |
| GET | `/api/v1/automations/:id/events` | what happened to each event: queued, started, messaged, done, skipped (and why), dropped, failed |
| POST | `/api/v1/automations/:id/run` · `/rotate-secret` | run now (limits still apply) · new webhook secret |
| POST · GET · POST | `/api/v1/pipeline/events/:id/session` · `/state` · `/finish` | the pipeline's API; also accepts `GRYFYN_PIPELINE_TOKEN`, which works nowhere else |
| POST | `/api/v1/hooks/github` · `/hooks/sentry` · `/hooks/automations/:id` | inbound hooks; signed (`X-Hub-Signature-256`, `sentry-hook-signature`) or `Authorization: Bearer <secret>`, no API token |

Trigger examples: `{"type":"github","repo":"acme/app","events":["issues.opened","issue_comment.created","workflow_run.failed"],"labels":["gryfyn"]}`,
`{"type":"sentry","projects":["web"],"minLevel":"error"}`, `{"type":"webhook","filter":"\"status\":\\s*\"failed\""}`,
`{"type":"schedule","cron":"30 2 * * 1-5","timezone":"Europe/Berlin"}`.

## Deploy on NAV
1. In NAV, create an API key (Account → API keys) with the developer role in the workspace GRYFYN should use for
   agent sandboxes, and allow GRYFYN's workspace image: `NAV_SANDBOX_IMAGES=node:22-bookworm` on the NAV agent.
2. Create a blueprint from this repository: Dashboard → Blueprints, or
   `POST /api/v1/workspaces/:ws/blueprints {"name":"gryfyn","repoUrl":"https://github.com/Ctrl-Joy/gryfyn","branch":"main"}`.
   It creates the `gryfyn-db` Postgres and the `gryfyn` web service (built from the [Dockerfile](Dockerfile)).
   For browser checks, use the workspace image: allow it on NAV (`NAV_SANDBOX_IMAGES=ghcr.io/ctrl-joy/gryfyn-workspace`)
   and set `GRYFYN_SANDBOX_IMAGE=ghcr.io/ctrl-joy/gryfyn-workspace:pw1.64.1` (published from `main`). The GHCR package
   must be public: NAV pulls sandbox images anonymously.
3. Set the unsynced variables on the `gryfyn` service: `NAV_URL`, `NAV_TOKEN`, `NAV_WORKSPACE_ID`; for the agent,
   `ANTHROPIC_API_KEY`; for delivery, `GRYFYN_GITHUB_TOKEN`; for review, `GRYFYN_MANTIS_URL` and
   `GRYFYN_MANTIS_TOKEN`; for automations, `GRYFYN_GITHUB_WEBHOOK_SECRET` and/or `GRYFYN_SENTRY_CLIENT_SECRET`, and
   `GRYFYN_NOTIFY_CHANNELS` for notifications. The blueprint also creates the `gryfyn-pipeline` workflow service
   (apps/pipeline) and a shared, generated `GRYFYN_PIPELINE_TOKEN`; nothing to set for it. `GRYFYN_API_TOKEN` is generated; read it from the service's environment.

> MANTIS service tokens (`Authorization: Bearer mantis_…`, created with `POST /api/org/api-tokens`) let a deployed
> GRYFYN call MANTIS; or run MANTIS as a private NAV service next to GRYFYN and use its dev login over the private
> network. See [the MANTIS contract](docs/contracts/MANTIS.md).

## Tests
End-to-end tests run against real NAV sandboxes and real Postgres. The only stand-in is the model in the stage 2
suite: a scripted client that returns fixed tool calls, so the engine's mechanics are tested deterministically and
without API cost. Tests are skipped unless the NAV and database variables are set; the MANTIS review tests also need
`GRYFYN_TEST_WORKSPACE_IMAGE` for the browser tests, and
`GRYFYN_TEST_PIPELINE_HOST` for the pipeline test (the address NAV's workflow containers reach this host at, e.g. the
Docker bridge gateway `172.17.0.1`; NAV builds apps/pipeline from a local git server), and
`GRYFYN_TEST_MANTIS_URL` (a MANTIS with `MANTIS_AUTH_MODE=dev` and `MANTIS_LOCAL_REPO_ROOTS=/tmp/gryfyn-review-mirror`).

`npm test` first installs apps/pipeline's own dependencies (the root `pretest` script), because apps/pipeline is not
an npm workspace.

```bash
npm test
```
