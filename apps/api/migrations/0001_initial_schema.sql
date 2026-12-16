-- 0001_initial_schema.sql
-- Source: SkillForge master spec v2.0, Section 4.1 (DDL), with ADR-002 fixes:
--   * attempt_events primary key includes the partition column (occurred_at).
-- All tables: InnoDB, utf8mb4, utf8mb4_0900_ai_ci (set as database default).

-- ============================================================
-- 1. TENANTS & ORGANIZATION
-- ============================================================
CREATE TABLE tenants (
  id CHAR(36) PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  primary_domain VARCHAR(150) NOT NULL, -- e.g. 'yourcompany.com' for Google hd check
  settings JSON NOT NULL DEFAULT (JSON_OBJECT()),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE departments (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  parent_id CHAR(36) NULL,
  name VARCHAR(150) NOT NULL,
  google_org_unit_path VARCHAR(255) NULL,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_dept_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_dept_parent FOREIGN KEY (parent_id) REFERENCES departments(id),
  KEY idx_dept_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE users (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  google_sub VARCHAR(255) NULL,
  email VARCHAR(190) NOT NULL,
  employee_code VARCHAR(50) NULL,
  full_name VARCHAR(150) NOT NULL,
  job_title VARCHAR(120) NULL,        -- e.g. 'Python Developer', 'Sales Executive'
  tech_stack VARCHAR(120) NULL,       -- e.g. 'Engineering', 'Python Developers', 'SEO & Organic'
  department_id CHAR(36) NULL,
  manager_id CHAR(36) NULL,
  resource_model ENUM('DEDICATED','FLOATING','BENCH','UNASSIGNED') DEFAULT 'BENCH',
  weekly_capacity_hours DECIMAL(5,2) DEFAULT 40.00,
  status ENUM('ACTIVE','SUSPENDED','OFFBOARDED') DEFAULT 'ACTIVE',
  last_login_at DATETIME(3) NULL,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_user_tenant_email (tenant_id, email),
  UNIQUE KEY uq_user_google_sub (google_sub),
  KEY idx_user_manager (manager_id),
  KEY idx_user_dept (department_id),
  KEY idx_user_stack (tenant_id, tech_stack),
  CONSTRAINT fk_user_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_user_dept FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_user_manager FOREIGN KEY (manager_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- 2. RBAC
-- ============================================================
CREATE TABLE roles (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  code VARCHAR(50) NOT NULL, -- SUPER_ADMIN, LND_ADMIN, MANAGER, EMPLOYEE, AUDITOR
  name VARCHAR(100) NOT NULL,
  description VARCHAR(255) NULL,
  permissions JSON NOT NULL, -- array of permission strings
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_role_tenant_code (tenant_id, code),
  CONSTRAINT fk_role_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE user_roles (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  role_id CHAR(36) NOT NULL,
  scope_type ENUM('TENANT','DEPARTMENT','SELF') NOT NULL DEFAULT 'TENANT',
  scope_id CHAR(36) NULL,
  assigned_by CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_user_role_scope (user_id, role_id, scope_type, scope_id),
  KEY idx_ur_user (user_id),
  CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_ur_role FOREIGN KEY (role_id) REFERENCES roles(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- 3. CONTENT, MODALITIES & BUNDLES
-- ============================================================
CREATE TABLE courses (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  title VARCHAR(200) NOT NULL,
  category VARCHAR(100) NULL,
  description TEXT NULL,
  skill_tags JSON NULL,
  current_version_id CHAR(36) NULL,
  deleted_at DATETIME(3) NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_course_tenant (tenant_id, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE course_versions (
  id CHAR(36) PRIMARY KEY,
  course_id CHAR(36) NOT NULL,
  version_number INT NOT NULL,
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
  passing_score DECIMAL(5,2) NULL,
  time_limit_minutes INT NULL,
  max_attempts INT NOT NULL DEFAULT 3,
  is_proctored BOOLEAN NOT NULL DEFAULT FALSE,
  integrity_policy_id CHAR(36) NULL,
  content_hash CHAR(64) NOT NULL,
  published_at DATETIME(3) NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_course_version (course_id, version_number),
  CONSTRAINT fk_cv_course FOREIGN KEY (course_id) REFERENCES courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE content_assets (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  course_version_id CHAR(36) NULL,
  asset_role ENUM('PRIMARY_CONTENT','SUPPLEMENTAL','SCORM_ZIP','VIDEO','PDF','DOC','IMAGE') NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  storage_key VARCHAR(500) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  duration_seconds INT NULL,
  page_count INT NULL,
  extracted_text MEDIUMTEXT NULL,
  uploaded_by CHAR(36) NOT NULL,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_asset_tenant (tenant_id),
  KEY idx_asset_cv (course_version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE question_bank_items (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  course_version_id CHAR(36) NULL,
  question_type ENUM('MCQ_SINGLE','MCQ_MULTI','TRUE_FALSE','SHORT_ANSWER','DESCRIPTIVE','CODE','FILE_UPLOAD') NOT NULL,
  prompt TEXT NOT NULL,
  options JSON NULL,         -- [{id, text, is_correct}]
  correct_answer JSON NULL,  -- for auto-grading
  rubric JSON NULL,          -- criteria, keywords, min_words, max_score
  points DECIMAL(5,2) NOT NULL DEFAULT 1.00,
  difficulty ENUM('EASY','MEDIUM','HARD') DEFAULT 'MEDIUM',
  explanation TEXT NULL,
  tags JSON NULL,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE flashcard_decks (
  id CHAR(36) PRIMARY KEY,
  course_version_id CHAR(36) NOT NULL,
  title VARCHAR(200) NOT NULL,
  cards JSON NOT NULL, -- [{front, back, hint, image_url}]
  mastery_threshold_pct DECIMAL(5,2) DEFAULT 80.00,
  algorithm ENUM('LEITNER','SM2') DEFAULT 'LEITNER'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE bundles (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  title VARCHAR(200) NOT NULL,
  description TEXT NULL,
  target_stack VARCHAR(120) NULL,
  deleted_at DATETIME(3) NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE bundle_items (
  id CHAR(36) PRIMARY KEY,
  bundle_id CHAR(36) NOT NULL,
  course_id CHAR(36) NOT NULL,
  sequence_order INT NOT NULL,
  is_required BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE KEY uq_bundle_seq (bundle_id, sequence_order),
  CONSTRAINT fk_bi_bundle FOREIGN KEY (bundle_id) REFERENCES bundles(id),
  CONSTRAINT fk_bi_course FOREIGN KEY (course_id) REFERENCES courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- 4. ASSIGNMENTS, SCHEDULE & WEEKLY MATRIX
-- ============================================================
CREATE TABLE assignments (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  assignee_id CHAR(36) NOT NULL,
  assigned_by_id CHAR(36) NOT NULL,
  bundle_id CHAR(36) NOT NULL,
  reason ENUM('BENCH','SKILL_GAP','MANDATORY','ONBOARDING','CUSTOM') NOT NULL,
  priority ENUM('LOW','NORMAL','HIGH') DEFAULT 'NORMAL',
  start_date DATE NULL,
  due_date DATE NULL,
  scheduled_hours_per_day DECIMAL(4,2) NULL,
  status ENUM('ACTIVE','COMPLETED','CANCELLED','EXPIRED') DEFAULT 'ACTIVE',
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_assign_assignee (assignee_id, status),
  KEY idx_assign_due (due_date),
  KEY idx_assign_reason (tenant_id, reason)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE learning_schedule_blocks (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  assignment_id CHAR(36) NULL,
  course_id CHAR(36) NOT NULL,
  schedule_date DATE NOT NULL,
  planned_hours DECIMAL(4,2) NOT NULL DEFAULT 1.00,
  block_type ENUM('LEARNING','PRACTICE','EXAM','REVIEW') NOT NULL DEFAULT 'LEARNING',
  status ENUM('PLANNED','IN_PROGRESS','COMPLETED','SKIPPED') NOT NULL DEFAULT 'PLANNED',
  color_token VARCHAR(30) NULL,
  created_by CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_schedule_week (tenant_id, schedule_date, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE enrollments (
  id CHAR(36) PRIMARY KEY,
  assignment_id CHAR(36) NOT NULL,
  course_id CHAR(36) NOT NULL,
  course_version_id CHAR(36) NOT NULL,
  status ENUM('NOT_STARTED','IN_PROGRESS','PASSED','FAILED','LOCKED','EXPIRED') DEFAULT 'NOT_STARTED',
  progress_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  started_at DATETIME(3) NULL,
  completed_at DATETIME(3) NULL,
  UNIQUE KEY uq_enroll (assignment_id, course_id),
  CONSTRAINT fk_enr_assign FOREIGN KEY (assignment_id) REFERENCES assignments(id),
  CONSTRAINT fk_enr_course FOREIGN KEY (course_id) REFERENCES courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- 5. ASSESSMENT & INTEGRITY
-- ============================================================
CREATE TABLE integrity_policies (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  name VARCHAR(150) NOT NULL,
  rules JSON NOT NULL, -- weights, thresholds, fatal flags
  is_default BOOLEAN DEFAULT FALSE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE attempts (
  id CHAR(36) PRIMARY KEY,
  enrollment_id CHAR(36) NOT NULL,
  course_version_id CHAR(36) NOT NULL,
  attempt_number INT NOT NULL,
  status ENUM('IN_PROGRESS','SUBMITTED','GRADING','PASSED','FAILED','VOIDED','NEEDS_REVIEW') DEFAULT 'IN_PROGRESS',
  started_at DATETIME(3) NOT NULL,
  deadline_at DATETIME(3) NULL,
  submitted_at DATETIME(3) NULL,
  score DECIMAL(5,2) NULL,
  passed BOOLEAN NULL,
  integrity_score INT NULL DEFAULT 100,
  integrity_verdict ENUM('CLEAN','REVIEW','INVALID') NULL,
  randomization_seed VARCHAR(64) NOT NULL,
  question_order JSON NULL,
  answers_json JSON NULL,
  graded_by CHAR(36) NULL,
  grader_notes TEXT NULL,
  reviewed_at DATETIME(3) NULL,
  reviewed_by CHAR(36) NULL,
  KEY idx_attempt_enroll (enrollment_id),
  KEY idx_attempt_status (status, submitted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE attempt_events (
  id BIGINT AUTO_INCREMENT,
  attempt_id CHAR(36) NOT NULL,
  sequence_no INT NOT NULL,
  event_type VARCHAR(80) NOT NULL, -- FOCUS_LOST, FULLSCREEN_EXIT, PASTE_DETECTED, DEVTOOLS_SUSPECTED, HEARTBEAT, ANSWER_SAVED, etc.
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  duration_ms INT NULL,
  payload JSON NULL,
  prev_hash CHAR(64) NULL,
  event_hash CHAR(64) NOT NULL,
  PRIMARY KEY (id, occurred_at),
  KEY idx_ae_attempt (attempt_id, sequence_no),
  KEY idx_ae_time (occurred_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
PARTITION BY RANGE COLUMNS(occurred_at) (
  PARTITION p2026_01 VALUES LESS THAN ('2026-02-01'),
  PARTITION p2026_02 VALUES LESS THAN ('2026-03-01'),
  PARTITION p2026_03 VALUES LESS THAN ('2026-04-01'),
  PARTITION p2026_q2 VALUES LESS THAN ('2026-07-01'),
  PARTITION p2026_q3 VALUES LESS THAN ('2026-10-01'),
  PARTITION p2026_q4 VALUES LESS THAN ('2027-01-01'),
  PARTITION p2027 VALUES LESS THAN ('2028-01-01'),
  PARTITION pmax VALUES LESS THAN MAXVALUE
);

CREATE TABLE violations (
  id CHAR(36) PRIMARY KEY,
  attempt_id CHAR(36) NOT NULL,
  rule_code VARCHAR(80) NOT NULL,
  severity ENUM('INFO','WARNING','HIGH','FATAL') NOT NULL,
  weight_applied INT NOT NULL,
  detected_at DATETIME(3) NOT NULL,
  details JSON NULL,
  KEY idx_viol_attempt (attempt_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- 6. CERTIFICATES, EVENTS, AUDIT & ROLLUPS
-- ============================================================
CREATE TABLE certificates (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  course_id CHAR(36) NOT NULL,
  course_version_id CHAR(36) NOT NULL,
  issued_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NULL,
  format ENUM('INTERNAL_PDF','OPEN_BADGE_V2','OPEN_BADGE_V3') NOT NULL DEFAULT 'INTERNAL_PDF',
  credential_uuid CHAR(36) NOT NULL,
  payload_json JSON NOT NULL,
  signature_hash CHAR(64) NOT NULL,
  verification_url VARCHAR(255) NOT NULL,
  revoked_at DATETIME(3) NULL,
  revoked_by CHAR(36) NULL,
  revoke_reason VARCHAR(255) NULL,
  UNIQUE KEY uq_cert_uuid (credential_uuid),
  KEY idx_cert_user (user_id, issued_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE domain_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  aggregate_type VARCHAR(60) NOT NULL,
  aggregate_id CHAR(36) NOT NULL,
  event_type VARCHAR(100) NOT NULL,
  actor_id CHAR(36) NULL,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  payload JSON NOT NULL,
  published_at DATETIME(3) NULL,
  KEY idx_de_tenant_time (tenant_id, occurred_at),
  KEY idx_de_unpublished (published_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE audit_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  actor_id CHAR(36) NULL,
  actor_email VARCHAR(190) NULL,
  action VARCHAR(100) NOT NULL,
  resource_type VARCHAR(60) NULL,
  resource_id VARCHAR(64) NULL,
  ip_address VARCHAR(45) NULL,
  user_agent VARCHAR(255) NULL,
  details JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_audit_action_time (tenant_id, action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE daily_rollups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  rollup_date DATE NOT NULL,
  user_id CHAR(36) NOT NULL,
  course_id CHAR(36) NULL,
  learning_minutes INT NOT NULL DEFAULT 0,
  scheduled_hours DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  completed_blocks INT NOT NULL DEFAULT 0,
  attempts_count INT NOT NULL DEFAULT 0,
  passes_count INT NOT NULL DEFAULT 0,
  flags_count INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_rollup (tenant_id, rollup_date, user_id, course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE export_jobs (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  requested_by CHAR(36) NOT NULL,
  export_type VARCHAR(60) NOT NULL,
  format ENUM('CSV','XLSX','PDF','JSONL_GZ') NOT NULL,
  filters_json JSON NULL,
  status ENUM('QUEUED','PROCESSING','READY','FAILED','EXPIRED') DEFAULT 'QUEUED',
  file_storage_key VARCHAR(500) NULL,
  file_size_bytes BIGINT NULL,
  error_message TEXT NULL,
  expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE purge_jobs (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  requested_by CHAR(36) NOT NULL,
  data_class VARCHAR(60) NOT NULL,
  cutoff_date DATE NOT NULL,
  dry_run_counts JSON NOT NULL,
  archive_requested BOOLEAN NOT NULL DEFAULT TRUE,
  archive_storage_key VARCHAR(500) NULL,
  confirmation_phrase VARCHAR(150) NOT NULL,
  status ENUM('PREVIEWED','QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED') DEFAULT 'PREVIEWED',
  deleted_row_count BIGINT NULL,
  started_at DATETIME(3) NULL,
  completed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE webhook_subscriptions (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  name VARCHAR(120) NOT NULL,
  target_url VARCHAR(500) NOT NULL,
  secret_hash VARCHAR(255) NOT NULL,
  event_types JSON NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE webhook_deliveries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  subscription_id CHAR(36) NOT NULL,
  domain_event_id BIGINT NOT NULL,
  status ENUM('PENDING','DELIVERED','FAILED','RETRYING') DEFAULT 'PENDING',
  attempts INT NOT NULL DEFAULT 0,
  last_status_code INT NULL,
  last_error TEXT NULL,
  next_retry_at DATETIME(3) NULL,
  delivered_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

