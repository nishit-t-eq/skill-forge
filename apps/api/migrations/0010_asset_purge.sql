-- 0010_asset_purge.sql
-- Storage limits and purge (ADR-011 addendum 2026-12-19).
-- The purge job removes the file of an asset deleted more than STORAGE_PURGE_AFTER_DAYS ago that no
-- published version uses, and sets purged_at. The row stays, for the audit trail and history.
-- The company quota sums size_bytes of rows where purged_at IS NULL.

ALTER TABLE content_assets
  ADD COLUMN purged_at DATETIME(3) NULL AFTER deleted_at,
  ADD KEY idx_asset_purge (purged_at, deleted_at),
  ADD KEY idx_asset_quota (tenant_id, purged_at);
