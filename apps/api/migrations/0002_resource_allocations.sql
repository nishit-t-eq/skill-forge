-- 0002_resource_allocations.sql
-- ADR-002: the Weekly Matrix shows project allocations per day (for example "Project 7h"),
-- filled by POST /api/v1/integrations/resource-sync or manual entry.
CREATE TABLE resource_allocations (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  allocation_date DATE NOT NULL,
  project_name VARCHAR(150) NOT NULL,
  hours DECIMAL(4,2) NOT NULL,
  source ENUM('MANUAL','RESOURCE_SYNC') NOT NULL DEFAULT 'MANUAL',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_alloc_day_project (tenant_id, user_id, allocation_date, project_name),
  KEY idx_alloc_week (tenant_id, allocation_date, user_id),
  CONSTRAINT fk_alloc_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_alloc_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT chk_alloc_hours CHECK (hours > 0 AND hours <= 24)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
