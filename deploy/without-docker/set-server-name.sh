#!/usr/bin/env bash
# Sets or changes the server's host name on a server without Docker. Run as root:
#   sudo /opt/skillforge/current/deploy/set-server-name.sh skillforge.equest.solutions
# It writes SERVER_NAME to the settings file, renders the nginx site from the template, checks it,
# reloads nginx and restarts SkillForge. If the nginx check fails, the previous files are put back.
# The certificate in TLS_CERT_PATH must cover the new name; register the new Google redirect address too.
# APP_BASE_URL: kept when it already points at this name (a trial install on a port or plain http, such as
# http://localhost:8188); an address for another name is commented out, since SERVER_NAME replaces it.
# GOOGLE_REDIRECT_URI is always commented out (it follows SERVER_NAME).
# The nginx site is rendered from the template every run: a changed listen line (trial install) must be edited
# again afterwards (docs/operations-runbook.md section 10).
# The previous settings file (it holds secrets) is copied to a private temporary file (mode 600) and removed once
# the change succeeded; the previous nginx site, when there was one, is kept as <conf>.<stamp>.bak.
set -euo pipefail

NAME="${1:-}"
ENV_FILE="${ENV_FILE:-/etc/skillforge/skillforge.env}"
BASE="${BASE:-/opt/skillforge}"
NGINX_CONF="${NGINX_CONF:-/etc/nginx/conf.d/skillforge.conf}"
TLS_CERT_PATH="${TLS_CERT_PATH:-/etc/skillforge/certs}"
TEMPLATE="$BASE/current/deploy/nginx.conf.template"
SERVICES=(skillforge-api skillforge-worker)

die() { echo "$*" >&2; exit 1; }

[[ -n "$NAME" ]] || die "Usage: $0 <host name>   for example: $0 skillforge.equest.solutions"
# Lowercase letters, digits, hyphens and dots only; no scheme, port or path.
NAME="${NAME,,}"
[[ "$NAME" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$ && ${#NAME} -le 253 ]] \
  || die "\"$1\" is not a host name. Give only the name, such as skillforge.equest.solutions (no https:// and no path)."
[[ $EUID -eq 0 ]] || die "Run as root (sudo)."
[[ -f "$ENV_FILE" ]] || die "Settings file not found: $ENV_FILE"
[[ -f "$TEMPLATE" ]] || die "nginx template not found: $TEMPLATE"

# Warn early if the certificate does not cover the name; browsers would refuse the site.
if [[ -f "$TLS_CERT_PATH/fullchain.pem" ]] && command -v openssl >/dev/null; then
  # Not 'openssl ... | grep -q': under pipefail grep's early exit can fail the pipe (as in activate-release.sh).
  if ! grep -q "does match" <<<"$(openssl x509 -in "$TLS_CERT_PATH/fullchain.pem" -noout -checkhost "$NAME" 2>/dev/null || true)"; then
    echo "Warning: the certificate in $TLS_CERT_PATH does not cover $NAME. Browsers will show an error until it does." >&2
  fi
fi

stamp=$(date +%Y%m%d%H%M%S)
# The settings file holds secrets: its copy is private (umask 077, mode 600) and removed after success.
env_backup=$(umask 077 && mktemp "${TMPDIR:-/tmp}/skillforge-env.XXXXXX")
cat "$ENV_FILE" > "$env_backup"
nginx_backup=""
if [[ -f "$NGINX_CONF" ]]; then
  nginx_backup="$NGINX_CONF.$stamp.bak"
  cp -p "$NGINX_CONF" "$nginx_backup"
fi

restore() {
  echo "Putting the previous settings back." >&2
  cat "$env_backup" > "$ENV_FILE"   # keeps the file's owner and mode
  rm -f "$env_backup"
  if [[ -n "$nginx_backup" ]]; then cp -p "$nginx_backup" "$NGINX_CONF"; else rm -f "$NGINX_CONF"; fi
}

# SERVER_NAME replaces older explicit addresses, which would otherwise win; keep them as comments. An
# APP_BASE_URL for this same name (a trial on a port or plain http) is kept.
tmp_env=$(umask 077 && mktemp)
awk -v name="$NAME" -v stamp="$stamp" '
  /^SERVER_NAME=/ { if (!done) print "SERVER_NAME=" name; done = 1; next }
  /^APP_BASE_URL=/ {
    url = substr($0, length("APP_BASE_URL=") + 1); gsub(/^["\047]|["\047]$/, "", url)
    host = url; sub(/^[a-zA-Z]+:\/\//, "", host); sub(/[:\/].*$/, "", host)
    if (tolower(host) == name) { print; kept = 1; next }
    print "# replaced by SERVER_NAME on " stamp ": " $0; next
  }
  /^GOOGLE_REDIRECT_URI=/ { print "# replaced by SERVER_NAME on " stamp ": " $0; next }
  { print }
  END { if (!done) print "SERVER_NAME=" name }
' "$ENV_FILE" > "$tmp_env"
cat "$tmp_env" > "$ENV_FILE"   # keeps the file's owner and mode
rm -f "$tmp_env"
APP_BASE_URL_KEPT=$(grep -E '^APP_BASE_URL=' "$ENV_FILE" | tail -n1 | cut -d= -f2- || true)

PORT=$(grep -E '^PORT=' "$ENV_FILE" | tail -n1 | cut -d= -f2)
# shellcheck disable=SC2016,SC2034,SC2269 # the variables are for envsubst, named in single quotes on purpose
SERVER_NAME="$NAME" API_UPSTREAM="127.0.0.1:${PORT:-3000}" WEB_ROOT="$BASE/current/web" TLS_CERT_PATH="$TLS_CERT_PATH" \
  envsubst '${SERVER_NAME} ${API_UPSTREAM} ${WEB_ROOT} ${TLS_CERT_PATH}' < "$TEMPLATE" > "$NGINX_CONF"

if ! nginx -t; then
  restore
  die "nginx rejected the new site; nothing was changed."
fi
systemctl reload nginx
systemctl restart "${SERVICES[@]}"

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT:-3000}/health" >/dev/null 2>&1; then
    rm -f "$env_backup"
    address="https://$NAME"
    if [[ -n "$APP_BASE_URL_KEPT" ]]; then
      address="${APP_BASE_URL_KEPT//[\"\']/}"
      echo "APP_BASE_URL kept: $address"
      echo "The nginx site was rendered again: if this install listens on another port or plain http, edit the"
      echo "listen lines in $NGINX_CONF again (see runbook section 10), then: nginx -t && systemctl reload nginx"
    fi
    echo "SkillForge now answers at $address"
    echo "If Google sign-in is set up, add this redirect address to the Google client:"
    echo "  $address/api/v1/auth/google/callback"
    if [[ -n "$nginx_backup" ]]; then echo "The previous nginx site is kept as $nginx_backup"; fi
    exit 0
  fi
  sleep 2
done
echo "The previous settings file is in $env_backup (mode 600); delete it once you no longer need it." >&2
die "The API did not become healthy; check: journalctl -u skillforge-api -n 100"
