#!/usr/bin/env bash
# Copies backups off this server (runbook section 6, "Off-server copies"). Off until you configure it.
#
#   offsite-copy.sh backups   finished nightly dumps and uploaded files; then removes old copies at the destination
#   offsite-copy.sh binlogs   MySQL binary logs, for point-in-time recovery (run it every 5 minutes)
#
# Settings: /etc/skillforge/offsite.conf (OFFSITE_CONFIG overrides), see deploy/offsite/offsite.conf.example.
# Run as root, on the server that runs MySQL. Needs rsync, plus ssh for OFFSITE_SSH and age for encryption.
# Every copy is checked against the original by checksum. Any problem prints "OFFSITE COPY FAILED: ..." and the
# script exits non-zero, after trying the rest. No password or key is put on a command line or printed.
set -euo pipefail
umask 077

fail() {
  echo "OFFSITE COPY FAILED: $*" >&2
  exit 1
}
failures=0
problem() {
  echo "OFFSITE COPY FAILED: $*" >&2
  failures=$((failures + 1))
}

command="${1:-}"
[[ $# -eq 1 && ("$command" == backups || "$command" == binlogs) ]] || fail "usage: offsite-copy.sh backups | binlogs"
script_dir=$(cd "$(dirname "$0")" && pwd)

# ---- Settings (read, never run as code) ----
CONFIG="${OFFSITE_CONFIG:-/etc/skillforge/offsite.conf}"
BACKUP_MODE=docker
BACKUP_DIR=/var/backups/skillforge
MYSQL_DEFAULTS_FILE=/etc/skillforge/mysql-backup.cnf
OFFSITE_DIR='' OFFSITE_SSH='' OFFSITE_SSH_PORT=22
OFFSITE_SSH_KEY=/etc/skillforge/offsite-ssh-key
OFFSITE_SSH_KNOWN_HOSTS=/etc/skillforge/offsite-known-hosts
OFFSITE_AGE_RECIPIENTS=''
OFFSITE_KEEP_DAYS=90 OFFSITE_KEEP_LAST=7 OFFSITE_BINLOG_KEEP_DAYS=35 OFFSITE_MAX_AGE_HOURS=24

[[ -r "$CONFIG" ]] || fail "not configured: $CONFIG does not exist or cannot be read. Nothing was copied."
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
  [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || fail "$CONFIG: a line is not KEY=value"
  key="${BASH_REMATCH[1]}" value="${BASH_REMATCH[2]}"
  value="${value%\"}" value="${value#\"}"
  case "$key" in
    BACKUP_MODE | BACKUP_DIR | MYSQL_DEFAULTS_FILE | OFFSITE_DIR | OFFSITE_SSH | OFFSITE_SSH_PORT | OFFSITE_SSH_KEY | \
      OFFSITE_SSH_KNOWN_HOSTS | OFFSITE_AGE_RECIPIENTS | OFFSITE_KEEP_DAYS | OFFSITE_KEEP_LAST | \
      OFFSITE_BINLOG_KEEP_DAYS | OFFSITE_MAX_AGE_HOURS) printf -v "$key" '%s' "$value" ;;
    *) fail "$CONFIG: unknown setting $key" ;;
  esac
done < "$CONFIG"

[[ -n "$OFFSITE_DIR$OFFSITE_SSH" ]] || fail "not configured: set OFFSITE_DIR and/or OFFSITE_SSH in $CONFIG. Nothing was copied."
[[ "$BACKUP_MODE" == host || "$BACKUP_MODE" == docker ]] || fail "BACKUP_MODE must be host or docker"
for key in OFFSITE_SSH_PORT OFFSITE_KEEP_DAYS OFFSITE_KEEP_LAST OFFSITE_BINLOG_KEEP_DAYS OFFSITE_MAX_AGE_HOURS; do
  [[ "${!key}" =~ ^(0|[1-9][0-9]{0,4})$ ]] || fail "$key must be a whole number"
done
((OFFSITE_KEEP_LAST >= 1)) || fail "OFFSITE_KEEP_LAST must be at least 1"
[[ -z "$OFFSITE_DIR" || "$OFFSITE_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "OFFSITE_DIR must be a full path without spaces"
[[ -z "$OFFSITE_SSH" || "$OFFSITE_SSH" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:/[A-Za-z0-9._/-]+$ ]] \
  || fail "OFFSITE_SSH must look like user@backup-server:/full/path"
[[ "$OFFSITE_SSH_KEY$OFFSITE_SSH_KNOWN_HOSTS" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "the SSH file paths must not contain spaces"
command -v rsync > /dev/null || fail "rsync is not installed"
[[ "$BACKUP_DIR" == /?* && -d "$BACKUP_DIR" ]] || fail "backup folder not found: $BACKUP_DIR"

suffix=''
if [[ -n "$OFFSITE_AGE_RECIPIENTS" ]]; then
  command -v age > /dev/null || fail "age is not installed (apt install age); it is needed for OFFSITE_AGE_RECIPIENTS"
  [[ -s "$OFFSITE_AGE_RECIPIENTS" ]] || fail "public key file not found: $OFFSITE_AGE_RECIPIENTS"
  if grep -qE 'AGE-SECRET-KEY|PRIVATE KEY' "$OFFSITE_AGE_RECIPIENTS"; then
    fail "$OFFSITE_AGE_RECIPIENTS holds a private key. Keep only the public key (age1...) on this server."
  fi
  suffix=.age
fi

# One run of each command at a time.
exec 9> "$BACKUP_DIR/.offsite-$command.lock"
flock -n 9 || fail "the previous '$command' run is still going"
rm -rf "${BACKUP_DIR:?}/.offsite-stage-${command:?}".*   # left by a run that was killed
stage=$(mktemp -d "$BACKUP_DIR/.offsite-stage-$command.XXXXXX")
trap 'rm -rf "${stage:?}"' EXIT
mkdir "$stage/empty" "$stage/out"

# ---- The destination: a folder or a server over SSH, both through rsync only ----
base='' label='' remote=()
rs() { rsync --timeout=600 "${remote[@]}" "$@"; }

open_destination() {
  if [[ "$1" == dir ]]; then
    base="$OFFSITE_DIR/" label="$OFFSITE_DIR" remote=()
  else
    [[ -r "$OFFSITE_SSH_KEY" ]] || fail "SSH key not found: $OFFSITE_SSH_KEY"
    [[ -r "$OFFSITE_SSH_KNOWN_HOSTS" ]] || fail "known hosts file not found: $OFFSITE_SSH_KNOWN_HOSTS"
    base="$OFFSITE_SSH/" label="$OFFSITE_SSH"
    remote=(-e "ssh -p $OFFSITE_SSH_PORT -i $OFFSITE_SSH_KEY -o UserKnownHostsFile=$OFFSITE_SSH_KNOWN_HOSTS -o StrictHostKeyChecking=yes -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=20")
  fi
  # The marker file is made once by hand. Without it (disk not mounted, wrong path) nothing is written.
  rs --list-only "$base.skillforge-offsite" > /dev/null 2> "$stage/err" \
    || fail "$label cannot be reached or has no .skillforge-offsite marker file (disk not mounted?): $(head -n 1 "$stage/err")"
  mkdir -p "$stage/skeleton"/{dumps,files,binlogs}
  rs -r "$stage/skeleton/" "$base"
}

# File names under a destination folder, with their path inside it.
list() { rs -r --list-only "$base$1/" | sed -nE 's/^-[^ ]+ +[0-9.,]+[A-Z]? +[0-9/]+ +[0-9:]+ //p'; }

# Copies everything in $stage/out into a destination folder, then has both sides checksum it. rsync writes to a
# temporary name and renames, so an interrupted copy never replaces a good file.
send() {
  local different
  rs -rt "$stage/out/" "$base$1/"
  different=$(rs -rcni "$stage/out/" "$base$1/")
  # Folders may be listed because their time differs; a file that differs has an f as second letter.
  if grep -q '^.f' <<< "$different"; then fail "$label: the copy differs from the original: $different"; fi
  find "${stage:?}/out" -mindepth 1 -delete
}

# Puts a file into $stage/out under a name, encrypted when a public key is configured.
prepare() {
  mkdir -p "$(dirname "$stage/out/$2")"
  if [[ -n "$suffix" ]]; then age -R "$OFFSITE_AGE_RECIPIENTS" -o "$stage/out/$2.age" "$1"; else cp --preserve=timestamps "$1" "$stage/out/$2"; fi
}

# The checksum file is sent after the file itself, so a copy counts as finished only when both are there.
send_with_checksum() {
  local name="$2$suffix"
  (cd "$stage/out" && sha256sum "$name" > "$stage/$name.sha256")
  send "$1"
  mv "$stage/$name.sha256" "$stage/out/"
  send "$1"
}

# Deletes the named files ($2...) from a destination folder. Everything not named is excluded, which protects it.
remove() {
  local folder="$1"
  shift
  (($#)) || return 0
  printf '/%s\n' "$@" > "$stage/remove"
  rs -r --delete --include-from="$stage/remove" --exclude='*' "$stage/empty/" "$base$folder/"
  echo "$label: removed $# old files from $folder/"
}

time_ago() { date -u -d "$1 ago" +%Y%m%dT%H%M%SZ; }

# ---- backups ----

copy_backups() {
  local file name stem dumps=() have i good=0 oldest_needed='' cutoff=00000000T000000Z drop=() names sum
  open_destination "$1"
  # A finished backup is a dump with its checksum file (backup.sh writes that last).
  for file in "$BACKUP_DIR"/skillforge-*.sql.gz; do
    if [[ -s "$file" && -s "$file.sha256" ]]; then dumps+=("$(basename "$file")"); fi
  done
  ((${#dumps[@]})) || fail "no finished nightly backup in $BACKUP_DIR"

  have=$(list dumps)
  ((OFFSITE_KEEP_DAYS == 0)) || cutoff=$(time_ago "$OFFSITE_KEEP_DAYS days")
  for ((i = 0; i < ${#dumps[@]}; i++)); do
    name="${dumps[i]}" stem="${dumps[i]:11:16}"
    # Not one that the clean-up below would remove again.
    [[ "$stem" < "$cutoff" ]] && ((i < ${#dumps[@]} - OFFSITE_KEEP_LAST)) && continue
    grep -qxF "$name$suffix.sha256" <<< "$have" && grep -qxF "$name$suffix" <<< "$have" && continue
    if ! (cd "$BACKUP_DIR" && sha256sum --status -c "$name.sha256"); then
      problem "$BACKUP_DIR/$name does not match its checksum file, so it was not copied"
      continue
    fi
    prepare "$BACKUP_DIR/$name" "$name"
    send_with_checksum dumps "$name"
    echo "$label: copied $name$suffix"
  done

  if [[ -d "$BACKUP_DIR/files" ]]; then copy_files; fi

  name="${dumps[-1]}"
  if [[ "${name:11:16}" < "$(time_ago "$OFFSITE_MAX_AGE_HOURS hours")" ]]; then
    problem "the newest nightly backup is $name, more than $OFFSITE_MAX_AGE_HOURS hours old. Check that backup.sh runs."
  fi
  if ((failures > 0)); then
    echo "$label: old copies were not cleaned up, because of the problem above" >&2
    return
  fi

  # Clean-up. The newest OFFSITE_KEEP_LAST good copies always stay, however old they are. In a folder each of
  # them is read again and checked; a damaged one is reported, kept and does not count.
  have=$(list dumps)
  mapfile -t names < <(grep -E '^skillforge-[0-9]{8}T[0-9]{6}Z\.sql\.gz(\.age)?\.sha256$' <<< "$have" | sort -r)
  local -A keep=()
  for sum in "${names[@]}"; do
    name="${sum%.sha256}" stem="${sum:11:16}"
    grep -qxF "$name" <<< "$have" || continue
    ((good < OFFSITE_KEEP_LAST)) || break
    keep["$name"]=1
    if [[ "$1" == dir ]] && ! (cd "$OFFSITE_DIR/dumps" && sha256sum --status -c "$sum"); then
      problem "$label: the copy dumps/$name is damaged. Delete it and its .sha256 there; the next run copies it again if it is still on this server."
      continue
    fi
    good=$((good + 1))
    oldest_needed="$stem"
  done
  # Fewer good copies than must always stay: nothing is removed.
  ((good >= OFFSITE_KEEP_LAST)) || return 0

  if ((OFFSITE_KEEP_DAYS > 0)); then
    while IFS= read -r file; do
      [[ "$file" =~ ^skillforge-([0-9]{8}T[0-9]{6}Z)\.sql\.gz ]] || continue
      name="${file%.sha256}"
      if [[ "${BASH_REMATCH[1]}" < "$cutoff" && -z "${keep[$name]:-}" ]]; then drop+=("$file"); fi
    done <<< "$have"
    remove dumps "${drop[@]}"
  fi

  # Binary logs: a log is no longer needed when the next one started before both the oldest dump that always
  # stays and the number of days configured.
  if ((OFFSITE_BINLOG_KEEP_DAYS > 0)); then
    cutoff=$(time_ago "$OFFSITE_BINLOG_KEEP_DAYS days")
    if [[ "$oldest_needed" < "$cutoff" ]]; then cutoff="$oldest_needed"; fi
    have=$(list binlogs)
    mapfile -t names < <(log_names <<< "$have")
    drop=()
    for ((i = 0; i + 1 < ${#names[@]}; i++)); do
      [[ "${names[i + 1]:0:16}" < "$cutoff" ]] || break
      for file in "${names[i]}" "${names[i]}.sha256" "${names[i]}.age" "${names[i]}.age.sha256"; do
        if grep -qxF "$file" <<< "$have"; then drop+=("$file"); fi
      done
    done
    remove binlogs "${drop[@]}"
  fi
}

# Uploaded files never change, so only new ones are sent and none is removed. Names that start with a dot are
# unfinished. A purge archive cut short (.part) can still grow and is sent every time.
copy_files() {
  local path size bytes=0 count=0 total=0
  if [[ -z "$suffix" ]]; then
    rs -rt --exclude='.*' "$BACKUP_DIR/files/" "${base}files/"
    echo "$label: files up to date"
    return
  fi
  list files > "$stage/have"
  (cd "$BACKUP_DIR/files" && find . -name '.?*' -prune -o -type f -printf '%s\t%P\n') \
    | awk -F'\t' 'listing { have[$0]; next } !(($2 ".age") in have) || $2 ~ /\.part$/' listing=1 "$stage/have" listing=0 - > "$stage/new"
  while IFS=$'\t' read -r size path; do
    prepare "$BACKUP_DIR/files/$path" "$path"
    bytes=$((bytes + size)) count=$((count + 1)) total=$((total + 1))
    # In batches, so the encrypted copies never need much space here.
    if ((bytes > 500000000 || count >= 500)); then
      send files
      bytes=0 count=0
    fi
  done < "$stage/new"
  ((count == 0)) || send files
  echo "$label: $total new files copied"
}

# ---- binlogs ----

# Copied log names (<time started>-<log name>) without .age and .sha256, oldest first.
log_names() { sed -nE 's/^([0-9]{8}T[0-9]{6}Z-.*\.[0-9]+)(\.age)?(\.sha256)?$/\1/p' | sort -u; }

# Runs a command where MySQL runs: here, or in the mysql container.
on_db() {
  if [[ "$BACKUP_MODE" == host ]]; then "$@"; else
    docker compose -f "$script_dir/docker-compose.prod.yml" --env-file "$script_dir/.env.prod" exec -T mysql "$@" < /dev/null
  fi
}
query() {
  # In the container the password goes from its own environment to MYSQL_PWD, never to a command line.
  # shellcheck disable=SC2016
  if [[ "$BACKUP_MODE" == host ]]; then mysql --defaults-extra-file="$MYSQL_DEFAULTS_FILE" -N -B -e "$1"; else
    on_db sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B -e "$1"' sh "$1"
  fi
}

# Sets logs, sizes and copy_names. The time a log was started keeps names unique when MySQL starts numbering
# again (after RESET or a rebuilt server), so an old copy is never overwritten by another log.
logs=() sizes=() copy_names=()
read_log_list() {
  local info name size header path encrypted host headers i
  info=$(query "SELECT IFNULL(@@global.log_bin_basename, 'OFF'), @@global.binlog_encryption, @@hostname") || fail "cannot ask MySQL for its binary logs"
  IFS=$'\t' read -r path encrypted host <<< "$info"
  [[ "$path" != OFF ]] || fail "MySQL writes no binary logs (log_bin is off)"
  [[ "$encrypted" == 0 ]] || fail "binlog_encryption is on: the logs cannot be read without this server's key, so a copy would be useless"
  [[ "$BACKUP_MODE" == docker || "$host" == "$(uname -n)" ]] || fail "MySQL runs on another server ($host). Run this there."
  info=$(query 'SHOW BINARY LOGS') || fail "SHOW BINARY LOGS failed (the backup user needs REPLICATION CLIENT)"
  while read -r name size _; do logs+=("$(dirname "$path")/$name") sizes+=("$size"); done <<< "$info"
  # Bytes 1-4 are the binary log mark, 5-8 the time it was started (least significant byte first).
  # shellcheck disable=SC2016
  info=$(on_db sh -c 'for f; do head -c 8 "$f" | od -An -tx1 | tr -d " \n"; echo; done' sh "${logs[@]}")
  mapfile -t headers <<< "$info"
  for ((i = 0; i < ${#logs[@]}; i++)); do
    header="${headers[i]:-}"
    [[ "$header" =~ ^fe62696e[0-9a-f]{8}$ ]] || fail "cannot read ${logs[i]} (run as root), or it is not a binary log"
    name=$(date -u -d "@$((16#${header:14:2}${header:12:2}${header:10:2}${header:8:2}))" +%Y%m%dT%H%M%SZ)
    copy_names+=("$name-$(basename "${logs[i]}")")
  done
}

copy_binlogs() {
  local have newest i name copied=0
  open_destination "$1"
  have=$(list binlogs)
  newest=$(log_names <<< "$have" | tail -n 1)
  for ((i = 0; i < ${#logs[@]}; i++)); do
    name="${copy_names[i]}"
    # A finished log is copied once more after it was closed, and then has a checksum file.
    grep -qxF "$name$suffix.sha256" <<< "$have" && continue
    # MySQL reports the size up to the last whole transaction, so the copy never ends inside one.
    on_db head -c "${sizes[i]}" "${logs[i]}" > "$stage/$name"
    [[ "$(stat -c %s "$stage/$name")" == "${sizes[i]}" ]] || fail "could not read all of ${logs[i]}"
    prepare "$stage/$name" "$name"
    rm "${stage:?}/${name:?}"
    if ((i < ${#logs[@]} - 1)); then send_with_checksum binlogs "$name"; else send binlogs; fi
    copied=$((copied + 1))
  done
  echo "$label: binary logs copied up to $(basename "${logs[-1]}") position ${sizes[-1]} ($copied sent)"
  if [[ -n "$newest" ]] && ! printf '%s\n' "${copy_names[@]}" | grep -xF "$newest" > /dev/null; then
    problem "$label: gap in the binary logs. The last one copied before ($newest) is no longer on this server, so changes after it may be missing from the copies. Run backup.sh and 'offsite-copy.sh backups' now; recovery to any time after that backup works again."
  fi
}

[[ "$command" == backups ]] || read_log_list
for target in dir ssh; do
  if [[ "$target" == dir ]]; then name="$OFFSITE_DIR"; else name="$OFFSITE_SSH"; fi
  [[ -n "$name" ]] || continue
  # A subshell outside any condition, so that 'set -e' stops it at the first error and the other destination
  # is still tried. Its count of problems is meant to stay inside it.
  set +e
  (
    set -e
    trap - EXIT
    # shellcheck disable=SC2030
    failures=0
    find "${stage:?}/out" -mindepth 1 -delete
    "copy_$command" "$target"
    ((failures == 0))
  )
  result=$?
  set -e
  # shellcheck disable=SC2031
  if ((result != 0)); then problem "copying $command to $name did not finish cleanly (see above)"; fi
done
# shellcheck disable=SC2031
((failures == 0)) || exit 1
