# Contract: GRYFYN → MANTIS (implemented in stage 3: `apps/api/src/delivery/mantis.ts`)

Source of truth: MANTIS `docs/architecture.md` §3 and §7 and `crates/mantis-server`, inspected at MANTIS commit
`bca9b31`. MANTIS is reused unchanged except for the one additive item marked below.

## What GRYFYN uses
| Purpose | MANTIS API |
|---|---|
| Register the target repo | `POST /api/repos {provider:"github",owner,name}` (or `{provider:"local",path}` in development) |
| Review a GRYFYN branch before a PR exists | `POST /api/repos/:id/pulls/local {base, head, title, body}` → local PR, then `POST /api/pulls/:id/reviews` |
| Review an opened GitHub PR | automatic through MANTIS's GitHub App webhook (`pull_request` opened/synchronize), or `POST /api/pulls/:id/reviews` |
| Follow progress | `GET /api/reviews/:id/stream` (SSE) or poll `GET /api/reviews/:id` |
| Read findings | `GET /api/reviews/:id` (findings + tasks), `GET /api/findings?repo=&status=` |
| Report outcomes | `PATCH /api/findings/:id {status}`, `POST /api/findings/:id/feedback {kind, comment}` |

## Review loop (stage 3)
1. GRYFYN pushes branch `gryfyn/<session>` (trusted side), asks MANTIS for a review.
2. Findings with severity ≥ configured threshold and MANTIS validation passed become agent tasks; rejected or
   `providers = ["mock:deterministic"]` findings are shown but not auto-fixed without a human.
3. Agent fixes → tests re-run in the sandbox → push → re-review. Capped at N rounds (default 3), then hand to a human.
4. A PR is marked review-ready only when tests pass and no unresolved blocking finding remains.

## Required additive change in MANTIS
MANTIS's API authenticates only with a browser session cookie (`/auth/dev-login` or GitHub OAuth). A service needs a
non-interactive credential. Proposal (additive, no behaviour change for existing users): service API tokens
(`Authorization: Bearer mantis_…`, hashed at rest, org-scoped, revocable). Until it exists, development uses
`MANTIS_AUTH_MODE=dev` + `/auth/dev-login`. This change will be proposed as a separate PR to MANTIS, not made silently.

## Honesty rules GRYFYN inherits
MANTIS labels mock-provider reviews and never reports a sandbox run as passed when Docker is unavailable.
GRYFYN surfaces those labels verbatim and never counts a mock review as a validation pass.

## As implemented (verified against MANTIS `bca9b31`, mock provider)
- List endpoints (`GET /api/repos`, `GET /api/pulls`) return bare JSON arrays.
- `POST /api/repos/:id/pulls/local` → the pull request with `review: {id}`; `POST /api/pulls/:id/reviews` re-reviews
  (local pulls re-resolve the head branch first).
- `GET /api/reviews/:id` → `status` (`queued|running|succeeded|failed|cancelled`), `providers`, `is_mock`,
  `mock_label`, `merge_score`, `findings[]` with `severity` (`critical|high|medium|low|info`), `status`
  (`open|resolved|dismissed|rejected`), `category`, `rule_id`, `location: {path, lines: {start, end}}`, `validation`.
- Local mode needs GRYFYN's mirror directory inside `MANTIS_LOCAL_REPO_ROOTS` on the same filesystem.
- **Production auth:** MANTIS service tokens (Ctrl-Joy/mantis `claude/zen-darwin-m8n5ie`). An org admin creates one
  from a signed-in session with `POST /api/org/api-tokens {name, role: "member"}` (the value is shown once) and sets
  it as `GRYFYN_MANTIS_TOKEN`; GRYFYN sends `Authorization: Bearer mantis_…`. Tokens act as their creator with at
  most the token's role, and are revoked with `DELETE /api/org/api-tokens/:id`.
- **On NAV without a public MANTIS:** MANTIS can run as a NAV *private* service (reachable only inside the
  workspace, e.g. `http://mantis:8080`) with `MANTIS_AUTH_MODE=dev`; GRYFYN then uses `GRYFYN_MANTIS_DEV_LOGIN=1`.
  Public GitHub repositories are reviewed read-only without a MANTIS GitHub App. MANTIS needs pgvector, which NAV's
  managed Postgres does not ship, so it uses its own `pgvector/pgvector:pg17` private service with a disk.
