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
  DB_PATH="/app/data/app.db"
  case "${DATABASE_URL:-}" in
    file:*)
      DB_PATH="${DATABASE_URL#file:}"
      DB_PATH="${DB_PATH#//}"
      ;;
  esac
  DATA_DIR="$(dirname "$DB_PATH")"
  mkdir -p "$DATA_DIR"
  # The database directory itself and the SQLite files (db, -wal, -shm,
  # -journal) only. A custom DATABASE_URL such as file:/app/app.db must not
  # hand the whole application tree to bun.
  chown "$RUN_USER:$RUN_USER" "$DATA_DIR"
  for f in "$DB_PATH" "$DB_PATH"-*; do
    [ -e "$f" ] && chown "$RUN_USER:$RUN_USER" "$f"
  done
  # Attachment blobs: the configured directory, else attachments/ beside the DB.
  ATT_DIR="${ISSUE_ATTACHMENTS_DIR:-$DATA_DIR/attachments}"
  mkdir -p "$ATT_DIR"
  find "$ATT_DIR" ! -user "$RUN_USER" -exec chown "$RUN_USER:$RUN_USER" {} +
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
