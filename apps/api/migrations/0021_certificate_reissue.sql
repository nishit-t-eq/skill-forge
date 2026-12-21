-- 0021_certificate_reissue.sql
-- A revoked certificate no longer blocks a new one for the same enrollment (TD-47, ADR-024).
-- When an L&D Admin changes a review decision from pass to fail, the certificate is revoked; if they
-- later change it back to pass, a new certificate is issued. The revoked one stays, as history.
-- Rule kept: at most one certificate that is not revoked per enrollment. MySQL has no partial unique
-- index, so the unique key is on an expression that is NULL for revoked rows (NULLs never clash).

ALTER TABLE certificates
  ADD KEY idx_cert_enrollment (enrollment_id),
  ADD UNIQUE KEY uq_cert_enrollment_active ((IF(revoked_at IS NULL, enrollment_id, NULL)));

ALTER TABLE certificates
  DROP INDEX uq_cert_enrollment;
