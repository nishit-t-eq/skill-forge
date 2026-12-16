# SkillForge Operations Runbook

Audience: whoever runs SkillForge on the company servers. Scale: about 200 employees, under 20 people active at once.

## 1. Service map
| Service | Image | Purpose | Health |
|---|---|---|---|
| web | `skillforge-web` | nginx: TLS, static app, proxies `/api` | `https://<host>/health` |
| api | `skillforge-api` | REST API | `GET /health` → `{status, checks:{mysql,redis}}` (503 when degraded) |
| worker | `skillforge-api` (`node dist/worker.js`) | Outbox relay; later exports, emails, webhooks | logs `worker started` |
| mysql | `mysql:8.4` | Primary database, binary logs on (14 days) | `mysqladmin ping` |
| redis | `redis:7-alpine` | Sessions (refresh tokens), rate limits, sign-in state | `redis-cli ping` |

## 2. Service levels (targets)
| Objective | Target | Measured by |
|---|---|---|
| Availability (working hours, Mon–Fri 08:00–20:00 local) | 99.5% monthly | Uptime monitor on `/health` every minute |
| API latency | 95% of requests under 500 ms | nginx access log `$request_time` |
| Data loss on failure (RPO) | ≤ 5 minutes | Binary logs copied off-server every 5 minutes |
| Recovery time (RTO) | ≤ 1 hour | Quarterly restore drill |

## 3. Monitoring and alerts
- **Uptime monitor** (any HTTP checker the company uses) on `https://<host>/health`: alert after 3 failed checks in a row.
- **Disk**: alert at 80% on the Docker volume disk (MySQL binary logs grow daily).
- **Logs**: API and worker write JSON logs to stdout (`docker compose logs api worker`). Each request has `x-request-id`; error responses include `requestId` so a user report can be matched to a log line. Tokens and cookies are redacted.
- **Outbox lag**: `SELECT COUNT(*) FROM domain_events WHERE published_at IS NULL;` should stay near 0. Alert if over 500 for 10 minutes (worker stuck).

## 4. First deployment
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
- Deploy: set the new `IMAGE_TAG`, run `migrate`, then `up -d`. Deploy outside working hours; the API restarts in a few seconds.
- Migrations are additive only, so rolling back means setting the previous `IMAGE_TAG` and running `up -d`. Never edit an applied migration (the runner refuses).

## 6. Backups and restore
- Nightly: `deploy/backup.sh` from cron (`15 1 * * *`). It writes a compressed dump with a SHA-256 file and keeps 30 days. **Copy backups off the server** (rsync line at the end of the script).
- Every 5 minutes: copy new MySQL binary logs off the server (for point-in-time recovery).
- Restore drill (quarterly): start a scratch MySQL, load the latest dump, replay binary logs up to a chosen time with `mysqlbinlog --stop-datetime`, run `migrate`, start the API against it, sign in, open the matrix. Record time taken.

## 7. Incident playbooks
| Symptom | Check | Action |
|---|---|---|
| `/health` shows `mysql: down` | `docker compose ps`, `logs mysql`, disk space | Free disk (old binary logs), restart mysql; if the data is damaged, restore (section 6) |
| `/health` shows `redis: down` | `logs redis` | Restart redis. Users must sign in again; no learning data is lost |
| Everyone signed out suddenly | Redis restarted without its data volume | Check `redis-data` volume is mounted |
| "Too many attempts" on sign-in | Rate limit 20 per minute per IP | Usually a script or shared NAT; wait one minute. Raise `AUTH_RATE_LIMIT_PER_MINUTE` only if the office shares one IP |
| Google sign-in fails for everyone | API logs `GOOGLE_*` errors | Check client secret, redirect URI, server clock (`timedatectl`) |
| Outbox count growing | `logs worker` | Restart worker; if one event keeps failing, the log shows its id |

## 8. Yearly maintenance
- Before 2028: split the `pmax` partition of `attempt_events` into yearly partitions (`ALTER TABLE attempt_events REORGANIZE PARTITION pmax INTO (...)`).
- Rotate `JWT_SECRET` (signs everyone out once) and database passwords.
- Every December: an L&D Admin or Super Admin adds next year's company public holidays on the **Public Holidays** page. Without them, holidays count as 8-hour working days and bench hours are overstated (ADR-008).
