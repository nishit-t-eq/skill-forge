#!/usr/bin/env bash
# Builds a self-contained SkillForge release for a server without Docker.
# Run from the repository root on a build machine (Linux, Node 22, pnpm 10):
#   deploy/without-docker/build-release.sh
# Output: release/skillforge-<version>.tar.gz containing
#   api/   the API and worker with production dependencies and SQL migrations
#   web/   the built web app (static files served by nginx)
#   deploy/ the nginx template, systemd units, env example and scripts
# Build on the same CPU architecture and operating system family as the server.
set -euo pipefail
cd "$(dirname "$0")/../.."
version="${1:-$(git rev-parse --short HEAD 2>/dev/null || date -u +%Y%m%d%H%M%S)}"
out="release/skillforge-$version"
rm -rf "$out" && mkdir -p "$out"

pnpm install --frozen-lockfile
pnpm --filter @skillforge/shared build
pnpm --filter @skillforge/api build
pnpm --filter @skillforge/web build
pnpm --filter @skillforge/api deploy --prod --legacy "$out/api"
# pnpm leaves a link from the hoisted store back to the workspace package; it points outside the
# release and nothing needs it.
rm -f "$out/api/node_modules/.pnpm/node_modules/@skillforge/api"
# Every remaining link must stay inside the release, or extracting it on the server is unsafe.
outside=$(cd "$out" && find . -type l -exec sh -c 'case "$(readlink -f "$1")" in "$PWD"/*) ;; *) echo "$1";; esac' _ {} \;)
if [[ -n "$outside" ]]; then echo "links that leave the release:" >&2; echo "$outside" >&2; exit 1; fi
cp -R apps/web/dist "$out/web"
mkdir -p "$out/deploy"
cp deploy/nginx/default.conf.template "$out/deploy/nginx.conf.template"
cp deploy/without-docker/*.service deploy/without-docker/skillforge.env.example deploy/without-docker/activate-release.sh deploy/without-docker/set-server-name.sh deploy/without-docker/skillforge-setup.sh deploy/backup.sh deploy/offsite-copy.sh "$out/deploy/"
mkdir "$out/deploy/offsite"
cp deploy/offsite/offsite.conf.example deploy/offsite/*.service deploy/offsite/*.timer "$out/deploy/offsite/"
echo "$version" > "$out/VERSION"

tar -C release -czf "$out.tar.gz" "skillforge-$version"
# Written from inside release/ so the file names only the archive: 'sha256sum -c' works wherever both
# files are copied together.
(cd release && sha256sum "skillforge-$version.tar.gz" > "skillforge-$version.tar.gz.sha256")
echo "release written: $out.tar.gz"
