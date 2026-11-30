-- Stage 4: the error-to-PR pipeline on NAV Workflows. A pipeline automation hands each started event to a NAV
-- workflow run, which drives the session through checkpoints and reports back.
ALTER TABLE automations ADD COLUMN pipeline boolean NOT NULL DEFAULT false;
ALTER TABLE automation_events ADD COLUMN workflow_run_id text;
CREATE INDEX automation_events_workflow ON automation_events (workflow_run_id) WHERE workflow_run_id IS NOT NULL;
