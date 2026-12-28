#!/usr/bin/env bash
# Tests backup.sh, offsite-copy.sh and the restore steps of runbook section 6 from end to end, with made-up data.
# Starts its own MySQL servers in a temporary folder (sockets only, no network port) and removes everything at the
# end; the MySQL of this computer is not touched. Needs mysql-server, rsync and age. When sshd and ssh are in PATH
# the SSH destination is tested too, with a private sshd on 127.0.0.1. Run as root:
#   deploy/offsite/test-offsite.sh [folder for temporary files]
# shellcheck disable=SC2010,SC2012,SC2015 # the file names here are our own, without spaces
set -euo pipefail
umask 077
deploy=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${1:-/tmp}/sf-offsite.XXXXXX")
pids=()
made_run_sshd=''
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2> /dev/null && wait "$pid" 2> /dev/null || true; done
  rm -rf "${work:?}"
  if [[ -n "$made_run_sshd" ]]; then rmdir /run/sshd; fi
}
trap cleanup EXIT
checks=0
ok() { checks=$((checks + 1)); echo "ok   $*"; }
die() { echo "FAIL $*" >&2; exit 1; }
# expect_fail "<text in the message>" command...
expect_fail() {
  local text="$1" out
  shift
  if out=$("$@" 2>&1); then die "should have failed: $text"; fi
  grep -q "OFFSITE COPY FAILED" <<< "$out" && grep -qF -- "$text" <<< "$out" || die "expected \"$text\" in: $out"
  ok "fails clearly: $text"
}

start_mysql() { # name
  mkdir "$work/$1"
  mysqld --no-defaults --initialize-insecure --user=root --datadir="$work/$1/data" 2> "$work/$1/init.log" || { cat "$work/$1/init.log" >&2; exit 1; }
  mysqld --no-defaults --user=root --datadir="$work/$1/data" --socket="$work/$1/s" --pid-file="$work/$1/pid" --skip-networking --mysqlx=OFF \
    --log-bin=mysql-bin --server-id=1 --default-time-zone=+00:00 --innodb-buffer-pool-size=32M 2> "$work/$1/err.log" &
  pids+=($!)
  for _ in $(seq 1 60); do mysqladmin --no-defaults -uroot -S "$work/$1/s" ping > /dev/null 2>&1 && return; sleep 0.5; done
  cat "$work/$1/err.log" >&2
  die "the test MySQL did not start"
}
sql() { mysql --no-defaults -uroot -S "$work/$1/s" -N -B "${@:3}" -e "$2"; }

# ---- A server with the documented backup user, one course file and one training record ----
start_mysql live
sql live "CREATE DATABASE skillforge; CREATE TABLE skillforge.results (id INT PRIMARY KEY AUTO_INCREMENT, note VARCHAR(50)) ENGINE=InnoDB;
  INSERT INTO skillforge.results (note) VALUES ('before the backup');
  CREATE USER 'sf_backup'@'localhost' IDENTIFIED BY 'test-only-password';
  GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES ON skillforge.* TO 'sf_backup'@'localhost';
  GRANT RELOAD, PROCESS, REPLICATION CLIENT, SHOW_ROUTINE ON *.* TO 'sf_backup'@'localhost';"
printf '[client]\nuser=sf_backup\npassword=test-only-password\nsocket=%s\n' "$work/live/s" > "$work/mysql.cnf"
mkdir -p "$work/files/t1/ab" "$work/backups" "$work/disk/copy"
echo 'course file one' > "$work/files/t1/ab/one"
nightly() { BACKUP_MODE=host DB_NAME=skillforge MYSQL_DEFAULTS_FILE="$work/mysql.cnf" BACKUP_DIR="$work/backups" FILES_DIR="$work/files" "$deploy/backup.sh" > "$work/nightly.log" 2>&1 || { cat "$work/nightly.log" >&2; exit 1; }; }
nightly

age-keygen -o "$work/private-key.txt" 2> /dev/null
age-keygen -y "$work/private-key.txt" > "$work/public-key.txt"

export OFFSITE_CONFIG="$work/offsite.conf"
copy() { "$deploy/offsite-copy.sh" "$@"; }
config() { # extra lines
  printf '%s\n' "BACKUP_MODE=host" "BACKUP_DIR=$work/backups" "MYSQL_DEFAULTS_FILE=$work/mysql.cnf" "OFFSITE_KEEP_LAST=2" "$@" > "$OFFSITE_CONFIG"
}

# ---- Off by default, and refusals ----
expect_fail 'not configured' copy backups
config
expect_fail 'not configured' copy backups
config "OFFSITE_DIR=$work/disk/copy"
expect_fail 'no .skillforge-offsite marker file' copy backups
[[ -z "$(ls -A "$work/disk/copy")" ]] || die "something was written without the marker file"
touch "$work/disk/copy/.skillforge-offsite"
config "OFFSITE_DIR=$work/disk/copy" "OFFSITE_AGE_RECIPIENTS=$work/private-key.txt"
expect_fail 'holds a private key' copy backups
# shellcheck disable=SC2016
config "OFFSITE_DIR=$work/disk/copy" 'OFFSITE_KEEP_DAYS=$(touch /tmp/should-not-run)'
expect_fail 'must be a whole number' copy backups

