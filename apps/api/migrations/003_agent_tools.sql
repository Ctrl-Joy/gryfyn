-- Stage 2: one row per tool call the agent makes. It lets a run resume exactly where it stopped (after a crash, an
-- approval or a human answer) without re-running a non-idempotent command, and gives the UI a per-call record.
CREATE TABLE agent_tool_calls (
  tool_use_id text PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  run_id      text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  name        text NOT NULL,
  input       jsonb NOT NULL,
  -- started: execution began (a crash here means the outcome is unknown); waiting: needs a human (approval or answer);
  -- done: result is final and is what the model receives.
  status      text NOT NULL CHECK (status IN ('started','waiting','done')),
  result      text,
  is_error    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX agent_tool_calls_session_idx ON agent_tool_calls (session_id, created_at);

CREATE UNIQUE INDEX approvals_tool_use_idx ON approvals (tool_use_id);
