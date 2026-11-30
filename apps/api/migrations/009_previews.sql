-- Stage 4: PR previews on NAV. A delivered branch is deployed as a preview of the repository's NAV service; the
-- delivery row follows that preview's latest deploy.
ALTER TABLE deliveries
  ADD COLUMN preview_service_id text,
  ADD COLUMN preview_deploy_id  text,
  ADD COLUMN preview_url        text,
  ADD COLUMN preview_status     text CHECK (preview_status IN ('deploying','live','failed')),
  ADD COLUMN preview_detail     text,
  ADD COLUMN preview_head       text,
  ADD COLUMN preview_updated_at timestamptz;
CREATE INDEX deliveries_preview_deploying ON deliveries (session_id) WHERE preview_status = 'deploying';
