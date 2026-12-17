#!/usr/bin/env bash
# Builds the SkillForge Docker images without a registry (ADR-016).
#
# Run from a copy of the source code (a git checkout or an extracted source archive):
#   deploy/docker/build-images.sh                 # builds skillforge-api:<version> and skillforge-web:<version>
#   deploy/docker/build-images.sh 2027.01.1       # choose the version name yourself
#   deploy/docker/build-images.sh --save          # also writes release/skillforge-images-<version>.tar.gz
#
# Two ways to use it:
#   On the server itself (it needs internet access to download the base images and packages):
#     build, then set IMAGE_TAG=<version> in deploy/.env.prod.
#   On another Linux machine (same CPU type as the server), when the server has no internet access:
#     build with --save, copy the .tar.gz and its .sha256 file to the server, then on the server:
#       sha256sum -c skillforge-images-<version>.tar.gz.sha256
#       gunzip -c skillforge-images-<version>.tar.gz | docker load
#
# Older versions stay on the server, so a rollback is only a change of IMAGE_TAG.
set -euo pipefail

cd "$(dirname "$0")/../.."
[[ -f apps/api/Dockerfile && -f apps/web/Dockerfile ]] || { echo "Run this from the SkillForge source code." >&2; exit 1; }

save=false
version=""
for arg in "$@"; do
  case "$arg" in
    --save) save=true ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    -*) echo "Unknown option: $arg" >&2; exit 1 ;;
    *) version="$arg" ;;
  esac
done
if [[ -z "$version" ]]; then
  version=$(git rev-parse --short HEAD 2>/dev/null || date -u +%Y%m%d-%H%M)
fi
[[ "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || { echo "\"$version\" cannot be used as a version (letters, digits, dot, dash, underscore)." >&2; exit 1; }

echo "Building SkillForge $version"
docker build -f apps/api/Dockerfile -t "skillforge-api:$version" .
docker build -f apps/web/Dockerfile -t "skillforge-web:$version" .

if $save; then
  mkdir -p release
  file="release/skillforge-images-$version.tar.gz"
  docker save "skillforge-api:$version" "skillforge-web:$version" | gzip > "$file"
  (cd release && sha256sum "$(basename "$file")" > "$(basename "$file").sha256")
  echo "Saved $file and $file.sha256"
fi

echo
echo "Done. On the server, set IMAGE_TAG=$version in deploy/.env.prod, then run the migrations and start:"
echo "  docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate"
echo "  docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d"
