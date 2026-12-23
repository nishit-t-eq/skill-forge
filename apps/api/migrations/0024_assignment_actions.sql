-- 0024_assignment_actions.sql
-- Assignment actions on the Assignments page (ADR-030 item 3): cancel, change dates or hours, reassign,
-- mark complete by hand. Every action is audited; these columns keep the facts on the record itself.
-- * assignments.cancel_reason / cancelled_by / cancelled_at: who cancelled, when and why (required).
-- * assignments.replaced_by_id: set when the assignment was reassigned; points at the new assignment
--   created for the other person (same tenant). The old one is CANCELLED with the reason.
-- * assignments.completion_note / completed_manually_by / completed_manually_at: an L&D Admin marked the
--   assignment complete by hand, with a note (required).
-- * enrollments.completion_source: MANUAL when an L&D Admin marked the course passed by hand. NULL means
--   the learner completed it (or a reviewer approved the pass), as before.
-- * idx_assign_tenant_status_due: the Assignments list filters by company and status and sorts by due date.

ALTER TABLE assignments
  ADD COLUMN cancel_reason VARCHAR(500) NULL AFTER status,
  ADD COLUMN cancelled_by CHAR(36) NULL AFTER cancel_reason,
  ADD COLUMN cancelled_at DATETIME(3) NULL AFTER cancelled_by,
  ADD COLUMN replaced_by_id CHAR(36) NULL AFTER cancelled_at,
  ADD COLUMN completion_note VARCHAR(1000) NULL AFTER replaced_by_id,
  ADD COLUMN completed_manually_by CHAR(36) NULL AFTER completion_note,
  ADD COLUMN completed_manually_at DATETIME(3) NULL AFTER completed_manually_by,
  ADD KEY idx_assign_tenant_status_due (tenant_id, status, due_date),
  ADD KEY idx_assign_replaced_by (replaced_by_id);

ALTER TABLE enrollments
  ADD COLUMN completion_source ENUM('MANUAL') NULL AFTER completed_at;
