-- 0018_scorm_player.sql
-- SCORM 2004 4th Edition and SCORM 1.2 player (master spec 5.3, ADR-026).
--
-- scorm_packages: one row per uploaded ZIP. The ZIP itself is a content_assets row (asset_role
-- SCORM_ZIP, size_bytes = ZIP + unpacked files, so the company quota counts both); the unpacked files
-- live under tenants/{tenant}/scorm/{package}/files/ on the file storage. A package never changes after
-- upload: a new upload is a new package, and each published version keeps the package it froze.
--
-- scorm_runtime_state: the learner's run-time values (cmi.*) for one SCORM attempt, saved on every
-- commit from the player. Summary columns serve the course screen and reports without reading the JSON.
-- Every commit is also written to the hash-chained attempt_events history (event_type scorm.*).

CREATE TABLE scorm_packages (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  course_id CHAR(36) NOT NULL,
  asset_id CHAR(36) NOT NULL,
  scorm_version ENUM('2004','1.2') NOT NULL,
  schema_version VARCHAR(60) NULL,
  title VARCHAR(255) NOT NULL,
  launch_href VARCHAR(1000) NOT NULL,
  manifest JSON NOT NULL,
  file_count INT NOT NULL,
  unpacked_bytes BIGINT NOT NULL,
  zip_sha256 CHAR(64) NOT NULL,
  uploaded_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_scorm_pkg_asset (asset_id),
  KEY idx_scorm_pkg_course (tenant_id, course_id, created_at),
  CONSTRAINT fk_scorm_pkg_asset FOREIGN KEY (asset_id) REFERENCES content_assets(id),
  CONSTRAINT fk_scorm_pkg_course FOREIGN KEY (course_id) REFERENCES courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE scorm_runtime_state (
  attempt_id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  enrollment_id CHAR(36) NOT NULL,
  package_id CHAR(36) NOT NULL,
  cmi JSON NOT NULL,
  completion_status VARCHAR(20) NOT NULL DEFAULT 'unknown',
  success_status VARCHAR(20) NOT NULL DEFAULT 'unknown',
  score_scaled DECIMAL(7,5) NULL,
  progress_measure DECIMAL(7,5) NULL,
  total_seconds INT NOT NULL DEFAULT 0,
  last_exit VARCHAR(20) NULL,
  commit_count INT NOT NULL DEFAULT 0,
  -- Sessions whose time was already added to total_seconds (the last few), so a repeated terminate counts once.
  counted_sessions JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_scorm_state_enrollment (enrollment_id),
  CONSTRAINT fk_scorm_state_attempt FOREIGN KEY (attempt_id) REFERENCES attempts(id),
  CONSTRAINT fk_scorm_state_package FOREIGN KEY (package_id) REFERENCES scorm_packages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
