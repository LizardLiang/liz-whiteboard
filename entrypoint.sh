#!/bin/sh
set -e

# The container starts as root only to repair ownership, then drops to the
# unprivileged "bun" user for everything else (the server, the seed script).
#
# Why: volumes created by earlier images are owned by root. A process running
# as "bun" could not open the SQLite file or write attachments in them, and the
# app would fail to boot after an upgrade. Handing the data directories to
# "bun" here makes an old volume work unchanged. Only entries that are not yet
# owned by bun are touched, so a restart costs one directory scan, not a
# recursive rewrite.
RUN_USER=bun

if [ "$(id -u)" = "0" ]; then
  DATA_DIR="/app/data"
  case "${DATABASE_URL:-}" in
    file:*)
      db_path="${DATABASE_URL#file:}"
      db_path="${db_path#//}"
      DATA_DIR="$(dirname "$db_path")"
      ;;
  esac
  for dir in "$DATA_DIR" "${ISSUE_ATTACHMENTS_DIR:-}"; do
    [ -n "$dir" ] || continue
    mkdir -p "$dir"
    find "$dir" ! -user "$RUN_USER" -exec chown "$RUN_USER:$RUN_USER" {} +
  done
  exec setpriv --reuid="$RUN_USER" --regid="$RUN_USER" --init-groups "$0" "$@"
fi

# The data layer creates the SQLite schema on first connection (src/db.ts runs
# the CREATE TABLE IF NOT EXISTS statements), so booting needs no separate
# "apply schema" step.
#
# Seeding is DESTRUCTIVE — seed.ts DELETEs all diagram data before inserting the
# demo project. It must therefore be opt-in so a production database (or a
# migrated one) is never wiped on container start. Enable with SEED_ON_START=true
# only for throwaway/dev databases.
if [ "${SEED_ON_START:-false}" = "true" ]; then
  echo "[entrypoint] SEED_ON_START=true → seeding database (destructive)..."
  bun seed.ts
fi

echo "[entrypoint] Starting production server on port ${PORT:-3000} as $(id -un)..."
exec bun server.prod.ts
