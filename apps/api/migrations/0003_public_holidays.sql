-- 0003_public_holidays.sql
-- ADR-008: company public-holiday calendar. A holiday has zero working capacity in the Weekly Matrix
-- and is skipped when learning is scheduled.
CREATE TABLE public_holidays (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  holiday_date DATE NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_by CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_holiday_day (tenant_id, holiday_date),
  CONSTRAINT fk_holiday_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_holiday_creator FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Grant the new permission to the existing system admin roles.
UPDATE roles
   SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'holiday:manage')
 WHERE code IN ('SUPER_ADMIN', 'LND_ADMIN')
   AND JSON_TYPE(permissions) = 'ARRAY'
   AND NOT JSON_CONTAINS(permissions, '"holiday:manage"');
