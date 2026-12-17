-- 0007_content_studio_tests.sql
-- Content Studio Part 2: question bank, Quiz and Practice Test attempts, attempt limits
-- and server-measured viewing (spec section 5, ADR-013).

-- Question bank: hints, author and last change.
ALTER TABLE question_bank_items
  ADD COLUMN hint TEXT NULL AFTER explanation,
  ADD COLUMN created_by CHAR(36) NULL AFTER tags,
  ADD COLUMN updated_by CHAR(36) NULL AFTER created_by,
  ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) AFTER created_at,
  ADD KEY idx_qbi_tenant (tenant_id, deleted_at, created_at);

-- Allowed attempts per employee (decision U6). NULL = unlimited. Starts as the version's limit.
ALTER TABLE enrollments
  ADD COLUMN allowed_attempts INT NULL AFTER progress_pct;

UPDATE enrollments e
  JOIN course_versions v ON v.id = e.course_version_id
   SET e.allowed_attempts = v.max_attempts;

-- The questions drawn for an attempt, with option order, so a reload shows the same test.
ALTER TABLE attempts
  ADD COLUMN draw JSON NULL AFTER question_order,
  ADD KEY idx_attempt_deadline (status, deadline_at);

-- Viewing measured on the server, one row per enrollment and file.
CREATE TABLE asset_progress (
  enrollment_id CHAR(36) NOT NULL,
  asset_id CHAR(36) NOT NULL,
  seconds_credited INT NOT NULL DEFAULT 0,
  units_seen JSON NOT NULL,              -- video: seconds watched as ranges; PDF: seconds per page; Markdown: reached end
  percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  last_report_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (enrollment_id, asset_id),
  CONSTRAINT fk_ap_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id),
  CONSTRAINT fk_ap_asset FOREIGN KEY (asset_id) REFERENCES content_assets(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Changing an employee's allowed attempts (decision U6).
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'attempt:limit')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN', 'MANAGER')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"attempt:limit"');
