-- 0004_work_patterns.sql
-- ADR-009: per-employee working hours. Only exceptions are stored; an employee with no row works
-- the default 8 hours Monday to Friday. A row applies from effective_from until a later row.
CREATE TABLE work_patterns (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  effective_from DATE NOT NULL,
  mon_hours DECIMAL(4,2) NOT NULL,
  tue_hours DECIMAL(4,2) NOT NULL,
  wed_hours DECIMAL(4,2) NOT NULL,
  thu_hours DECIMAL(4,2) NOT NULL,
  fri_hours DECIMAL(4,2) NOT NULL,
  created_by CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pattern_user_day (user_id, effective_from),
  KEY idx_pattern_tenant (tenant_id, user_id, effective_from),
  CONSTRAINT fk_pattern_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_pattern_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_pattern_creator FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT chk_pattern_hours CHECK (
    mon_hours BETWEEN 0 AND 12 AND tue_hours BETWEEN 0 AND 12 AND wed_hours BETWEEN 0 AND 12
    AND thu_hours BETWEEN 0 AND 12 AND fri_hours BETWEEN 0 AND 12)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
