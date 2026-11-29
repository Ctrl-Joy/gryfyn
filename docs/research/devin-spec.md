# Devin product research

Summary of **public** Devin documentation (docs.devin.ai, retrieved 2026-11-29 from its published `llms.txt` markdown).
No login, app traffic or client code was used. Bracketed names are the source pages (`a_b.md` = https://docs.devin.ai/a/b).
This informs GRYFYN's feature set; GRYFYN does not copy Devin's branding, UI assets or code.


Bullets cite their source page. "not documented" = absent from the fetched pages.

## 1. End-to-end user journey (task submitted → tested PR delivered)

1. Start an Agent session from the web app; pick a repository and an agent. [get-started_first-run.md]
2. Optionally plan first in Ask mode, then "Send to Devin" to start Agent mode. [work-with-devin_ask-devin.md]
3. Other entry points: Slack or Teams mention, `/devin` PR comment, automation trigger, schedule, CLI `/handoff`, API. [integrations_gh.md] [product-guides_automations.md] [work-with-devin_devin-handoff.md]
4. Session boots a fresh copy of the environment snapshot; latest code pulled. [onboard-devin_environment_blueprints.md]
5. Repo knowledge and `MEMORY.md` loaded as context. [onboard-devin_environment_blueprints.md] [product-guides_memory.md]
6. Devin works in shell, IDE, and browser; Progress tab shows steps. It may spawn child sessions or run a workflow. [work-with-devin_devin-session-tools.md] [work-with-devin_advanced-capabilities.md]
7. Devin commits and opens a PR using the repo's PR template. Author is Devin or the linked user, per "Open PRs as". [integrations_gh.md]
8. CI fixes can be pushed to the same branch (Quick PR example; default CI-watching behaviour not documented). [get-started_first-run.md]
9. Devin Review analyses the PR; the owning session can auto-fix findings. [work-with-devin_devin-review.md]
10. After CI is green and review comments are addressed, Devin records an annotated test video and sends it as an attachment. [work-with-devin_testing-and-recordings.md]
11. Devin proposes a testing skill update as a PR. [work-with-devin_testing-and-recordings.md]
12. Devin answers further PR comments while the session is not archived. [integrations_gh.md]

## 2. Sessions

**Lifecycle and states**
- Formal state machine: not documented. Named states: running, suspended, asleep, archived, ended. [work-with-devin_devin-review.md] [work-with-devin_browser-previews.md]

**Persistence**
- Session changes never write back to the snapshot. [onboard-devin_environment.md]
- Cross-session state: Memory, Skills, Knowledge, "saved for future sessions" secrets, browser profile blueprint updates. [product-guides_memory.md] [product-guides_secrets.md] [work-with-devin_devin-session-tools.md]

**Sleep and resume**
- Machine sleeps when idle; opening a preview wakes it; sleeps about 5 min after the last request. [work-with-devin_browser-previews.md]
- Coordinators can sleep or terminate children, and are woken when a child finishes or asks for input. [work-with-devin_advanced-capabilities.md]
- Stopping a workflow sleeps its children; the run stays resumable. [work-with-devin_dynamic-workflows.md]
- Resume rules for ordinary sessions: not documented.

**Takeover and intervention**
- Stop the session, then use the IDE; pause Devin first to avoid conflicting edits. [work-with-devin_devin-session-tools.md]
- Terminals switch from read-only to writable. [work-with-devin_devin-session-tools.md]
- Side chat (`/btw` or hover menu) asks read-only questions while the main run continues. [work-with-devin_devin-session-tools.md]
- Interactive Browser handles CAPTCHA, MFA, and complex navigation. [work-with-devin_devin-session-tools.md]
- Tell Devin about manual changes when resuming. [work-with-devin_devin-session-tools.md]

**Handoff**
- CLI `/handoff <task>` sends conversation context and the git branch to a cloud session. [work-with-devin_devin-handoff.md]
- Other agents use the Devin API with `DEVIN_API_KEY` and `DEVIN_ORG_ID`. [work-with-devin_devin-handoff.md]

**Slash commands and keywords**
- Org-defined slash commands expand to prompt templates; admins manage them under Settings > Devin > Commands (`ManageOrgSettings`). [work-with-devin_slash-commands.md]
- PR comments: `/devin <prompt>`, `/devin review`, `/devin`. [integrations_gh.md]
- Slack mode keywords: `!lite`, `!ultra`, `!fusion`, `!swe`, `!normal`. [get-started_first-run.md]

## 3. Workspace

**Shell**
- Command list with output preview, copy, and time navigation; linked to progress steps. [work-with-devin_devin-session-tools.md]

**IDE**
- Embedded VS Code with repos loaded; live edits and a diff view; takeover with a writable terminal. [work-with-devin_devin-session-tools.md]

**Browser**
- Interactive Browser under the Browser tab; labelled "Computer" when Computer Use is enabled. [work-with-devin_devin-session-tools.md]
- Cookies persist for the session; "save the browser profile" proposes a blueprint update needing approval. [work-with-devin_devin-session-tools.md]

**Previews**
- URL: `https://<name>--<id>.preview.devinapps.com`; random id; stable across restarts. [work-with-devin_browser-previews.md]
- Access follows session access; previews are private. [work-with-devin_browser-previews.md]
- Multi-port apps: Ports menu; `localhost` calls are routed to exposed ports. [work-with-devin_browser-previews.md]
- Host and Origin headers rewritten to `localhost`; the app cannot register its own service worker. [work-with-devin_browser-previews.md]
- Identity-provider sign-in needs a tunnel (Devin Desktop or `devin forward`). [work-with-devin_browser-previews.md]
- Preview ends when the session is archived or ends. [work-with-devin_browser-previews.md]

**Recordings and computer use**
- Recordings: annotations, auto-zoom, slow-down at key moments; sent as attachments. [work-with-devin_testing-and-recordings.md]
- Computer Use behaviour: not documented beyond the "Computer" tab label.

## 4. Environment

**Machine model**
- Linux VM with repos cloned, tools installed, deps resolved, env vars and secrets set. [onboard-devin_environment.md]
- One active snapshot per org per platform (Linux default; Windows and macOS optional). [onboard-devin_environment.md]

**Setup paths**
- "Set up your environment for this repo" prompt: Devin proposes suggestion cards; user approves; build runs. [onboard-devin_environment_blueprints.md]
- Manual: Settings > Environment > Blueprints; add repos; edit YAML; save triggers a build. [onboard-devin_environment_blueprints.md]
- Git-backed blueprint at `.devin/blueprint.yaml`; GitHub.com can build on each default-branch commit. [onboard-devin_environment_blueprints.md]

**Build order**
- Enterprise then org blueprint (initialize, maintenance); clone repos (up to 10 at once); per-repo initialize and maintenance; post-build; health check; snapshot saved. [onboard-devin_environment_blueprints.md]
- Each step times out after 3 hours. [onboard-devin_environment_blueprints.md]

**Blueprint schema (summary; field-level spec not fetched)**
- Sections: `initialize` (runs at build; saved into snapshot), `maintenance` (runs at build; surfaced at session start, not auto-run), `knowledge` (`name` and `contents` entries; loaded per repo; not run), `post-build` (org and enterprise only; non-zero exit fails build), `clone` (repo only). [onboard-devin_environment_blueprints.md]
- `clone` fields: `ref`, `path`, submodules, LFS, `filter`; all optional. [onboard-devin_environment_blueprints.md]
- Steps have a `name` and either `run` or `uses` (GitHub Actions) with `with:` inputs. [onboard-devin_environment_blueprints.md]
- Non-sensitive env vars: a step's `env` field or `$ENVRC`. [onboard-devin_environment.md]
- Org blueprint is additive; lower levels cannot override higher ones. Monorepos can add per-subdirectory blueprints. [onboard-devin_environment_blueprints.md]
- Full field spec (step types, file attachments): not documented in fetched pages.

**Builds and snapshots**
- Triggers: blueprint save, repo change, secret add, manual, ~24h refresh, Devin suggestion, opt-in default-branch push. One build at a time; new triggers cancel queued builds. [onboard-devin_environment_blueprints.md]
- Statuses: Queued, Building, Success, Partial (usable), Failed, Cancelled. [onboard-devin_environment_blueprints.md]
- Pinning: only success or partial builds under 7 days old; pinned builds skip refresh. [onboard-devin_environment_blueprints.md]

**Secrets in environment**
- Secrets referenced as `$VARIABLE_NAME`; values written by `initialize` persist in the snapshot. [onboard-devin_environment_blueprints.md]

## 5. Repository understanding

**Indexing**
- Repos in the environment auto-index; others are added in Settings > DeepWiki; extra branches on request. Indexing powers Ask Devin and DeepWiki. [onboard-devin_index-repo.md]

**Ask Devin**
- Cited Q&A over the code; Plan mode produces a context-rich prompt for an Agent session. [work-with-devin_ask-devin.md]

**Knowledge (deprecated; migrating to Skills in Plugins)**
- Auto-generated from READMEs and structure; reads `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, and similar, but not general `.md`. [onboard-devin_knowledge-onboarding.md]
- Retrieved by trigger; pinning makes it always available. Sessions list "Accessed Knowledge". [onboard-devin_knowledge-onboarding.md]

**Memory**
- Personal per org; a Git repo of Markdown, with `MEMORY.md` loaded each session and other notes read on demand. [product-guides_memory.md]
- Entries are one-line bullets with `[source; added]` metadata; parallel writes are merged or retried. [product-guides_memory.md]
- Saved: preferences, corrections, decisions, repo gotchas. Not saved: session summaries, task state, secrets. [product-guides_memory.md]
- Automation sessions do not read or write memory. Daily "dreaming" consolidates notes. [product-guides_memory.md]
- Memory files are read-only in the app; changes are requested in-session. [product-guides_memory.md]

**Skills and playbooks**
- Skills: `SKILL.md` in a repo or on the Customize page; invoked with `@skills:<name>`. [product-guides_automations.md]
- Playbooks: Procedure, Specifications, Advice, Forbidden Actions sections; `!macro` attach; versioned; moving to Skills. [product-guides_creating-playbooks.md]

## 6. Planning and execution

**Plans and approval**
- Ask mode is the recommended planning step. [get-started_first-run.md]
- Testing: Devin sends its test plan before executing so the user can course-correct. [work-with-devin_testing-and-recordings.md]
- Approval gate for a general Agent plan: not documented.

**Agent tiers**
- Lite, Normal (default), Ultra, Fusion, SWE-2 and SWE-2.1 (previews), Free (Teams). Admins control availability. [get-started_first-run.md]
- Switchable mid-session; applies from the next message. [get-started_first-run.md]

**Progress**
- Progress tab logs shell, edits, and browser activity; workflow panel shows phases and live agent status. [work-with-devin_devin-session-tools.md] [work-with-devin_dynamic-workflows.md]

**Managed Devins (child sessions)**
- Each child runs in its own VM; coordinator can spawn (prompt, skill, tags, ACU limit), message, monitor ACU, sleep or terminate, and self-schedule checks. [work-with-devin_advanced-capabilities.md]
- Children start without asking unless "Auto-approve child sessions" is turned off. [work-with-devin_advanced-capabilities.md]

**Dynamic workflows**
- Deterministic Python run on Devin's machine; primitives `register_workflow`, `agent`, `pipeline`, `parallel`, `log`. [work-with-devin_dynamic-workflows.md]
- `agent()` takes a prompt and JSON Schema and returns a dict; results feed later prompts. [work-with-devin_dynamic-workflows.md]
- Each agent is a separate VM by default; shared-VM mode uses the orchestrator's working tree. Separate-VM handoffs go through git branches. [work-with-devin_dynamic-workflows.md]
- Calls are keyed by a hash of prompt, schema, and settings; resume replays completed agents. Editing a prompt re-runs it and downstream agents. [work-with-devin_dynamic-workflows.md]
- Run budget 7 days; failed agents are handled by script logic. Runs auto-approve by default. Can be saved as a skill. [work-with-devin_dynamic-workflows.md]

## 7. Testing and review

**Testing**
- "Test the app" button after PR creation; "Pre-approve testing" skips the approval. [work-with-devin_testing-and-recordings.md]
- Phases: setup (read PR, check `.agents/skills/`, log in, request secrets); plan one critical flow; record and execute. [work-with-devin_testing-and-recordings.md]
- Recordings are short sanity checks; exhaustive coverage stays in CI. Failed recordings can be retried. [work-with-devin_testing-and-recordings.md]

**Devin Review: entry points**
- `/devin review` on a GitHub PR or GitLab MR; Devin Review page; PR URL paste; `devinreview.com`; "Analyze" on a session PR card. [work-with-devin_devin-review.md]

**Devin Review: what it checks**
- Bugs (severe or less severe, with failure scenario and fix); flags ("Investigate" or "Informational"). [work-with-devin_devin-review.md]
- Security: injection, auth flaws, secret exposure, SSRF and path traversal, insecure deserialization, missing input validation, weak crypto, transport and cookie flags, insecure defaults. Severities Critical and Warning; CWE ids where applicable. [work-with-devin_devin-review.md]
- Instruction files steer review: `REVIEW.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, and tool rule files. [work-with-devin_devin-review.md]
- Custom reviewers (beta): named checks with urgency levels and rules. Autoapprover (beta): approves or leaves for a human, using intent, code quality, and incident-risk rubric. [work-with-devin_devin-review.md]

**Review workflow**
- Finding states: Needs your attention, Devin is fixing, Fixed, Invalidated. [work-with-devin_devin-review.md]
- Later pushes: incremental review carries findings forward and checks whether they were fixed. [work-with-devin_devin-review.md]
- Auto-fix: owning session fixes what it can, posts one summary review, and returns unfixed findings to the user. [work-with-devin_devin-review.md]
- Stacked PRs (GitHub.com only) get per-layer diffs and atomic stack merge. [work-with-devin_devin-review.md]

## 8. GitHub

**Connection and permissions**
- Admin connects in Settings > Connections > GitHub; All or Select repositories. [integrations_gh.md]
- Read: dependabot alerts, deployments, metadata, packages, security advisories, code and secret scanning, webhooks, and others. [integrations_gh.md]
- Read and write: actions, checks, commit statuses, contents, issues, pull requests, workflows, and others. [integrations_gh.md]
- Org-level permissions are used, not the user's. Permission upgrades need GitHub org admin approval. [integrations_gh.md]

**Identity and attribution**
- "Open PRs as": Devin; User (falls back to Devin); or User only (fails if unlinked). [integrations_gh.md]
- Review findings appear as the Devin bot; user comments appear under the user's identity. [work-with-devin_devin-review.md]
- Devin does not commit or comment for a user without that user's explicit action. [work-with-devin_devin-review.md]

**Commits**
- Commit authoring modes: Devin only, co-authored, you only, Devin as author with you as committer. Per user, or org-wide in enterprise settings. [integrations_gh.md]

**Branches and PRs**
- Devin creates branches and opens PRs with its built-in workflow. Branch naming: not documented. [get-started_first-run.md]
- PR body template search: `devin_pr_template.md` in `PULL_REQUEST_TEMPLATE/`, `docs/`, or `.github/`; then the repo's standard template; then Devin's default. [integrations_gh.md]

**PR comments**
- Responds to comments on PRs its sessions work on, unless archived. [integrations_gh.md]
- `/devin` goes to the owning session if one exists; commenter needs write access and a linked account. [integrations_gh.md]

**CI**
- Devin reads Actions and check results, can rerun workflows, and sets commit statuses. [integrations_gh.md]
- Devin Review posts a "Devin Review" commit status with a configurable passing condition. [work-with-devin_devin-review.md]
- Branch protection is recommended so required checks gate merges. [integrations_gh.md]

## 9. Automations

**Triggers**
- Sources: Slack, Teams, GitHub, GitLab, Linear, Jira, Pylon, Incident.io, PagerDuty, Schedule, Webhook. [product-guides_automations.md]
- Multiple triggers are OR-ed. GitHub triggers default to private repos only. [product-guides_automations.md]
- Admin trigger policies can block source types; schedule and internal triggers are exempt. [product-guides_automations.md]
- Schedules: hourly, daily, weekly, run once, or custom RRULE; each has its own time zone. Run-once disables itself after firing. [product-guides_automations.md]
- Webhooks: HTTPS endpoint plus secret (header preferred); optional regex payload filter; payloads over 200 KB truncated. [product-guides_automations.md]

**Preflight checks**
- LLM filter: yes or no per event; no memory, no tools. [product-guides_automations.md]
- Script (Python, Node, or Bash): runs in a short VM; writes `OUTPUT_FILE` as `run`, `items`, or skip. Has `STATE_FILE` (64 KiB) and `LAST_RUN_FILE`. [product-guides_automations.md]
- Per-run item cap default 10, max 50; deferred items must be emitted again. Script failure stops the event with no retry. [product-guides_automations.md]
- "Run now" bypasses preflight. [product-guides_automations.md]

**Actions**
- Start session (event payload appended), Message session, Triage Devin (persistent Slack monitor with child sessions), Email notification. [product-guides_automations.md] [product-guides_auto-triage.md]

**Auto-triage (legacy; Devin Oncall recommended)**
- Parent monitor with shared scratchpad (routing table, dedupe records); setup prompt; MCP servers such as Datadog and Sentry recommended. [product-guides_auto-triage.md]

**Limits and safeguards**
- Per-session spend limit ($ or ACU); rate limit default 50 runs/hour (150 for Slack triage). [product-guides_automations.md]
- Queueing: concurrency cap and queue depth; events beyond depth are dropped. [product-guides_automations.md]
- Network policy only narrows the security profile. [product-guides_automations.md]

**Configuration fields**
- Triggers, conditions, preflight, action, prompt, skill, tags, spend or ACU limit, rate limit, queue settings, network policy, Slack tool access, email setting, enabled state. [product-guides_automations.md]
- Name field and API schema: not documented in fetched pages.

## 10. Notifications and session insights

**Notifications**
- Automation email: every run, failures only, or successes only. [product-guides_automations.md]
- Legacy schedule email: Always, On failure only (default), Never. [product-guides_scheduled-sessions.md]
- Push or in-app notifications for general session events: not documented.

**Session insights**
- Auto classification at session end (category, languages, tools). L and XL sessions get full analysis at teardown; others on demand. [product-guides_session-insights.md]
- Session size XS to XL; L and XL flagged unhealthy. Metrics: ACU usage, user message count. [product-guides_session-insights.md]
- Issue timeline with impact-rated issues; actionable feedback with an improved prompt and suggested machine or repo changes; knowledge usage marks useful and misleading items. [product-guides_session-insights.md]
- Analysis can be generated via API. [product-guides_session-insights.md]

## 11. Security and approvals

**Secrets**
- Types: key-value, site cookie, TOTP; multi-key deprecated. [product-guides_secrets.md]
- Scopes: organization, personal, repo (blueprint Secrets tab), session, bot. Org secrets are encrypted at rest. [product-guides_secrets.md]
- "Redact value" is on by default; redacted values cannot be shown again. [product-guides_secrets.md]
- Injected per command as env vars; not exported into every shell. [product-guides_secrets.md]
- Session secrets are session-only unless "Save for future sessions" is selected (may be preselected). [product-guides_secrets.md]
- "Require approval before each use" switch on org and personal secrets; off by default. [product-guides_secrets.md]
- Any member can use org secrets; members manage them by default. Enterprise admins can change this. [product-guides_secrets.md]
- Advice: dedicated Devin accounts; 2FA codes only for dedicated accounts. [product-guides_secrets.md]

**Inbound and network**
- Webhooks without the correct secret are rejected; query-string secrets are discouraged. [product-guides_automations.md]
- Slack and webhook input is untrusted; network policy recommended. Public-repo GitHub triggers are opt-in due to prompt-injection risk. [product-guides_auto-triage.md] [product-guides_automations.md]
- Attaching a secret does not grant network access. [product-guides_automations.md]

**Approval gates**
- Auto-approve child sessions and workflows: on by default; can be turned off. [work-with-devin_advanced-capabilities.md] [work-with-devin_dynamic-workflows.md]
- Pre-approve testing: must be turned on to skip "Test the app" approval. [work-with-devin_testing-and-recordings.md]
- Auto-fix: org default plus per-user setting. [work-with-devin_devin-review.md]
- Autoapprover posts real approvals unless Shadow mode is on. [work-with-devin_devin-review.md]

**Permissions**
- Manage secrets, Manage Playbooks, Manage Knowledge, Manage Schedules, Use Devin Sessions: in default member and admin roles. [work-with-devin_advanced-capabilities.md] [product-guides_secrets.md]
