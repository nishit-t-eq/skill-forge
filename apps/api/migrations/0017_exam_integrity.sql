-- 0017_exam_integrity.sql
-- Exam integrity and the review queue (Content Studio Part 4a, ADR-024).
-- * integrity_policies becomes versioned: one current row per company (is_current = 1, else NULL, so the
--   unique key allows one current row and any number of older ones). Saving creates a new version.
-- * attempts record the policy version they started with, the device the start check saw, the network
--   address and browser at the start (for the "address or browser changed" signal), and whether a
--   reviewer gave the attempt back (it then does not count against the attempt limit, Q7.3).
-- * review_decisions keeps every decision, note and L&D override; the current decision is the latest
--   row that is not a note. Rows are never changed or deleted.

ALTER TABLE integrity_policies
  ADD COLUMN version INT NOT NULL DEFAULT 1 AFTER tenant_id,
  ADD COLUMN is_current TINYINT(1) NULL DEFAULT NULL AFTER is_default,
  ADD COLUMN created_by CHAR(36) NULL AFTER is_current;

-- Rows from before versioning (the demo seed wrote one per company): number them per company; the
-- default one, or else the oldest, becomes version 1 and current. Nothing was ever scored with them.
UPDATE integrity_policies p
  JOIN (SELECT id, ROW_NUMBER() OVER (PARTITION BY tenant_id ORDER BY is_default DESC, created_at, id) AS n FROM integrity_policies) r
    ON r.id = p.id
   SET p.version = r.n,
       p.is_current = IF(r.n = 1, 1, NULL);

-- Version 1 holds the spec 6.3 rules (packages/shared/src/integrity.ts, DEFAULT_INTEGRITY_RULES).
SET @v1_rules = JSON_OBJECT(
  'starting_score', 100,
  'rules', JSON_OBJECT(
    'FOCUS_LOST', JSON_OBJECT('first_free', 2, 'weight', 10, 'high_weight_after', 3, 'high_weight', 25, 'max_events_cap', 100),
    'FULLSCREEN_EXIT', JSON_OBJECT('weight', 20, 'cap', 60),
    'PASTE_DETECTED', JSON_OBJECT('weight', 25, 'min_chars_trigger', 20, 'cap', 75),
    'COPY_DETECTED', JSON_OBJECT('weight', 5, 'cap', 15),
    'BLOCKED_ACTION', JSON_OBJECT('weight', 2, 'cap', 10),
    'DEVTOOLS_SUSPECTED', JSON_OBJECT('weight', 40, 'severity', 'HIGH'),
    'DUPLICATE_SESSION', JSON_OBJECT('weight', 60, 'fatal', true),
    'IMPOSSIBLE_LATENCY', JSON_OBJECT('weight', 30, 'ratio_threshold', 0.15, 'floor_seconds', 3, 'min_attempts_for_median', 20, 'heavy_share', 0.3),
    'IP_UA_CHANGE', JSON_OBJECT('weight', 35),
    'TAB_AWAY_TOTAL_SECONDS', JSON_OBJECT('weight_per_30s', 10, 'cap', 50)
  ),
  'verdicts', JSON_OBJECT('CLEAN_MIN_SCORE', 80, 'REVIEW_MIN_SCORE', 40, 'INVALID_BELOW', 40),
  'fatal_events', JSON_ARRAY('DUPLICATE_SESSION')
);

UPDATE integrity_policies SET rules = @v1_rules WHERE version = 1;

-- Every company without a policy gets version 1. Companies created later get it on first use.
INSERT INTO integrity_policies (id, tenant_id, version, name, rules, is_default, is_current, created_at)
SELECT UUID(), t.id, 1, 'Exam integrity rules', @v1_rules, 1, 1, CURRENT_TIMESTAMP(3)
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM integrity_policies p WHERE p.tenant_id = t.id);

ALTER TABLE integrity_policies
  ADD UNIQUE KEY uq_policy_version (tenant_id, version),
  ADD UNIQUE KEY uq_policy_current (tenant_id, is_current),
  ADD CONSTRAINT fk_policy_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  ADD CONSTRAINT fk_policy_creator FOREIGN KEY (created_by) REFERENCES users(id);

ALTER TABLE attempts
  ADD COLUMN integrity_policy_id CHAR(36) NULL AFTER integrity_verdict,
  ADD COLUMN client_device VARCHAR(10) NULL AFTER integrity_policy_id,        -- DESKTOP (proctored starts only)
  ADD COLUMN client_ip VARCHAR(45) NULL AFTER client_device,                  -- address at the start (proctored only)
  ADD COLUMN client_user_agent VARCHAR(255) NULL AFTER client_ip,             -- browser at the start (proctored only)
  ADD COLUMN attempt_given_back TINYINT(1) NOT NULL DEFAULT 0 AFTER reviewed_by,
  MODIFY COLUMN integrity_score INT NULL DEFAULT NULL,                        -- set when a proctored attempt is scored
  ADD KEY idx_attempt_verdict (integrity_verdict, submitted_at),
  ADD CONSTRAINT fk_attempt_policy FOREIGN KEY (integrity_policy_id) REFERENCES integrity_policies(id);

-- Attempts from before scoring were never proctored: no integrity score.
UPDATE attempts SET integrity_score = NULL WHERE integrity_verdict IS NULL;

CREATE TABLE review_decisions (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  attempt_id CHAR(36) NOT NULL,
  action ENUM('APPROVE_PASS','CONFIRM_FAIL','VOID','NOTE','GRADE','RETURN') NOT NULL,
  decided_by CHAR(36) NOT NULL,
  decided_as ENUM('MANAGER','LND') NOT NULL,
  note TEXT NOT NULL,
  give_back TINYINT(1) NOT NULL DEFAULT 0,
  status_before VARCHAR(20) NOT NULL,
  status_after VARCHAR(20) NOT NULL,
  previous_decision_id CHAR(36) NULL,                                         -- the decision an override changed
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_review_attempt (attempt_id, created_at),
  KEY idx_review_tenant_time (tenant_id, created_at),
  CONSTRAINT fk_review_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_review_attempt FOREIGN KEY (attempt_id) REFERENCES attempts(id),
  CONSTRAINT fk_review_user FOREIGN KEY (decided_by) REFERENCES users(id),
  CONSTRAINT fk_review_previous FOREIGN KEY (previous_decision_id) REFERENCES review_decisions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Review queue and exam integrity settings.
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'review:read')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'AUDITOR')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"review:read"');
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'review:decide')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN', 'MANAGER')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"review:decide"');
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'review:override')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"review:override"');
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'integrity:configure')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"integrity:configure"');
