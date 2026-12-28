# SkillForge Operations Runbook

Audience: whoever runs SkillForge on the company servers. Scale: about 200 employees, under 20 people active at once.

SkillForge runs in one of two ways; this runbook covers both. Step-by-step installation for each is in
[README.md, Deployment](../README.md#deployment).
- **With Docker**: Docker Compose (`deploy/docker-compose.prod.yml`), settings in `deploy/.env.prod`.
- **Without Docker**: API and worker as systemd services (`skillforge-api`, `skillforge-worker`), MySQL, Redis and nginx
  from the operating system, settings in `/etc/skillforge/skillforge.env`, releases under `/opt/skillforge/releases`.

Both keep uploaded course files in `/var/lib/skillforge/files` on the server (with Docker, that folder is mounted into the
API and worker containers). A server can move from the setup without Docker to Docker: see section 9.

## 1. Service map
| Service | With Docker | Without Docker | Purpose | Health |
|---|---|---|---|---|
| web | `skillforge-web` image | `nginx` package, `/etc/nginx/conf.d/skillforge.conf` | TLS, static app, proxies `/api` | `https://<host>/health` |
| api | `skillforge-api` image | `skillforge-api` systemd service | REST API, file uploads and downloads | `GET /health` → `{status, checks:{mysql,redis,files}, details:{filesDiskSpace,virusScanner}}` (503 when degraded) |
| worker | `skillforge-api` image (`node dist/worker.js`) | `skillforge-worker` systemd service | Outbox relay; removes unfinished uploads older than 24 hours; every 6 hours removes files deleted more than 30 days ago (section 13); email notifications (section 17); every 30 seconds runs a data purge a Super Admin confirmed (section 18); every 5 seconds sends webhooks (section 19); later exports | logs `worker started` |
| mysql | `mysql:8.4` image | `mysql` service | Primary database, binary logs on, kept 14 days (`binlog_expire_logs_seconds = 1209600`; without Docker you set this at install: admin guide step 2, otherwise Ubuntu keeps 30 days) | `mysqladmin ping` |
| redis | `redis:7-alpine` image | `redis-server` service | Sessions (refresh tokens), rate limits, sign-in state | `redis-cli ping` |

Where to look, by deployment:

| Task | With Docker | Without Docker |
|---|---|---|
| Service status | `docker compose ps` | `systemctl status skillforge-api skillforge-worker mysql redis-server nginx` |
| Logs | `docker compose logs -f api worker` | `journalctl -u skillforge-api -u skillforge-worker -f` |
| Restart | `docker compose restart api worker` | `systemctl restart skillforge-api skillforge-worker` |
| Running version | `IMAGE_TAG` in `deploy/.env.prod` | `cat /opt/skillforge/current/VERSION` |

## 2. Service levels (targets)
| Objective | Target | Measured by |
|---|---|---|
| Availability (working hours, Mon–Fri 08:00–20:00 local) | 99.5% monthly | Uptime monitor on `/health` every minute |
| API latency | 95% of requests under 500 ms | nginx access log `$request_time` |
| Data loss on failure (RPO) | ≤ 5 minutes | Binary logs copied off-server every 5 minutes |
| Recovery time (RTO) | ≤ 1 hour | Quarterly restore drill |

## 3. Monitoring and alerts
- **Uptime monitor** (any HTTP checker the company uses) on `https://<host>/health`: alert after 3 failed checks in a row.
- **Disk**: alert at 80% on the disks that hold MySQL data (the Docker volume, or `/var/lib/mysql` without Docker) and uploaded files
  (`/var/lib/skillforge/files`, up to 250 MB per file); binary logs grow daily.
  `/health` also reports `details.filesDiskSpace`: `low` means free space on the files disk is under
  `STORAGE_MIN_FREE_MB` and uploads are being refused (section 13). It does not fail the health check.
  `details.virusScanner` is `off` (no `CLAMAV_HOST`), `up`, or `down`: the scanner is set but not answering, so
  hand-in file uploads are refused (section 25). It does not fail the health check either; alert on `down` if the
  monitor can read the body.
- **Logs**: API and worker write JSON logs to stdout (see the table in section 1 for each deployment). Each request has `x-request-id`; error responses include `requestId` so a user report can be matched to a log line. Tokens and cookies are redacted.
- **Outbox lag**: `SELECT COUNT(*) FROM domain_events WHERE published_at IS NULL;` should stay near 0. Alert if over 500 for 10 minutes (worker stuck).

## 4. First deployment
Without Docker: follow [README.md, Deploy without Docker](../README.md#deploy-without-docker), then do steps 7 and 8 below.

With Docker:
1. Install Docker Engine with the Compose plugin.
2. Copy the `deploy/` folder to `/opt/skillforge/deploy` and run the commands below from `/opt/skillforge`. No registry is used (ADR-016): images are built from the source code unpacked in `/opt/skillforge/build/<version>` (step 5).
3. `cp deploy/.env.prod.example deploy/.env.prod` and fill in every value. Generate secrets with `openssl rand -base64 48`. Keep the file readable by root only (`chmod 600`).
   Create the uploaded files folder: `install -d -o 1000 -g 1000 -m 750 /var/lib/skillforge/files` (owner = `SKILLFORGE_UID`/`SKILLFORGE_GID`).
4. Put the TLS certificate and key at `TLS_CERT_DIR/fullchain.pem` and `privkey.pem`.
5. Build the images with `deploy/docker/build-images.sh` and set `IMAGE_TAG` to the version it prints. Without internet access on the server, build elsewhere with `--save` and load the file (`gunzip -c <file> | docker load`).
6. Run migrations, then start:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate
   ```
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d
   ```
7. Check `https://<host>/health` returns `"status":"ok"` with MySQL, Redis and files `up`.
8. Create the company and its first Super Admin with the setup command; it prints a temporary password once (see [the admin guide, step 6](admin-deployment-guide.md#6-create-the-first-super-admin)). Never run `seed:demo` in production.
   - Without Docker: `sudo /opt/skillforge/current/deploy/skillforge-setup.sh first-admin --domain <google domain> --email <address> --name "<full name>" --company "<company>"`
   - Docker: `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate node dist/setup/setup-cli.js first-admin ...` with the same options.

## 5. Routine deployment and rollback
Deploy outside working hours; the API restarts in a few seconds. Migrations are additive only, so the previous code
still works with the newer schema. Never edit an applied migration (the runner refuses).
- **With Docker**: unpack the new source code in `/opt/skillforge/build/<version>`, build there with `deploy/docker/build-images.sh`, set the new `IMAGE_TAG`, run `migrate`, then `up -d`. Roll back by setting the previous `IMAGE_TAG` and running `up -d`; older images stay on the server. Remove images older than the last three versions with `docker image rm skillforge-api:<old> skillforge-web:<old>`.
- **Without Docker**: build with `deploy/without-docker/build-release.sh`, copy the archive and its `.sha256` file, check it with
  `sha256sum -c`, then `activate-release.sh <archive>` (checks the settings file with the new code, runs migrations, switches `/opt/skillforge/current`, restarts, waits for `/health`).
  A missing or wrong setting stops it before anything changes; the message names the setting. To check the settings by hand:
  `sudo -u skillforge bash -c 'set -a; . /etc/skillforge/skillforge.env; set +a; cd /opt/skillforge/current/api && node dist/config/check-config-cli.js'`.
  Roll back with `activate-release.sh --rollback`. Keep the last three releases in `/opt/skillforge/releases/`.
  `activate-release.sh` takes `BASE` (default `/opt/skillforge`) and `ENV_FILE` (default `/etc/skillforge/skillforge.env`)
  from the environment, like `set-server-name.sh`.
- **Migration numbers**: the files in `migrations/` go 0001 to 0011, then 0014 onwards. Numbers 0012 and 0013 were
  never used; nothing is missing. To check all are applied, compare the file list with `SELECT name FROM schema_migrations ORDER BY name`.

## 6. Backups and restore
- Nightly: `deploy/backup.sh` from root's cron (`15 1 * * *`); without Docker, run it as `BACKUP_MODE=host /opt/skillforge/current/deploy/backup.sh`, which reads MySQL credentials from `/etc/skillforge/mysql-backup.cnf` (mode 600) and the database name (and, for a database on another server, its host and port) from `DATABASE_URL` in `/etc/skillforge/skillforge.env` (`DB_NAME=<name>` overrides it).
  The user in `mysql-backup.cnf` must be `root` or a backup user with `SELECT, SHOW VIEW, TRIGGER, LOCK TABLES` on the database and
  `RELOAD, PROCESS, REPLICATION CLIENT, SHOW_ROUTINE` globally (the dump uses `--single-transaction --routines --triggers --source-data=2 --flush-logs`);
  the SkillForge database user is not enough ("needs RELOAD or FLUSH_TABLES"). The dump is written as `.partial` and renamed only when it
  finished: a failed run keeps no dump, prints `BACKUP FAILED: <reason>` and exits non-zero, so cron mails the error. It writes a compressed dump with a SHA-256 file (check a copy with `sha256sum -c <file>.sha256` in the folder holding both) and keeps 30 days, then copies the uploaded files to `/var/backups/skillforge/files/`
  (files deleted in the app stay in that copy, so an older dump never points at a missing file). The copy includes the
  purge archives in `retention-archives/` (section 18). **Copy backups off the server**, files folder included
  ("Off-server copies" below).
- **Permissions** (security review 2026-12-23, M3): the dumps hold the whole database (password hashes, personal
  data, results, audit log). The script runs with `umask 077`, keeps `/var/backups/skillforge` (and `files/`) at mode
  700 and writes every dump, `.partial` and `.sha256` file at mode 600, in Docker and host mode alike. **Upgrading an
  existing install** (folders and dumps made by an older script are readable by every local account), once, as root:
  `chmod 700 /var/backups/skillforge /var/backups/skillforge/files && chmod 600 /var/backups/skillforge/skillforge-*`.
  Check: `stat -c '%a %n' /var/backups/skillforge /var/backups/skillforge/skillforge-* | sort | uniq -c` shows only 700
  and 600. Keep the same modes on the off-server copy (`rsync -a` keeps them).
- **Overrides** (environment variables of `backup.sh`): `BACKUP_DIR` (default `/var/backups/skillforge`), `KEEP_DAYS`
  (30), `BACKUP_MODE` (`docker` or `host`), `SETTINGS_FILE` (host mode, default `/etc/skillforge/skillforge.env`),
  `DB_NAME` (overrides the name from `DATABASE_URL`), `MYSQL_DEFAULTS_FILE` (host mode, default
  `/etc/skillforge/mysql-backup.cnf`), `FILES_DIR` (uploaded files; default `FILE_STORAGE_HOST_DIR` from `.env.prod`
  with Docker, otherwise `/var/lib/skillforge/files`). For example a test run into a scratch folder:
  `sudo BACKUP_MODE=host BACKUP_DIR=/tmp/sf-backup-test /opt/skillforge/current/deploy/backup.sh`.
- Every 5 minutes: copy the MySQL binary logs off the server (for point-in-time recovery, "Off-server copies" below).
- Restore drill (quarterly): start a scratch MySQL, restore into it as in "Restore from the off-server copies" below, run `migrate`, copy `files/` from the backup into the files folder (owned by the service user), start the API against it,
  sign in, open the matrix and one course file. Record time taken.

### Off-server copies
`deploy/offsite-copy.sh` copies the backups to a mounted folder, to another server over SSH (rsync), or both. **It is
off until you set it up**: without `/etc/skillforge/offsite.conf` it does nothing and says so.

| Command | How often | What it does |
|---|---|---|
| `offsite-copy.sh backups` | nightly, after `backup.sh` | Copies finished dumps (those with a `.sha256`) and new uploaded files, then removes old copies |
| `offsite-copy.sh binlogs` | every 5 minutes | Copies the MySQL binary logs, the one being written included. At most about 5 minutes of work can be lost |

Set it up on the server that runs MySQL, as root:
1. `apt install rsync age` (`age` only for encryption, `openssh-client` for SSH).
2. The destination: make a folder only its owner can open (`chmod 700`) and an empty file `.skillforge-offsite` in it.
   Nothing is written to a place without that file, so an unmounted disk is noticed. On another server, use an account
   that only serves this purpose; rsync must be installed there.
3. For SSH: `ssh-keygen -t ed25519 -N '' -f /etc/skillforge/offsite-ssh-key`, add the `.pub` line to that account's
   `authorized_keys`, and save the server's key with `ssh-keyscan <server> > /etc/skillforge/offsite-known-hosts`
   (compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` run on the backup server). An unknown or
   changed server key is refused.
4. Encryption (recommended): on **another** computer run `age-keygen -o skillforge-backup-key.txt`. Keep that file in
   the company password manager; without it the copies cannot be opened. Put only its `age1...` public key in
   `/etc/skillforge/offsite-age-public-key.txt` on this server. This server cannot open its own copies, and the script
   refuses a file that holds a private key. File names and sizes stay visible.
5. Copy `offsite/offsite.conf.example` (in the `deploy/` folder) to `/etc/skillforge/offsite.conf` (mode 600) and edit
   it. Use `BACKUP_MODE=docker` with Docker. The file is read as text, never run.
6. Run `offsite-copy.sh backups` and `offsite-copy.sh binlogs` once by hand. The first run copies everything there is.
7. Turn on the timers: copy the four `offsite/skillforge-offsite-*` files to `/etc/systemd/system/`, then
   `systemctl daemon-reload && systemctl enable --now skillforge-offsite-backups.timer skillforge-offsite-binlogs.timer`.
   With Docker, first change the path in both `.service` files to `/opt/skillforge/deploy/offsite-copy.sh`. Or use
   root's crontab, with the same path change for Docker:
   ```
   30 2 * * *   /opt/skillforge/current/deploy/offsite-copy.sh backups > /dev/null
   */5 * * * *  /opt/skillforge/current/deploy/offsite-copy.sh binlogs > /dev/null
   ```

**Checks and clean-up**: a dump is checked against its own checksum before it is sent, and every copy is compared with
the original by checksum on both sides. Dumps older than `OFFSITE_KEEP_DAYS` (90) are removed only after a run without
problems, and the newest `OFFSITE_KEEP_LAST` (7) good ones always stay, however old. In a folder those are read again
and checked every night; over SSH only that both files are there. Binary logs are kept `OFFSITE_BINLOG_KEEP_DAYS` (35)
and never less than the oldest of those dumps needs. Uploaded files are never removed at the destination.

**When it fails** it prints `OFFSITE COPY FAILED: <reason>` and exits with an error: cron mails it; with the timers see
`systemctl --failed` and `journalctl -u skillforge-offsite-backups` (or `-binlogs`), and **have your monitoring watch
those two services**, because systemd sends no mail. One destination failing does not stop the other.

| Message | Do this |
|---|---|
| `has no .skillforge-offsite marker file` | The disk is not mounted, the path is wrong or the server cannot be reached; the end of the message says which |
| `the newest nightly backup is ... more than 24 hours old` | `backup.sh` did not run; see its cron mail |
| `does not match its checksum file` | The dump on this server is damaged. Run `backup.sh` again, and check the disk |
| `the copy dumps/... is damaged` | Delete that copy and its `.sha256` at the destination and run again |
| `gap in the binary logs` | Shown once: a log was removed before it was copied, or numbering started again. Run `backup.sh`, then `offsite-copy.sh backups` |
| `the previous ... run is still going` | Normal once after a large first copy; otherwise the destination is slow |

A person with root on this server can also delete the copies it can reach. If that matters, let the backup server or
storage keep its own snapshots.

### Restore from the off-server copies
To the state just before a mistake, on a **new or scratch** MySQL 8 server that holds no `skillforge` database.
Stop the SkillForge API and worker first when it is the live server. Times are UTC.
1. Copy `dumps/`, `binlogs/` and `files/` to a private folder and check them, in `dumps/` and in `binlogs/`:
   `sha256sum -c -- *.sha256`. The newest binary log has no checksum file yet; that is normal.
2. When encrypted: `for f in *.age; do age -d -i skillforge-backup-key.txt -o "${f%.age}" "$f"; done` in both folders
   (and for the files in `files/`, `find files -name '*.age'`).
3. Choose the newest dump from **before** the mistake, and load it:
   ```bash
   mysql -e 'CREATE DATABASE skillforge CHARACTER SET utf8mb4'
   gunzip -c dumps/skillforge-<time>.sql.gz | mysql skillforge
   ```
4. Find where the binary logs continue: `gunzip -c dumps/skillforge-<time>.sql.gz | head -n 60 | grep LOG_POS` shows a
   log name and a position, for example `mysql-bin.000042` and `157`.
5. Copies are named `<time started>-<log name>`. Give `mysqlbinlog` the newest copy of that log started at or before the
   dump, and every later one, in order, **in one command**. It stops before the first change at or after the time given:
   ```bash
   cd binlogs && TZ=UTC mysqlbinlog --start-position=157 --stop-datetime='2026-12-28 09:14:00' \
     20261228T011501Z-mysql-bin.000042 20261228T060000Z-mysql-bin.000043 | mysql
   ```
   `--start-position` applies to the first log only. The logs hold every database of the server; to restore into a
   server that has others, add `--database=skillforge`.
6. Copy `files/` into the files folder (`chown -R skillforge:skillforge`, or `SKILLFORGE_UID:SKILLFORGE_GID`), check the
   database user exists and has its rights, run the migrations, start the API, and sign in. Then run `backup.sh`.

`deploy/offsite/test-offsite.sh` runs all of this with made-up data on MySQL servers of its own in a temporary folder.

## 7. Incident playbooks
| Symptom | Check | Action |
|---|---|---|
| `/health` shows `mysql: down` | Service status and mysql logs (section 1), disk space | Free disk (old binary logs), restart mysql; if the data is damaged, restore (section 6) |
| `/health` shows `files: down` | `ls -ld /var/lib/skillforge/files`; disk space | The folder must exist and belong to the service user: `skillforge` without Docker, `SKILLFORGE_UID`/`SKILLFORGE_GID` with Docker. Without Docker, `ReadWritePaths` in both systemd units must match `FILE_STORAGE_DIR` |
| Uploads fail with "Request Entity Too Large" | nginx error log | Files are limited to 250 MB; `client_max_body_size` in the nginx file must stay at 260m |
| `/health` shows `redis: down` | redis logs | Restart redis. Users must sign in again; no learning data is lost. While Redis is down every signed-in request answers 503 `AUTH_UNAVAILABLE` (the access-token revocation check fails closed, section 28) |
| Everyone signed out suddenly | Redis restarted without its saved data | Docker: check the `redis-data` volume is mounted. Without Docker: check `dir` and `save` in `/etc/redis/redis.conf` |
| "Too many attempts" on sign-in | Rate limit 20 sign-in tries per minute per IP | Usually a script or shared NAT; wait one minute. Raise `AUTH_RATE_LIMIT_PER_MINUTE` only if the office shares one IP. Session renewal (every page load) has its own limit, `REFRESH_RATE_LIMIT_PER_MINUTE` (default 120 per address): when it is reached the app waits and tries again instead of signing people out |
| People land on the sign-in page after many page loads, API log shows `429` on `/auth/refresh` | How many people share the office's internet address | Raise `REFRESH_RATE_LIMIT_PER_MINUTE` (for example to 300 for 200 people behind one address) and restart the API |
| The site answers 500 and the nginx error log says "Permission denied" on `index.html` (without Docker) | `id www-data` lists the `skillforge` group | `usermod -aG skillforge www-data`, then `systemctl reload nginx` (workers get the group only after a reload) |
| A SCORM course stays "In progress, 0:00" after the learner finished it; the browser console says "target origin ... does not match" | The address in the browser vs `APP_BASE_URL`/`SERVER_NAME` | The player sends results to the origin of `APP_BASE_URL` (or `https://<SERVER_NAME>`). On a trial install with a port, set `APP_BASE_URL=http://<host>:<port>` and restart the API |
| API does not start after an update (without Docker) | `journalctl -u skillforge-api -n 100` | `activate-release.sh --rollback`, then fix and build a new release |
| nginx shows 502 Bad Gateway (without Docker) | `systemctl status skillforge-api`; `API_UPSTREAM` port matches `PORT` in the settings file | Restart the API; re-render the nginx file if the port changed |
| No admin can sign in (all locked out or no password, and Google is down) | Audit log, if anyone can reach it | Issue a new temporary password from the server console: `skillforge-setup.sh first-admin --domain <d> --email <admin> --new-password` (Docker: `run --rm migrate node dist/setup/setup-cli.js ...`) |
| Google sign-in fails for everyone | API logs `GOOGLE_*` errors | Check client secret, redirect URI, server clock (`timedatectl`). Meanwhile people can sign in with a password (section 11) |
| "Too many wrong passwords" for one person | Audit log, actions `auth.sign_in_failed` and `auth.account_locked` | Confirm with the person that the tries were theirs, then **Unlock** on the People screen; if not theirs, set a new temporary password instead |
| Outbox count growing | worker logs | Restart worker; if one event keeps failing, the log shows its id |
| Emails do not arrive | Email panel on Integrations & Retention; `last_error` | See section 17, "Common failures" |
| Uploads fail with "The server is short of disk space" (`STORAGE_FULL`) | `df -h /var/lib/skillforge/files`; `/health` `details.filesDiskSpace` | See section 13, "Disk full" |
| Uploads fail with "Your company has used its … GB of file space" (`QUOTA_EXCEEDED`) | Asset library line "x GB of y GB used" | See section 13, "Quota reached" |
| Uploads fail with "Wait for your other uploads to finish" (`TOO_MANY_UPLOADS`) | Nothing to fix | The person has 3 uploads running; the app queues the rest. See section 13 |
| A data purge stays "Waiting to start" | Worker running? Worker logs | Start or restart the worker. See section 18 |
| A data purge "Stopped with an error" | Error on the Purges list; worker logs `retention purge finished` | See section 18, "When a purge fails" |
| A company system says it gets no webhooks | Webhooks card: endpoint On? Deliveries list | See section 19, "Delivery troubleshooting" |
| The resource system gets `401 INVALID_API_KEY` or `429` | API keys card: status, last used | See section 19, "API keys" |
| API or worker does not start: "SKILLFORGE_FIXED_NOW is only allowed when NODE_ENV is explicitly development or test" | Settings file | Remove `SKILLFORGE_FIXED_NOW`; it is a test setting (section 21) |

## 8. Yearly maintenance
- Before 2028: split the `pmax` partition of `attempt_events` into yearly partitions (`ALTER TABLE attempt_events REORGANIZE PARTITION pmax INTO (...)`).
- Rotate `JWT_SECRET` (signs everyone out once) and database passwords.
- Every December: an L&D Admin or Super Admin adds next year's company public holidays on the **Public Holidays** page. Without them, holidays count as 8-hour working days and bench hours are overstated (ADR-008).

## 9. Move a server from without Docker to Docker
Tried end to end on a test server (December 2026): a file uploaded before the move was served afterwards by the Docker
stack, including partial (video-style) reads, and new uploads landed in the same folder. Plan about 30 minutes outside
working hours. Uploaded files stay where they are; the database moves into the MySQL container; everyone signs in again
afterwards (sessions in Redis are not moved).

**Before the window**
1. Install Docker Engine with the Compose plugin. Copy the `deploy/` folder of the release you run to `/opt/skillforge/deploy` (the release archive has it as `deploy/`; take `docker-compose.prod.yml`, `.env.prod.example` and `backup.sh` from the same version's source code).
2. `cp deploy/.env.prod.example deploy/.env.prod`, `chmod 600` it and fill it in:
   - `JWT_SECRET`, `GOOGLE_*` and the host name: the same values as in `/etc/skillforge/skillforge.env`.
   - `SKILLFORGE_UID` and `SKILLFORGE_GID`: the output of `id -u skillforge` and `id -g skillforge`, so the containers own the existing files.
   - `FILE_STORAGE_HOST_DIR`: the `FILE_STORAGE_DIR` the server uses now (normally `/var/lib/skillforge/files`).
   - `TLS_CERT_DIR=/etc/skillforge/certs` (the same certificate).
   - New `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD` and `REDIS_PASSWORD`.
3. Build the images for the same version that runs now (`deploy/docker/build-images.sh <version>`, or load them from a file) and set `IMAGE_TAG` to it.

**In the window** (as root, from `/opt/skillforge`)
1. Stop the old services and take a final dump:
   ```bash
   systemctl stop skillforge-api skillforge-worker nginx
   ```
   ```bash
   mysqldump --defaults-extra-file=/etc/skillforge/mysql-backup.cnf --single-transaction --routines --triggers --set-gtid-purged=OFF skillforge > /root/skillforge-move.sql
   ```
2. Start MySQL and Redis in Docker and load the dump:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --wait mysql redis
   ```
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" skillforge' < /root/skillforge-move.sql
   ```
3. Run migrations and start everything:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate
   ```
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d
   ```
4. Check: `https://<host>/health` shows MySQL, Redis and files `up`; sign in; open the Weekly Matrix and one uploaded course file.

**Roll back** (only within the window: anything saved in Docker after the move is not in the old database)
```bash
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod down
```
```bash
systemctl start mysql redis-server skillforge-api skillforge-worker nginx
```
Do not add `-v` to `down`: it deletes the Docker MySQL data.

**After a good move**
- Stop the old services from starting again: `systemctl disable --now skillforge-api skillforge-worker nginx mysql redis-server`.
- Change the backup cron line to the Docker form (`15 1 * * *  /opt/skillforge/deploy/backup.sh`); it copies the same files folder.
- Keep `/var/lib/mysql` and `/root/skillforge-move.sql` for 30 days, then remove them and the MySQL and Redis packages.

## 10. Change the server name
The host name is one setting, `SERVER_NAME`. The app address, the Google redirect address and the nginx site follow from it.

1. Get a certificate that covers the new name and put it in the certificate folder (`fullchain.pem`, `privkey.pem`).
2. Point the new name at the server in DNS.
3. If Google sign-in is on, add `https://<new name>/api/v1/auth/google/callback` to the redirect addresses of the Google client. Keep the old one until the move is done.
4. Apply the name:
   - Without Docker: `sudo /opt/skillforge/current/deploy/set-server-name.sh <new name>` (overrides: `ENV_FILE`, `BASE`, `NGINX_CONF`, `TLS_CERT_PATH`). If nginx refuses the new site, the script puts the previous files back and changes nothing. The previous nginx site is kept as `skillforge.conf.<stamp>.bak` (only when there was one; delete old ones once the change is confirmed). The previous settings file, which holds secrets, is copied to a private temporary file (mode 600) and deleted when the change succeeded; it is never left in `/etc/skillforge`. Older versions of the script left `skillforge.env.<stamp>.bak` copies there: delete them (`sudo rm /etc/skillforge/skillforge.env.*.bak`).
   - `APP_BASE_URL`: kept when its host is the new name (a trial on a port or plain http), commented out otherwise; `GOOGLE_REDIRECT_URI` is always commented out. The nginx site is rendered from the template on every run, so a trial install's changed `listen` lines must be edited again afterwards (README step 4, "Trial install").
   - Docker: change `SERVER_NAME` in `deploy/.env.prod`, then `docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml up -d`.
5. Check `https://<new name>/health` and sign in once.

Everyone is signed out once, because sign-in cookies belong to the old name. Bookmarks to the old name stop working unless DNS for it is kept and nginx gets a redirect for it.

## 11. Password sign-in (fallback to Google)
Password sign-in (ADR-015) keeps SkillForge usable on a day Google sign-in is down. It is on unless `AUTH_PASSWORD_LOGIN=false`.

**Give someone a password, or reset a forgotten one**
1. A Super Admin or L&D Admin opens **People**, finds the person and chooses **Temporary password**, then **Create temporary password**.
2. The password is shown once. Give it to the person in person or by phone, not by email or chat.
3. It works for 72 hours. At sign-in they must choose their own (at least 12 characters). Their old password, if any, stops working and they are signed out everywhere.

Only a Super Admin can set one for another Super Admin, and nobody can set one for themselves (use **Change password** in the header).

**Locked account**: five wrong passwords in a row lock it for 15 minutes. Check the audit log first; then **Unlock**, or issue a new temporary password if the tries were not the person's own.

**Before Google is unavailable**: give the Super Admins and L&D Admins their own passwords ahead of time, so at least one admin can sign in and issue passwords to everyone else.

**Turn it off**: set `AUTH_PASSWORD_LOGIN=false` and restart the API (Docker: `docker compose up -d`; without Docker: `systemctl restart skillforge-api`). Stored passwords are kept, so turning it back on needs no new passwords.

## 12. Flashcards and guided learning
Added by migration `0009_flashcards_guided_learning.sql` (ADR-017). It runs with every other migration during an
update (`activate-release.sh`, or the `migrate` service with Docker); nothing else changes for the server.

**Where the data lives**
- Cards and steps are part of the course itself: the draft in `course_drafts.config`, each published version in
  `course_versions.config`. Checkpoint questions are copied into the version when it is published, so later edits
  in the question bank do not change a published course.
- Learner progress, one row per enrollment and card or step:
  - `flashcard_progress`: box (1–5), streak, answers and last answer time per card.
  - `flashcard_sessions`: one row each time a learner starts a session.
  - `guided_step_progress`: step status, completion time, checkpoint tries and best score, and the reflection text.
  - `guided_checkpoint_tries`: every checkpoint try with its answers, score and the questions that were not right.
- Card pictures and step files are stored like any other course file and listed in `course_version_assets`.

**Audit log actions**: `guided.step_done`, `guided.checkpoint_try` (score only, never the answers) and
`guided.reflection_submit` (length only, never the text). Flashcard answers are not audited one by one; the
course result (`enrollment.completed`) is, as for every course.

**Support questions**

| Question | Check | Answer |
|---|---|---|
| "A step is locked" | The step list in the course | Steps open in order. The learner finishes the step before it; a file step needs its required viewing percent |
| "I passed the checkpoint but the course is not done" | Manager's course details drawer, Steps | Every step must be done, including the reflection |
| "My reflection is wrong, can I change it?" | `guided_step_progress.reflection_text` | Not in the app. Answers are kept as written, for the record |
| "Flashcards say: finish the main content first" | The course's files in the course view | The learner views the course files first; then sessions start |
| "The course shows 99%" | Drawer | Progress stops at 99% until the course passes (mastery share reached, or every step done) |

**Step files are locked with their step**: the file link of a step whose turn has not come answers 409 `STEP_LOCKED`
to the learner, unless the same file is open to them in another course. L&D (content authors) can always open it.

## 13. File storage limits and purge
Added by migration `0010_asset_purge.sql` (ADR-011 addendum, 2026-12-19). Settings, all optional, in the settings
file (without Docker) or `deploy/.env.prod` (Docker); restart the API and worker after a change.

| Setting | Default | What it does |
|---|---|---|
| `STORAGE_MIN_FREE_MB` | `2048` | Uploads are refused (`507 STORAGE_FULL`) when free space on the disk that holds `FILE_STORAGE_DIR` would drop below this |
| `STORAGE_QUOTA_GB` | `50` | Space each company's files may take. `0` means no quota. Refused uploads get `409 QUOTA_EXCEEDED` |
| `STORAGE_PURGE_AFTER_DAYS` | `30` | Files of deleted assets are removed from disk this many days after deletion |
| `UPLOAD_MAX_CONCURRENT_PER_USER` | `3` | Uploads one person may have running at once, across all API processes (`429 TOO_MANY_UPLOADS`) |

**How space is counted**
- The quota counts every file of the company that is still on disk: files in the library and deleted files
  that are not purged yet. Deleting a file frees its quota space only when the purge removes it.
- The checks run before an upload starts (using the request size), again when the file has arrived, and a last
  time inside the transaction that records the file, under a per-company lock (the company's `tenants` row), so
  uploads at the same moment cannot pass the quota together. Uploads of one company take turns for that last step
  only (a few milliseconds); other companies are not affected.
- Every refused upload is in the audit log as `asset.upload_rejected` with reason `storage_full`,
  `quota_exceeded` or `too_many_uploads`.

**Purge job** (worker, at start and every 6 hours)
- Removes the file of each asset deleted more than `STORAGE_PURGE_AFTER_DAYS` ago that **no course version uses**
  (`course_version_assets`). Files of published versions are kept forever, even when deleted from the library.
- Sets `content_assets.purged_at`; the row stays for history. Audit action `asset.purge` with actor "System" and
  details `name`, `sizeBytes`, `deletedAt`, `fileWasMissing`.
- At most 2,000 files per run, in batches of 100. A file already missing from disk counts as purged. Running it
  twice, or on two workers, is safe.
- Log line `purged files of deleted assets` with `purged`, `alreadyMissing`, `bytes` and `failed`. A file it could
  not remove logs `could not purge a deleted file` with the asset id, and is tried again next run.
- To see what the next run will remove:
  `SELECT id, original_filename, size_bytes, deleted_at FROM content_assets a WHERE purged_at IS NULL AND deleted_at < NOW() - INTERVAL 30 DAY AND NOT EXISTS (SELECT 1 FROM course_version_assets c WHERE c.asset_id = a.id);`
- A purged file cannot be brought back from the app. To restore one, copy it from a backup taken before the
  purge to the path in `storage_key` under `FILE_STORAGE_DIR`, then set `purged_at` and `deleted_at` back to NULL.

**Disk full** (`STORAGE_FULL`)
1. `df -h /var/lib/skillforge/files`. Check what else fills the disk (MySQL binary logs, backups, Docker images:
   `docker system df`).
2. Free space or grow the disk. Uploads work again at once; nothing needs restarting.
3. Only if the floor is too high for a small disk, lower `STORAGE_MIN_FREE_MB` (never below about 1024: MySQL
   needs room too).

**Quota reached** (`QUOTA_EXCEEDED`)
1. Ask the content team to delete files they no longer need. Space comes back after `STORAGE_PURGE_AFTER_DAYS`.
2. If the company needs more now, raise `STORAGE_QUOTA_GB` (check the disk has the room), then restart the API.
3. Space per company: `SELECT tenant_id, ROUND(SUM(size_bytes)/POW(1024,3),1) AS gb FROM content_assets WHERE purged_at IS NULL GROUP BY tenant_id;`

**Too many uploads** (`TOO_MANY_UPLOADS`): the app sends at most three files at a time and queues the rest, so
people normally never see this. Uploads in flight live in Redis (`sf:uploads:inflight:<user id>`, one entry per
upload). An entry left by an API process that stopped mid-upload lapses on its own after an hour.

## 14. Certificates
A person who passes a course whose setting **Issue a certificate when passed** is on gets one certificate for that
enrollment (ADR-018). It is created in the same database transaction that marks the enrollment passed.

**Setting** `CERT_SIGNING_SECRET` (required in production, at least 32 characters, `openssl rand -base64 48`).
- Without it the API and worker refuse to start ("CERT_SIGNING_SECRET is required in production"),
  `activate-release.sh` stops before switching, and Docker Compose refuses to start.
- Each certificate is signed with HMAC-SHA256 over its content in canonical JSON. The row stores
  `signing_key_id`: the first 16 hex characters of the SHA-256 of the secret, never the secret itself.
- Keep a copy in the company password manager and in the backups of the settings file.

**Lost or changed secret.** Certificates signed with another value cannot be checked any more: the verification
page shows "The signature cannot be checked", while their status (Valid, Expired, Revoked) still shows. They cannot
be signed again. **Never change the secret unless it leaked.** If it leaked:
1. Generate a new one, put it in the settings file and restart the API and worker.
2. New certificates use the new value. Old ones now show "cannot be checked".
3. Tell L&D, so they can answer questions about older certificates.
A certificate whose stored content was changed in the database shows "The signature does not match".

**Check a certificate** (anyone, no sign-in): `https://<SERVER_NAME>/verify/<certificate number>`. The number is
on the PDF, next to "Certificate number". The page reads `GET /api/v1/public/certificates/<number>`, limited to
`AUTH_RATE_LIMIT_PER_MINUTE` requests a minute per address. It shows the name, course and version, issue and
expiry dates, status with the revoke date (not the reason), the company name and the signature check. An unknown
number shows "We could not find this certificate".
- From the database: `SELECT id, user_id, issued_at, expires_at, revoked_at, revoke_reason, signing_key_id FROM certificates WHERE credential_uuid = '<number>';`

**PDF**: `GET /api/v1/certificates/<id>/pdf` (A4 landscape, QR code to the verification page). The owner, L&D
Admins, Super Admins, Auditors and the person's managers can download it. The QR code uses the server name in
effect when the PDF is made. After a [server name change](#10-change-the-server-name), the signed content still
holds the old address; the verification page works on the new name by certificate number. The PDF is drawn again at
each download and never stored; the signature covers the certificate's data, not the file, so a change to the
PDF's look or fonts does not affect any certificate already issued.

**Revoke**: L&D Admin or Super Admin, on the **Certificates** page: **Revoke**, give a reason (5 to 255
characters) and type `REVOKE`. A revoke cannot be undone in the app; if it was a mistake, the person passes the
course again in a new enrollment.

**Audit and events**
| What | Audit action | Event |
|---|---|---|
| Certificate issued | `certificate.issue` (details: credential number, course, version, expiry) | `certificate.issued` |
| Certificate revoked | `certificate.revoke` (details: reason, status before) | `certificate.revoked` |

**Demo data**: `seed:demo` adds three certificates (Liam, Kiran and Priya; Priya's is revoked), signed with the
secret of the environment it runs in.

## 15. Reports and exports
The **Reports & Exports** page and the Weekly Matrix **Export** button (ADR-019, ADR-028). No new setting, job or command.

**Routes**
- `GET /api/v1/reports/<report>`: the first 50 rows, the total and the filter choices. Needs `report:read`. Not audited.
- `GET /api/v1/reports/<report>/export?format=csv|xlsx|pdf&<filters>`: the whole report as a file. Needs `report:export`.
- `GET /api/v1/my/transcript/pdf` (own) and `GET /api/v1/people/<id>/transcript/pdf` (needs `report:export` and the person in
  scope, else 404): one person's training transcript. Drawn at each download, not stored.
- `GET /api/v1/my/attempts/<id>/pdf` (own) and `GET /api/v1/reviews/<attemptId>/pdf` (whoever may open that review): one
  attempt's summary, without questions and answers. Drawn at each download, not stored.
- `<report>` is `employee-progress`, `bench-utilization`, `course-effectiveness`, `certificate-register`,
  `audit-log`, `integrity-review`, `activity`, or `weekly-matrix` (export only). The audit log also needs `audit:read` with company-wide access,
  and the certificate register `certificate:register`; without them the report answers 404.
- Who sees whom: Super Admin, L&D Admin and Auditor (company-wide) see everyone; anyone else sees the people in
  their scope except themselves, as on the Weekly Matrix. The certificate register uses the Certificates page's rule.

**Audit**
| What | Audit action | Details |
|---|---|---|
| A report or the Weekly Matrix downloaded | `report.export` (record type `report`, record ID = report name) | report, title, format, filters, row count. Never row data. |
| A training transcript downloaded | `report.export` (record ID `transcript`) | the same; the filters hold the person's ID and name, the row count is the number of courses |
| An attempt summary downloaded | `report.export` (record ID `attempt-summary`) | the same; the filters hold the attempt ID and the person's ID and name. Never the result |

The entry is written when the download starts, after the row limit check. A download that is refused (too many rows,
bad filters, no access) writes no `report.export` entry. To see who downloaded what:
`SELECT created_at, actor_email, resource_id, JSON_EXTRACT(details, '$.rowCount') FROM audit_logs WHERE action = 'report.export' ORDER BY id DESC LIMIT 50;`

**Row limit**: one download holds at most **50,000 rows** (`EXPORT_ROW_LIMIT` in `packages/shared/src/reports.ts`).
Above it the API answers 422 `EXPORT_TOO_LARGE` ("This export has N rows. One file can hold at most 50,000. Narrow
the dates or filters and try again."), and the page shows the same message. The preview still works.

**PDF limit**: a PDF holds at most **5,000 rows** (`PDF_ROW_LIMIT`). Above it the API answers 422 `EXPORT_TOO_LARGE`
with `details.format = "pdf"` ("This report has N rows. A PDF can hold at most 5,000. Download CSV or Excel instead,
or narrow the dates or filters."); the page turns the **Download PDF** button off and says why. A 5,000-row PDF is
about 190 pages (portrait) to 300 pages (landscape), about 1 MB, and takes 2 to 4 seconds to draw (other requests are served in between pages); the 50,000-row
CSV and Excel limit is unchanged.

**How files are made**
- Files are streamed to the browser as rows are read: the CSV writer waits whenever the connection is full, and the
  employee progress and audit log reports read the database as a stream. A download does not hold the whole file
  in the API's memory. The browser builds the file before saving it.
- CSV: RFC 4180, UTF-8 with a byte order mark, CRLF line ends. Excel: a Summary sheet and a data sheet (exceljs
  streaming writer).
- PDF (`apps/api/src/modules/reports/pdf-writer.ts`, pdfkit, the certificate fonts): A4, landscape above six columns,
  only the columns marked for PDF on wide reports (the header says the full set is in CSV and Excel). Rows are a
  fixed two lines high; longer text ends with "…". Each finished page is sent straight away and the writer waits
  while the connection is full. PDFs have no formulas, so no `'` is added.
- **PDF fonts** (`apps/api/src/common/pdf`, every PDF including certificates): Noto Sans, Noto Sans Devanagari and
  Noto Sans Gujarati from `apps/api/assets/fonts` (SIL Open Font License, licence files beside them). They ship with
  the API, nothing is installed on the server. Each file embeds only the letters it uses (about 10 to 20 KB). Letters
  of other scripts (Tamil, Bengali, Arabic, Chinese, emoji) show as `?`. To add a script: add its Noto font files and
  licence, and a family in `pdf-fonts.ts`. If a PDF fails with `ENOENT … assets/fonts`, the release was copied
  without its `assets` folder: install the release again.
- Text cells starting with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'` (formula injection guard).
- If a download (any format, PDF included) fails after it started (for example the database connection drops), the API logs
  `Export <report> (<format>) failed after it started` and cuts the connection, so the browser reports a failed
  download instead of saving half a file. Ask the person to try again.

**How the numbers are worked out** (also shown under each report and on the Excel Summary sheet)
- *Employee progress*: one row per enrollment of a non-cancelled assignment. Best score = highest score of the
  attempts that count; attempts used = attempts started except voided ones; days overdue = calendar days after
  the due date for courses not passed. Flashcards and Guided Learning have no attempts.
- *Bench utilization*: uses the Weekly Matrix rules (ADR-008, ADR-009) and the same code: working hours per day from
  the employee's work pattern (8 by default), 0 on public holidays. Bench available = working hours minus project
  hours per day, never below 0. Training scheduled = learning blocks in the range. Training completed = blocks of
  courses the employee has passed, or blocks marked done (the app does not mark single days done yet).
  Utilization = scheduled ÷ available, at most 100%. People on the matrix only: active, with a resource
  model, or `UNASSIGNED` with a project booking or planned training in the range (ADR-035).
- *Course effectiveness*: enrollments of assignments starting in the range. Completed = passed. Average attempts
  counts enrollments with at least one attempt; first-attempt pass rate counts first attempts that are finished.
  Average time spent = average per person with measured time (test attempts from start to hand-in, SCORM reported
  time; Homework not measured). Integrity flag rate = attempts with the verdict REVIEW or INVALID ÷ proctored
  attempts with a verdict (voided and given-back ones included).
- *Certificate register*: the Certificates page's list and status rules. Expiring soon = valid and expiring within
  the chosen days (default 30).
- *Integrity review*: attempts with `integrity_verdict` REVIEW or INVALID handed in during the range (the review
  queue's attempts, without the written work that is only waiting for a grade). Main reasons are recomputed from the
  attempt's events with the policy version it started with (`scoreIntegrity`), the three rules that took the most
  points. Outcome = the latest `review_decisions` row that is not a NOTE; working days to decision run from the day
  after the hand-in to the first decision, skipping weekends and the company's public holidays. Read-only viewers
  (Auditors, without `review:decide`) see decided items only, as in the review queue.
- *Activity over time*: per period (UTC days; weeks from Monday; calendar months; the first and last period cut to
  the range). Active learners = distinct people with an attempt started, or an `answer.saved` or `scorm.commit`
  event, in the period. Completions = `enrollments.completed_at`; passes = PASSED attempts by hand-in time;
  certificates by issue time (revoked ones included). Time spent counts attempts started in the period (a SCORM
  attempt's whole reported time goes to the period it started in). The range is at most 366 days.

**Performance and when to add rollups.** Reports query the live tables on every view (no `daily_rollups` table and
no background export jobs yet; spec 10.1 and 10.3 are deferred). At about 200 employees a report takes well under
a second (load test 2026-12-22: every preview under 0.9 s at the 95th percentile with 20 people at once, ADR-028).
The integrity review recomputes the reasons from each listed attempt's events, and activity over time reads the
attempt history by date (`idx_ae_time`): both are the first to watch if previews slow down. Plan the rollup table and background exports when any of these happens:
- a report preview regularly takes more than 2 seconds (check the API request log for `/api/v1/reports/`);
- normal downloads pass 5,000 rows, or people hit the 50,000-row limit;
- downloads make other pages slow while they run.


## 16. People import from a CSV file
**Import from CSV** on the People screen (ADR-020). No new setting, job, command or database change. It is the fallback
for the Google directory sync (spec 9.2), which is not built yet.

**How to import**
1. Sign in as a Super Admin or an L&D Admin (company-wide). Open **People**, then **Import from CSV**.
2. Download the template, fill it in (or export from the HR spreadsheet with the same column names) and save it as
   **CSV UTF-8**. At most 2,000 people and 1 MB per file; split larger lists.
3. Choose the file. Tick **Create missing departments and stacks** only when the file is meant to add new ones.
4. Press **Preview**. Nothing is saved. Check the **Errors** filter first, then **Updates**.
5. With no errors, press **Apply**. Every row is saved in one transaction, or none.

**Routes** (both take `multipart/form-data`: the file in a field named `file`, and `createMissing` = `true` or `false`)
- `POST /api/v1/users/import/preview`: the result for every row, the counts and a `previewToken`. Not audited.
- `POST /api/v1/users/import/apply`: the same file and option plus `previewToken`. Answers the counts.
- Both need `user:manage` and the Super Admin or L&D Admin role with company-wide scope; anyone else gets 403.

**Rules** (all in `packages/shared/src/people-import.ts`)
- Matched by email only, ignoring letter case. A blank cell keeps the current value; the import never clears one.
- Never deletes, offboards, reactivates, takes roles away, or changes passwords or Google accounts. The optional
  `role` column adds one role under the People screen's rules (section 28). New people: role Employee (own scope), status Active, resource model Bench, no password, no Google account until their first Google sign-in.
- Weekly hours: the total ÷ 5 for each weekday, from today (UTC), through the work-pattern rules (ADR-009). The same
  weekly total as today keeps the current pattern. A total that does not split into quarter hours keeps the current
  pattern with a warning.
- A department or tech stack is known when a department has that name, or someone or a bundle already has that
  stack. Names match ignoring letter case and keep the stored spelling.

**Errors and fixes**
| Message | Fix |
|---|---|
| The file is not saved as UTF-8 text | In Excel, **Save as** → **CSV UTF-8 (Comma delimited)**. |
| The first row must name the columns, and one of them must be "email" | Start from the template. Excel files (.xlsx) and files separated by semicolons are not read. |
| A quote opened on line N is never closed | Fix the quotes on that line (a value with a comma must be in double quotes). |
| The file is larger than 1 MB / has more than 2,000 people | Split it into smaller files and import them one after the other. |
| This row has more values than the first row has column names | A stray comma: put the value in double quotes. |
| The email must end in @<domain> | Only the company's own domain (`tenants.primary_domain`). |
| This email is in the file more than once | Keep one row per person. |
| This email belongs to a deleted account | The account was deleted earlier. It cannot be re-created by import. |
| Full name is needed for a new person | Add `full_name` for people who are not in SkillForge yet. |
| Employee code X already belongs to … / is also used on line N | Codes must be unique. Two people can swap codes in the same file. |
| There is no department called "X" / No one is in the tech stack "X" yet | Fix the spelling, or tick **Create missing departments and stacks**. |
| More than one department is called "X" | Rename one of the departments first (there is no screen for this yet: ask the developers). |
| The manager … is not in the file or in SkillForge / has left the company | Add the manager to the file, or correct their email. |
| The manager chain loops back to this person | Two people would manage each other (directly or through others). |
| Weekly hours must be more than 0 and at most 60 / is not a number | Use a number like 40 or 37.5. |
| Role "X" is not known | Use `EMPLOYEE`, `MANAGER`, `LND_ADMIN`, `AUDITOR` or `SUPER_ADMIN` (or leave it blank). |
| Only a Super Admin can give the X role | An L&D Admin may only add Manager; ask a Super Admin to import that row. |
| You cannot change your own roles | Remove the role from your own row; another Super Admin can change it. |
| This person is not active. Reactivate them … | Reactivate on the People screen first. |
| Something changed since the preview (409 `IMPORT_CHANGED`) | Someone changed a person, department or manager, or the day changed, after the preview. The screen shows a fresh preview; check it and apply again. |
| The file has N row(s) with errors (422 `IMPORT_HAS_ERRORS`) | Only when calling the route directly: the screen does not allow it. |

**Audit**
| What | Audit action | Details |
|---|---|---|
| An import applied | `user.import` (record type `user_import`, record ID = import ID) | import ID, file name, rows, created, updated, unchanged, departments created, stacks created. No names or emails. |
| A person added by the import | `user.create` (record = the new user) | import ID, `source: csv_import`, the fields set: email, full name, employee code, job title, tech stack, department, manager email, weekly hours |
| A person changed by the import | `user.update` (record = the user) | import ID, `source: csv_import`, `changes: { field: { from, to } }` for each changed field (working hours as Monday to Friday lists) |
| A person's hours changed by the import | `work_pattern.set` (one per person) | as when set by hand: date, hours, previous hours |
| A role added by the `role` column | `user.role_grant` | import ID, `source: csv_import`, role, scope, roles before and after |

All entries of one import are written in the apply transaction and share its import ID. A preview writes nothing to
the audit log. People with no change get no entry. To see imports, then everything one import did:
`SELECT created_at, actor_email, details FROM audit_logs WHERE action = 'user.import' ORDER BY id DESC LIMIT 20;`
`SELECT action, resource_id, details FROM audit_logs WHERE JSON_UNQUOTE(JSON_EXTRACT(details, '$.importId')) = '<import ID>';`

**Locking**: while an apply runs, the company's user rows are locked (`SELECT … FOR UPDATE`), so sign-ins that
update `last_login_at` and other edits to people wait. With 2,000 rows this takes a few seconds at most. Avoid
running a large import at the start of the working day.

## 17. Email notifications
The worker emails people about their training over SMTP (ADR-021). Email is **off** until `SMTP_HOST` is set; the
API and the rest of the worker work the same either way.

**Settings** (settings file; restart the API and the worker after a change)
| Setting | Default | Notes |
|---|---|---|
| `SMTP_HOST` | empty = email off | The company uses Brevo: `smtp-relay.brevo.com`. Alternatives: Google Workspace relay `smtp-relay.gmail.com`, or the company mail server |
| `SMTP_PORT` | `587` | 587 with STARTTLS is the usual choice; 465 needs `SMTP_SECURE=true`; 25 is often blocked by the network |
| `SMTP_SECURE` | `false` | `true` only for port 465 (TLS from the start) |
| `SMTP_USER`, `SMTP_PASSWORD` | empty | Brevo needs both: the SMTP login and the SMTP key. A relay that allows the server by IP address needs neither. Never logged, never shown on screen, removed from stored error text. Put a password with `$`, spaces or quotes in single quotes |
| `MAIL_FROM` | empty | Required when `SMTP_HOST` is set, or the API and worker refuse to start. For example `"SkillForge <skillforge@your-company.example>"`, in double quotes in the settings file; the address must be one the relay accepts as a sender |
| `MAIL_MAX_PER_MINUTE` | `20` | Most tries per minute across the whole server. Brevo's free plan also caps 300 emails a day; keep it low on a shared mail server |

At start the worker logs `email notifications on` with host, port and limit, or `email notifications off`.

**How it works**
- Events from the outbox (`assignment.created`, `assignment.updated`, `assignment.cancelled`, `certificate.issued`,
  `attempt.flagged`, `attempt.grading`, `review.decided`, `review.overridden`, `retention.purge_finished`,
  `auth.break_glass_used`) and an hourly due-date check become rows in
  `email_notifications`, one per dedupe key (`assignment.created:<assignment>`, `certificate.issued:<certificate>`,
  `due-soon:<assignment>`, `overdue:<assignment>`, `overdue-manager:<assignment>`). A restart or a replayed event
  never queues a second email.
- Assignment changes wait 10 minutes (`assignment.changed:<assignment>:<event>`). Later changes in that time are merged
  into the waiting email. Changed back, or cancelled meanwhile: **SKIPPED**, "No longer needed".
- Results (`review-decided:<attempt>:<decision>`): when L&D changes a decision the learner gets a new email only if the
  result changes for them. They are never told about integrity checks, voiding or the reviewer's note.
- "Due soon" and "overdue" go once per assignment, so they are not repeated after the due date moves.
- Due soon: the due date is 1 to 3 days away (UTC dates), the assignment is active, at least one course is not
  passed, and it was not assigned today. Overdue: the due date was 1 to 7 days ago with courses still unfinished;
  the learner and the manager each get one.
- Every 15 seconds the worker sends waiting emails that are due, within `MAIL_MAX_PER_MINUTE`. A failed try waits
  1, 5, 15 and 40 minutes; after the 5th failure the email is **FAILED**. An email being sent is held for 10
  minutes, so if the worker stops mid-send it is tried again (rarely, the person may get it twice).
- Just before sending, the person is checked again: offboarded, suspended, deleted, no email address or turned
  emails off means **SKIPPED** with the reason.

**Statuses**
| Status | Meaning |
|---|---|
| `PENDING` (Waiting) | Queued, or waiting for the next try after a failure |
| `SENT` | The mail server accepted it. It does not prove the email reached the inbox |
| `FAILED` | Five tries failed. `last_error` has the server's reply. It is not tried again |
| `SKIPPED` | Not sent on purpose. `skip_reason`: `EMAIL_OFF` (no `SMTP_HOST`, also for emails waiting when email was turned off), `OPTED_OUT` (the person turned off "Email me about my training"), `INACTIVE` (offboarded, suspended or deleted), `NO_EMAIL`, `NO_LONGER_NEEDED` (a change to an assignment that was undone, or the assignment was cancelled, before the email went) |

Skipped emails are never sent later, so turning email on does not send a pile of old emails.

**Check delivery**
1. Sign in as a Super Admin, open **Integrations & Retention**. The **Email** panel shows on or off, the server, the
   sender, counts for 7 days and the last 50 emails. Press **Send test email to me**: it is sent at once, the result
   shows on screen and the attempt goes in the audit log (`email.test`).
2. In the database:
   `SELECT status, skip_reason, COUNT(*) FROM email_notifications WHERE created_at > NOW() - INTERVAL 1 DAY GROUP BY 1, 2;`
   `SELECT created_at, template, tries, last_error FROM email_notifications WHERE status = 'FAILED' ORDER BY created_at DESC LIMIT 20;`
3. Worker logs: `tried to send queued emails` with the count, `queued due-date emails`, or `sending emails failed`.

**Common failures** (the reply is in `last_error` and on the Email panel)
| Reply | Cause | Fix |
|---|---|---|
| `ECONNECTION` / `ETIMEDOUT` / `ECONNREFUSED` | Wrong host or port, or a firewall blocks outgoing mail | Check `SMTP_HOST` and `SMTP_PORT`; from the server, `nc -vz <host> 587`. Ask the network team to allow outgoing 587 |
| `ESOCKET` with "wrong version number" | TLS setting does not match the port | Port 587 or 25: `SMTP_SECURE=false`. Port 465: `SMTP_SECURE=true` |
| `EAUTH 535` | Wrong user name or password, or the relay does not take a sign-in | Fix `SMTP_USER`/`SMTP_PASSWORD`; for an IP-allowed relay leave both empty. Brevo: use the SMTP login (not the account email) and an SMTP key (not the account password or an API key) |
| `550` / `5.7.1` "Invalid credentials for relay" / "relay access denied" | The relay does not accept this server | Google Workspace: the admin adds the server's public IP address to the SMTP relay service (admin guide). Company server: ask the mail admin to allow the IP |
| `553` / "sender address rejected" | `MAIL_FROM` is not an address the relay allows | Use an address on the company's domain. Brevo: the sender's domain must be verified in Brevo (Senders, Domains & Dedicated IPs) |
| `421` / `450` / `4.7.0` "try again later" | The relay is limiting the server | Nothing to do: emails are tried again. Lower `MAIL_MAX_PER_MINUTE` if it happens often |
| Everything `SKIPPED` with `EMAIL_OFF` | `SMTP_HOST` empty, or the worker was not restarted | Set the settings and restart the API and the worker |

To send a FAILED email again after fixing the cause (the dedupe key keeps it from being queued twice):
`UPDATE email_notifications SET status = 'PENDING', tries = 0, next_attempt_at = NOW() WHERE status = 'FAILED' AND created_at > NOW() - INTERVAL 2 DAY;`

**Audit**
| What | Audit action | Details |
|---|---|---|
| A person turns their training emails off or on | `user.notification_settings` | `emailTraining: { before, after }` |
| A Super Admin sends a test email | `email.test` | `status` (SENT or FAILED) and the short error |

Sending an email is a system action and is not audited; `email_notifications` is the record. The table grows by a
few rows per assignment; no clean-up is needed at this size. Old sent, failed and skipped emails can be removed with the
retention console (section 18).

**Routes**: `GET /api/v1/admin/email` and `POST /api/v1/admin/email/test` (Super Admin, `integration:manage`; the test
is limited to 5 a minute), `GET` and `PUT /api/v1/my/notification-settings` (anyone signed in, own setting only).

## 18. Data retention and purge
SkillForge keeps every record forever (ADR-022). There is no automatic clean-up. A Super Admin can permanently remove
old records of seven kinds from **Integrations & Retention → Data retention**. Deleted courses and bundles can be
restored from **Content Studio → Archived / Deleted**.

**When to use it**
- A table has grown large enough to slow backups or queries (check sizes with
  `SELECT table_name, ROUND((data_length + index_length) / 1048576) AS mb FROM information_schema.tables WHERE table_schema = '<database>' ORDER BY mb DESC;`,
  where `<database>` is the name at the end of `DATABASE_URL` in the settings file, `skillforge` unless you chose another).
- A company rule says records of a kind must not be kept longer than a set time.
- Not for "tidying up": at about 200 people the tables stay small for many years. When in doubt, do not purge.

**What can be purged** (one kind per purge; age: older than 5 years, 3 years, 1 year, 6 months or 3 months, counted
from today in the company time zone (section 29); rows older than 00:00 company time on the cutoff date go)
| Records (screen name) | Table | In scope | Never touched |
|---|---|---|---|
| Test attempt history | `attempt_events` | every event of an attempt that is PASSED, FAILED or VOIDED, ended before the cutoff (`reviewed_at`, else `submitted_at`, else `started_at`) and has no event on or after it. All events of an attempt go together, so a hash chain is never left half there (ADR-013) | the `attempts` row, its answers and score; attempts in progress, submitted, being graded (GRADING) or waiting for review; and, whatever their age, attempts still waiting in the review queue: integrity verdict REVIEW or INVALID (including a VOIDED one) with no decision yet (a note is not a decision). These are counted as `skippedAttempts` |
| Audit log | `audit_logs` | entries older than the cutoff | **the last year**: the screen does not offer less than a year, the API refuses it, and the worker applies the one-year floor again on every batch. The purge's own entries are always new, so they stay |
| System event log | `domain_events` | events already published (`published_at` set) | events the worker has not handled yet |
| Email history | `email_notifications` | SENT, FAILED and SKIPPED | PENDING |
| Flashcard sessions | `flashcard_sessions` | sessions started before the cutoff | `flashcard_progress` (cards learned) |
| Guided Learning checkpoint tries | `guided_checkpoint_tries` | tries before the cutoff | `guided_step_progress` (steps done, best scores, reflections) |
| Webhook delivery history | `webhook_deliveries` | DELIVERED and FAILED | PENDING and RETRYING (still being tried) |

**Why the rest cannot be purged**: people are never hard-deleted (offboarded people keep their history); courses,
versions, enrollments, results and certificates are the training record and are checked by verification links;
files are removed only by the storage purge (section 13), which never takes a hand-in file still linked to an
attempt. Daily roll-ups, export files and voided-attempt clean-up from the master spec are not offered: they do not
exist yet.

**How a purge runs**
1. **Preview** (nothing deleted, audited `retention.preview`): exact rows, oldest and newest, people and courses, a rough
   size (MySQL's average row size times the rows).
2. **Confirm**: the typed phrase `PURGE <TABLE> BEFORE <YYYY-MM-DD>` (for example `PURGE AUDIT_LOGS BEFORE 2021-12-18`),
   the tick box, and the Super Admin's own password. A wrong password counts toward the lock (5 in a row = 15 minutes,
   section 11). If the preview was made yesterday, the API asks for a new preview. The job is saved with the cutoff
   fixed (`purge_jobs`, status QUEUED) and audited `retention.purge_start` (rows expected, archive yes or no).
3. **Run** (worker, within 30 seconds): rows are taken 2,000 at a time (attempt history: whole attempts, so a batch can
   be a little bigger for one very long attempt), each batch in its own transaction, with a 0.25-second pause between
   batches so the app stays responsive. With the archive on, each batch is written to the archive and synced to disk
   **before** its rows are deleted. Progress is saved after each batch (`deleted_row_count`, `heartbeat_at`). At the
   end the job is COMPLETED or FAILED and audited `retention.purge_finish` by the system (no person), with the counts
   and the archive checksum. For attempt history the entry also has `skippedAttempts`: attempts old enough to go
   whose history was kept because they still wait for a review decision or a grade (0 for the other kinds; `null` if
   they could not be counted, which does not fail the purge). The worker logs the same number. Purge again once they
   are decided.
4. **One at a time**: a company can have only one purge waiting or running (also enforced by the database:
   `uq_purge_one_active`).

**Archives**
- Where: `<FILE_STORAGE_DIR>/retention-archives/<company id>/<UTC date-time>-<table>-before-<cutoff>-<job>.jsonl.gz`
  (default `/var/lib/skillforge/files/retention-archives/...`), with `<same name>.manifest.json` next to it. They are
  not in the asset library and do not count toward the company's file space.
- Format: gzip of one JSON object per line, each a deleted row exactly as stored. Read one with
  `zcat <file> | head` or `zcat <file> | jq .`.
- Check: `sha256sum <file>` must equal `sha256` in the manifest, in the receipt and in the audit entry.
- Backup: the nightly backup copies the whole files folder, so archives are in `/var/backups/skillforge/files/` too
  (section 6). Copy them off the server with the rest. To get rid of an archive for good, delete it from the files
  folder **and** from every backup copy.
- The purged rows also stay in the database dumps until those age out (30 days by default, `KEEP_DAYS`) and in
  copies made off the server. A purge is complete only when those have gone too.
- Free space: before it starts, the worker checks there is at least the rough size free; otherwise the purge fails
  with "Not enough free disk space for the archive" and nothing is deleted.

**Read a receipt** (Purges list → **Receipt**, JSON)
| Field | Meaning |
|---|---|
| `jobId`, `company` | the purge and the company |
| `requestedBy`, `requestedAt` | the Super Admin who confirmed it, and when |
| `dataClass`, `cutoffDate`, `rule` | what was purged: rows of that table older than 00:00 on the cutoff date in the company time zone (named in `rule`; receipts made before migration `0025` said UTC) |
| `status`, `startedAt`, `finishedAt` | COMPLETED, FAILED (see `error`), RUNNING or QUEUED |
| `counts.previewed`, `counts.deleted` | rows counted at confirmation, rows actually deleted (deleted can be lower if rows changed meanwhile, for example an email still waiting) |
| `approxBytes` | the rough size at confirmation |
| `archive.fileName`, `archive.sha256`, `archive.bytes` | the archive and its checksum; `archive.requested: false` means none was kept |

**When a purge fails**
- The error is on the Purges list and in the receipt; the worker logs `retention purge finished` with `status: FAILED`.
- Rows deleted before the error stay deleted; they are in the archive, which is finished with `"complete": false` in
  its manifest. Start a new purge (new preview) for the rest.
- If the worker stops in the middle (crash, restart), the job stays RUNNING until 10 minutes without progress, then
  it is marked FAILED ("The worker stopped during the purge") and audited. Its archive is left as `<name>.jsonl.gz.part`
  without a manifest: `zcat` reads every batch that was deleted and then reports "unexpected end of file".
- If the first worker was only stalled (not stopped) and wakes up after its job was marked FAILED, it deletes nothing
  more: each batch first checks, under a lock on the job row, that the job is still RUNNING, and moves the heartbeat in
  the same transaction. It then stops, finishes its archive as incomplete (recorded on the job when it had none) and
  logs `retention purge finished` with status FAILED. A FAILED job is never changed to COMPLETED, and a job whose
  heartbeat moved is not marked stalled.
- "A purge is already waiting or running" (`PURGE_RUNNING`): wait for it, or, if the worker is gone for good, wait the
  10 minutes above.
- Download says the archive file is no longer there (`ARCHIVE_MISSING`): it was moved or deleted on the server; take
  it from the backup copy.

**Restore of deleted items**
- **Content Studio → Archived / Deleted** lists deleted courses (needs `content:manage`) and bundles (`bundle:manage`)
  with **Restore** (a normal confirmation). Restoring sets `deleted_at` back to empty and is audited `course.restore` or
  `bundle.restore`.
- A course is **not** put back into the bundles it was taken out of when it was deleted (the audit entry
  `course.delete` lists them in `removedFromBundles`); add it again in the bundle editor.
- A course whose draft uses a file removed for good by the storage purge (`content_assets.purged_at` set) cannot be
  restored; the message names the files. The fix is to create the course again with new files. A file only deleted
  (not purged) does not block the restore; publishing will ask for it to be replaced.

**Confirmations elsewhere** (shared danger dialog, master spec 11.3): revoking a certificate and changing a
learner's attempt limit show who and what is affected before anything is saved. Offboarding a person and resetting
progress do not exist in the app yet.

**Audit**
| What | Audit action | By | Details |
|---|---|---|---|
| Preview | `retention.preview` | the Super Admin | records, age, cutoff, rows, oldest, newest |
| Purge confirmed | `retention.purge_start` | the Super Admin | records, age, cutoff, rows expected, archive yes or no (never the password) |
| Purge finished or failed | `retention.purge_finish` | the system | status, rows deleted, attempts kept because they wait for a decision (`skippedAttempts`), archive name, checksum and size, error |
| Archive downloaded | `retention.archive_download` | the Super Admin | file name and checksum |
| Wrong password at confirmation | `auth.sign_in_failed` (`wrong_password`), `auth.account_locked` on the 5th | the person | as for sign-in |
| Course or bundle restored | `course.restore`, `bundle.restore` | the admin | title, when it was deleted |

**Routes** (Super Admin, `retention:purge`): `GET /api/v1/retention`, `POST /api/v1/retention/preview`,
`POST /api/v1/retention/purge`, `GET /api/v1/retention/jobs/:id/receipt`, `GET /api/v1/retention/jobs/:id/archive`.
Restore: `GET /api/v1/courses/deleted`, `POST /api/v1/courses/:id/restore` (`content:manage`),
`GET /api/v1/bundles/deleted`, `POST /api/v1/bundles/:id/restore` (`bundle:manage`).

## 19. Integration API and webhooks
Other company systems talk to SkillForge with API keys, and SkillForge tells them about training with signed webhooks
(ADR-023). The guide for the teams that build those connections, with examples: [Integration API guide](integration-api-guide.md).

**Setting** (optional; restart the API and the worker after a change)
| Setting | Default | Notes |
|---|---|---|
| `WEBHOOK_ALLOW_PRIVATE_HOSTS` | empty | Company systems with private addresses that may receive webhooks, comma-separated (forms below), e.g. `hr.internal.example=10.20.0.0/16,10.30.0.0/16`. Empty: webhooks go to public addresses only. A wrong entry stops the API and worker from starting with a clear message. Link-local, cloud metadata and reserved addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `192.0.0.192`, `100.100.100.200`, local-use NAT64 `64:ff9b:1::/48`) are never allowed |

`WEBHOOK_ALLOW_PRIVATE_HOSTS` entries (the forms can be mixed; earlier settings with plain addresses and ranges keep working):
| Entry | Allows |
|---|---|
| `10.20.0.0/16` or `10.20.0.5` | any host name that points into this range or to this address |
| `hr.internal.example=10.20.0.0/16` (or `=10.20.0.5`) | this host name, only when it points into this range. List the name again for a second range |
| `hr.internal.example` alone | this host name, only when it points into the usual company network ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`). Never loopback (`127.x`, `::1`), carrier-grade NAT, NAT64 or other special ranges: those need `name=range`. Before 2026-12-21 a name alone allowed any address; if a receiver stops working after the update, add `name=range` with its real range |

For a NAT64 address (`64:ff9b::/96`) the IPv4 address inside it is checked too: it must not be a never-allowed
address, and a private one must be allowed as an IPv4 address or range as well as the NAT64 range itself.

Webhook signing secrets are stored encrypted with a key derived from `CERT_SIGNING_SECRET`. If that value is ever
changed (only when it leaked, section 14), every webhook endpoint needs **New secret** and the receivers need the new
secrets; until then deliveries fail with "The signing secret cannot be read".

**API keys**
- Created and revoked by a Super Admin on **Integrations & Retention → API keys**. The full key is shown once; the
  database has only `api_keys.secret_sha256`. A lost key cannot be recovered: create a new one.
- **Rotation** (yearly, when someone who knew the key leaves, or if it may have leaked): create a new key with the same
  permissions, give it to the other system's team, check **Last used** changes for the new key, then **Revoke** the old
  one. A leaked key: revoke first, then create the new one.
- `401 INVALID_API_KEY`: wrong, revoked or expired key (expiry is the end of the chosen day, UTC). `403`: the key
  lacks the permission, or was used on a route other than the integration routes. `429 RATE_LIMITED`: more than 120
  requests a minute for that key (Redis counter `rl:apikey:<key id>:<minute>`), or more than 30 failed key checks
  (wrong, revoked or expired key) a minute from one client address (`rl:apikey-fail:<address>:<minute>`). The second
  limit answers before the database is asked, so a script trying keys costs nothing; after a minute it clears by
  itself. If a company system hits it, it is sending a wrong key: check **Last used** and the key it has.
- The training-status address contains the employee's email. The API's request log writes it as
  `/api/v1/integrations/users/[email]/training-status`, and so does nginx's access log (`sf_combined` format in the
  nginx file). nginx's error log can still show the full address when the API cannot be reached; keep its retention
  short.
- Keys act for one company. Writes are audited with `actor_id` empty and `actor_email` `api-key:sfk_<id>_ (<name>)`.

**Inbound allocation sync** (`POST /api/v1/integrations/resource-sync`): replaces the person's `resource_allocations`
rows with `source = 'RESOURCE_SYNC'` for the week sent, and updates `users.resource_model` only from the week that
contains today. Manual rows stay, except a manual row on the same day and project as a synced row, which is replaced
(listed in the answer and in the audit entry as `replaced`). The Weekly Matrix and the bench report read the same
rows. Each call is one `integration.resource_sync` audit entry with the counts. A record reported `invalid`,
`unknown_employee` or `failed` changed nothing; each record runs in its own savepoint, so a `failed` record does not
undo the others (before 2026-12-24 one clash undid the whole call).
To see what a system sent for a person:
`SELECT allocation_date, project_name, hours, updated_at FROM resource_allocations WHERE user_id = '<id>' AND source = 'RESOURCE_SYNC' ORDER BY allocation_date DESC LIMIT 20;`

**How webhooks are sent**
- The worker turns the six events (`assignment.created`, `assignment.completed`, `attempt.submitted`,
  `attempt.flagged`, `certificate.issued`, `user.offboarded`) from the outbox into rows in `webhook_deliveries`, one per event per endpoint that is on and wants that event (a replayed event never
  makes a second row). The exact body is stored, so every retry sends the same bytes.
- Every 5 seconds the worker sends due deliveries, 5 at a time, 10 seconds each at most, signed with the endpoint's
  secret (`X-SkillForge-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t.body)>`), with `X-SkillForge-Event` and
  `X-SkillForge-Delivery`. Any `2xx` is delivered. Redirects are not followed. The first 500 characters of the answer
  are kept only when the receiver is on a public address; for private and allow-listed receivers only the status code
  is kept, so an internal system's reply is never shown on the page (rows written before 2026-12-21 may still hold
  one).
- A failure waits 1 minute, 5 minutes, 30 minutes, 2 hours and 6 hours; the 6th failure is final (`FAILED`). A delivery
  being sent is held for 2 minutes, so a worker stopped mid-send tries it again (the receiver may get it twice).
- Before connecting, the host name is looked up and every address checked (also when the endpoint is saved). Private,
  loopback, carrier-grade NAT, link-local, metadata, multicast and reserved addresses are refused unless allowed above.

**Statuses** (`webhook_deliveries.status`)
| Status | Meaning |
|---|---|
| `PENDING` (Waiting) | Not tried yet |
| `RETRYING` (Will try again) | Failed; `next_retry_at` is the next try |
| `DELIVERED` | The receiver answered 2xx |
| `FAILED` | Six tries failed, the endpoint was turned off or deleted, or the secret could not be read. Not tried again |

**Endpoints turned off after failures**: 50 failed tries in a row (test events do not count; any delivered message
resets the count) turn the endpoint off (`is_active = 0`, `disabled_reason = 'TOO_MANY_FAILURES'`), audited
`webhook.auto_disabled` by the system. The card shows a red notice. Events while it is off are not kept for later;
deliveries already waiting become FAILED when their turn comes. To recover: fix the receiver, **Send test event**
until it shows delivered, then **Turn on** (this clears the count). To list them:
`SELECT name, target_url, disabled_at FROM webhook_subscriptions WHERE disabled_reason = 'TOO_MANY_FAILURES' AND deleted_at IS NULL;`

**Delivery troubleshooting** (the error is on **Deliveries** and in `webhook_deliveries.last_error`)
| Error | Cause | Fix |
|---|---|---|
| `... points to 10.x.x.x, a private or internal address` | The receiver's name resolves inside the network | If it is a company system, add its host name or range to `WEBHOOK_ALLOW_PRIVATE_HOSTS` and restart; otherwise the address is wrong |
| `... a link-local, metadata or reserved address` | Address in `169.254.x.x` and similar | Never allowed; use the receiver's real address |
| `The host name ... could not be found` / `getaddrinfo ENOTFOUND` | DNS | Check the address; from the server `getent hosts <host>` |
| `connect ETIMEDOUT` / `No answer within 10 seconds` | Firewall blocks outgoing HTTPS, or the receiver is slow | Allow outgoing 443 to the receiver (admin guide); the receiver should answer first and work afterwards |
| `connect ECONNREFUSED` | Nothing listening at that address | The receiver is down |
| Certificate errors (`unable to verify the first certificate`, `CERT_HAS_EXPIRED`) | The receiver's TLS certificate is not trusted or expired | The receiver must use a valid certificate; for a company CA (without Docker), add it with `NODE_EXTRA_CA_CERTS` in the settings file (admin guide) |
| `The receiver answered 401` / `403` | The receiver rejects the signature | It must check the raw body and use the current secret; after **New secret** it needs the new one |
| `The receiver answered 3xx (redirects are not followed)` | Old address | Update the endpoint address |
| `The signing secret cannot be read` | `CERT_SIGNING_SECRET` changed | **New secret** on the endpoint |

Useful queries:
`SELECT status, COUNT(*) FROM webhook_deliveries WHERE created_at > NOW() - INTERVAL 1 DAY GROUP BY status;`
`SELECT id, event_type, attempts, last_status_code, last_error, next_retry_at FROM webhook_deliveries WHERE status IN ('RETRYING', 'FAILED') ORDER BY id DESC LIMIT 20;`
To send FAILED deliveries again after fixing the cause (they keep their delivery number):
`UPDATE webhook_deliveries SET status = 'RETRYING', attempts = 0, next_retry_at = NOW() WHERE status = 'FAILED' AND is_test = 0 AND created_at > NOW() - INTERVAL 2 DAY;`
Worker logs: `tried to send webhooks` with the count, or `sending webhooks failed`.

`webhook_deliveries` keeps every delivery; old delivered and failed rows can be removed with the retention console
(section 18, **Webhook delivery history**).

**Audit**
| What | Audit action | By | Details |
|---|---|---|---|
| API key created | `api_key.create` | the Super Admin | name, permissions, expiry, key prefix (never the key) |
| API key revoked | `api_key.revoke` | the Super Admin | name, key prefix |
| Allocations synced | `integration.resource_sync` | the API key (or the signed-in admin) | records, updated, unknown_employee, invalid, failed, replaced hand-typed rows (count and up to 50 listed), key id and name |
| Endpoint added | `webhook.create` | the Super Admin | name, address, events (never the secret) |
| Endpoint changed, turned off or on | `webhook.update` | the Super Admin | before and after of what changed |
| New secret | `webhook.rotate_secret` | the Super Admin | name |
| Endpoint deleted | `webhook.delete` | the Super Admin | name, address |
| Test event | `webhook.test` | the Super Admin | delivered or not, answer code, error |
| Endpoint turned off after 50 failures | `webhook.auto_disabled` | the system | name, failures |

Reading the training status is not audited (it changes nothing); the key's **Last used** shows it is being used.
Webhook sends are not audited; `webhook_deliveries` is the record.

**Routes**: with an API key: `POST /api/v1/integrations/resource-sync` (`resource-sync:write`; also a signed-in user
with `integration:resource-sync`), `GET /api/v1/integrations/users/:email/training-status` (`training-status:read`).
Super Admin (`integration:manage`): `GET`/`POST /api/v1/admin/api-keys`, `POST /api/v1/admin/api-keys/:id/revoke`,
`GET`/`POST /api/v1/admin/webhooks`, `PATCH`/`DELETE /api/v1/admin/webhooks/:id`,
`POST /api/v1/admin/webhooks/:id/rotate-secret`, `POST /api/v1/admin/webhooks/:id/test` (10 a minute),
`GET /api/v1/admin/webhooks/:id/deliveries`.

## 20. API description and generated documents
SkillForge describes its own API in an OpenAPI 3.1 document. Three files are **generated from the code** and must
not be edited by hand:

| File | What it is |
|---|---|
| `docs/openapi.yaml` | the API description for people and tools |
| `apps/api/src/openapi/openapi.generated.json` | the same document, built into the API and served at `GET /api/v1/openapi.json` |
| the part of `docs/permission-matrix.md` between the `generated` markers | roles × permissions, menu pages and routes by access rule |

- **Regenerate** after changing a route, a request schema, a role's permissions or the menu: `pnpm openapi` from the
  repository root (builds the shared package and the API, writes the files, builds the API again). Commit the result.
- **Tests that guard it**: `apps/api/src/openapi/openapi.test.ts` fails when a file is out of date, when a controller
  route has no summary in `apps/api/src/openapi/route-docs.ts` (or an entry there has no route), when a route has no
  access rule, or when a request schema cannot be found. `apps/api/src/openapi/doc-links.test.ts` fails when a
  relative link or heading link in `README.md` or `docs/` is broken.
- **Who can fetch it**: `GET /api/v1/openapi.json` needs `user:manage` (Super Admin, L&D Admin). It is not public and
  there is no Swagger UI page; it lists routes, not data. API keys cannot fetch it.
- Nothing to configure, and no new setting. A running server serves the document of the release it runs; a release
  built without running `pnpm openapi` still serves the last committed copy, which the tests keep current.

## 21. Server clock (tests and development only)
Everything date-based in the API and worker (overdue and due-soon, "today", certificate and API key expiry, email
reminders, retention cutoffs, the timestamps the server writes) reads the time from one place,
`apps/api/src/common/clock.ts`. In production that is always the server's real time, so keep the server clock right
(`timedatectl`).

- **`SKILLFORGE_FIXED_NOW`** (tests and local development only): a date and time with a time zone, for example
  `2026-12-16T10:00:00Z`. The API and worker start as if it were that moment, and the clock moves forward from there.
  The browser tests (`pnpm e2e`) use it to stay inside the demo week. It is **refused when `NODE_ENV` is `production`**
  (also when `NODE_ENV` is not set, since it then defaults to production): the API and worker do not start and say
  why. Never put it in a production settings file.
- When it is set, the API's start-up log line shows `fixedNow`.
- Not affected: sign-in token lifetimes, per-minute rate limits and the age of files on disk always use the real time.
- The clock gives the moment; which **date** that moment is for the business comes from the company time zone
  (section 29).


## 22. Exam integrity and the review queue
Proctored Quiz courses check how an exam is taken (ADR-024). The browser reports events, the server adds its
own, and at submission the attempt gets an integrity score from 100 down. The company's policy turns the score
into a verdict: **clean** (80 or more) keeps the result, **review** (40 to 79) holds it for a person to decide,
**invalid** (below 40, or a second tab) voids the attempt. Only a passed attempt completes the course and
issues a certificate. There are no new settings and nothing new for the Linux admin to set up; it uses the
existing MySQL and Redis.

**What is recorded** (in the hash-chained `attempt_events`, next to the answers)
| Event | Comes from | Notes |
|---|---|---|
| `FOCUS_LOST`, `VISIBILITY_HIDDEN` | Browser | Window or tab left, with the time away. Two within 2 seconds count as one time away |
| `FULLSCREEN_EXIT` | Browser | |
| `PASTE_DETECTED`, `COPY_DETECTED`, `BLOCKED_ACTION` | Browser | Copy, paste, right-click and shortcuts are blocked and recorded. A paste counts only from 20 characters |
| `DEVTOOLS_SUSPECTED`, `SESSION_ENVIRONMENT_CHANGE`, `ANSWER_CHANGED` | Browser | The last two are shown to reviewers but not scored |
| `DUPLICATE_SESSION` | Server | The exam was opened in a second tab or window. Fatal by default: the attempt is voided |
| `IP_UA_CHANGE` | Server | A save or submit came from another network address or browser than the start. Once per new pair |
| `IMPOSSIBLE_LATENCY` | Server, at submission | Questions answered faster than 3 seconds, or than 15% of the median time once 20 attempts exist |
| `EXAM_TAKEOVER` | Server | "Continue here" moved the exam to this tab (ADR-029). 5 points each, at most 50, by default. Replaces, when scoring, the `DUPLICATE_SESSION` of the same session id and any `IP_UA_CHANGE` to the takeover's own address and browser (product owner, 2026-12-22); all stay in the history |

- Browsers send events in batches (at most 50 a batch, 30 batches a minute per attempt, 2,000 events per
  attempt). Events after submission, or for someone else's attempt, are ignored without an error.
- Heartbeats (every 15 seconds) keep the second-tab lock; they are not stored as events.
- The page keeps the tab's session id per attempt in the browser's local storage (`sf-exam-session:<attemptId>`),
  so closing the exam tab and opening it again continues without counting as a second tab. A second tab opened
  while the first is still running is told apart in the browser and gets its own id, which the server refuses.
- On leaving the page the last events are sent with `fetch(..., { keepalive: true })`. In browsers that refuse
  full screen the exam runs without it; nothing is recorded for that.
- Proctored exams run on a desktop or laptop only. A start from a phone or tablet is refused with
  "Please open this exam on a desktop or laptop computer." and nothing is recorded.

**Second-tab lock (Redis)**
- Key `exam_lock:{attemptId}` (with the usual key prefix) holds the tab's session id for 45 seconds and is renewed
  by each heartbeat. Another tab gets 409 `DUPLICATE_SESSION` and the attempt records the event once per tab.
- The lock is released at submission and at the deadline auto-submit. A tab that closes lets the lock expire.
- **Continue here** (ADR-029): `POST /api/v1/my/attempts/{id}/take-over` with the tab's session id moves the lock
  at once. It is a compare and set in one Lua script: of two browsers taking over from the same holder, one wins
  and the other gets 409 `TAKEOVER_CONFLICT`. The replaced session id goes into the set `exam_moved:{attemptId}`
  (kept 7 days, deleted at submission); that session gets 409 `EXAM_MOVED` on its next heartbeat, save, submit
  or start, even after the lock would have lapsed, and the page tells the learner to close the window. The
  attempt records `EXAM_TAKEOVER` and the audit log `attempt.exam_takeover`. Limit: 5 takeovers per attempt in
  10 minutes (Redis key `rl:takeover:{attemptId}`), then 429 `RATE_LIMITED`. Without Redis the takeover answers
  503 like a start. Nothing is recorded when the lock was free or already this tab's.
- See who holds an exam: `redis-cli -n <db> GET <prefix>exam_lock:<attemptId>`; moved sessions:
  `redis-cli -n <db> SMEMBERS <prefix>exam_moved:<attemptId>`.
- **Redis down**: every signed-in request now answers 503 `AUTH_UNAVAILABLE`, because the access-token revocation
  check fails closed (section 28), so exams cannot start and running exams cannot save or submit until Redis is back
  (the exam timer keeps running; an attempt past its deadline is submitted by the worker with what was saved).
  Without that check, starting a proctored exam returns 503 `EXAM_LOCK_UNAVAILABLE` ("Proctored exams cannot start
  right now. Please try again in a few minutes."). Check with `redis-cli PING` and section 5.

**Integrity policy** (Settings, Exam integrity; permission `integrity:configure`, L&D and Super Admin)
- Every company starts with version 1, the spec 6.3 defaults (migration 0017). Saving makes a new version;
  older versions are kept. An attempt is always scored with the version it started with.
- **Reset to defaults** saves the defaults as a new version. Saving the same rules again is refused (409
  `POLICY_UNCHANGED`).
- Check: `SELECT version, is_current, created_at FROM integrity_policies WHERE tenant_id = '<id>' ORDER BY version;`

**Review queue** (menu item **Review**, with a count of items waiting for the signed-in person; `/reviews`, and
`/reviews/<attemptId>` for one attempt, the link in the emails)
| Who | Sees | Can |
|---|---|---|
| Manager (`review:decide`) | Flagged attempts of their own team | Decide: approve pass (only if the score reached the pass mark), confirm fail, or void with an optional attempt given back. Add notes |
| L&D Admin, Super Admin (`review:override`) | Everyone in the company | Decide when the manager has not acted for 3 working days (weekends and public holidays not counted) or the person has no manager. Change any decision |
| Auditor (`review:read`) | Decided attempts, read only | Nothing |

- Every action needs a note of at least 10 characters.
- The queue is paged in the database, 25 items a page on the screen (`page`, `pageSize` up to 100 in the API), so
  "Decided" and "All" list every item, not only the newest 1,000 as before. The menu count is counted in the database
  too.
- When L&D changes a pass to fail or void, the certificate is revoked through the normal revoke (reason
  "Review decision changed") and the manager gets an email.
- When L&D then changes it back to a pass, a **new** certificate is issued (audit `certificate.issue`); the revoked
  one stays in the register with its reason. Migration 0021 replaced the unique key on `certificates.enrollment_id`
  with `uq_cert_enrollment_active`, which allows any number of revoked certificates but only one in force per
  enrollment. Check: `SELECT id, issued_at, revoked_at, revoke_reason FROM certificates WHERE enrollment_id = '<id>';`
- A voided attempt counts toward the attempt limit unless the reviewer gives it back.
- While an attempt is under review the person cannot start another one.
- Learners see only "Under review", "Voided" or the final result, never the score, the events or the notes.
- Each detail page checks the hash chain of the attempt's events and shows "intact" or the first broken step.

**Emails** (section 17; templates `REVIEW_NEEDED`, `REVIEW_OVERRIDDEN`)
- "Attempt needs your review" goes to the person's manager when an attempt is held or voided. Dedupe key
  `review-needed:<attempt>`. No manager: no email, the attempt goes to L&D at once.
- "A review decision was changed" goes to the manager when L&D overrides, unless the manager made the change.
  Dedupe key `review-overridden:<decision>`.
- There are no reminder emails; overdue items show on the L&D queue.

**Audit**
| What | Audit action | Details |
|---|---|---|
| Proctored start | `attempt.start` | policy version, device |
| "Continue here" moved the exam | `attempt.exam_takeover` | new and previous session id, whether the event was recorded |
| Submission or deadline auto-submit | `attempt.submit` / `attempt.auto_submitted` | integrity score, verdict, policy version, attempt status |
| Decision | `review.decide` | action, note, decided as (MANAGER or LND), give back, attempts used before and after |
| L&D changes a decision | `review.override` | as above, plus the previous decision and any certificate revoked |
| Note only | `review.note` | the note |
| Policy saved or reset | `integrity_policy.update` | old and new version and rules, reset or not |

Heartbeats and event batches are not audited: they write attempt events, which are the record.

**Common problems**
| Symptom | Cause | Fix |
|---|---|---|
| Everyone gets "Proctored exams cannot start right now" | Redis is down | Start Redis (section 5). Running exams carry on |
| A learner sees "This exam is open in another tab or window" but has one tab | An old tab or a restored browser session still holds the lock | Close the other tabs; the lock frees within 45 seconds. The recorded event is visible to the reviewer |
| A learner who closed the exam tab and opened it again in another browser is blocked | The lock is per browser; the old browser's lock lasts up to 45 seconds after its last heartbeat | Tell them to press **Continue here** on the refused page. The takeover is recorded (a small deduction) and replaces the second-tab event. Waiting instead still leaves the second-tab event, and the reviewer decides |
| A learner's exam window says "This exam is now open in another browser" | The exam was moved with **Continue here** from another tab or browser | Expected. Continue in the other window; reloading this one makes it a new tab, which is refused until it takes over |
| "The exam can be moved 5 times in 10 minutes" | Takeover limit reached | Wait up to 10 minutes; check the attempt's timeline for repeated moves |
| Reviews page empty for a manager | The flagged person is not in the manager's team, or has no manager (it is on the L&D queue) | Check `users.manager_id` |
| The review detail shows the event chain as broken (`chain.intact` false) | Someone changed `attempt_events` rows by hand | Treat the attempt as suspect; check the audit log and database access |

**Useful queries**
`SELECT status, integrity_verdict, COUNT(*) FROM attempts WHERE integrity_policy_id IS NOT NULL GROUP BY 1, 2;`
`SELECT a.id, a.submitted_at, a.integrity_score FROM attempts a LEFT JOIN review_decisions d ON d.attempt_id = a.id AND d.action <> 'NOTE' WHERE a.integrity_verdict IN ('REVIEW','INVALID') AND d.id IS NULL ORDER BY a.submitted_at;`

**Retention**: purging old attempt events (section 18) also removes the evidence a review shows. Decide on held
attempts before purging that period.

**Routes**: `POST /api/v1/my/enrollments/{id}/attempts` (start; body `sessionId`, `mobile`),
`POST /api/v1/my/attempts/{id}/heartbeat`, `POST /api/v1/my/attempts/{id}/events`; `GET /api/v1/reviews`,
`GET /api/v1/reviews/summary`, `GET /api/v1/reviews/{attemptId}`, `POST /api/v1/reviews/{attemptId}/decision`;
`GET` and `PUT /api/v1/settings/integrity-policy`, `POST /api/v1/settings/integrity-policy/reset`.

## 23. SCORM packages
Added by migration `0018_scorm_player.sql` (ADR-026). Course authors upload SCORM 2004 or SCORM 1.2 packages
(ZIP files) to SCORM courses; learners play them in a sandboxed frame on the same site.

**Settings** (optional; settings file without Docker, `deploy/.env.prod` with Docker; restart the API after a change)

| Setting | Default | What it does |
|---|---|---|
| `SCORM_MAX_FILES` | `5000` | Files one package may contain; more is refused as a possible zip bomb |
| `SCORM_MAX_UNPACKED_MB` | `1024` | Total size of a package's files once unpacked |

Fixed limits: 250 MB per ZIP (the upload limit), `imsmanifest.xml` up to 2 MB, paths up to 240 characters, one
lesson (SCO) per package. HTML pages over 5 MB are sent without the SCORM API added.

**Where things are**
- `scorm_packages`: one row per uploaded package (manifest, version, launch page, file count, unpacked bytes,
  SHA-256 of the ZIP). Packages never change; uploading again makes a new package and the draft points to it.
- Files: the ZIP is kept as a library file (`content_assets.asset_role = 'SCORM_ZIP'`, hidden from the asset
  library) and the unpacked files are under `FILE_STORAGE_DIR/tenants/<company>/scorm/<package id>/files/`.
  Both count toward the storage quota (section 13): the asset's `size_bytes` is the ZIP plus the unpacked size.
- A replaced package that no published version uses is deleted at once and purged with its folder by the normal
  purge job (section 13). Packages of published versions are kept.
- `scorm_runtime_state`: one row per SCORM attempt with the values the package reported (`cmi`), the result
  columns and total time. Each save also adds an `attempt_events` row (`scorm.commit`, `scorm.terminated`;
  `scorm.started` at launch).

**How playing works** (ADR-026): launch returns a link `/api/v1/scorm/play/<signed token>/<page>` valid for
4 hours. The link is the only key (no cookie). The API re-checks every 30 seconds that the person is still active
and still has the course. Package files are sent with `Content-Security-Policy: sandbox allow-scripts allow-forms`,
so package scripts run with no origin and cannot read the app, its cookies or its storage. The player page saves
what the package reports through the normal API with the learner's sign-in.

**nginx**: the path `/api/v1/scorm/play/` needs its own `location` without the site-wide Content-Security-Policy
(its `frame-ancestors 'none'` would block the frame), and package uploads go to
`/api/v1/courses/<id>/scorm-package`. Both are in `deploy/nginx/default.conf.template`; see the
[admin guide](admin-deployment-guide.md#scorm-packages-nginx-update) for applying it to a server without Docker.

**Audit actions**
- `scorm.package_upload` (course): `name`, `packageId`, `assetId`, `sha256`, `zipBytes`, `unpackedBytes`,
  `fileCount`, `version`, `schemaVersion`, `launchHref`.
- `scorm.package_rejected` (course): `name`, `reason` and the `problems` shown to the author. Reasons:
  `not_zip`, `damaged_zip`, `no_manifest`, `manifest_nested`, `manifest_too_large`, `manifest_doctype`,
  `manifest_invalid_xml`, `manifest_invalid`, `no_organization`, `no_sco`, `multiple_scos`, `no_href`,
  `external_href`, `launch_missing`, `unsafe_path`, `duplicate_path`, `symlink`, `encrypted`, `too_many_files`,
  `too_large_unpacked`, plus the storage reasons of section 13.
- `scorm.attempt_start` (attempt), `scorm.attempt_finish` (attempt, with the result), and the usual
  `enrollment.completed` when a package passes the course. Resuming and preview are not audited.

**Failure modes**
| What people see | Cause | What to do |
|---|---|---|
| The frame shows "Not found" | The link is older than 4 hours, the person was deactivated or unassigned, or a file the package asks for is not in it | Close and open the course again. If one file is always missing, the package is broken: the author re-exports it |
| The frame is blank and the browser console says "Refused to frame" | nginx sends the site-wide CSP on `/api/v1/scorm/play/` | Apply the current nginx template (admin guide) |
| Some package files fail with 503 | The `limit_req` burst on the play location is too low for a large package | Raise `burst` in that location and reload nginx |
| The package says it cannot find the LMS, or saves nothing | The package looks for the API in a way that needs a same-origin parent, or loads its files with `fetch` | Ask the author to re-export (see the content authoring guide, section 10); no server fix |
| Upload refused with a list of reasons | The package fails the checks | The reasons are for the author; `scorm.package_rejected` has them too |
| Progress not saved after a network drop | The player tries again with the next change; the last save is also sent when the page closes | Usually nothing to do; the package's own resume data is kept from the last successful save |

To see a person's SCORM data: `SELECT s.* FROM scorm_runtime_state s JOIN attempts a ON a.id = s.attempt_id WHERE s.enrollment_id = '<enrollment id>';`

**SCORM results are reported by the package in the browser.** A person who knows how can send "passed" without
working through the package; every system that plays SCORM has this limit. The server keeps its own measure:
`scorm.attempt_finish` audit entries carry `serverSeconds` (time since the attempt started) and `commits`, and the
"time spent" shown never exceeds the time the server measured. To list quick passes:
`SELECT resource_id, created_at, JSON_EXTRACT(details, '$.serverSeconds') AS secs FROM audit_logs WHERE action = 'scorm.attempt_finish' AND JSON_EXTRACT(details, '$.passed') = true AND JSON_EXTRACT(details, '$.serverSeconds') < 120 ORDER BY created_at DESC;`
For a course where the result matters, add a Descriptive Exam or a proctored test after the package.

**Minimum time for a pass** (migration `0022_scorm_min_pass_minutes.sql`, ADR-029, TD-SC8). Company setting
`tenants.scorm_min_pass_minutes` (default 10, 0 = off, at most 240), changed by L&D in **Company Settings →
SCORM courses** (`GET`/`PUT /api/v1/settings/scorm`, permission `integrity:configure`; audited as
`scorm_settings.update` with `oldMinPassMinutes` and `newMinPassMinutes`). Nothing to set on the server.
- When a package reports a pass and `serverSeconds` (from the start of the attempt) is below the minimum, the
  attempt becomes `NEEDS_REVIEW` with `attempts.review_reason` ("Finished in 3 min, under the company minimum of
  10 min"), an `attempt_events` row `scorm.held_for_review` and an `attempt.flagged` event (the manager's "Attempt
  needs your review" email). The enrollment stays in progress; the learner sees "Your result is being checked" and
  cannot start another attempt until someone decides. **Approve pass** completes the course as usual (certificate,
  `enrollment.completed`); **Confirm fail** or **Void** work as for exams (review queue, runbook section 22).
- `scorm.attempt_finish` for any reported pass also carries `minPassMinutes` (in force at that moment) and
  `heldForReview`; a held one also has `reason`.
- The time counts from the start of the attempt, including breaks: a learner who started, left and came back
  later is not held. It catches passes clicked through in one sitting.

| What people see | Cause | What to do |
|---|---|---|
| A learner says they passed but the course says "Your result is being checked" | The pass came in under the minimum | The manager (or L&D after 3 working days) decides in **Review** |
| Many honest passes of one short course land in the queue | The course takes less than the company minimum | L&D lowers the minimum (it is company-wide); decide the waiting ones in the queue |

Held attempts waiting for a decision: `SELECT id, review_reason, submitted_at FROM attempts WHERE status = 'NEEDS_REVIEW' AND review_reason IS NOT NULL;`

Package links carry a 4-hour token in the address. nginx does not write the `/api/v1/scorm/play/` location to its
access log, and the API log shows these addresses as `/api/v1/scorm/play/[token]`.

## 24. Google Directory sync (optional)
Reads people from the company Google Workspace directory (ADR-027, spec 9.2). **Built, off by default**: with the
settings below missing, the panel says "Off", the worker logs `Google Directory sync off` once at start, and nothing
runs. How to set it up with the Google Workspace admin: [optional integrations guide](optional-integrations.md#google-directory-sync).

**Settings** (API and worker; restart both after a change)
| Setting | Default | Meaning |
|---|---|---|
| `GOOGLE_DIRECTORY_SYNC` | `false` | `true` turns the sync on (only when the settings below are complete). |
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | empty | Path to the service account's JSON key file. Never the key itself: a value that starts with `{` stops the app at start. The file must be readable by the app user and **not** readable by every user (`chmod 640`, owner root, group of the app user). Docker: put it in `GOOGLE_KEY_HOST_DIR` (default `/etc/skillforge/google`), mounted read-only at the same path. |
| `GOOGLE_DIRECTORY_ADMIN_EMAIL` | empty | A Workspace admin (any admin role that can read users) the service account acts as. |
| `GOOGLE_HOSTED_DOMAIN` | empty | The company domain; must equal the company's primary domain in SkillForge. Shared with Google sign-in. |
| `GOOGLE_DIRECTORY_ORG_UNITS` | empty (whole directory) | Comma-separated org unit paths, e.g. `/Engineering,/Sales`; sub-units are included. People outside them are not added or updated, and are not counted as missing. |
| `GOOGLE_DIRECTORY_OFFBOARD_MISSING` | `false` | `true`: applying marks people no longer in the directory (or suspended there) as Offboarded. `false`: they are only listed. |
| `GOOGLE_DIRECTORY_AUTO_APPLY` | `false` | `true`: the nightly run applies its own preview (see the safety rule below). |
| `GOOGLE_DIRECTORY_SYNC_HOUR_UTC` | `2` | Hour (UTC) after which the nightly run starts. |

`GOOGLE_DIRECTORY_SYNC=true` with a missing or unusable value is not an error at start: the panel shows "Not set up"
with the reasons, the worker logs them, and nothing runs.

**How it works**
- Google side: one service account with **domain-wide delegation** for the read-only scope
  `https://www.googleapis.com/auth/admin.directory.user.readonly`, and the Admin SDK API turned on in its project.
  SkillForge signs a short-lived request with the key, acts as `GOOGLE_DIRECTORY_ADMIN_EMAIL`, and lists the users of
  the domain over HTTPS (`oauth2.googleapis.com`, `admin.googleapis.com`). It never writes to Google.
- **Sync now** (People → Directory sync; Super Admin or L&D Admin with company-wide scope): reads the directory
  and stores a preview run. **Apply** re-plans from the stored copy in one locked transaction and refuses with 409
  `DIRECTORY_SYNC_CHANGED` when anything changed since, or the preview is over a day old.
- **Nightly job** (worker, checked every 10 minutes): once a day after the hour, a preview run per company on the
  domain (MySQL lock `sf_directory_sync`, so only one worker runs it). With `GOOGLE_DIRECTORY_AUTO_APPLY=true` it is
  applied at once, unless it would offboard more than a quarter of the active people: then it waits for an admin.
- **Table** `directory_sync_runs` (migration 0020): trigger, status (`PREVIEWED`, `APPLIED`, `FAILED`, `REPLACED`),
  who and when, counts, error. The copy of the directory (`snapshot`: names, emails, org units) is kept only while the
  preview can be applied and cleared when it is applied or replaced by a newer run.
- Rules: the people import rules (section 16), plus: departments come from org units linked on the panel
  (`departments.google_org_unit_path`, nearest linked unit above); the Google account id is stored for new people and
  people without one (never changed); rows with an error are skipped, the rest applied; Super Admins are never
  offboarded. Offboarding sets `users.status = OFFBOARDED`: sign-in and session renewal refuse them at once, and an
  access token already issued is refused at once too (revocation marker, section 28). If the worker cannot reach
  Redis at that moment it logs `directory sync: could not end the sessions of a leaver` and the token runs out on its
  own (at most `ACCESS_TOKEN_TTL_SECONDS`, 15 minutes). Assignments and history are kept;
  there is no way to reactivate from the sync (a person who returns is updated, with a note that the status stays).

**Failure modes**
| Panel or worker log says | Cause and fix |
|---|---|
| Not set up: GOOGLE_SERVICE_ACCOUNT_KEY_FILE / GOOGLE_DIRECTORY_ADMIN_EMAIL / GOOGLE_HOSTED_DOMAIN is empty | Fill in the setting and restart the API and worker. |
| The key file … cannot be read by SkillForge | Wrong path (Docker: the path inside the container), or the app user cannot read it. `ls -l` the file; group must be the app user's. |
| The key file … can be read by every user on the server | `chmod 640` the file. |
| The key file … is not a service account key / private key cannot be read | Download a new JSON key for the service account; delete the old key in Google Cloud. |
| Domain-wide delegation is not granted | In the Google Admin console (Security → API controls → Domain-wide delegation), add the service account's client ID with the read-only directory scope. |
| Google refused the sign-in: check GOOGLE_DIRECTORY_ADMIN_EMAIL | The admin email is wrong, suspended or not an admin, or the server clock is wrong (`timedatectl`). |
| Google denied access to the directory | Turn on the Admin SDK API in the service account's Google Cloud project; check the admin can read users. |
| Google did not find the domain | `GOOGLE_HOSTED_DOMAIN` is not a domain of this Workspace. |
| Google limit reached (too many requests) | Google's quota; SkillForge retried three times. The next run (or Sync now later) tries again. |
| Google could not be reached | The server cannot open HTTPS to googleapis.com (firewall or proxy). |
| The directory answered with no active people | Nothing was planned, to protect against offboarding everyone. Check the domain and admin email. |
| GOOGLE_HOSTED_DOMAIN (…) is not this company's domain | The setting differs from the company's primary domain in SkillForge. |
| Something changed since the preview (409 `DIRECTORY_SYNC_CHANGED`) | The panel refreshes the preview; check it and apply again. |

Failed runs are stored with their reason (Recent runs on the panel) and logged by the worker as
`nightly Google Directory sync failed`. The key and access tokens are never logged.

**Routes** (all need `user:manage` plus the Super Admin or L&D Admin role with company-wide scope)
- `GET /api/v1/directory-sync`: state, problems, settings, last 10 runs, the preview waiting to be applied, departments.
- `POST /api/v1/directory-sync/preview`: Sync now. 409 `DIRECTORY_SYNC_OFF` while off; 422 `DIRECTORY_SYNC_FAILED` with the reason.
- `POST /api/v1/directory-sync/apply` `{ runId, previewToken }`.
- `PUT /api/v1/directory-sync/org-units` `{ orgUnitPath, departmentId }` (`null` removes the link).

**Audit**
| What | Audit action | Details |
|---|---|---|
| A run read the directory (or failed) | `directory_sync.preview` (record type `directory_sync_run`) | trigger, counts, or the failure reason. Actor empty for the nightly run. No names or emails. |
| A run applied | `user.directory_sync` (record = run ID) | `syncRunId`, counts, created, updated, offboarded |
| A person added | `user.create` | `syncRunId`, `source: google_directory`, the fields set |
| A person changed | `user.update` | `syncRunId`, `source: google_directory`, `changes: { field: { from, to } }` (`googleAccount` when linked) |
| A person offboarded | `user.offboard` | `syncRunId`, `source: google_directory`, reason, status before and after |
| An org unit linked to a department | `department.link_org_unit` | org unit path, department, previous links |

Everything one run did:
`SELECT action, resource_id, details FROM audit_logs WHERE JSON_UNQUOTE(JSON_EXTRACT(details, '$.syncRunId')) = '<run ID>';`

**Turn it off**: set `GOOGLE_DIRECTORY_SYNC=false` (or remove it) and restart the API and worker. People added or
changed stay as they are; nothing is undone. Delete the key in Google Cloud and remove the delegation if it is off for good.

## 25. Written answers and homework
Descriptive Exams and Homework are graded by a person with a rubric (ADR-025, migration 0019). Nothing is graded
by a machine; the server only suggests draft points. Hand-in files use the existing file storage (section 13) and
quota, emails use section 17, and grading uses the review queue (section 22). The only settings are the optional
virus scan below.

**What is stored**
| Where | What |
|---|---|
| `questions.rubric` | The written part of a bank question (type `WRITTEN`): model answer, answer box, minimum words, rubric items with points and keywords. Frozen into the version at publish. |
| `course_versions.config` | `homework` (instructions, starter file IDs, rubric) and the frozen test. A Homework is frozen as one written question with the key `homework`. |
| `attempts.answers_json` | A written answer is the text itself (at most 20,000 characters). Answer-saved events store only the length. |
| `attempt_rubric_scores` | Per attempt, question and rubric item: the draft points written at hand-in and the final points written by the grader. |
| `attempt_files` | Hand-in files linked to an attempt (at most 5). A returned homework's files are linked again to the next attempt, not copied. |
| `content_assets` with `asset_role = 'SUBMISSION'` | The hand-in files. Never listed in the asset library and never served by `/assets/{id}/file`. |
| `attempts.grader_notes`, `attempts.result_note` | The grader's feedback, and `Returned` for homework returned for changes. |
| `review_decisions` with action `GRADE` or `RETURN` | One decision row covers the grade and, for a flagged proctored exam, the integrity outcome. |

**Statuses**: hand-in sets the attempt to `GRADING` (or `VOIDED` when a proctored exam's integrity verdict is
invalid; that goes through the normal review decision). Grading sets `PASSED` or `FAILED` from the final points
against the pass mark (percent of the rubric points), or `FAILED`/`VOIDED` when the grader fails or voids it for
integrity. While an attempt is `GRADING` the person cannot start another one (409 `WAITING_FOR_GRADE`).

**Limits**
| Limit | Value |
|---|---|
| Written answer | 20,000 characters |
| Rubric | 1 to 10 items (Homework drafts may have none), 0.5 to 100 points each, at most 100 points in total, up to 20 keywords per item |
| Minimum words | 0 to 3,000 |
| Hand-in files | 5 per attempt, 25 MB each, counted toward `STORAGE_QUOTA_GB`; uploads share `UPLOAD_MAX_CONCURRENT_PER_USER` and the upload rate limit |
| File types | PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), PNG, JPEG, text, CSV, ZIP. Checked by content: Office files must be real OOXML packages; text and CSV must be UTF-8 text with the right extension. Old .doc/.xls/.ppt files are refused |
| Starter files | Up to 10 library files per Homework |
| Feedback | 10 to 5,000 characters |

Hand-in files are sent as downloads only (`Content-Disposition: attachment`, `application/octet-stream`,
`X-Content-Type-Options: nosniff`, a sandbox CSP, `Cache-Control: no-store`) to the person, the graders who may
see the attempt, L&D and Auditors. A file removed before hand-in is marked deleted and purged from disk with the
other deleted files (section 13).

**Draft points**: for each rubric item every keyword found (ignoring capital letters and extra spaces) and reaching
the minimum words count as one check each; the item gets its share of the checks passed, rounded down to 0.5. An
empty answer gets 0. Written answers are not part of the fast-answer integrity check.

**Who grades**: the person's manager first; L&D after 3 working days, or at once for people without a manager; L&D
can change a grade (changing a pass revokes the certificate, as in section 22). Homework can be returned for changes
instead of graded; a return cannot be changed afterwards (the person simply hands in again).

**Emails** (template `GRADING_NEEDED`): "Work ready to grade" goes to the manager when an attempt is handed in, once
per attempt (dedupe key `grading-needed:<attempt>`). No manager: no email; the work is on the L&D queue. "A review
decision was changed" goes to the manager when L&D changes a grade.

**Routes**
- Learner: `PUT /api/v1/my/attempts/{id}/answers/{questionKey}` with `{ "text": "..." }` (the key is `homework` for
  Homework); `GET|POST /api/v1/my/attempts/{id}/files` (multipart field `file`), `DELETE|GET
  /api/v1/my/attempts/{id}/files/{fileId}`; `POST /api/v1/my/attempts/{id}/submit` (Homework needs text or a file:
  422 `EMPTY_HAND_IN`).
- Graders: `GET /api/v1/reviews?filter=grade`, `GET /api/v1/reviews/{attemptId}` (with `grading`),
  `POST /api/v1/reviews/{attemptId}/grade` `{ items: [{ questionKey, itemKey, points }], feedback, integrity?, giveBack? }`,
  `POST /api/v1/reviews/{attemptId}/return` `{ feedback }`, `GET /api/v1/reviews/{attemptId}/files/{fileId}`.
  `POST /reviews/{attemptId}/decision` accepts only a note for written work (409 `USE_GRADING`).

**Audit**
| What | Audit action | Details |
|---|---|---|
| Hand-in | `attempt.submit` / `attempt.auto_submitted` | attempt status, draft points, file IDs, attempts used and allowed, integrity facts when proctored |
| File added or removed | `homework.file_add` / `homework.file_remove` | file ID, name, type, size, course, attempt number |
| File refused | `asset.upload_rejected` | file name and reason (`too_large`, `unsupported_type`, `quota_exceeded`, `interrupted`, `error`, and with the virus scan `infected` with `signature`, `sha256` and `sizeBytes`, or `scan_unavailable`) |
| Graded | `review.grade` | decided as, feedback, points per item, total, score, pass mark, statuses, integrity decision, give back, attempts used and allowed |
| L&D changed a grade | `review.grade_override` | as above, plus the previous decision and any certificate revoked |
| Returned for changes | `review.return` | feedback, attempts used before and after, allowed, attempts left |

**Common problems**
| Symptom | Cause | Fix |
|---|---|---|
| "… is not a file you can hand in" (422 `UNSUPPORTED_FILE`) | The file's content is not one of the listed types, e.g. an old `.doc`, a renamed file, or a text file that is not UTF-8 | Save it as PDF or a current Office format and add it again |
| "Files can be up to 25 MB" (413) | The file is too large | Compress it or split it into a ZIP of up to 25 MB |
| 409 `TOO_MANY_FILES` | 5 files already linked | Remove one first |
| Upload refused for storage | Company quota or low disk (section 13) | As section 13 |
| "This file looks unsafe and was not uploaded." (422 `FILE_UNSAFE`) | ClamAV reported the file; the audit has the virus name | Tell the person to check their computer and hand in a clean copy. If it is a false alarm, check the name on the ClamAV site; there is no per-file override |
| "Files can't be checked right now…" (503 `SCAN_UNAVAILABLE`) | `CLAMAV_HOST` is set but clamd is stopped, still loading definitions, out of memory, slower than `CLAMAV_TIMEOUT_MS`, or `StreamMaxLength` is under 25 MB | See "Virus scan" below |
| A learner cannot start again: "Your last attempt is waiting to be graded" | Status `GRADING` | The manager or L&D grades it (`/reviews?filter=grade`) |
| A grader gets 409 `WAITING_FOR_MANAGER` | L&D tried before 3 working days on someone who has a manager | Wait, or ask the manager |
| 422 `INTEGRITY_DECISION_REQUIRED` | The exam was also flagged for integrity | Choose Accept, Fail for integrity or Void with the grade |
| Publishing a Descriptive Exam lists "uses written answer questions only" | A choice question is in its test | Remove it; use written answer questions |

**Virus scan of hand-in files (optional, TD-WR1, ADR-029)**
Off while `CLAMAV_HOST` is empty. When set, the API sends each hand-in file to the ClamAV daemon (clamd INSTREAM over
TCP) after the type check and before it is stored. Install and test steps (Ubuntu and Docker, EICAR test):
[optional integrations](optional-integrations.md#virus-scan-of-hand-in-files-clamav).

| Setting | Default | Meaning |
|---|---|---|
| `CLAMAV_HOST` | empty = off | Host name or IP address of clamd: `127.0.0.1` without Docker, `clamav` with the compose service. Anything else (e.g. `tcp://...`) stops the API from starting with a clear message |
| `CLAMAV_PORT` | 3310 | clamd's TCP port |
| `CLAMAV_TIMEOUT_MS` | 15000 | Most time for one scan: connecting, sending the file (up to 25 MB) and the answer. 1000 to 120000 |

| Scanner answer | Upload | Audit |
|---|---|---|
| Clean | Stored as usual | `homework.file_add` |
| Virus found | Refused, 422 `FILE_UNSAFE` | `asset.upload_rejected`, reason `infected`, `signature` (the virus name), `sha256`, `sizeBytes`; never the content |
| Not reachable, timeout, or an error answer | Refused, 503 `SCAN_UNAVAILABLE`; never stored unscanned | `asset.upload_rejected`, reason `scan_unavailable`; the API log has a warning with the cause |

When the scanner is down only adding hand-in files stops; everything else works and `/health` stays 200 with
`details.virusScanner: down`. Checks: `systemctl status clamav-daemon clamav-freshclam` (Docker: `docker compose ...
logs clamav`); `printf 'zPING\0' | nc -q 2 127.0.0.1 3310` prints `PONG`; `journalctl -u clamav-daemon` for
`StreamMaxLength` or memory errors. clamd needs about 1.5 GB of memory; if the kernel stopped it for lack of memory,
add memory or swap. To stop scanning at once, empty `CLAMAV_HOST` and restart the API (uploads then work without a
scan, as before). Files stored before the scan was turned on are not scanned afterwards.

**Useful queries**
`SELECT created_at, JSON_EXTRACT(details, '$.name') AS name, JSON_EXTRACT(details, '$.signature') AS virus FROM audit_logs WHERE action = 'asset.upload_rejected' AND JSON_EXTRACT(details, '$.reason') = 'infected' ORDER BY created_at DESC LIMIT 20;`
`SELECT t.id, t.submitted_at, c.title FROM attempts t JOIN course_versions v ON v.id = t.course_version_id JOIN courses c ON c.id = v.course_id WHERE t.status = 'GRADING' ORDER BY t.submitted_at;`
`SELECT question_key, item_key, draft_points, final_points FROM attempt_rubric_scores WHERE attempt_id = '<attempt>';`

## 26. Load test

`loadtest/README.md` loads about 200 made-up people with a year of activity into a test database and runs 20
people at once against the API. On 2026-12-22 every report preview took under 0.3 seconds on its own and under
0.9 seconds (95th percentile) with 20 people at once, with no errors, so the summary tables of spec 10.1 are not
needed (ADR-019, ADR-028). Run it again on a copy of the server's setup before a large rollout, or when reports feel
slow; build the summary tables when a preview takes more than 2 seconds on its own. Never run it against the
production database: it uses the development login and adds data.

## 27. Assignment actions

The Assignments page (`/assignments`, ADR-030 item 3) lets managers and L&D fix assignments in the app. No new
setting; migration `0024_assignment_actions.sql` adds the columns below.

| Action | Who | What changes | Audit action |
|---|---|---|---|
| Cancel | `assignment:create`, person in scope, not one's own | status `CANCELLED`, `cancel_reason`, `cancelled_by`, `cancelled_at`; `PLANNED` blocks from today on deleted; enrollments `NOT_STARTED`/`IN_PROGRESS` set `EXPIRED` | `assignment.cancel` (reason, before/after status, `blocksRemoved`, `coursesClosed`) |
| Change dates | same | `due_date`, `scheduled_hours_per_day`, `start_date` (only before anything is started), `end_date`; new hours or start delete the `PLANNED` blocks from today on and book the remaining hours again | `assignment.change` (before/after, `replanned`, `lateForDue`) |
| Reassign | same, and the new person in scope | new assignment (audited `assignment.create` with `reassignedFrom`); old one cancelled with `replaced_by_id` set to the new one | `assignment.reassign` (before/after person and assignment) plus `assignment.cancel` |
| Mark complete | `assignment:create` and a tenant-wide Super Admin or L&D Admin role | open enrollments `PASSED`, `progress_pct` 100, `completion_source = 'MANUAL'`; certificates through the normal completion path (only courses that issue one); assignment `COMPLETED` with `completion_note`, `completed_manually_by/at`; `PLANNED` blocks from today on deleted | `assignment.complete_manual` (note, before/after per course, `certificatesIssued`) plus the usual `enrollment.completed` and `assignment.completed` |

On a reassigned assignment the list says "Reassigned to / from <name>" only when that person is in the viewer's scope;
otherwise "another person" (a manager does not learn who in another team received the work).

Outbox events: `assignment.cancelled`, `assignment.updated` (emails to the learner, section 17; not sent to webhooks), and the existing
`assignment.created` (email to the new person on reassign) and `assignment.completed` (webhooks). Errors: 404 for an
assignment outside the person's scope or company, 403 on one's own, 409 `ASSIGNMENT_CLOSED` when it is not active,
422 `NOT_ENOUGH_BENCH_TIME` (nothing changed), `ALREADY_STARTED`, `DUE_DATE_IN_PAST`, `DUE_BEFORE_START`,
`START_IN_PAST`, `HOURS_REQUIRED`, `SAME_PERSON`, `ASSIGNEE_INACTIVE`.

**Manual completion** is a trust decision: it is limited to L&D, needs a note and is fully audited. To review it,
or to find who cancelled what:
`SELECT created_at, actor_email, resource_id, JSON_EXTRACT(details, '$.note') AS note, JSON_EXTRACT(details, '$.certificatesIssued') AS certs FROM audit_logs WHERE action = 'assignment.complete_manual' ORDER BY created_at DESC LIMIT 50;`
`SELECT e.id, c.title, e.completed_at FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.completion_source = 'MANUAL' ORDER BY e.completed_at DESC LIMIT 50;`
`SELECT id, assignee_id, cancel_reason, cancelled_by, cancelled_at, replaced_by_id FROM assignments WHERE status = 'CANCELLED' AND cancelled_at IS NOT NULL ORDER BY cancelled_at DESC LIMIT 50;`

**Where a manual completion shows** (security review L5): the Certificates page and the owner's certificate list
show a **Completed by hand** tag; the public verification page says "has completed the course" (not "has passed")
and **Completion: Marked complete by L&D**, with one plain sentence; the employee progress report has a **Completed by
hand** column (Yes), course effectiveness an **Of which by hand** count, and the certificate register report a
**Completed by hand** column. The certificate PDF and its signed record are unchanged. The Assignments page shows
**Marked complete by hand** on the assignment.

A manual completion cannot be undone in the app. If one was made by mistake, revoke any certificate it issued on the
Certificates page and assign the bundle again. "Today" for removing future blocks is today in the company time zone
(section 29).

## 28. People, roles and leavers

The **People** screen (`/people`, ADR-030 items 1 and 2) replaces database edits for roles and leavers. No new
setting; migration `0023_people_and_offboarding.sql` adds `users.offboarded_at`. Writes need `user:manage` and a
tenant-wide Super Admin or L&D Admin role; reads show only people in the viewer's scope, and ids of another company
answer 404.

**Routes**: `GET /api/v1/people` (paged: `q`, `departmentId`, `managerId`, `role`, `status` = `ACTIVE` (default),
`OFFBOARDED` or `ALL`, `page`, `pageSize` ≤ 100), `GET /api/v1/people/{id}`, `POST /api/v1/people`,
`PATCH /api/v1/people/{id}`, `PUT /api/v1/people/{id}/roles` (the complete set), `POST /api/v1/people/{id}/offboard`,
`POST /api/v1/people/{id}/reactivate`.

**Role rules** (`packages/shared/src/people.ts`, enforced in `apps/api/src/modules/org/people.service.ts`)
- Holders of `role:manage` (Super Admins) give and take away any role. Holders of `user:manage` only (L&D Admins)
  give and take away only Manager, and cannot edit, deactivate or reactivate anyone holding a role they cannot give.
- Employee is always kept. Super Admin, L&D Admin, Auditor and Manager are stored with scope `TENANT`, Employee with
  `SELF`. The CSV import's `role` column follows the same rules and only adds roles.
- Nobody changes their own roles or deactivates themselves. The last active Super Admin cannot lose the role or be
  deactivated (409 `LAST_SUPER_ADMIN`); role and deactivation changes lock the company row so two admins cannot
  remove each other at the same moment.
- A role change takes effect at once: the person's current access token is refused (401 `SESSION_REVOKED`), the
  browser renews the session once and gets a token with the new roles (the session itself is kept). Roles added by
  the CSV import work the same way.
- The same "protected person" rule applies to **Temporary password** and **Unlock** (`POST /api/v1/users/{id}/
  temporary-password`, `/unlock`): an L&D Admin gets 403 for a Super Admin, another L&D Admin or an Auditor, and the
  People screen shows the reason instead of the buttons. In the **CSV import**, a row that would change anything about
  such a person (name, job title, department, manager, hours, role) is an error in the preview with the reason; an
  unchanged row is fine.
- Role, deactivation, reactivation, add and edit decisions are made with the actor's roles **as the database has them
  after the company lock**, not as their access token says: a request from an admin demoted a moment earlier is
  refused (403 "Your roles have changed and no longer allow this").
- **Changing a person's email** ends their sessions (refresh and access tokens, as a password reset does) and clears
  their Google link. Google sign-in finds an account by its Google link *or* its email, so the old link would keep
  letting the old address's Google account in (and a reused old address would belong to someone else); after the
  change the Google account of the new address links at its first sign-in. Audited in `user.update` with
  `sessionsEnded: true, googleLinkCleared: true`.

**Leavers procedure**
1. HR tells L&D the last working day. On or after it, an L&D Admin (or a Super Admin for an admin or auditor)
   opens **People**, finds the person, **Open** → **Deactivate**, and confirms.
2. What happens, in one transaction: status `OFFBOARDED`, `offboarded_at` set; every `ACTIVE` assignment is
   cancelled through the Assignments page's cancel step (section 27) with reason `Person left` (future planned blocks
   deleted, unfinished courses closed, `assignment.cancel` audit entry and `assignment.cancelled` event each);
   active direct reports move to the leaver's own manager, or to no manager when that manager is not active.
   Before the commit, every refresh token of the person is revoked and every access token and file viewing cookie
   already issued is refused at once (401 `SESSION_REVOKED`); the browser's renewal then fails and they land on the
   sign-in page. Session renewal refuses anyone not active. If Redis cannot be reached at that moment, nothing is
   saved and the screen shows 503 `AUTH_UNAVAILABLE`: try again when Redis is back.
3. Kept: certificates (still verifiable), attempts, results, audit history and reports.
4. Check direct reports landed with the right manager (filter **Manager** on People) and fix any by hand.
5. **Integration API keys** belong to the company, not to a person: deactivating someone does not end a key they
   created or saw. If the leaver was a Super Admin or worked on an integration, a Super Admin opens **Integrations &
   Retention → API keys**, creates a replacement for every key the leaver knew, gives it to the system that uses it,
   checks **Last used** moves to the new key, then **Revoke**s the old one (section 19). Give every webhook the leaver
   saw a **New secret** too. Audited `api_key.revoke` and `webhook.rotate_secret`.
6. The Google Directory sync's offboarding (`GOOGLE_DIRECTORY_OFFBOARD_MISSING=true`, section 24) uses the same steps;
   its audit entries carry `source: google_directory` and the run ID, and `actor_id` is empty for the nightly run.
7. Someone who comes back: **Reactivate** → active with a new temporary password, shown once. Cancelled assignments
   stay cancelled; assign again on the Assignments page.

**Errors**: 403 for self-changes, escalation (`Only a Super Admin can give the … role`) and protected people; 404
outside the scope or company; 409 `EMAIL_TAKEN`, `LAST_SUPER_ADMIN`, `ALREADY_OFFBOARDED`, `ALREADY_ACTIVE`,
`PERSON_NOT_ACTIVE` (roles of a deactivated person); 422 `EMAIL_DOMAIN`, `DEPARTMENT_NOT_FOUND`, `MANAGER_INVALID`
(unknown, inactive, or the person themselves), `MANAGER_LOOP`.

**Audit**
| What | Audit action | Details |
|---|---|---|
| Person added | `user.create` | `source: people_screen`, fields (email, name, job title, department, manager email, roles), temporary password expiry. Never the password. |
| Details changed | `user.update` | `changes: { field: { from, to } }` for email, full name, job title, department, manager |
| Role given | `user.role_grant` (one per role) | role, scope, roles before and after; `source` `people_screen` or `csv_import` (with import ID) |
| Role taken away | `user.role_revoke` (one per role) | role, roles before and after |
| Deactivated | `user.offboard` | status before and after, cancelled assignment ids, `cancelReason`, moved report ids, `reportsMovedTo`; for the directory sync also run ID and reason |
| Reactivated | `user.reactivate` | status before and after, temporary password expiry |

**Security: ending access at once** (`apps/api/src/modules/iam/access-revocation.ts`). Access tokens are stateless
and live up to `ACCESS_TOKEN_TTL_SECONDS` (15 minutes); the file viewing cookie up to 1 hour. When a person is
deactivated (People screen or directory sync), their roles change (People screen or CSV import), or their password is
reset or changed, or their email changes, the API writes the Redis key `authrev:<user id>` (with `REDIS_KEY_PREFIX`)
= the time in milliseconds, kept 61 minutes. Every signed-in request reads it (one Redis GET) and refuses a token
issued before it, or up to **2 seconds after** it (clock-skew margin, review L6). A token issued right after a marker is
dated past that margin (sign-in or renewal waits up to 2 seconds), so it is not refused.
- **Order** (review L1): the marker is written **before** the database change commits, and again after it (to catch
  tokens renewed while the transaction ran). If the first write fails, the change is not saved and the admin sees
  503 `AUTH_UNAVAILABLE`; a failure of the second write is only logged (`AccessRevocation` / `RefreshStore` warning).
- **Sessions valid from** (review L3): signing someone out everywhere (deactivation, password reset or change, email
  change, directory sync suspend) also writes `rtnb:<user id>` = the time in milliseconds, kept as long as refresh
  tokens (`REFRESH_TOKEN_TTL_DAYS` + 1 minute). Each refresh token records when its session (sign-in) started; a token
  of a session started before `rtnb` is refused (401 `SESSION_ENDED`), including one written by a renewal that ran at
  the same moment as the reset. A new sign-in afterwards works as usual. Check: `redis-cli GET sf:rtnb:<user id>`.
- **Refresh token reuse** (ADR-031 as amended, review M1): within the 10-second grace window a just-used refresh token
  works again only from the **same browser** (same User-Agent and client address as its first use; stored hashed in
  `rtused:`). From another browser it is treated as theft: the whole session ends (401 `SESSION_ENDED`). Every
  renewed token records its parent; if two different children of one parent are ever renewed (a session split into
  two chains), the session ends. A real browser keeps one cookie, so this does not affect reloads or several tabs. The
  grace counter (`rtgrace:`, at most 5 uses) is created with its expiry in one Redis transaction.
- **Clocks**: API and worker hosts must keep their clocks synchronised (NTP: `chrony` or `systemd-timesyncd`;
  `timedatectl` shows "System clock synchronized: yes"). The 2-second margin covers small drift between hosts; a host
  more than 2 seconds ahead could issue a token just before a revocation that still passes.
- Redis down at that check: **fail closed**, 503 `AUTH_UNAVAILABLE` ("Sign-in checks are unavailable for a moment"),
  the same as session renewal and the rate limits, which need Redis too. The web shows the error and does not sign out.
- To end someone's access by hand (for example a stolen laptop) without deactivating them, set a temporary password
  for them on People: refresh tokens and access tokens end at once. To check a marker:
  `redis-cli GET sf:authrev:<user id>` (prefix as in `REDIS_KEY_PREFIX`; empty = no recent revocation).

To see recent role changes and leavers:
`SELECT created_at, actor_email, action, resource_id, JSON_EXTRACT(details, '$.role') AS role FROM audit_logs WHERE action IN ('user.role_grant','user.role_revoke','user.offboard','user.reactivate') ORDER BY id DESC LIMIT 50;`
`SELECT email, full_name, offboarded_at FROM users WHERE status = 'OFFBOARDED' ORDER BY offboarded_at DESC;`

## 29. Company time zone

Migration `0025_company_time_zone.sql` adds `tenants.time_zone` (IANA name, default `Asia/Kolkata`; ADR-030 item 4).
L&D Admins and Super Admins change it in **Company Settings → Company time zone** (`GET /api/v1/settings/company` for
everyone signed in, `PUT` with `{ "timeZone": "Europe/London" }` needs `integrity:configure`; a name the server's
IANA list does not know is refused with 400 `VALIDATION_FAILED`). Audited as `company_settings.update` with
`oldTimeZone` and `newTimeZone`; saving the same zone writes nothing. Nothing to set on the server, and the server's
own clock and `TZ` stay as they are (UTC is fine).

**Company dates** (one helper, `apps/api/src/common/company-time.ts`: `companyToday`, `companyDayStart`,
`companyDayEnd`, `companyWeekStart`, `companyDateOf`)
| Uses the company date | How |
|---|---|
| Overdue (Assignments page, Weekly Matrix, My Learning, employee progress report, training status API) | due date before today in the company zone |
| Due-soon and overdue emails (worker, hourly) | today per company; a reminder goes once per assignment (dedupe key), so a zone change never sends twice |
| Weekly Matrix default week, work hours in force, holidays year | week containing today in the company zone |
| Assignment cancel, change, reassign, mark complete, leavers | planned blocks from today (company date) on are removed |
| Review queue "overdue" (2 working days) | submission day and today as company dates |
| Reports: date ranges (integrity review, activity, audit log), "as of" file names, certificate register dates | a range day runs 00:00 to 24:00 company time; the web's "this week" and "last 30 days" start from today in the company zone |
| Retention cut-offs and the audit log's one-year floor | counted from today in the company zone; rows older than 00:00 company time on the cutoff date |
| Certificate PDF and certificate email dates | issue and expiry shown as company dates |

**Still UTC**: every stored timestamp (`created_at`, `submitted_at`, `issued_at` …), API timestamps (ISO with `Z`),
times in CSV, Excel and PDF exports ("Generated (UTC)"), the directory sync's `GOOGLE_DIRECTORY_SYNC_HOUR_UTC`,
token lifetimes and rate limits. Dates stored as dates (`due_date`, `start_date`, holidays, `schedule_date`) are
company dates already and are not converted.

**Changing the zone**: takes effect at once on the server that saved it and within a minute on other API
processes and the worker (the zone is cached for 60 seconds). People already signed in see the new zone in the browser
at their next session renewal (within 15 minutes) or reload. Between midnight and the old zone's midnight some
items can flip between "due today" and "overdue"; nothing stored changes. To check:
`SELECT id, name, time_zone FROM tenants;`
`SELECT created_at, actor_email, details FROM audit_logs WHERE action = 'company_settings.update' ORDER BY id DESC LIMIT 10;`

## 30. Resource tracker sync and sign-in (optional)

Reads project bookings, leave and holidays from the company resource tracker, and (separately) lets people sign in
with their tracker password (ADR-033, ADR-034). Both are off by default. What it is and who does what:
[Optional integrations](optional-integrations.md#resource-tracker-sync-and-sign-in). The tracker's side (endpoints,
JSON, errors, the change list for the tracker): [resource tracker contract](resource-tracker-contract.md).

**Settings** (`/etc/skillforge/skillforge.env`; restart the API and the worker after a change)
| Setting | Default | Meaning |
|---|---|---|
| `TRACKER_SYNC` | `off` | `on` runs the sync in the worker and shows the panel's controls |
| `TRACKER_SIGN_IN` | `off` | `on`: people on `TRACKER_EMAIL_DOMAIN` sign in with the tracker password; needs `AUTH_PASSWORD_LOGIN=true` and `TRACKER_SYNC=on` |
| `TRACKER_SOCKET_PATH` | empty | production: the tracker's Unix socket, for example `/run/resource-tracker/integration.sock` (absolute path). Refused if the socket or its folder can be written by every user. Wins over `TRACKER_BASE_URL` |
| `TRACKER_BASE_URL` | empty | without a socket: `https://` to the tracker, or, outside production only, `http://127.0.0.1:<port>/api` (plain http only for `127.0.0.1`, `::1` or `localhost`). Plain http is refused in production. No user name, password or query string |
| `TRACKER_API_KEY` | empty | the integration key the tracker printed (`rtk_` + 8 hex + `_` + 43 characters). Never shown in the app or the logs |
| `TRACKER_EMAIL_DOMAIN` | `equestsolutions.net` | people are matched by email on this domain; the company whose primary domain it is gets the sync and the sign-in |
| `TRACKER_SYNC_NEAR_MINUTES` | `5` | this week and next, every N minutes (1–60) |
| `TRACKER_SYNC_FULL_MINUTES` | `60` | the full window, every N minutes (5–1440) |
| `TRACKER_WEEKS_BACK` / `TRACKER_WEEKS_AHEAD` | `1` / `8` | the full window; together at most 16 weeks |
| `TRACKER_BACKFILL_FROM` | `2026-01-01` | the one-off backfill starts here |
| `TRACKER_COUNTED_PROJECT_STATUSES` | `Active,Pipeline` | project statuses whose confirmed bookings count as work |
| `TRACKER_TIMEOUT_MS` / `TRACKER_RETRIES` | `15000` / `2` | export call timeout; retries with 1 s and 3 s waits, only when the tracker is unreachable or answers 5xx |
| `TRACKER_SIGN_IN_TIMEOUT_MS` | `5000` | password check timeout; never retried |
| `TRACKER_MAX_RESPONSE_MB` | `10` | larger export answers are refused (password check: 16 KB) |

A setting that is `on` but missing the address or key shows **Not set up** with the reason on the panel and in the
worker log line `resource tracker sync not set up: …`; nothing runs and no password is sent. With
`TRACKER_SIGN_IN=on` and incomplete settings, sign-in **fails closed** (security review M1): people on the domain get
"Sign-in is not available right now", only local accounts and Super Admin break-glass work, and the API logs
`TRACKER_SIGN_IN is on but cannot be used` at start-up. Fix the settings; do not turn sign-in off to get people in,
because that brings back their old SkillForge passwords.

**How it runs**: the worker checks every minute. One run at a time per company, across all processes, through a
Redis lock (`<REDIS_KEY_PREFIX>lock:tracker-sync:<tenant id>`, renewed while the run is alive, gone 2 minutes after a
crash). **Sync now** starts a run of the full window in the background and returns at once; the panel refreshes
until it ends. Each person-week is written in its own transaction; unchanged weeks are skipped by a fingerprint. Each
run is one row in `tracker_sync_runs` and one audit entry `tracker_sync.run` with counts, holiday and model changes
(never one per row). A run that loses its Redis lock stops before its next write. Runs older than 30 days are deleted;
only the newest run of each kind keeps its problem list. The backfill runs four weeks a minute until it reaches the
regular window; weeks synced before are left alone. After three failed pieces in a row it stops (the panel says so);
press **Backfill** again to retry.

**Leavers and links** (security review H2, M2): a person whose tracker record is inactive, soft-deleted, or linked
but missing from the answer is marked inactive (`users.tracker_inactive_since`, audited `tracker_sync.leaver_marked`).
While tracker sign-in is on and they are not a local account, their sessions are ended **before** the mark is saved,
and they cannot sign in or renew a session in any way (break-glass and temporary passwords included). If ending the
sessions fails (Redis down), the run lists **Sessions not ended** and the next run tries again. The tracker person id
is stored on the account; when the tracker later names a different person for that email, sign-in is refused
(`TRACKER_PERSON_CHANGED`) and the panel lists it under **Tracker links to confirm** until a Super Admin confirms
(audited `tracker_sync.link_changed`, `tracker_sign_in.link_confirmed`). People are never offboarded automatically.

**Hours**: a booking is its percentage (empty = 100) of the person's tracker day, as on the tracker's own screens;
above 100% is kept as over-booking and shows in the Weekly Matrix. Only an approved half-day leave caps it. When the
SkillForge work pattern differs from the tracker day, SkillForge keeps its work pattern as capacity and lists
**Working hours differ**; align one of the two.

**Safety brake**: a run is held back (status **Held back**; leavers are still handled, nothing else applied) when the
tracker answers with no active people, when fewer than half of SkillForge's resources on the domain are found (with
at least 5), when counted booking days for the same dates drop to less than half of what earlier runs stored (with
at least 20), or when it would remove two or more adopted holidays (or any, when the tracker lists none). Read the
reason; if the change is real, a Super Admin presses **I checked the tracker: apply once** (audited
`tracker_sync.brake_override`) and then **Sync now** within 30 minutes. The review covers only that kind of brake and
only the next Sync now.

**Failure modes**
| What you see | Cause | What to do |
|---|---|---|
| Run **Failed**: "did not answer within …" or "answered with an error (5xx)" | tracker down or slow | check the tracker service on the same server; runs resume by themselves. Bookings stay as last read; the Weekly Matrix shows a banner when data is more than 3 near-intervals old |
| "The tracker refused the integration key"; runs stop | key wrong, revoked or rotated | fix `TRACKER_API_KEY`, restart, press **Resume** |
| Waiting after "rate limited" | the tracker answered 429 | nothing; the worker waits for its `Retry-After` (at most an hour), or press **Resume** |
| "The tracker socket is not there" / "can be written by every user" | tracker stopped, or the socket folder's permissions are wrong | start the tracker (pm2); check `ls -ld /run/resource-tracker` (`drwxr-s---` from tmpfiles.d mode 2750, group `skillforge`) and the socket (`srw-rw----`). Docker: started without `deploy/docker-compose.tracker.yml`, or `TRACKER_SOCKET_GID` wrong |
| Run problem **Booking or leave row outside the contract** | the tracker sent a row SkillForge cannot read | that person's weeks keep what is stored; tell the tracker owner (the row id is in the detail). More than 10 such rows (and over 5%) fail the whole run |
| Run **Failed**: "refused the date range (400 BAD_RANGE …)" | the window has more than 120 days or a list more than 20,000 rows | lower `TRACKER_WEEKS_BACK` / `TRACKER_WEEKS_AHEAD` |
| Run problem **Sessions not ended** | Redis was unavailable when a leaver's sessions were to end | check Redis (section 6); the next run retries. The person is not marked until it works |
| Panel: **Tracker links to confirm** | an account's email now belongs to another tracker person | check the tracker; press **Confirm** if the new person is right; otherwise fix the email in the tracker or SkillForge |
| Backfill "stopped after three failed pieces" | the tracker failed three backfill pieces in a row | fix the cause (see the run's error), press **Backfill** again |
| "does not match the contract" / "is not JSON" | tracker version or proxy page in between | compare with the [contract](resource-tracker-contract.md); check `TRACKER_BASE_URL` points at the backend, not nginx's web page |
| "works in <zone> but SkillForge's company time zone is <zone>" | zones differ, dates would shift | set the same zone in both (SkillForge: Company Settings) |
| "Stopped before it finished" | the process restarted during a run | nothing; the next run covers it |
| Sign-in: "Sign-in is not available right now because the resource tracker cannot be reached" | tracker down, slow, key refused, odd answer, or 5 failures in a row opened the 30-second circuit breaker | fix the tracker; Super Admins can still sign in with their SkillForge password (audited `auth.login.break_glass`) |
| Sign-in: "Too many sign-in attempts. Try again in N minutes." | the tracker's own limit for that email, or SkillForge's lockout for an address it has no account for | wait |
| Sign-in: "Sign-in is not available right now…" for everyone, tracker up | the tracker's per-key limit (`RATE_LIMITED`); someone is sending many sign-ins | check `auth.sign_in_failed` for the addresses; local accounts and break-glass still work |
| Sign-in: "Choose a new password in the resource tracker first" | the tracker requires a password change | the person changes it in the tracker |

**Weeks without tracker data on the Weekly Matrix** (ADR-035)
| What people see | Meaning | What to do |
|---|---|---|
| "Work not loaded for this week" | no finished full, manual or backfill run covers that week | normal before the backfill start and beyond `TRACKER_WEEKS_AHEAD`; run **Backfill** or **Sync now**, or raise the setting |
| "Not in the resource tracker" | the week is loaded, but the person was never matched by email | fix the email in the tracker or in SkillForge, then **Sync now** |
| Banner "the resource tracker is not connected" | `TRACKER_SYNC` is off | only hours already saved (pushed or typed in) are shown |

A person-week that failed inside a run that otherwise finished counts as loaded; it is listed as a problem on the panel.
The Month view and the overview use a fixed number of queries (11 for a month, for 1 or 508 people; 0.1 to 0.2 s for about 500).

**Checks**
```sql
SELECT kind, status, started_at, finished_at, error_message, JSON_EXTRACT(counts, '$.matched') AS matched
  FROM tracker_sync_runs ORDER BY started_at DESC LIMIT 10;
SELECT * FROM tracker_sync_state;
SELECT created_at, action, actor_email, details FROM audit_logs
 WHERE action LIKE 'tracker_s%' OR action IN ('auth.login.tracker', 'auth.login.break_glass') ORDER BY id DESC LIMIT 20;
SELECT email FROM users WHERE local_sign_in = 1;
```
Sign-in failures are `auth.sign_in_failed` with `method: tracker` and a reason (`wrong_password`, `no_account`,
`tracker_unavailable`, `tracker_inactive`, `tracker_must_change`, `tracker_rate_limited`, `tracker_person_changed`, …).
Break-glass sign-ins are `auth.login.break_glass` with `breakGlass: true` and a warning in the API log. When email is on,
every active Super Admin also gets an email, at most one an hour for each person who signs in this way. It is a security
message, so turning off training emails does not stop it. No password is
ever written to a log, the database or the audit trail.

**Known limits** (ADR-034): a password changed in the tracker does not end SkillForge sessions (they end within the
session length or when the person is marked inactive); and the lockout after wrong passwords lets someone who knows an
address lock that person out for 15 minutes, and shows by its answer which addresses have accounts.

**How to turn it off**: set `TRACKER_SYNC=off` and/or `TRACKER_SIGN_IN=off`, restart the API and the worker. To
pause runs without a restart, press **Pause** on the panel. Synced data stays. To remove it (after turning the sync
off), in one transaction:
```sql
DELETE FROM resource_allocations WHERE source = 'RESOURCE_SYNC';
DELETE FROM user_absences WHERE source = 'RESOURCE_SYNC';
DELETE FROM tracker_sync_fingerprints;
-- holidays taken from the tracker stay; remove any you do not want on the holiday screen.
```
Note that the integration API's push endpoint (section 19) writes the same `RESOURCE_SYNC` rows; do not use both.

**Changing the key**: create a new key in the tracker, put it in `TRACKER_API_KEY`, restart, check one run succeeds,
then revoke the old key in the tracker.
