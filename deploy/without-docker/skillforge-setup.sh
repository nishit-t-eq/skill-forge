#!/usr/bin/env bash
# Runs a SkillForge setup command on a server without Docker, as the skillforge user with the server's settings.
#   sudo /opt/skillforge/current/deploy/skillforge-setup.sh first-admin --domain yourcompany.com \
#        --email first.admin@yourcompany.com --name "First Admin" --company "Your Company"
#   sudo /opt/skillforge/current/deploy/skillforge-setup.sh first-admin --domain yourcompany.com \
#        --email first.admin@yourcompany.com --new-password
# Run without arguments to see the help.
# The settings file is /etc/skillforge/skillforge.env; ENV_FILE=<path> overrides it, as for the other scripts
# (SKILLFORGE_ENV_FILE is still accepted).
set -euo pipefail
ENV_FILE=${ENV_FILE:-${SKILLFORGE_ENV_FILE:-/etc/skillforge/skillforge.env}}
API_DIR="$(cd "$(dirname "$0")/../api" && pwd)"

[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }
[[ -r "$ENV_FILE" ]] || { echo "Settings file $ENV_FILE not found." >&2; exit 1; }
[[ -f "$API_DIR/dist/setup/setup-cli.js" ]] || { echo "This release has no setup command ($API_DIR/dist/setup/setup-cli.js)." >&2; exit 1; }

# The arguments are passed through unchanged, so names with spaces stay one argument.
exec runuser -u skillforge -- env -i PATH="$PATH" bash -c 'set -a; . "$0"; set +a; cd "$1" && shift 2 && exec node dist/setup/setup-cli.js "$@"' \
  "$ENV_FILE" "$API_DIR" _ "$@"
