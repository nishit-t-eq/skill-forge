-- 0019_written_answers_homework.sql
-- Written answers, Descriptive Exam and Homework (Content Studio Part 4b, ADR-025).
-- * question_bank_items gains the WRITTEN kind; its model answer, box size, minimum words and rubric live
--   in the existing `rubric` JSON column and are frozen into the version at publish.
-- * content_assets gains the role SUBMISSION for Homework hand-in files. They count toward the company
--   quota like every other file and are never listed in the asset library.
-- * attempts.result_note holds "Returned" for Homework returned for changes. 0017 did not add it.
-- * attempt_rubric_scores keeps the draft points the server suggested and the final points a person gave.
-- * attempt_files links hand-in files to an attempt. A returned Homework's files are linked again to the
--   next attempt, not copied on disk.

ALTER TABLE question_bank_items
  MODIFY COLUMN question_type ENUM('MCQ_SINGLE','MCQ_MULTI','TRUE_FALSE','SHORT_ANSWER','DESCRIPTIVE','CODE','FILE_UPLOAD','WRITTEN') NOT NULL;

ALTER TABLE content_assets
  MODIFY COLUMN asset_role ENUM('PRIMARY_CONTENT','SUPPLEMENTAL','SCORM_ZIP','VIDEO','PDF','DOC','IMAGE','SUBMISSION') NOT NULL;

ALTER TABLE attempts
  ADD COLUMN result_note VARCHAR(40) NULL AFTER grader_notes;

CREATE TABLE attempt_rubric_scores (
  attempt_id CHAR(36) NOT NULL,
  question_key VARCHAR(64) NOT NULL,
  item_key VARCHAR(12) NOT NULL,
  draft_points DECIMAL(6,2) NOT NULL,
  final_points DECIMAL(6,2) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (attempt_id, question_key, item_key),
  CONSTRAINT fk_ars_attempt FOREIGN KEY (attempt_id) REFERENCES attempts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE attempt_files (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  attempt_id CHAR(36) NOT NULL,
  asset_id CHAR(36) NOT NULL,
  sort_order INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_attempt_file (attempt_id, asset_id),
  KEY idx_af_asset (asset_id),
  CONSTRAINT fk_af_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_af_attempt FOREIGN KEY (attempt_id) REFERENCES attempts(id),
  CONSTRAINT fk_af_asset FOREIGN KEY (asset_id) REFERENCES content_assets(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
