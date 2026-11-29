-- Sessions: one autonomous task with its own NAV workspace.
CREATE TABLE sessions (
  id              text PRIMARY KEY,
  title           text NOT NULL,
  prompt          text NOT NULL,
  repo_url        text,
  repo_ref        text,
  status          text NOT NULL CHECK (status IN
                    ('pending','provisioning','ready','running','pausing','paused','resuming','stopping','stopped','failed')),
  status_reason   text,
  sandbox_id      text,
  snapshot_id     text,
  parent_id       text REFERENCES sessions(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  ended_at        timestamptz,
  -- Wall-clock deadline for active work; the reconciler stops sessions past it.
  deadline_at     timestamptz NOT NULL
);
CREATE INDEX sessions_status_idx ON sessions (status);
CREATE INDEX sessions_created_idx ON sessions (created_at DESC);

-- Append-only event log. `id` is the global cursor used for SSE Last-Event-ID resume.
CREATE TABLE session_events (
  id          bigserial PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_events_session_idx ON session_events (session_id, id);
