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
#
# The data directory is writable by "bun", so everything in it is attacker-
# controlled if the app is ever compromised. This script therefore never lets a
# path in there steer a root chown: symbolic links, hard-linked files and
# anything that is not a plain file or directory are skipped, and a data
# directory that would hand the application or the system to "bun" is refused.
RUN_USER=bun

die() {
  echo "[entrypoint] ERROR: $*" >&2
  exit 1
}

warn() {
  echo "[entrypoint] WARN: $*" >&2
}

# chown without following a link; a failure (NFS root squash, read-only mount)
# is reported and boot goes on, since the files may already be writable.
give_to_user() {
  chown -h "$RUN_USER:$RUN_USER" "$1" 2>/dev/null ||
    warn "could not change the owner of $1"
}

# True when the filesystem mount covering $1 carries the noexec flag, read from
# /proc/mounts (the longest mount point that is a prefix of the path wins).
mounted_noexec() {
  awk -v p="$1" '
    { m = $2; gsub(/\\040/, " ", m) }
    m == "/" || p == m || index(p, m "/") == 1 {
      if (length(m) >= best) { best = length(m); opts = $4 }
    }
    END {
      n = split(opts, a, ",")
      for (i = 1; i <= n; i++) if (a[i] == "noexec") exit 0
      exit 1
    }' /proc/mounts
}

if [ "$(id -u)" = "0" ]; then
  APP_DIR="$(cd "$(dirname "$0")" && pwd -P)"
  DB_PATH="/app/data/app.db"
  case "${DATABASE_URL:-}" in
    file:*)
      DB_PATH="${DATABASE_URL#file:}"
      DB_PATH="${DB_PATH#//}"
      ;;
  esac
  DATA_DIR="$(dirname "$DB_PATH")"
  mkdir -p "$DATA_DIR"
  DATA_REAL="$(cd "$DATA_DIR" && pwd -P)"

  # Never hand over a directory that holds the application, or a system path.
  # (DATABASE_URL=file:/app/app.db would otherwise give bun /app itself and
  # with it the right to rewrite this very script.)
  case "$DATA_REAL" in
    / | /app | /bin | /boot | /dev | /etc | /lib | /lib64 | /proc | /root | /run | /sbin | /sys | /usr | /var | "$APP_DIR")
      die "refusing to use $DATA_REAL as the data directory; point DATABASE_URL at a dedicated directory such as /app/data/app.db"
      ;;
  esac
  case "$APP_DIR/" in
    "$DATA_REAL"/*)
      die "refusing to use $DATA_REAL as the data directory: it contains the application at $APP_DIR"
      ;;
  esac

  # The database directory itself and the SQLite files (db, -wal, -shm,
  # -journal) only, and only plain files with a single link.
  if [ ! -L "$DATA_DIR" ] && [ -d "$DATA_DIR" ]; then
    give_to_user "$DATA_DIR"
  fi
  for f in "$DB_PATH" "$DB_PATH"-*; do
    [ -L "$f" ] && continue
    [ -f "$f" ] || continue
    [ "$(stat -c %h "$f")" = "1" ] || continue
    give_to_user "$f"
  done

  # Attachment blobs: the configured directory, else attachments/ beside the DB.
  ATT_DIR="${ISSUE_ATTACHMENTS_DIR:-$DATA_DIR/attachments}"
  mkdir -p "$ATT_DIR"
  ATT_REAL="$(cd "$ATT_DIR" && pwd -P)"
  case "$ATT_REAL" in
    / | /app | /bin | /boot | /dev | /etc | /lib | /lib64 | /proc | /root | /run | /sbin | /sys | /usr | /var | "$APP_DIR")
      die "refusing to use $ATT_REAL as the attachments directory"
      ;;
  esac
  case "$APP_DIR/" in
    "$ATT_REAL"/*)
      die "refusing to use $ATT_REAL as the attachments directory: it contains the application at $APP_DIR"
      ;;
  esac
  if [ -L "$ATT_DIR" ]; then
    warn "$ATT_DIR is a symbolic link; leaving its ownership alone"
  else
    # -P: never follow a link; -xdev: stay on this filesystem; the type tests
    # keep links, devices and sockets out; -links 1 keeps hard links to files
    # elsewhere (the application's, say) out.
    find -P "$ATT_DIR" -xdev ! -user "$RUN_USER" \
      \( -type d -o \( -type f -links 1 \) \) \
      -exec chown -h "$RUN_USER:$RUN_USER" {} + ||
      warn "could not change the owner of some files under $ATT_DIR"
  fi

  # An uploaded file must never run. The deployment mounts the attachments on a
  # noexec filesystem and sets REQUIRE_NOEXEC_ATTACHMENTS=1; a mount that does
  # not carry the flag (a bind mount only inherits it from a source that was
  # mounted noexec on the host) stops the boot here instead of running without
  # the protection. Set it to 0 only for a throwaway development stack.
  if [ "${REQUIRE_NOEXEC_ATTACHMENTS:-0}" = "1" ] && ! mounted_noexec "$ATT_REAL"; then
    die "$ATT_REAL is not on a noexec mount, but REQUIRE_NOEXEC_ATTACHMENTS=1. Mount the host directory behind it noexec (see the liz-whiteboard-mcp README, "Attachments volume"), or set REQUIRE_NOEXEC_ATTACHMENTS=0 for a development stack."
  fi

  exec setpriv --reuid="$RUN_USER" --regid="$RUN_USER" --init-groups --no-new-privs "$0" "$@"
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
