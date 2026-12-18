-- 0015_retention_purge.sql
-- Data retention console (ADR-022, master spec 11.2). purge_jobs came with 0001; this adds what a run
-- records (counts, archive file and hash, errors, a heartbeat) and makes "one purge at a time per
-- company" a database rule: active_tenant is the company while a job waits or runs, NULL otherwise,
-- and is unique.

ALTER TABLE purge_jobs
  ADD COLUMN expected_row_count BIGINT NOT NULL DEFAULT 0 AFTER confirmation_phrase,
  ADD COLUMN approx_bytes BIGINT NOT NULL DEFAULT 0 AFTER expected_row_count,
  ADD COLUMN archive_file_name VARCHAR(200) NULL AFTER archive_storage_key,
  ADD COLUMN archive_sha256 CHAR(64) NULL AFTER archive_file_name,
  ADD COLUMN archive_bytes BIGINT NULL AFTER archive_sha256,
  ADD COLUMN error_message VARCHAR(500) NULL AFTER deleted_row_count,
  ADD COLUMN heartbeat_at DATETIME(3) NULL AFTER started_at,
  ADD COLUMN active_tenant CHAR(36) GENERATED ALWAYS AS (CASE WHEN status IN ('QUEUED', 'RUNNING') THEN tenant_id END) STORED,
  ADD UNIQUE KEY uq_purge_one_active (active_tenant),
  ADD KEY idx_purge_tenant_time (tenant_id, created_at),
  ADD KEY idx_purge_queue (status, created_at);

-- Range scans used by the preview and the purge.
ALTER TABLE flashcard_sessions ADD KEY idx_fs_tenant_time (tenant_id, started_at);
ALTER TABLE guided_checkpoint_tries ADD KEY idx_gct_tenant_time (tenant_id, submitted_at);
