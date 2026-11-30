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

## Gaps and how GRYFYN handles them
| Gap | Handling |
|---|---|
| No native pause/resume | Snapshot + delete / create from snapshot. `$HOME` is tmpfs and is not part of a snapshot, so GRYFYN keeps no state there. |
| Sandbox processes run as the image's user; NAV sets none, and its file API writes as root (uid 0, mode 0644) | GRYFYN's workspace image runs as `sandbox` (uid 10001) and owns `/workspace`. The agent's file tools stage bytes through NAV and copy them into place inside the sandbox, so files keep their owner and mode. `node:22-bookworm` still runs as root, mitigated by the capability drop and read-only root. |
| Durable workflows run as a NAV *service* of `type: workflow` | GRYFYN's pipeline (apps/pipeline) is a NAV workflow service; GRYFYN starts runs with `POST /workflows/:id/tasks/error-to-pr/runs` + idempotency keys and reads them with `GET /workflow-runs/:id`. |
| Service containers ask Docker for 65 536 open files | Hosts whose Docker daemon has a lower hard limit cannot start any NAV service (seen in a sandboxed CI container with 20 000). Not a GRYFYN concern on a normal NAV node. |
