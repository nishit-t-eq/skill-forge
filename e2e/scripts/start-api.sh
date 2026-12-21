#!/usr/bin/env bash
# Started by Playwright (playwright.config.ts) with the test settings in the environment:
# a fresh, migrated and demo-seeded database, then the built API.
set -euo pipefail
api="$(cd "$(dirname "$0")/../../apps/api" && pwd)"
if [ ! -f "$api/dist/main.js" ]; then
  echo "The API is not built. Run pnpm build (pnpm e2e does it for you)." >&2
  exit 1
fi
rm -rf "$FILE_STORAGE_DIR"
mkdir -p "$FILE_STORAGE_DIR"
node "$api/dist/db/migrate-cli.js"
node "$api/dist/seed/seed-cli.js" --reset
exec node "$api/dist/main.js"