# ---- Plain copies to a folder ----
config "OFFSITE_DIR=$work/disk/copy"
copy backups > "$work/out"
dump=$(basename "$(ls "$work"/backups/skillforge-*.sql.gz)")
cmp "$work/backups/$dump" "$work/disk/copy/dumps/$dump"
(cd "$work/disk/copy/dumps" && sha256sum --status -c "$dump.sha256")
cmp "$work/files/t1/ab/one" "$work/disk/copy/files/t1/ab/one"
[[ "$(stat -c %a "$work/disk/copy/dumps/$dump")" == 600 ]] || die "the copy is readable by others"
[[ -z "$(find "$work/backups" -name '.offsite-stage*')" ]] || die "working files were left behind"
copy backups > "$work/out"
grep -q "copied skillforge-" "$work/out" && die "a finished copy was sent again"
ok "copies the dump and files to a folder, once, with checksums, private"

mv "$work/backups/$dump" "$work/keep-dump"
mv "$work/disk/copy/dumps/$dump" "$work/keep-copy" && rm "$work/disk/copy/dumps/$dump.sha256"
{ cat "$work/keep-dump"; echo damage; } > "$work/backups/$dump"
expect_fail 'does not match its checksum file' copy backups
[[ ! -e "$work/disk/copy/dumps/$dump" ]] || die "a damaged dump was copied"
mv "$work/keep-dump" "$work/backups/$dump"
copy backups > /dev/null

# ---- Clean-up never removes the newest good copies ----
old_copy() { # days ago, folder
  local name
  name="skillforge-$(date -u -d "$1 days ago" +%Y%m%dT%H%M%SZ).sql.gz"
  echo "old $1" | gzip > "$2/$name"
  (cd "$2" && sha256sum "$name" > "$name.sha256")
  echo "$name"
}
d200=$(old_copy 200 "$work/disk/copy/dumps") d150=$(old_copy 150 "$work/disk/copy/dumps") d120=$(old_copy 120 "$work/disk/copy/dumps")
echo damage >> "$work/disk/copy/dumps/$d120"
expect_fail "$d120 is damaged" copy backups
[[ -e "$work/disk/copy/dumps/$d150" ]] || die "a needed good copy was removed"
(cd "$work/disk/copy/dumps" && sha256sum "$d120" > "$d120.sha256")
copy backups > /dev/null
[[ -e "$work/disk/copy/dumps/$d120" && ! -e "$work/disk/copy/dumps/$d150" && ! -e "$work/disk/copy/dumps/$d200" && ! -e "$work/disk/copy/dumps/$d200.sha256" ]] \
  || die "wrong copies removed: $(ls "$work/disk/copy/dumps")"
[[ -e "$work/disk/copy/files/t1/ab/one" && -e "$work/disk/copy/.skillforge-offsite" ]] || die "clean-up removed something else"
ok "removes old copies but always keeps the newest two good ones, even past the limit"

mkdir "$work/stale" && old_copy 3 "$work/stale" > /dev/null
cp "$OFFSITE_CONFIG" "$work/conf-keep" && config "OFFSITE_DIR=$work/disk/copy" "BACKUP_DIR=$work/stale"
expect_fail 'Check that backup.sh runs' copy backups
cp "$work/conf-keep" "$OFFSITE_CONFIG"

# ---- Encrypted copies, over SSH when there is an sshd ----
mkdir "$work/remote" && touch "$work/remote/.skillforge-offsite"
destination="OFFSITE_DIR=$work/remote" extra=()
if command -v sshd > /dev/null && command -v ssh > /dev/null; then
  ssh-keygen -q -t ed25519 -N '' -f "$work/host-key" && ssh-keygen -q -t ed25519 -N '' -f "$work/client-key"
  cp "$work/client-key.pub" "$work/authorized"
  port=$((20000 + RANDOM % 20000))
  [[ -d /run/sshd ]] || { mkdir -m 755 /run/sshd && made_run_sshd=1; }
  "$(command -v sshd)" -D -e -f /dev/null -p "$port" -h "$work/host-key" -o ListenAddress=127.0.0.1 -o PidFile=none -o UsePAM=no \
    -o AuthorizedKeysFile="$work/authorized" -o StrictModes=no -o PasswordAuthentication=no 2> "$work/sshd.log" &
  pids+=($!)
  sleep 1
  kill -0 "${pids[-1]}" 2> /dev/null || die "the test sshd did not start: $(cat "$work/sshd.log")"
  echo "[127.0.0.1]:$port $(cut -d' ' -f1,2 "$work/host-key.pub")" > "$work/known"
  destination="OFFSITE_SSH=$(id -un)@127.0.0.1:$work/remote"
  extra=("OFFSITE_SSH_PORT=$port" "OFFSITE_SSH_KEY=$work/client-key" "OFFSITE_SSH_KNOWN_HOSTS=$work/known")
  : > "$work/unknown"
  config "$destination" "${extra[@]:0:2}" "OFFSITE_SSH_KNOWN_HOSTS=$work/unknown"
  expect_fail 'strict checking' copy backups
