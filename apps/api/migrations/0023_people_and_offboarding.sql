-- 0023_people_and_offboarding.sql
-- People screen and leavers (ADR-030 items 1 and 2).
-- * users.offboarded_at: when the person was deactivated (status OFFBOARDED). Cleared on reactivation.
-- A leaver's open assignments are cancelled with the reason "Person left" using the cancel columns that
-- 0024_assignment_actions.sql adds; history, results and certificates are kept.

ALTER TABLE users
  ADD COLUMN offboarded_at DATETIME(3) NULL AFTER status;
