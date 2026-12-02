-- Stage 4: child sessions. spawn_key is the parent's tool call that created the child, so a replayed call after a
-- crash finds the child instead of starting a second one.
ALTER TABLE sessions ADD COLUMN spawn_key text UNIQUE;
CREATE INDEX sessions_parent ON sessions (parent_id) WHERE parent_id IS NOT NULL;
