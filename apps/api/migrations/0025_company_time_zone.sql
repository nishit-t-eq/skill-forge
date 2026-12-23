-- 0025_company_time_zone.sql
-- Company time zone (ADR-030 item 4; TD-28, TD-38, TD-44, TD-45).
-- * tenants.time_zone: the IANA zone the company runs on. It decides what "today" is for due dates,
--   overdue, the Weekly Matrix week, report date ranges, retention cut-offs and reminder emails.
--   Timestamps stay stored in UTC. Default Asia/Kolkata; L&D changes it in Settings → Company
--   (validated by the API against the runtime's IANA list).

ALTER TABLE tenants
  ADD COLUMN time_zone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata' AFTER scorm_min_pass_minutes;
