-- 0009_flashcards_guided_learning.sql
-- Learner progress for Flashcards and Guided Learning (ADR-017).
-- Cards and steps themselves live in course_drafts.config and course_versions.config.
-- The flashcard_decks table from 0001 stays unused (it has no tenant column).

-- One row per enrollment and card: the Leitner state.
CREATE TABLE flashcard_progress (
  tenant_id CHAR(36) NOT NULL,
  enrollment_id CHAR(36) NOT NULL,
  card_key VARCHAR(40) NOT NULL,
  box TINYINT NOT NULL DEFAULT 1,              -- 1 to 5
  streak INT NOT NULL DEFAULT 0,               -- "Knew it" in a row
  learned TINYINT(1) NOT NULL DEFAULT 0,       -- streak of 2 or more
  times_answered INT NOT NULL DEFAULT 0,
  times_known INT NOT NULL DEFAULT 0,
  last_answer ENUM('KNEW','NOT_YET') NULL,
  last_answered_at DATETIME(3) NULL,
  PRIMARY KEY (enrollment_id, card_key),
  KEY idx_fp_tenant (tenant_id),
  CONSTRAINT fk_fp_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One row per flashcard session started (counts for managers).
CREATE TABLE flashcard_sessions (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  enrollment_id CHAR(36) NOT NULL,
  card_count INT NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_fs_enrollment (enrollment_id, started_at),
  KEY idx_fs_tenant (tenant_id),
  CONSTRAINT fk_fs_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One row per enrollment and Guided Learning step.
CREATE TABLE guided_step_progress (
  tenant_id CHAR(36) NOT NULL,
  enrollment_id CHAR(36) NOT NULL,
  step_key VARCHAR(40) NOT NULL,
  status ENUM('IN_PROGRESS','DONE') NOT NULL DEFAULT 'IN_PROGRESS', -- IN_PROGRESS: tried but not passed yet
  completed_at DATETIME(3) NULL,
  tries INT NOT NULL DEFAULT 0,                -- checkpoint tries
  best_score DECIMAL(5,2) NULL,                -- checkpoint best score
  reflection_text TEXT NULL,                   -- reflection answer, up to 5,000 characters
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (enrollment_id, step_key),
  KEY idx_gsp_tenant (tenant_id),
  CONSTRAINT fk_gsp_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Every checkpoint try (P3-4).
CREATE TABLE guided_checkpoint_tries (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  enrollment_id CHAR(36) NOT NULL,
  step_key VARCHAR(40) NOT NULL,
  answers JSON NOT NULL,                       -- option ids chosen per question key
  score DECIMAL(5,2) NOT NULL,
  passed TINYINT(1) NOT NULL,
  wrong_keys JSON NOT NULL,
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_gct_step (enrollment_id, step_key, submitted_at),
  KEY idx_gct_tenant (tenant_id),
  CONSTRAINT fk_gct_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
