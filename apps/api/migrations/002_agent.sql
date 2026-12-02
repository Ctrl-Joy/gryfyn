-- Stage 2: the GRYFYN agent engine.

-- One agent run = one autonomous work period inside a session (a session can have several: the first task,
-- then follow-ups after a human message, after a takeover, after an approval).
CREATE TABLE agent_runs (
  id             text PRIMARY KEY,
  session_id     text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status         text NOT NULL CHECK (status IN ('queued','running','waiting_approval','completed','yielded','stopped','failed')),
  stop_reason    text,
  model          text NOT NULL,
  turns          integer NOT NULL DEFAULT 0,
  input_tokens   bigint NOT NULL DEFAULT 0,
  output_tokens  bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  max_turns      integer NOT NULL,
  max_output_tokens bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  ended_at       timestamptz,
  summary        text,
  -- Which process is driving the run, and until when. A run whose lease expired is resumed by the reconciler.
  lease_owner    text,
  lease_until    timestamptz
);
CREATE INDEX agent_runs_session_idx ON agent_runs (session_id, created_at);
-- At most one active run per session.
CREATE UNIQUE INDEX agent_runs_one_active ON agent_runs (session_id) WHERE status IN ('queued','running','waiting_approval');

-- The conversation, exactly as sent to and received from the Messages API. Append-only: preserved thinking
-- requires thinking blocks to be replayed unchanged, so rows are never edited or deleted.
CREATE TABLE agent_messages (
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq         integer NOT NULL,
  run_id      text REFERENCES agent_runs(id) ON DELETE SET NULL,
  role        text NOT NULL CHECK (role IN ('user','assistant')),
  content     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);

-- Messages from humans, delivered to the agent at the next turn boundary.
CREATE TABLE agent_inbox (
  id          bigserial PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  author      text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX agent_inbox_pending_idx ON agent_inbox (session_id) WHERE delivered_at IS NULL;

-- Actions that need a human decision before they run.
CREATE TABLE approvals (
  id          text PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  run_id      text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  tool_use_id text NOT NULL,
  kind        text NOT NULL,
  request     jsonb NOT NULL,
  reason      text NOT NULL,
  status      text NOT NULL CHECK (status IN ('pending','approved','denied','expired')) DEFAULT 'pending',
  decided_by  text,
  decision_note text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz
);
CREATE INDEX approvals_pending_idx ON approvals (session_id) WHERE status = 'pending';

-- Human control requests, read by the agent loop at each turn boundary:
-- 'yield' (takeover: finish the current step, then hand the workspace to the human) or 'stop'.
ALTER TABLE sessions ADD COLUMN agent_control text CHECK (agent_control IN ('yield','stop'));

-- The agent's current plan (latest version wins); history is in session_events.
CREATE TABLE agent_plans (
  session_id  text PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  steps       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
