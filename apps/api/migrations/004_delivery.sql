-- Stage 3: delivery. One row per session: the agent's branch, its pull request and the MANTIS review loop.
CREATE TABLE deliveries (
  session_id   text PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  -- exporting → pushing → reviewing → (fixing → exporting …) → ready | needs_human; or no_changes | failed
  status       text NOT NULL CHECK (status IN ('exporting','pushing','reviewing','fixing','ready','needs_human','no_changes','failed')),
  status_reason text,
  round        integer NOT NULL DEFAULT 1,
  max_rounds   integer NOT NULL,
  forge        text,                 -- 'github' | 'local'
  base_ref     text,
  base_sha     text,
  branch       text,
  head_sha     text,
  commits      integer,
  changed_files jsonb,
  protected_changes jsonb NOT NULL DEFAULT '[]',
  pr_number    integer,
  pr_url       text,
  pr_draft     boolean,
  mantis_repo_id text,
  mantis_pull_id text,
  mantis_review_id text,
  review       jsonb,                -- latest review outcome: status, providers, mock, counts, blocking findings
  summary      text,                 -- the agent's finish summary that started this round
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
