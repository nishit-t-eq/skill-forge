#!/usr/bin/env bash
# Nightly logical backup of the SkillForge database (SRE runbook, spec Section 16).
# Run from cron on the server, e.g.:  15 1 * * *  /opt/skillforge/deploy/backup.sh
# Point-in-time recovery uses these dumps plus the binary logs kept for 14 days.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env.prod; set +a
BACKUP_DIR="${BACKUP_DIR:-/var/backups/skillforge}"
KEEP_DAYS="${KEEP_DAYS:-30}"
mkdir -p "$BACKUP_DIR"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$BACKUP_DIR/skillforge-$stamp.sql.gz"
docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T mysql \
  sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --source-data=2 --flush-logs skillforge' \
  | gzip -9 > "$file"
sha256sum "$file" > "$file.sha256"
find "$BACKUP_DIR" -name 'skillforge-*.sql.gz*' -mtime +"$KEEP_DAYS" -delete
echo "backup written: $file"
# Copy off this server (required for disaster recovery), e.g.:
# rsync -a "$BACKUP_DIR/" backup-host:/srv/skillforge-backups/
