# SkillForge Operations Runbook

Audience: whoever runs SkillForge on the company servers. Scale: about 200 employees, under 20 people active at once.

SkillForge runs in one of two ways; this runbook covers both. Step-by-step installation for each is in
[README.md, Deployment](../README.md#deployment).
- **With Docker**: Docker Compose (`deploy/docker-compose.prod.yml`), settings in `deploy/.env.prod`.
- **Without Docker**: API and worker as systemd services (`skillforge-api`, `skillforge-worker`), MySQL, Redis and nginx
  from the operating system, settings in `/etc/skillforge/skillforge.env`, releases under `/opt/skillforge/releases`.

## 1. Service map
| Service | With Docker | Without Docker | Purpose | Health |
|---|---|---|---|---|
| web | `skillforge-web` image | `nginx` package, `/etc/nginx/conf.d/skillforge.conf` | TLS, static app, proxies `/api` | `https://<host>/health` |
| api | `skillforge-api` image | `skillforge-api` systemd service | REST API | `GET /health` → `{status, checks:{mysql,redis}}` (503 when degraded) |
| worker | `skillforge-api` image (`node dist/worker.js`) | `skillforge-worker` systemd service | Outbox relay; later exports, emails, webhooks | logs `worker started` |
| mysql | `mysql:8.4` image | `mysql` service | Primary database, binary logs on (14 days) | `mysqladmin ping` |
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
- **Disk**: alert at 80% on the disk that holds MySQL data (the Docker volume, or `/var/lib/mysql` without Docker); binary logs grow daily.
- **Logs**: API and worker write JSON logs to stdout (see the table in section 1 for each deployment). Each request has `x-request-id`; error responses include `requestId` so a user report can be matched to a log line. Tokens and cookies are redacted.
- **Outbox lag**: `SELECT COUNT(*) FROM domain_events WHERE published_at IS NULL;` should stay near 0. Alert if over 500 for 10 minutes (worker stuck).

## 4. First deployment
Without Docker: follow [README.md, Deploy without Docker](../README.md#deploy-without-docker), then do steps 7 and 8 below.

With Docker:
1. Install Docker Engine with the Compose plugin.
2. Copy the repository's `deploy/` folder to the server (e.g. `/opt/skillforge/deploy`).
3. `cp deploy/.env.prod.example deploy/.env.prod` and fill in every value. Generate secrets with `openssl rand -base64 48`. Keep the file readable by root only (`chmod 600`).
4. Put the TLS certificate and key at `TLS_CERT_DIR/fullchain.pem` and `privkey.pem`.
5. Load or pull the images (`IMAGE_PREFIX`/`IMAGE_TAG`).
6. Run migrations, then start:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate
   ```
   ```bash
   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d
   ```
7. Check `https://<host>/health` returns `"status":"ok"`.
8. Create the tenant and first Super Admin (until the admin console phase ships): insert the tenant row with the company's Google domain and the first user with the `SUPER_ADMIN` role. Never run `seed:demo` in production.

## 5. Routine deployment and rollback
Deploy outside working hours; the API restarts in a few seconds. Migrations are additive only, so the previous code
still works with the newer schema. Never edit an applied migration (the runner refuses).
- **With Docker**: set the new `IMAGE_TAG`, run `migrate`, then `up -d`. Roll back by setting the previous `IMAGE_TAG` and running `up -d`.
- **Without Docker**: build with `deploy/without-docker/build-release.sh`, copy the archive and its `.sha256` file, check it with
  `sha256sum -c`, then `activate-release.sh <archive>` (runs migrations, switches `/opt/skillforge/current`, restarts, waits for `/health`).
  Roll back with `activate-release.sh --rollback`. Keep the last three releases in `/opt/skillforge/releases/`.

## 6. Backups and restore
- Nightly: `deploy/backup.sh` from root's cron (`15 1 * * *`); without Docker, run it as `BACKUP_MODE=host /opt/skillforge/current/deploy/backup.sh`, which reads MySQL credentials from `/etc/skillforge/mysql-backup.cnf` (mode 600). It writes a compressed dump with a SHA-256 file and keeps 30 days. **Copy backups off the server** (rsync line at the end of the script).
- Every 5 minutes: copy new MySQL binary logs off the server (for point-in-time recovery).
- Restore drill (quarterly): start a scratch MySQL, load the latest dump, replay binary logs up to a chosen time with `mysqlbinlog --stop-datetime`, run `migrate`, start the API against it, sign in, open the matrix. Record time taken.

## 7. Incident playbooks
| Symptom | Check | Action |
|---|---|---|
| `/health` shows `mysql: down` | Service status and mysql logs (section 1), disk space | Free disk (old binary logs), restart mysql; if the data is damaged, restore (section 6) |
| `/health` shows `redis: down` | redis logs | Restart redis. Users must sign in again; no learning data is lost |
| Everyone signed out suddenly | Redis restarted without its saved data | Docker: check the `redis-data` volume is mounted. Without Docker: check `dir` and `save` in `/etc/redis/redis.conf` |
| "Too many attempts" on sign-in | Rate limit 20 per minute per IP | Usually a script or shared NAT; wait one minute. Raise `AUTH_RATE_LIMIT_PER_MINUTE` only if the office shares one IP |
| API does not start after an update (without Docker) | `journalctl -u skillforge-api -n 100` | `activate-release.sh --rollback`, then fix and build a new release |
| nginx shows 502 Bad Gateway (without Docker) | `systemctl status skillforge-api`; `API_UPSTREAM` port matches `PORT` in the settings file | Restart the API; re-render the nginx file if the port changed |
| Google sign-in fails for everyone | API logs `GOOGLE_*` errors | Check client secret, redirect URI, server clock (`timedatectl`) |
| Outbox count growing | worker logs | Restart worker; if one event keeps failing, the log shows its id |

## 8. Yearly maintenance
- Before 2028: split the `pmax` partition of `attempt_events` into yearly partitions (`ALTER TABLE attempt_events REORGANIZE PARTITION pmax INTO (...)`).
- Rotate `JWT_SECRET` (signs everyone out once) and database passwords.
- Every December: an L&D Admin or Super Admin adds next year's company public holidays on the **Public Holidays** page. Without them, holidays count as 8-hour working days and bench hours are overstated (ADR-008).