else
  echo "skip SSH (no sshd and ssh in PATH); testing encryption to a folder"
fi
config "$destination" "${extra[@]}" "OFFSITE_AGE_RECIPIENTS=$work/public-key.txt"
copy backups > "$work/out"
grep -q '1 new files copied' "$work/out" || die "files not copied: $(cat "$work/out")"
echo 'course file two' > "$work/files/t1/ab/two" && nightly
copy backups > "$work/out"
grep -q '1 new files copied' "$work/out" || die "only the new file should be sent: $(cat "$work/out")"
[[ -z "$(find "$work/remote" -type f ! -name '*.age' ! -name '*.sha256' ! -name .skillforge-offsite)" ]] || die "something was copied unencrypted"
grep -rqF 'course file' "$work/remote" && die "readable data at the destination"
ok "encrypts everything it sends ($destination)"

# ---- Binary logs and point-in-time recovery ----
sql live "INSERT INTO skillforge.results (note) VALUES ('after the backup')"
copy binlogs > /dev/null
sql live "FLUSH BINARY LOGS; INSERT INTO skillforge.results (note) VALUES ('in the next log')"
copy binlogs > /dev/null
sleep 1.1
stop_at=$(date -u '+%Y-%m-%d %H:%M:%S')
sleep 1.1
sql live "DROP TABLE skillforge.results"   # the mistake
copy binlogs > "$work/out"
grep -q '(1 sent)' "$work/out" || die "finished logs were sent again: $(cat "$work/out")"
ok "copies new binary logs, finished ones only once"

# The steps of the runbook, on another server that has the private key.
restore() { # destination server name
  local r="$work/restore-$1" newest pos first files=()
  mkdir "$r"
  cp "$work"/remote/dumps/* "$work"/remote/binlogs/* "$r/"
  cd "$r"
  sha256sum --quiet -c -- *.sha256
  for f in *.age; do age -d -i "$work/private-key.txt" -o "${f%.age}" "$f"; done
  newest=$(ls skillforge-*.sql.gz | tail -n 1)
  sql "$1" "CREATE DATABASE skillforge"
  gunzip -c "$newest" | mysql --no-defaults -uroot -S "$work/$1/s" skillforge
  read -r first pos < <(gunzip -c "$newest" | head -n 60 | sed -nE "s/^-- CHANGE .*_LOG_FILE='([^']+)', .*_LOG_POS=([0-9]+);.*/\1 \2/p")
  for f in $(ls | grep -E '^[0-9]{8}T[0-9]{6}Z-.*\.[0-9]+$'); do
    [[ ${#files[@]} -gt 0 || "$f" == *"-$first" ]] && files+=("$f")
  done
  TZ=UTC mysqlbinlog --no-defaults --start-position="$pos" --stop-datetime="$stop_at" "${files[@]}" | mysql --no-defaults -uroot -S "$work/$1/s"
  cd "$work"
}
start_mysql spare
restore spare
rows=$(sql spare "SELECT GROUP_CONCAT(note ORDER BY id SEPARATOR '|') FROM skillforge.results")
[[ "$rows" == 'before the backup|after the backup|in the next log' ]] || die "restored rows: $rows"
ok "restores the dump and replays the binary logs up to the second before the mistake"

# ---- A gap is reported once, and old logs are kept when numbering starts again ----
before=$(ls "$work/remote/binlogs" | wc -l)
sleep 1.1
sql live "RESET MASTER"
expect_fail 'gap in the binary logs' copy binlogs
[[ $(ls "$work/remote/binlogs" | wc -l) == $((before + 1)) ]] || die "an old log was overwritten"
copy binlogs > /dev/null
ok "after a gap the next run is clean again"

# ---- Docker mode: the same commands inside the mysql container (docker is replaced by a small stand-in) ----
mkdir "$work/bin"
cat > "$work/bin/docker" <<SHIM
#!/usr/bin/env bash
[[ "\$*" == *test-only-root* ]] && { echo "password on a command line" >&2; exit 1; }
while [[ "\$1" != mysql ]]; do shift; done
shift
MYSQL_ROOT_PASSWORD='' MYSQL_UNIX_PORT="$work/live/s" exec "\$@"
SHIM
chmod +x "$work/bin/docker"
mkdir "$work/docker-copy" && touch "$work/docker-copy/.skillforge-offsite"
config "BACKUP_MODE=docker" "OFFSITE_DIR=$work/docker-copy"
PATH="$work/bin:$PATH" copy binlogs > /dev/null
[[ $(ls "$work/docker-copy/binlogs" | wc -l) == 1 ]] || die "docker mode copied nothing"
ok "reads the logs through docker compose exec"

echo "all $checks checks passed"
