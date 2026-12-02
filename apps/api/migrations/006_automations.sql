-- Stage 4: automations. A trigger (GitHub, Sentry, a generic webhook or a schedule) turns events into sessions.
CREATE TABLE automations (
  id              text PRIMARY KEY,
  name            text NOT NULL,
  enabled         boolean NOT NULL DEFAULT true,
  -- {type:'github', repo, events[], labels[], mention, allowPublic, allowedAuthors[]} | {type:'sentry', projects[], minLevel}
  -- | {type:'webhook', filter} | {type:'schedule', cron, timezone} | {type:'schedule', runAt}
  trigger         jsonb NOT NULL,
  prompt          text NOT NULL,            -- the instruction; the event is appended as untrusted data
  repo_url        text,                     -- github triggers default to the event's repository
  repo_ref        text,
  notify          text[] NOT NULL DEFAULT '{}',   -- channel names from GRYFYN_NOTIFY_CHANNELS
  max_runs_per_hour integer NOT NULL DEFAULT 20 CHECK (max_runs_per_hour BETWEEN 1 AND 1000),
  max_concurrent  integer NOT NULL DEFAULT 2 CHECK (max_concurrent BETWEEN 1 AND 50),
  queue_depth     integer NOT NULL DEFAULT 20 CHECK (queue_depth BETWEEN 0 AND 500),
  secret_hash     bytea,                    -- sha256 of the generic webhook secret (shown once)
  next_run_at     timestamptz,              -- schedules: next fire time; compare-and-swap makes each fire happen once
  last_run_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX automations_due ON automations (next_run_at) WHERE enabled AND next_run_at IS NOT NULL;

-- One row per accepted event. dedupe_key makes redeliveries (and double schedule fires) no-ops.
CREATE TABLE automation_events (
  id              bigserial PRIMARY KEY,
  automation_id   text NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  source          text NOT NULL,            -- github | sentry | webhook | schedule | manual
  kind            text NOT NULL,            -- e.g. issues.opened, event_alert.triggered, schedule.fired
  dedupe_key      text NOT NULL,
  subject         text,                     -- e.g. github:acme/app#12: later events about it message the same session
  status          text NOT NULL CHECK (status IN ('queued','started','messaged','done','skipped','dropped','failed')),
  reason          text,
  title           text NOT NULL,
  body            text NOT NULL,            -- the rendered, size-capped event text given to the agent
  repo_url        text,
  repo_ref        text,
  session_id      text REFERENCES sessions(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  UNIQUE (automation_id, dedupe_key)
);
CREATE INDEX automation_events_queue ON automation_events (automation_id, id) WHERE status = 'queued';
CREATE INDEX automation_events_started ON automation_events (status) WHERE status = 'started';
CREATE INDEX automation_events_subject ON automation_events (automation_id, subject) WHERE subject IS NOT NULL;

-- Notification outbox: a cursor over session_events, and one row per (event, channel), sent at least once.
CREATE TABLE notify_cursor (
  id         integer PRIMARY KEY CHECK (id = 1),
  last_event bigint NOT NULL
);
CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  event_id    bigint NOT NULL,
  session_id  text NOT NULL,
  channel     text NOT NULL,
  text        text NOT NULL,
  status      text NOT NULL CHECK (status IN ('pending','sent','failed')) DEFAULT 'pending',
  attempts    integer NOT NULL DEFAULT 0,
  next_at     timestamptz NOT NULL DEFAULT now(),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  UNIQUE (event_id, channel)
);
CREATE INDEX notifications_pending ON notifications (next_at) WHERE status = 'pending';
