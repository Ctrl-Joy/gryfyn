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
pending → provisioning → ready ⇄ running        running = an agent turn is active (stage 2)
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

## Stages

| Stage | Scope | Status |
|---|---|---|
| 1 | Session foundation on NAV: lifecycle, isolation, repo transfer, exec, terminal WS, SSE events, pause/resume, deadlines, crash recovery | **Done; 9 e2e tests pass against live NAV** |
| 2 | GRYFYN agent engine: tool-use loop on the Messages API, tools in the NAV workspace, plan tracking, approvals, human messages mid-run, takeover, stop, limits, lease-based crash resume | **Engine done; 6 engine e2e + 5 unit tests pass. Live-Claude test written, not yet run (needs `ANTHROPIC_API_KEY` in the session)** |
| — | Hosting on NAV: `Dockerfile`, `nav.yaml` (web service + NAV Postgres + disk) — [deploy-nav.md](deploy-nav.md) | **Done**: blueprint validates and syncs, NAV builds the image and creates the DB; the NAV-built image runs a full session against NAV Postgres and NAV Sandboxes. NAV starting the container was not verifiable on the test host (file-limit issue, see the guide). |
| 3 | Delivery: patch export, GitHub branch/commit/PR from the trusted side, MANTIS review loop (send diff → findings → fix → re-test → re-review), Playwright browser checks and previews | |
| 4 | Automations: GitHub and Sentry webhooks → NAV Workflows error-to-PR pipeline with checkpoints; schedules; Slack/Discord notifications; approvals for sensitive actions; parallel child sessions | |
| 5 | Web UI: session list, live timeline, terminal, editor, browser view, plan/approval panels | |

## Agent engine (stage 2)

`apps/api/src/agent/`. GRYFYN owns its loop (no hosted agent service) because it must persist every turn, run tools
in NAV, pause for approvals and yield to humans.

- **Model**: Claude Opus 5.5 (`GRYFYN_AGENT_MODEL`), adaptive thinking, effort `high`, streaming. Byte-stable system
  prompt and tool list with prompt caching; server-side compaction at 150k input tokens; server-side refusal
  fallbacks (`fallbacks: "default"`, disable with `GRYFYN_AGENT_FALLBACKS=off`).
- **Tools** (all executed in the session's NAV sandbox, paths confined to `/workspace`): `shell`, `read_file`,
  `write_file`, `edit_file` (refuses to edit a file not read, or changed since read), `search`; loop-handled
  `update_plan`, `ask_human`, `finish`. Results are capped at 30k characters.
- **Transcript**: append-only `agent_messages`, replayed exactly (thinking blocks included) each turn.
- **Approvals**: shell commands that push, publish, deploy, run containers, reach remote databases, delete outside the
  workspace or upload data pause the run (`waiting_approval`) until a human approves or denies; a denial is
  returned to the model as an error. Operators add rules with `GRYFYN_APPROVAL_PATTERNS`.
- **Human control**: messages are delivered at the next turn boundary; takeover lets the current step finish, then
  hands the workspace (exec, terminal) to the human; a new message resumes the same conversation; stop aborts now.
- **Limits**: turns (150), output tokens (2M) per run, the session deadline, per-command timeouts.
- **Durability**: a run is driven by the process holding its lease (renewed every turn and during long tools); writes
  are conditional on the lease, and the reconciler resumes runs whose lease expired. A non-idempotent tool that was
  in flight when a process died is reported to the model as "effect unknown", never re-run.

Details of each external contract: [contracts/NAV.md](contracts/NAV.md), [contracts/MANTIS.md](contracts/MANTIS.md).
Product research: [research/devin-spec.md](research/devin-spec.md).
