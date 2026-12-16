#!/usr/bin/env bash
# Nightly logical backup of the SkillForge database (SRE runbook, spec Section 16).
# Works for both deployments:
#   Docker (default):  15 1 * * *  /opt/skillforge/deploy/backup.sh
#   Without Docker:    15 1 * * *  BACKUP_MODE=host /opt/skillforge/current/deploy/backup.sh
#     Host mode reads MySQL credentials from /etc/skillforge/mysql-backup.cnf (mode 600):
#       [client]
#       user=root
#       password=...
# Point-in-time recovery uses these dumps plus the binary logs kept for 14 days.
set -euo pipefail
BACKUP_MODE="${BACKUP_MODE:-docker}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/skillforge}"
KEEP_DAYS="${KEEP_DAYS:-30}"
DUMP_FLAGS='--single-transaction --routines --triggers --source-data=2 --flush-logs'
mkdir -p "$BACKUP_DIR"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$BACKUP_DIR/skillforge-$stamp.sql.gz"

if [[ "$BACKUP_MODE" == "host" ]]; then
  # shellcheck disable=SC2086
  mysqldump --defaults-extra-file="${MYSQL_DEFAULTS_FILE:-/etc/skillforge/mysql-backup.cnf}" $DUMP_FLAGS skillforge | gzip -9 > "$file"
else
  cd "$(dirname "$0")"
  set -a; . ./.env.prod; set +a
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T mysql \
    sh -c "exec mysqldump -uroot -p\"\$MYSQL_ROOT_PASSWORD\" $DUMP_FLAGS skillforge" \
    | gzip -9 > "$file"
fi

sha256sum "$file" > "$file.sha256"
find "$BACKUP_DIR" -name 'skillforge-*.sql.gz*' -mtime +"$KEEP_DAYS" -delete
echo "backup written: $file"
# Copy off this server (required for disaster recovery), e.g.:
# rsync -a "$BACKUP_DIR/" backup-host:/srv/skillforge-backups/
