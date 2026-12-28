-- One time, for the local test without Docker: an account that can touch only the kit's two test databases.
CREATE USER IF NOT EXISTS 'localtest'@'localhost' IDENTIFIED BY 'local-test-only';
CREATE USER IF NOT EXISTS 'localtest'@'127.0.0.1' IDENTIFIED BY 'local-test-only';
GRANT ALL ON tracker_local.* TO 'localtest'@'localhost', 'localtest'@'127.0.0.1';
GRANT ALL ON skillforge_local.* TO 'localtest'@'localhost', 'localtest'@'127.0.0.1';
-- Lets that account create the tracker's duplicate-booking triggers.
SET PERSIST log_bin_trust_function_creators = 1;
