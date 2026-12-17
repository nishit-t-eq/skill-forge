-- 0008_password_sign_in.sql
-- Password sign-in as a fallback to Google (ADR-015).
ALTER TABLE users
  ADD COLUMN password_hash VARCHAR(255) NULL AFTER google_sub,
  ADD COLUMN password_temporary TINYINT(1) NOT NULL DEFAULT 0 AFTER password_hash,  -- must be changed at next sign-in
  ADD COLUMN password_expires_at DATETIME(3) NULL AFTER password_temporary,         -- temporary passwords only
  ADD COLUMN password_changed_at DATETIME(3) NULL AFTER password_expires_at,
  ADD COLUMN failed_sign_ins INT NOT NULL DEFAULT 0 AFTER password_changed_at,       -- wrong passwords in a row
  ADD COLUMN locked_until DATETIME(3) NULL AFTER failed_sign_ins;
