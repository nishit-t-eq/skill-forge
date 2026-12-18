-- 0016_integration_api.sql
-- Integration API (ADR-023, master spec 13): API keys for other company systems, and outbound webhooks.
-- webhook_subscriptions and webhook_deliveries came with 0001 and were never written to; this makes them
-- usable. The webhook signing secret must be readable to sign each request, so the 0001 column
-- `secret_hash` (a one-way hash could not sign anything) becomes `secret_encrypted`: AES-256-GCM, key
-- derived from CERT_SIGNING_SECRET.

-- API keys. The full key (sfk_<public_id>_<secret>) is shown once; only SHA-256 of it is stored.
CREATE TABLE api_keys (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  public_id CHAR(12) NOT NULL,              -- the part after sfk_, used to find the key; not secret
  name VARCHAR(120) NOT NULL,
  scopes JSON NOT NULL,                     -- e.g. ["resource-sync:write", "training-status:read"]
  secret_sha256 CHAR(64) NOT NULL,          -- SHA-256 (hex) of the full key
  expires_at DATETIME(3) NULL,
  last_used_at DATETIME(3) NULL,            -- updated at most once a minute
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  revoked_by CHAR(36) NULL,
  UNIQUE KEY uq_api_key_public (public_id),
  KEY idx_api_key_tenant (tenant_id, created_at),
  CONSTRAINT fk_api_key_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_api_key_creator FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT fk_api_key_revoker FOREIGN KEY (revoked_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE webhook_subscriptions
  RENAME COLUMN secret_hash TO secret_encrypted,
  ADD COLUMN consecutive_failures INT NOT NULL DEFAULT 0 AFTER is_active,
  ADD COLUMN disabled_at DATETIME(3) NULL AFTER consecutive_failures,
  ADD COLUMN disabled_reason VARCHAR(30) NULL AFTER disabled_at,  -- TOO_MANY_FAILURES, or NULL when turned off by hand
  ADD COLUMN created_by CHAR(36) NULL AFTER disabled_reason,
  ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) AFTER created_at,
  ADD COLUMN deleted_at DATETIME(3) NULL AFTER updated_at,
  ADD KEY idx_webhook_tenant (tenant_id, deleted_at),
  ADD CONSTRAINT fk_webhook_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  ADD CONSTRAINT fk_webhook_creator FOREIGN KEY (created_by) REFERENCES users(id);

-- One row per event per endpoint (unique key: relaying an event again does not send it twice), plus test
-- sends (domain_event_id NULL). `body` is the exact JSON sent, so every retry sends the same bytes.
ALTER TABLE webhook_deliveries
  MODIFY COLUMN domain_event_id BIGINT NULL,
  ADD COLUMN tenant_id CHAR(36) NOT NULL AFTER id,
  ADD COLUMN event_type VARCHAR(100) NOT NULL AFTER domain_event_id,
  ADD COLUMN body MEDIUMTEXT NOT NULL AFTER event_type,
  ADD COLUMN is_test TINYINT(1) NOT NULL DEFAULT 0 AFTER body,
  ADD COLUMN last_attempt_at DATETIME(3) NULL AFTER next_retry_at,
  ADD COLUMN last_duration_ms INT NULL AFTER last_attempt_at,
  ADD COLUMN response_excerpt VARCHAR(500) NULL AFTER last_status_code, -- first 500 characters only
  ADD UNIQUE KEY uq_delivery_event (subscription_id, domain_event_id),
  ADD KEY idx_delivery_due (status, next_retry_at),
  ADD KEY idx_delivery_sub_time (subscription_id, created_at),
  ADD KEY idx_delivery_created (created_at),
  ADD CONSTRAINT fk_delivery_sub FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions(id);
