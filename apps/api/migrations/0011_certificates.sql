-- 0011_certificates.sql
-- Certificates (ADR-018). A certificate is issued in the same transaction as the enrollment becoming
-- PASSED, at most once per enrollment. Nothing wrote to this table before this migration.
-- signing_key_id: the first 16 hex characters of SHA-256 of the signing secret, so a certificate signed
-- with an older secret shows "cannot be checked" instead of "does not match".

ALTER TABLE certificates
  ADD COLUMN enrollment_id CHAR(36) NOT NULL AFTER course_version_id,
  ADD COLUMN signing_key_id CHAR(16) NOT NULL AFTER signature_hash,
  ADD UNIQUE KEY uq_cert_enrollment (enrollment_id),
  ADD KEY idx_cert_tenant (tenant_id, issued_at),
  ADD KEY idx_cert_course (tenant_id, course_id),
  ADD CONSTRAINT fk_cert_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  ADD CONSTRAINT fk_cert_user FOREIGN KEY (user_id) REFERENCES users(id),
  ADD CONSTRAINT fk_cert_enrollment FOREIGN KEY (enrollment_id) REFERENCES enrollments(id),
  ADD CONSTRAINT fk_cert_version FOREIGN KEY (course_version_id) REFERENCES course_versions(id);

-- The certificate register (everyone's certificates in the viewer's scope).
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'certificate:register')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'AUDITOR')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"certificate:register"');
