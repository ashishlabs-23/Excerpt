-- Durable Retention Deletion Jobs queue for tracking and retrying object storage purges
CREATE TABLE IF NOT EXISTS retention_deletion_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  object_key TEXT NOT NULL,
  version_id TEXT,
  target_type TEXT NOT NULL, -- 'clip', 'job', 'source', 'voiceover', 'test'
  db_id TEXT,
  status TEXT NOT NULL DEFAULT 'RETRY', -- 'RETRY', 'DELETED', 'FAILED'
  attempt_count INT NOT NULL DEFAULT 0,
  last_attempt_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_retention_deletion_jobs_status_next 
ON retention_deletion_jobs(status, next_attempt_at);
