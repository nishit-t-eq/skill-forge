#!/usr/bin/env bash
# Sets or changes the server's host name on a server without Docker. Run as root:
#   sudo /opt/skillforge/current/deploy/set-server-name.sh skillforge.equest.solutions
# It writes SERVER_NAME to the settings file, renders the nginx site from the template, checks it,
# reloads nginx and restarts SkillForge. If the nginx check fails, the previous files are put back.
# The certificate in TLS_CERT_PATH must cover the new name; register the new Google redirect address too.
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
cp -p "$ENV_FILE" "$ENV_FILE.$stamp.bak"
[[ -f "$NGINX_CONF" ]] && cp -p "$NGINX_CONF" "$NGINX_CONF.$stamp.bak"

restore() {
  echo "Putting the previous settings back." >&2
  cp -p "$ENV_FILE.$stamp.bak" "$ENV_FILE"
  if [[ -f "$NGINX_CONF.$stamp.bak" ]]; then cp -p "$NGINX_CONF.$stamp.bak" "$NGINX_CONF"; else rm -f "$NGINX_CONF"; fi
}

# SERVER_NAME replaces older explicit addresses, which would otherwise win; keep them as comments.
tmp_env=$(mktemp)
awk -v name="$NAME" -v stamp="$stamp" '
  /^SERVER_NAME=/ { if (!done) print "SERVER_NAME=" name; done = 1; next }
  /^(APP_BASE_URL|GOOGLE_REDIRECT_URI)=/ { print "# replaced by SERVER_NAME on " stamp ": " $0; next }
  { print }
  END { if (!done) print "SERVER_NAME=" name }
' "$ENV_FILE" > "$tmp_env"
cat "$tmp_env" > "$ENV_FILE"   # keeps the file's owner and mode
rm -f "$tmp_env"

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
    echo "SkillForge now answers at https://$NAME"
    echo "If Google sign-in is set up, add this redirect address to the Google client:"
    echo "  https://$NAME/api/v1/auth/google/callback"
    echo "Backups of the previous settings: $ENV_FILE.$stamp.bak and $NGINX_CONF.$stamp.bak"
    exit 0
  fi
  sleep 2
done
die "The API did not become healthy; check: journalctl -u skillforge-api -n 100"
