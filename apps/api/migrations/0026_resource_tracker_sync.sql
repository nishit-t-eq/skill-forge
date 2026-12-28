-- 0026_resource_tracker_sync.sql
-- Resource tracker sync (ADR-033) and tracker password check at sign-in (ADR-034). Both are off unless the
-- settings file turns them on (TRACKER_SYNC, TRACKER_SIGN_IN); with both off nothing here changes behaviour:
-- every existing allocation row counts as work, every holiday is MANUAL and nobody has absences.

-- Leave from the tracker lowers a day's working hours: approved FULL = 0 h, approved HALF = half the day;
-- PENDING is shown only. One row per person, date and source.
CREATE TABLE user_absences (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  absence_date DATE NOT NULL,
  portion ENUM('FULL','HALF') NOT NULL,
  status ENUM('APPROVED','PENDING') NOT NULL,
  source ENUM('RESOURCE_SYNC','MANUAL') NOT NULL DEFAULT 'RESOURCE_SYNC',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_absence_day (tenant_id, user_id, absence_date, source),
  KEY idx_absence_range (tenant_id, absence_date, user_id),
  CONSTRAINT fk_absence_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_absence_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Who wrote a holiday: an admin on the holiday screen, or the tracker sync once a Super Admin adopted its list.
ALTER TABLE public_holidays
  ADD COLUMN source ENUM('MANUAL','RESOURCE_SYNC') NOT NULL DEFAULT 'MANUAL' AFTER name;

-- Synced bookings: holds and bookings on project statuses that do not count are kept as markers
-- (counts_as_work = 0) that leave the time free; note says why ("Held until 2027-02-05", "Project On Hold");
-- external_ref is the tracker booking id(s); billable is shown only.
ALTER TABLE resource_allocations
  ADD COLUMN counts_as_work TINYINT(1) NOT NULL DEFAULT 1 AFTER hours,
  ADD COLUMN note VARCHAR(80) NULL AFTER counts_as_work,
  ADD COLUMN external_ref VARCHAR(64) NULL AFTER note,
  ADD COLUMN billable TINYINT(1) NULL AFTER external_ref;

-- local_sign_in: a Super Admin marked this person as a local account, who signs in with a SkillForge password
-- while tracker sign-in is on (for example an admin with no tracker account).
-- tracker_inactive_since: when the sync first saw the person inactive in the tracker (their sessions were ended
-- then, while tracker sign-in is on); cleared when they are active again. SkillForge's own status is separate.
-- tracker_person_id: the tracker person linked to this account (set by the first sync that matched them; never
-- replaced silently). Sign-in refuses a tracker "OK" for a different person (a reused email address).
-- tracker_match_by: how the last sync matched them. Only EMAIL means they can sign in with the tracker password.
-- tracker_person_pending_id: the tracker now lists a different person for this email or employee ID; sign-in is
-- refused until a Super Admin confirms the new link on the panel.
ALTER TABLE users
  ADD COLUMN local_sign_in TINYINT(1) NOT NULL DEFAULT 0 AFTER locked_until,
  ADD COLUMN tracker_inactive_since DATETIME(3) NULL AFTER offboarded_at,
  ADD COLUMN tracker_person_id INT UNSIGNED NULL AFTER tracker_inactive_since,
  ADD COLUMN tracker_match_by ENUM('EMAIL','EMPLOYEE_ID') NULL AFTER tracker_person_id,
  ADD COLUMN tracker_person_pending_id INT UNSIGNED NULL AFTER tracker_match_by;

-- One row per run: counts and the problem list for the admin panel. Problems hold names and emails only.
CREATE TABLE tracker_sync_runs (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  kind ENUM('NEAR','FULL','MANUAL','BACKFILL') NOT NULL,
  window_from DATE NOT NULL,
  window_to DATE NOT NULL,
  status ENUM('RUNNING','SUCCEEDED','FAILED','BRAKED') NOT NULL,
  started_by CHAR(36) NULL,                 -- NULL: the worker
  started_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  counts JSON NULL,
  problems JSON NULL,
  holiday_comparison JSON NULL,
  error_message VARCHAR(500) NULL,
  brake_kind VARCHAR(20) NULL,              -- why a BRAKED run was held back: PEOPLE, MATCHING, BOOKINGS, HOLIDAYS
  KEY idx_tsr_tenant (tenant_id, started_at),
  KEY idx_tsr_kind (tenant_id, kind, status, started_at),
  CONSTRAINT fk_tsr_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_tsr_started_by FOREIGN KEY (started_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- SHA-256 of what the sync wrote for one person and week, so unchanged weeks are skipped.
CREATE TABLE tracker_sync_fingerprints (
  tenant_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  week_start DATE NOT NULL,
  hash CHAR(64) NOT NULL,
  synced_at DATETIME(3) NOT NULL,
  PRIMARY KEY (tenant_id, user_id, week_start),
  CONSTRAINT fk_tsf_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  CONSTRAINT fk_tsf_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Admin choices and scheduler state, one row per company.
CREATE TABLE tracker_sync_state (
  tenant_id CHAR(36) PRIMARY KEY,
  paused TINYINT(1) NOT NULL DEFAULT 0,
  paused_at DATETIME(3) NULL,
  holidays_adopted_at DATETIME(3) NULL,     -- NULL: holidays are only compared
  key_refused_at DATETIME(3) NULL,          -- set on 401; scheduled runs stop until Resume
  retry_after DATETIME(3) NULL,             -- set on 429
  brake_override_run_id CHAR(36) NULL,      -- the held-back run a Super Admin reviewed
  brake_override_kind VARCHAR(20) NULL,     -- the next Sync now may pass only a brake of this kind
  brake_override_until DATETIME(3) NULL,    -- and only until then (30 minutes)
  backfill_next DATE NULL,                  -- NULL: no backfill waiting
  backfill_until DATE NULL,
  backfill_failures INT NOT NULL DEFAULT 0, -- the backfill stops after 3 failed pieces in a row
  last_success_at DATETIME(3) NULL,
  last_run_id CHAR(36) NULL,                -- the newest finished run (what "Apply anyway" and "Held back" refer to)
  consecutive_failures INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_tss_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
