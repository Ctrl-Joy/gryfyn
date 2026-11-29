# GRYFYN

An autonomous cloud software engineer. Give GRYFYN a task and a repository; it works in its own isolated cloud
workspace on **NAV**, writes and tests the change, has it reviewed by **MANTIS**, and delivers a pull request.

> Status: **stage 1 of 5** — the session foundation is implemented and tested end to end against a live NAV.
> The agent engine (stage 2), PR delivery with MANTIS review (stage 3), automations (stage 4) and the web UI
> (stage 5) are next. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What works today
- Sessions with a persistent lifecycle: create → provision → ready, pause/resume (snapshot-backed), stop.
- Isolated NAV workspaces (docker driver): read-only root, no capabilities, resource limits, no network by default.
- Repository brought in from GRYFYN's trusted side — Git credentials never enter the sandbox.
- Command execution with audit events, an interactive terminal over WebSocket, live event stream over SSE with
  `Last-Event-ID` resume.
- Hard session deadlines and a reconciler that recovers from crashes and stops overdue work.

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

## Tests
End-to-end tests run against real NAV sandboxes and real Postgres; nothing is mocked. They are skipped unless the
NAV and database variables are set.

```bash
npm test
```
