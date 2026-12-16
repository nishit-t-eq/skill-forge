-- 0005_content_studio_foundations.sql
-- Content Studio Part 1 (ADR-011 file storage, ADR-012 drafts, versions and effort scheduling,
-- ADR-014 audit coverage).

-- One editable draft per course. Published versions (course_versions) never change.
CREATE TABLE course_drafts (
  course_id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  module_type ENUM(
    'SCORM_2004',
    'SCORM_12',
    'ASSET_QUIZ',
    'FLASHCARDS',
    'PRACTICE_TEST',
    'HOMEWORK_HELPER',
    'GUIDED_LEARNING',
    'DESCRIPTIVE_EXAM'
  ) NOT NULL,
  config JSON NOT NULL,
  estimated_hours DECIMAL(5,2) NULL,
  passing_score DECIMAL(5,2) NULL,
  max_attempts INT NULL,               -- NULL = unlimited
  time_limit_minutes INT NULL,
  is_proctored BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by CHAR(36) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_draft_tenant (tenant_id),
  CONSTRAINT fk_draft_course FOREIGN KEY (course_id) REFERENCES courses(id),
  CONSTRAINT chk_draft_hours CHECK (estimated_hours IS NULL OR (estimated_hours >= 0.5 AND estimated_hours <= 200)),
  CONSTRAINT chk_draft_attempts CHECK (max_attempts IS NULL OR max_attempts BETWEEN 1 AND 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE course_versions
  ADD COLUMN estimated_hours DECIMAL(5,2) NOT NULL DEFAULT 0.00 AFTER module_type,
  ADD COLUMN change_summary JSON NULL AFTER content_hash,
  ADD COLUMN published_by CHAR(36) NULL AFTER published_at;

-- Assets inside each published version, for fast file access checks.
CREATE TABLE course_version_assets (
  course_version_id CHAR(36) NOT NULL,
  asset_id CHAR(36) NOT NULL,
  PRIMARY KEY (course_version_id, asset_id),
  KEY idx_cva_asset (asset_id),
  CONSTRAINT fk_cva_version FOREIGN KEY (course_version_id) REFERENCES course_versions(id),
  CONSTRAINT fk_cva_asset FOREIGN KEY (asset_id) REFERENCES content_assets(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE content_assets
  ADD KEY idx_asset_library (tenant_id, deleted_at, created_at),
  ADD KEY idx_asset_sha (tenant_id, sha256);

-- Effort-based scheduling stores the calculated finish date.
ALTER TABLE assignments
  ADD COLUMN end_date DATE NULL AFTER start_date;

-- Audit Log page filters.
ALTER TABLE audit_logs
  ADD KEY idx_audit_actor_time (tenant_id, actor_id, created_at),
  ADD KEY idx_audit_resource_time (tenant_id, resource_type, resource_id, created_at),
  ADD KEY idx_audit_tenant_time (tenant_id, created_at);

-- Existing courses get a draft equal to their current published version, so they can be edited.
INSERT INTO course_drafts (course_id, tenant_id, module_type, config, estimated_hours, passing_score, max_attempts,
                           time_limit_minutes, is_proctored, updated_by)
SELECT c.id, c.tenant_id, v.module_type, v.config, NULLIF(v.estimated_hours, 0), v.passing_score, v.max_attempts,
       v.time_limit_minutes, v.is_proctored, c.created_by
  FROM courses c
  JOIN course_versions v ON v.id = c.current_version_id
 WHERE NOT EXISTS (SELECT 1 FROM course_drafts d WHERE d.course_id = c.id);

-- Authoring permission for the content team.
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'content:manage')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"content:manage"');
