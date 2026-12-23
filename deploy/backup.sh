#!/usr/bin/env bash
# Nightly backup of the SkillForge database and uploaded course files (SRE runbook, spec Section 16).
# Works for both deployments:
#   Docker (default):  15 1 * * *  /opt/skillforge/deploy/backup.sh
#   Without Docker:    15 1 * * *  BACKUP_MODE=host /opt/skillforge/current/deploy/backup.sh
#     Host mode reads the database name, and for a database on another server its host and port, from
#     DATABASE_URL in the settings file (SETTINGS_FILE, default /etc/skillforge/skillforge.env); DB_NAME
#     overrides the name. The MySQL user and password come from /etc/skillforge/mysql-backup.cnf (mode 600):
#       [client]
#       user=root
#       password=...
#     The SkillForge database user is NOT enough. Use root, or a backup user with exactly the rights these
#     dump options need (see "Backups" in docs/operations-runbook.md):
#       GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES ON skillforge.* TO 'sf_backup'@'localhost';
#       GRANT RELOAD, PROCESS, REPLICATION CLIENT, SHOW_ROUTINE ON *.* TO 'sf_backup'@'localhost';
# Point-in-time recovery uses these dumps plus the binary logs (binlog_expire_logs_seconds, 14 days).
# Uploaded files are copied to $BACKUP_DIR/files from FILES_DIR (default: FILE_STORAGE_HOST_DIR from
# .env.prod with Docker, otherwise /var/lib/skillforge/files). Needs rsync.
# A dump is written as <name>.partial and renamed only when mysqldump and gzip both succeeded, so a failed
# run never leaves a file that looks like a good backup; the script then exits non-zero.
# The dumps hold the whole database (password hashes, personal data, results): the backup folder is kept
# mode 700 and every file in it (dumps, .partial, .sha256) is created mode 600, for Docker and host mode
# alike, so other accounts on the server cannot read them.
set -euo pipefail
umask 077
BACKUP_MODE="${BACKUP_MODE:-docker}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/skillforge}"
KEEP_DAYS="${KEEP_DAYS:-30}"
SETTINGS_FILE="${SETTINGS_FILE:-/etc/skillforge/skillforge.env}"
DUMP_FLAGS='--single-transaction --routines --triggers --source-data=2 --flush-logs'
install -d -m 700 "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"   # also for a folder made by an older version of this script
stamp=$(date -u +%Y%m%dT%H%M%SZ)
name="skillforge-$stamp.sql.gz"
file="$BACKUP_DIR/$name"
partial="$file.partial"
trap 'rm -f "$partial"' EXIT

fail() {
  rm -f "$partial"
  echo "BACKUP FAILED: $*" >&2
  echo "No dump was kept for this run. Fix the cause and run the backup again." >&2
  exit 1
}

# Reads DATABASE_URL from the settings file without running it: mysql://user:password@host:port/name?options
db_from_settings() {
  local url
  [[ -r "$SETTINGS_FILE" ]] || fail "settings file not readable: $SETTINGS_FILE (set SETTINGS_FILE or DB_NAME)"
  url=$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}DATABASE_URL=//p' "$SETTINGS_FILE" | tail -n 1)
  url="${url%\"}"; url="${url#\"}"; url="${url%\'}"; url="${url#\'}"
  [[ "$url" =~ ^mysql://[^@/]*@([^:/?]+|\[[^]/]+\])(:([0-9]+))?/([^/?]+) ]] \
    || fail "DATABASE_URL in $SETTINGS_FILE is missing or not a mysql:// address"
  url_host="${BASH_REMATCH[1]}"
  url_port="${BASH_REMATCH[3]}"
  url_db="${BASH_REMATCH[4]}"
}

if [[ "$BACKUP_MODE" == "host" ]]; then
  url_host='' url_port='' url_db=''
  [[ -n "${DB_NAME:-}" ]] || db_from_settings
  db="${DB_NAME:-$url_db}"
  conn=()
  # A database on this server is reached the way mysql-backup.cnf says (often root over the local socket,
  # which a TCP address would break); only a database on another server gets an explicit host and port.
  case "${url_host:-localhost}" in
    localhost | 127.0.0.1 | ::1 | '[::1]') ;;
    *) conn=(--host="${url_host//[\[\]]/}"); [[ -n "$url_port" ]] && conn+=(--port="$url_port") ;;
  esac
  echo "backing up database \"$db\"${conn[*]:+ (${conn[*]})}"
  # shellcheck disable=SC2086
  mysqldump --defaults-extra-file="${MYSQL_DEFAULTS_FILE:-/etc/skillforge/mysql-backup.cnf}" "${conn[@]}" $DUMP_FLAGS -- "$db" \
    | gzip -9 > "$partial" \
    || fail "mysqldump of \"$db\" did not finish (see its message above). A common cause is a backup user without the rights listed at the top of this script."
else
  cd "$(dirname "$0")"
  set -a
  # shellcheck disable=SC1091
  . ./.env.prod
  set +a
  db="${DB_NAME:-skillforge}"
  # The database name is passed as an argument, not placed inside the shell command.
  # shellcheck disable=SC2016
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T mysql \
    sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" '"$DUMP_FLAGS"' -- "$1"' sh "$db" \
    | gzip -9 > "$partial" \
    || fail "mysqldump of \"$db\" in the mysql container did not finish (see its message above)."
fi

gzip -t "$partial" 2>/dev/null || fail "the dump file is not a complete gzip file"
mv -f "$partial" "$file"
# Written from inside the backup folder so the file names only the dump: 'sha256sum -c' works wherever
# both files are copied together.
(cd "$BACKUP_DIR" && sha256sum "$name" > "$name.sha256")
chmod 600 "$file" "$file.sha256"
find "$BACKUP_DIR" -maxdepth 1 -name 'skillforge-*.sql.gz*' -mtime +"$KEEP_DAYS" -delete
echo "backup written: $file"

# Uploaded files are never changed after upload, so a plain copy is consistent with the dump.
# No --delete: a file removed in the app stays in the copy, so restoring an older dump never
# points at a missing file. Unfinished uploads (.tmp) are skipped.
files_dir="${FILES_DIR:-${FILE_STORAGE_HOST_DIR:-/var/lib/skillforge/files}}"
if [[ -d "$files_dir" ]]; then
  install -d -m 700 "$BACKUP_DIR/files"
  rsync -a --exclude='/.tmp/' "$files_dir/" "$BACKUP_DIR/files/"
  echo "files copied: $files_dir -> $BACKUP_DIR/files/"
else
  echo "files folder not found: $files_dir" >&2
  exit 1
fi
# Copy off this server (required for disaster recovery), e.g.:
# rsync -a "$BACKUP_DIR/" backup-host:/srv/skillforge-backups/
