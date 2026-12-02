-- Stage 4 (NAV with workflow signals): when GRYFYN told a pipeline run that its event's outcome may be ready.
ALTER TABLE automation_events ADD COLUMN signalled_at timestamptz;
