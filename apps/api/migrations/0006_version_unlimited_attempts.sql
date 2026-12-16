-- Content Studio: a published version can allow unlimited attempts, as a draft can (ADR-012, ADR-013).
-- NULL means unlimited. Existing versions keep their current number.
ALTER TABLE course_versions MODIFY max_attempts INT NULL DEFAULT 3;
