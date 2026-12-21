-- 0020_directory_sync.sql
-- Google Directory sync (ADR-027, master spec 9.2). Off unless GOOGLE_DIRECTORY_SYNC=true.
-- departments.google_org_unit_path (0001) links a department to a Google org unit; nothing new is needed there.
-- Each sync run is a preview first; applying it is a separate step. The directory answer is kept in
-- `snapshot` only while the preview can still be applied, then cleared (it holds names and emails).
CREATE TABLE directory_sync_runs (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  trigger_type ENUM('MANUAL','NIGHTLY') NOT NULL,
  status ENUM('PREVIEWED','APPLIED','FAILED','REPLACED') NOT NULL,
  started_by CHAR(36) NULL,                 -- NULL: the nightly job
  started_at DATETIME(3) NOT NULL,
  applied_by CHAR(36) NULL,                 -- NULL with applied_at set: applied by the nightly job
  applied_at DATETIME(3) NULL,
  counts JSON NULL,                         -- new, update, unchanged, error, missing, offboard
  snapshot JSON NULL,                       -- the directory people, while the preview can be applied
  error_message VARCHAR(500) NULL,
  KEY idx_dsr_tenant (tenant_id, started_at),
  CONSTRAINT fk_dsr_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_dsr_started_by FOREIGN KEY (started_by) REFERENCES users(id),
  CONSTRAINT fk_dsr_applied_by FOREIGN KEY (applied_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
