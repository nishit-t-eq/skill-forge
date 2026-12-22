-- 0022_scorm_min_pass_minutes.sql
-- SCORM minimum time for a pass (TD-SC8, ADR-029) and two unused permission names (TD-49).
-- * tenants.scorm_min_pass_minutes: a SCORM package that reports a pass faster than this (time measured
--   on the server since the attempt started) does not pass at once; the attempt waits in the review queue
--   (NEEDS_REVIEW) and a reviewer approves the pass or confirms a fail. Default 10, 0 = off, at most 240
--   (checked by the API). L&D changes it in Settings → Exam integrity.
-- * attempts.review_reason: why an attempt is in the review queue when the reason is not an integrity
--   score, in plain words (for example "Finished in 3 min, under the company minimum of 10 min").
-- * 'attempt:review' and 'attempt:grade' were reserved early on and never checked (the queue uses
--   review:read/decide/override); they are removed from the stored role grants. Nobody loses access.

ALTER TABLE tenants
  ADD COLUMN scorm_min_pass_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 10 AFTER settings;

ALTER TABLE attempts
  ADD COLUMN review_reason VARCHAR(255) NULL AFTER integrity_policy_id;

UPDATE roles
   SET permissions = JSON_REMOVE(permissions, JSON_UNQUOTE(JSON_SEARCH(permissions, 'one', 'attempt:review')))
 WHERE JSON_TYPE(permissions) = 'ARRAY'
   AND JSON_SEARCH(permissions, 'one', 'attempt:review') IS NOT NULL;
UPDATE roles
   SET permissions = JSON_REMOVE(permissions, JSON_UNQUOTE(JSON_SEARCH(permissions, 'one', 'attempt:grade')))
 WHERE JSON_TYPE(permissions) = 'ARRAY'
   AND JSON_SEARCH(permissions, 'one', 'attempt:grade') IS NOT NULL;
