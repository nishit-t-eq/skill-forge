-- 0014_email_notifications.sql
-- Email notifications (ADR-021). The worker turns domain events and the daily due-date check into rows
-- here, then sends them over SMTP with retries. dedupe_key stops the same email being queued twice
-- (worker restarts, events relayed again). SKIPPED rows record emails that were not sent and why
-- (email off, person turned emails off, person not active, no address). The table is the record of
-- every email; sends are not written to the audit log.

CREATE TABLE email_notifications (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,                -- the recipient
  template VARCHAR(40) NOT NULL,            -- ASSIGNMENT_CREATED, DUE_SOON, OVERDUE, OVERDUE_MANAGER, CERTIFICATE_ISSUED, TEST
  dedupe_key VARCHAR(150) NOT NULL,         -- e.g. 'assignment.created:<assignment id>'
  data JSON NOT NULL,                       -- what the template shows (titles, dates, links); no secrets
  status ENUM('PENDING','SENT','FAILED','SKIPPED') NOT NULL DEFAULT 'PENDING',
  skip_reason VARCHAR(30) NULL,             -- EMAIL_OFF, OPTED_OUT, INACTIVE, NO_EMAIL
  tries INT NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_attempt_at DATETIME(3) NULL,         -- also used to keep under MAIL_MAX_PER_MINUTE
  last_error VARCHAR(255) NULL,             -- short reason from the mail server; never a password
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  sent_at DATETIME(3) NULL,
  UNIQUE KEY uq_email_dedupe (tenant_id, dedupe_key),
  KEY idx_email_due (status, next_attempt_at),
  KEY idx_email_attempts (last_attempt_at),
  KEY idx_email_tenant_time (tenant_id, created_at),
  CONSTRAINT fk_email_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_email_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- "Email me about my training": on for everyone until they turn it off in their own settings.
ALTER TABLE users ADD COLUMN email_notifications TINYINT(1) NOT NULL DEFAULT 1 AFTER status;
