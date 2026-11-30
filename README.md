# GRYFYN

An autonomous cloud software engineer. Give GRYFYN a task and a repository; it works in its own isolated cloud
workspace on **NAV**, writes and tests the change, has it reviewed by **MANTIS**, and delivers a pull request.

> Status: **stages 1–2 of 5.** The session foundation and GRYFYN's own agent engine are implemented and tested end
> to end against a live NAV (the engine's tests use a scripted model; the live-Claude test needs `ANTHROPIC_API_KEY`).
> PR delivery with MANTIS review (stage 3), automations (stage 4) and the web UI (stage 5) are next.
> See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What works today
- Sessions with a persistent lifecycle: create → provision → ready, pause/resume (snapshot-backed), stop.
- Isolated NAV workspaces (docker driver): read-only root, no capabilities, resource limits, no network by default.
- Repository brought in from GRYFYN's trusted side — Git credentials never enter the sandbox.
- Command execution with audit events, an interactive terminal over WebSocket, live event stream over SSE with
  `Last-Event-ID` resume.
- Hard session deadlines and a reconciler that recovers from crashes and stops overdue work.
- GRYFYN's agent engine: plans, reads, edits, runs tests and commits inside the workspace; human approval for risky
  commands; messages mid-run, takeover and stop; turn/token limits; runs resume after a crash.

## Deploy on NAV

GRYFYN is hosted on NAV (`Dockerfile` + `nav.yaml` blueprint with NAV-managed Postgres) and uses NAV for its agent
workspaces. Step by step: [docs/deploy-nav.md](docs/deploy-nav.md).

## Run it locally

Requirements: Node 24+, PostgreSQL, and a NAV control plane running with `NAV_DRIVER=docker` and
`NAV_SANDBOX_IMAGES=node:22-bookworm` (see [docs/contracts/NAV.md](docs/contracts/NAV.md)).

```bash
npm install
```

```bash
cp .env.example .env    # fill in GRYFYN_DATABASE_URL, GRYFYN_API_TOKEN, NAV_*, and ANTHROPIC_API_KEY for the agent
```

```bash
npm run dev             # API on http://127.0.0.1:4100/api/v1
```

```bash
curl -s -H "Authorization: Bearer $GRYFYN_API_TOKEN" -H 'content-type: application/json' \
  -d '{"prompt":"explore the repo","repoUrl":"https://github.com/<owner>/<repo>"}' \
  http://127.0.0.1:4100/api/v1/sessions
```

## API (stage 1)
All routes take `Authorization: Bearer <GRYFYN_API_TOKEN>`; errors are `{error:{code,message}}`.

| Method | Path | |
|---|---|---|
| POST | `/api/v1/sessions` | `{prompt, title?, repoUrl?, repoRef?}` → 201 `Session` (provisioning starts in the background) |
| GET | `/api/v1/sessions` | `?status=a,b&limit=&before=` |
| GET | `/api/v1/sessions/:id` | |
| GET | `/api/v1/sessions/:id/events` | `?after=<eventId>&limit=` |
| GET | `/api/v1/sessions/:id/stream` | SSE; honours `Last-Event-ID` |
| POST | `/api/v1/sessions/:id/exec` | `{command, cwd?, timeoutSeconds?}` → exit code, stdout, stderr |
| POST | `/api/v1/sessions/:id/pause` · `/resume` · `/stop` | |
| POST | `/api/v1/sessions/:id/terminal-ticket` | one-time, 60 s ticket for `WS /api/v1/sessions/:id/terminal?ticket=` |
| POST | `/api/v1/sessions/:id/messages` | `{body}` → 202 queued for the running agent, or 201 starts a new run |
| POST | `/api/v1/sessions/:id/agent/start` · `/agent/stop` · `/takeover` | start (autostart off), stop now, take over after the current step |
| GET | `/api/v1/sessions/:id/runs` · `/plan` · `/transcript` · `/approvals?status=` | |
| POST | `/api/v1/approvals/:id` | `{decision: approve\|deny, note?}` |

## Tests
End-to-end tests run against real NAV sandboxes, real Postgres and real git. The agent-engine tests replace only the
model with a scripted test double (`apps/api/test/scripted-model.ts`), so they verify the engine's mechanics, not the
model; `agent.live.test.ts` runs the real model when `ANTHROPIC_API_KEY` is set. Tests needing NAV are skipped unless
the NAV and database variables are set.

```bash
npm test
```
