# Contract: GRYFYN → NAV

Source of truth: NAV `docs/API.md` (Sandboxes, Workflows) and `apps/control/src/agent/sandbox/*`, inspected at
NAV commit `f6ea165`. GRYFYN talks to NAV only through `apps/api/src/nav/client.ts`.

## Auth
`Authorization: Bearer nav_…` API key (NAV → Account → API keys), scoped to one NAV workspace
(`NAV_WORKSPACE_ID`). Needs the `developer` role (create/exec/files/snapshots). Errors are
`{error:{code,message}}`; GRYFYN maps them to `NavError` and returns `502 nav_<code>` (or `429`).

## Endpoints used

| GRYFYN operation | NAV call |
|---|---|
| provision | `POST /workspaces/:ws/sandboxes {name, image, plan, ttlSeconds, networkAccess, env}` |
| resume | same, with `snapshotId` |
| exec | `POST /sandboxes/:id/exec {command, cwd, timeoutSeconds}` → `{exitCode, stdout, stderr, timedOut, …}` |
| terminal | `WS /sandboxes/:id/exec/stream` (proxied byte-for-byte; same frame format) |
| repo upload | `PUT /sandboxes/:id/files?path=` (≤ 50 MiB per file, so GRYFYN sends 45 MiB chunks) |
| pause | `POST /sandboxes/:id/snapshots` then `DELETE /sandboxes/:id` |
| stop / cleanup | `DELETE /sandboxes/:id` (404 treated as already gone) |
| health check | `GET /sandboxes/:id` |

## Guarantees GRYFYN relies on (verified by GRYFYN's e2e tests)
- Docker driver: read-only root filesystem, all capabilities dropped, `no-new-privileges`, memory/CPU/PID limits
  per plan, writable `/workspace` volume, tmpfs `/tmp` and `$HOME=/home/sandbox`.
- `networkAccess: none` → no DNS, no TCP. `egress` → dedicated bridge with host firewall filtering.
- Sandboxes cannot see each other's `/workspace`.
- TTL 60 s – 24 h; NAV deletes expired sandboxes itself.
- Limits: 10 live sandboxes per workspace by default (`workspaces.sandbox_limit`), 8 concurrent commands per
  sandbox, 1 MiB captured stdout/stderr per synchronous exec, exec timeout ≤ 3600 s.

## Operator configuration GRYFYN needs
- `NAV_DRIVER=docker` (the process driver has no isolation; never use it for GRYFYN).
- `NAV_SANDBOX_IMAGES=node:22-bookworm` (or your own image prefix): GRYFYN's workspace image needs `git` and
  `tar`, which NAV's default slim images lack. NAV only pulls allowlisted public images from their registry.

## NAV platform fixes (Ctrl-Joy/nav `gryfyn-platform-fixes`, commit `5525c7b`)

GRYFYN uses these when the NAV has them and falls back otherwise (an older NAV answers "route not found"):

| NAV feature | How GRYFYN uses it |
|---|---|
| `POST /sandboxes/:id/pause` / `/resume` (keeps `/workspace` and `$HOME`, stops the TTL clock) | Pause and resume use it; the snapshot path remains for an older NAV. A resumed sandbox keeps only the TTL it had left, so the session's new deadline is capped at the sandbox's expiry. |
| `ctx.waitForSignal` + `POST /workflow-runs/:id/signal` | With `GRYFYN_PIPELINE_SIGNALS=1` the pipeline waits for GRYFYN's `gryfyn-state` signal (sent once per event, recorded in `signalled_at`) instead of polling; it re-checks at least every 30 minutes. |
| Sandbox `ports` + `POST /sandboxes/:id/previews` | `GRYFYN_SANDBOX_PREVIEW_PORTS`: `GET/POST /api/v1/sessions/:id/previews` returns a sign-in link; the UI's Browser tab opens it; the agent is told to serve on those ports on 0.0.0.0. |
| `allowedHosts` (with `networkAccess: egress`) | `GRYFYN_SANDBOX_ALLOWED_HOSTS`: workspaces reach only those hosts through NAV's egress proxy. |
| File uploads keep owner and mode; `umask 022`; `user` | GRYFYN's staged write still works and stays (it is correct on both). |
| Slugs on `/services/:id`; branch previews without duplicates | `GRYFYN_PREVIEW_SERVICES` may name a service by slug. |
| Image digest cache, Docker Hub fallback, registry mirror and credentials; default health check; configurable open-files limit | Operator settings; nothing for GRYFYN to change. |

Added by Ctrl-Joy/nav#2 (sandbox-followups): `PATCH /sandboxes/:id {ttlSeconds, name}` extends a running sandbox or
sets the TTL a paused one gets on resume; a per-workspace sandbox image allowlist
(`GET`/`PUT /workspaces/:ws/sandbox-images`, admin; off with `NAV_SANDBOX_WORKSPACE_IMAGES=0`) whose defaults include
the git-capable images `buildpack-deps:bookworm-scm`, `node:22-bookworm` and `python:3.13-bookworm`; and
`allowedHosts` now always implies `networkAccess: "egress"`. GRYFYN does not use the TTL extension yet.

## Gaps and how GRYFYN handles them (on a NAV without the fixes)
| Gap | Handling |
|---|---|
| No native pause/resume | Snapshot + delete / create from snapshot. `$HOME` is tmpfs and is not part of a snapshot, so GRYFYN keeps no state there. |
| Sandbox processes run as the image's user; NAV sets none, and its file API writes as root (uid 0, mode 0644) | GRYFYN's workspace image runs as `sandbox` (uid 10001) and owns `/workspace`. The agent's file tools stage bytes through NAV and copy them into place inside the sandbox, so files keep their owner and mode. `node:22-bookworm` still runs as root, mitigated by the capability drop and read-only root. |
| Durable workflows run as a NAV *service* of `type: workflow` | GRYFYN's pipeline (apps/pipeline) is a NAV workflow service; GRYFYN starts runs with `POST /workflows/:id/tasks/error-to-pr/runs` + idempotency keys and reads them with `GET /workflow-runs/:id`. |
| Service containers ask Docker for 65 536 open files | Hosts whose Docker daemon has a lower hard limit cannot start any NAV service (seen in a sandboxed CI container with 20 000). Not a GRYFYN concern on a normal NAV node. |
