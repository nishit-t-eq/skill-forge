#!/usr/bin/env bash
# Installs a release built by build-release.sh on a server without Docker, runs migrations,
# switches /opt/skillforge/current to it and restarts the services. Run as root:
#   sudo ./activate-release.sh /tmp/skillforge-<version>.tar.gz
# Roll back to the previous release (the code only; migrations are additive):
#   sudo ./activate-release.sh --rollback
# BASE and ENV_FILE can be overridden, as for set-server-name.sh.
set -euo pipefail
BASE="${BASE:-/opt/skillforge}"
ENV_FILE="${ENV_FILE:-/etc/skillforge/skillforge.env}"
SERVICES=(skillforge-api skillforge-worker)

restart() {
  systemctl restart "${SERVICES[@]}"
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${PORT:-3000}/health" >/dev/null 2>&1; then echo "healthy: $(readlink -f "$BASE/current")"; return 0; fi
    sleep 2
  done
  echo "API did not become healthy; check: journalctl -u skillforge-api -n 100" >&2
  return 1
}

[[ -f "$ENV_FILE" ]] || { echo "Settings file not found: $ENV_FILE" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

if [[ "${1:-}" == "--rollback" ]]; then
  previous=$(readlink -f "$BASE/previous" 2>/dev/null || true)
  [[ -n "$previous" && -d "$previous" ]] || { echo "No previous release to roll back to." >&2; exit 1; }
  current=$(readlink -f "$BASE/current")
  ln -sfn "$previous" "$BASE/current"
  ln -sfn "$current" "$BASE/previous"
  restart
  exit 0
fi

tarball="${1:?usage: activate-release.sh <release.tar.gz> | --rollback}"
[[ -f "$tarball" ]] || { echo "Release file not found: $tarball" >&2; exit 1; }
mkdir -p "$BASE/releases"
# The release folder is the first path in the archive. awk reads the whole listing: with 'head -1', tar
# would get a broken pipe and, under pipefail, the script would stop with exit code 141 and no message.
name=$(tar -tzf "$tarball" | awk -F/ 'NR==1{print $1}')
[[ "$name" =~ ^skillforge-[A-Za-z0-9._-]+$ ]] || { echo "Not a SkillForge release (first entry: \"$name\"): $tarball" >&2; exit 1; }
tar -C "$BASE/releases" -xzf "$tarball"
chown -R root:skillforge "$BASE/releases/$name"
chmod -R g+rX,o-rwx "$BASE/releases/$name"

# Check the settings with the new release before anything changes. A missing or wrong setting (for example
# CERT_SIGNING_SECRET, required from the certificates release on) stops here and the running release keeps working.
if ! runuser -u skillforge -- env -i PATH="$PATH" bash -c "set -a; . '$ENV_FILE'; set +a; cd '$BASE/releases/$name/api' && node dist/config/check-config-cli.js"; then
  echo "The settings in $ENV_FILE are not valid for this release (see the message above)." >&2
  echo "Nothing was changed; the running release keeps working. Fix the settings and run this again." >&2
  exit 1
fi

# Migrations are append-only; run them before switching code.
runuser -u skillforge -- env -i PATH="$PATH" bash -c "set -a; . '$ENV_FILE'; set +a; cd '$BASE/releases/$name/api' && node dist/db/migrate-cli.js"

if [[ -e "$BASE/current" ]]; then ln -sfn "$(readlink -f "$BASE/current")" "$BASE/previous"; fi
ln -sfn "$BASE/releases/$name" "$BASE/current"
restart
