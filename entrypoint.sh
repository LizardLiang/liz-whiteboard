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
# anything that is not a plain file or directory are skipped. Root hands a
# directory to "bun" only when it created it just now, when it is a mount point
# other than "/", or when it is the attachments directory directly inside a data
# volume. An existing directory that is not one of these is refused (or, when
# "bun" already owns it, left alone), so /opt, /srv or the application are never
# handed over.
RUN_USER=bun

# Root runs findmnt, setpriv, stat, awk and find below. The data directories
# belong to "bun", and a PATH that lists one of them (or any directory bun can
# write to) would let a compromised app plant a binary that root then runs. So
# the root phase uses a fixed PATH; the caller's PATH comes back only for the
# unprivileged server, which has no more rights than bun itself.
ORIG_PATH="$PATH"
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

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

# The absolute form of a path, with repeated slashes, "." segments and a
# trailing slash removed. The link checks below compare against this lexical form.
normalize_path() {
  case "$1" in
    /*) _p="$1" ;;
    *) _p="$PWD/$1" ;;
  esac
  case "$_p" in
    *"
"*) die "a path contains a newline: $1" ;;
  esac
  printf '%s\n' "$_p" |
    sed -e 's://*:/:g' -e ':a' -e 's:/\./:/:' -e 'ta' -e 's:/\.$:/:' -e 's:\(.\)/$:\1:'
}

# The longest leading part of a path that exists (the mount a directory that is
# not created yet will live on).
nearest_existing() {
  _d="$1"
  while [ ! -e "$_d" ] && [ "$_d" != "/" ]; do
    _d="$(dirname "$_d")"
  done
  printf '%s\n' "$_d"
}

# Stop unless every existing part of the directory path $1 is a real directory.
# mkdir -p, find and chown all resolve links in the middle of a path, so a link
# there (planted by a compromised application) would hand root's work to
# whatever it points at. $2 names the directory in the message.
require_plain_path() {
  _anc="$(nearest_existing "$1")"
  _real="$(cd "$_anc" 2>/dev/null && pwd -P)" ||
    die "$2 $1 goes through $_anc, which is not a directory"
  [ "$_real" = "$_anc" ] ||
    die "$2 $1 goes through a symbolic link ($_anc is really $_real); point it at the real path"
}

# True when $1 is a mount point: findmnt knows it, or it sits on another
# device than its parent directory.
is_mountpoint() {
  if command -v findmnt >/dev/null 2>&1 && findmnt -n --mountpoint "$1" >/dev/null 2>&1; then
    return 0
  fi
  [ "$(stat -c %d "$1" 2>/dev/null)" != "$(stat -c %d "$1/.." 2>/dev/null)" ]
}

# Decide what root may do with the directory $1, and leave the answer in
# DIR_MODE. $2 is what the directory is for, $3 how to fix a refusal, $4 is
# "yes" when the parent of $1 is the data volume's mount point.
# Root hands a directory to bun only when:
#   new     it does not exist yet, so root creates it;
#   mount   it is itself a mount point other than "/" (a volume the operator
#           attached);
#   mount   it is inside the data volume ($4 is "yes");
# a directory already owned by bun is "owned" and left alone. Anything else (an
# existing directory the operator did not set up for the app) is refused, and
# so is a system path or the application. "Inside a mount point" is not enough:
# "/" is one, so /opt, /srv and /mnt would pass. (DATABASE_URL=file:/app/app.db
# would otherwise give bun /app itself and with it the right to rewrite this
# very script; ISSUE_ATTACHMENTS_DIR=/usr/local/bin would give bun a directory
# on root's PATH.)
classify_dir() {
  case "$1" in
    / | /usr | /usr/* | /bin | /bin/* | /sbin | /sbin/* | /lib | /lib/* | \
      /lib32 | /lib32/* | /lib64 | /lib64/* | /libx32 | /libx32/* | \
      /etc | /etc/* | /boot | /boot/* | /dev | /dev/* | /proc | /proc/* | \
      /sys | /sys/* | /root | /root/* | /run | /run/* | /var | /var/tmp | \
      /home | /tmp | "$APP_DIR")
      die "refusing to use $1 as the $2 (a system path); $3"
      ;;
  esac
  case "$APP_DIR/" in
    "$1"/*)
      die "refusing to use $1 as the $2: it contains the application at $APP_DIR"
      ;;
  esac
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    DIR_MODE=new
    return 0
  fi
  [ -d "$1" ] || die "refusing to use $1 as the $2: it is not a directory"
  if is_mountpoint "$1" || [ "$4" = "yes" ]; then
    DIR_MODE=mount
    return 0
  fi
  if [ "$(stat -c %U "$1")" = "$RUN_USER" ]; then
    DIR_MODE=owned
    return 0
  fi
  die "refusing to use $1 as the $2: it already exists, is not owned by $RUN_USER and is not a mount point, so handing it to $RUN_USER would change a directory the operator did not set up for the app; $3"
}

# True when the filesystem mount covering $1 carries the noexec flag. findmnt
# (util-linux) reads the mount table with its escapes decoded; without it
# /proc/mounts is parsed here (the longest mount point that is a prefix of the
# path wins). A mount that cannot be found counts as not noexec.
mounted_noexec() {
  if command -v findmnt >/dev/null 2>&1; then
    if _opts="$(findmnt -n -o OPTIONS -T "$1" 2>/dev/null)" && [ -n "$_opts" ]; then
      case ",$_opts," in
        *,noexec,*) return 0 ;;
        *) return 1 ;;
      esac
    fi
  fi
  # The path goes in through the environment: awk -v would turn a backslash
  # in it into an escape sequence.
  MOUNT_PATH="$1" awk '
    # /proc/mounts writes a space, tab, newline and backslash as \ooo (octal).
    function decode(s,   out, d) {
      out = ""
      while (match(s, /\\[0-7][0-7][0-7]/)) {
        d = substr(s, RSTART + 1, 3)
        out = out substr(s, 1, RSTART - 1) \
          sprintf("%c", substr(d, 1, 1) * 64 + substr(d, 2, 1) * 8 + substr(d, 3, 1))
        s = substr(s, RSTART + RLENGTH)
      }
      return out s
    }
    BEGIN { p = ENVIRON["MOUNT_PATH"] }
    { m = decode($2) }
    m == "/" || p == m || index(p, m "/") == 1 {
      if (length(m) >= best) { best = length(m); opts = $4 }
    }
    END {
      n = split(opts, a, ",")
      for (i = 1; i <= n; i++) if (a[i] == "noexec") exit 0
      exit 1
    }' /proc/mounts 2>/dev/null
}

# Where the root phase puts its copies of the key files: a directory root owns
# (created if missing; compose mounts a tmpfs there), which "bun" can enter but not
# write to. Each copy is removed and rewritten on every start.
KEY_DIR=/run/liz-keys

# 0 when KEY_DIR is a tmpfs mount, so the copies stay in memory: they would
# otherwise sit on the container's disk, in a docker export or commit.
key_dir_is_tmpfs() {
  awk -v d="$KEY_DIR" '$2 == d && $3 == "tmpfs" { found = 1 } END { exit !found }' /proc/mounts 2>/dev/null
}

# stage_key_file VAR NAME: when the variable VAR names a key file, copy it as NAME
# into KEY_DIR (mode 0400, owned by "bun", made under umask 077 so it is never
# readable by anyone else, even for a moment) and point VAR at the copy. The host
# file keeps its owner and mode. A path that is not a regular file, or that root
# cannot read, stops the boot with its name instead of failing at the first
# /token request.
stage_key_file() {
  eval "_src=\${$1:-}"
  [ -n "$_src" ] || return 0
  [ -f "$_src" ] ||
    die "$1=$_src is not a regular file (a missing key file mounted into a container becomes a directory; create the key file on the host first)"
  if [ ! -d "$KEY_DIR" ]; then
    # Anything left at the path, a link included, is removed before the directory
    # is made: /run belongs to root, so nothing "bun" controls can be there.
    rm -rf "$KEY_DIR"
    (umask 022 && mkdir "$KEY_DIR") || die "cannot create $KEY_DIR for the key files"
  fi
  if [ -z "${_KEY_DIR_CHECKED:-}" ]; then
    _KEY_DIR_CHECKED=1
    key_dir_is_tmpfs ||
      warn "$KEY_DIR is not a tmpfs: the key copies are written to the container's disk and travel with docker export and docker commit. Start the container with --tmpfs $KEY_DIR:mode=0755,uid=0,gid=0,size=64k (the compose file of liz-whiteboard-mcp does)."
  fi
  _dst="$KEY_DIR/$2"
  rm -f "$_dst"
  (umask 077 && cat "$_src" >"$_dst") ||
    die "$1=$_src cannot be read by root, so the app could not read it either"
  chown "$RUN_USER:$RUN_USER" "$_dst" || die "cannot hand $_dst to $RUN_USER"
  chmod 0400 "$_dst"
  eval "$1=\$_dst"
  export "$1"
}

APP_DIR="$(cd "$(dirname "$0")" && pwd -P)"
# Resolve the directories exactly as the app does (src/db.ts resolveDbPath and
# src/lib/issue-attachments/storage.ts attachmentsDir): DATABASE_URL defaults to
# file:./data/app.db; a value starting with "file:" loses that prefix and any
# other value is the path itself; ":memory:" has no data directory;
# ISSUE_ATTACHMENTS_DIR wins, otherwise "attachments" beside the database file.
# Relative paths are relative to the working directory, as for the app.
DB_URL="${DATABASE_URL-file:./data/app.db}"
case "$DB_URL" in
  file:*) DB_PATH="${DB_URL#file:}" ;;
  *) DB_PATH="$DB_URL" ;;
esac
DATA_DIR=""
ATT_DIR=""
ATT_DIR_RAW="${ISSUE_ATTACHMENTS_DIR:-}"
DB_FILE=""
if [ "$DB_PATH" != ":memory:" ]; then
  DB_FILE="$(normalize_path "$DB_PATH")"
  DATA_DIR="$(dirname "$DB_FILE")"
  ATT_DIR="$DATA_DIR/attachments"
fi
if [ -n "$ATT_DIR_RAW" ]; then
  ATT_DIR="$(normalize_path "$ATT_DIR_RAW")"
fi

DATA_MODE=""
ATT_MODE=""
if [ "$(id -u)" = "0" ]; then
  # A ".." segment can step through a link, which the link checks cannot see.
  case "/$DB_PATH/$ATT_DIR_RAW/" in
    */../*) die "refusing a path with a '..' segment: $DB_PATH, $ATT_DIR_RAW" ;;
  esac
  # Both directories are checked before either is created, so nothing is made
  # or changed through a link, and before anything is chowned.
  DATA_IS_VOLUME=no
  if [ -n "$DATA_DIR" ]; then
    require_plain_path "$DATA_DIR" "the data directory"
    classify_dir "$DATA_DIR" "data directory" "point DATABASE_URL at a dedicated directory such as /app/data/app.db" no
    DATA_MODE="$DIR_MODE"
    [ "$DATA_MODE" = "mount" ] && DATA_IS_VOLUME=yes
  fi
  if [ -n "$ATT_DIR" ]; then
    require_plain_path "$ATT_DIR" "the attachments directory"
    # An old volume holds a root-owned attachments directory directly inside the
    # data volume; that one is repaired too.
    ATT_IN_VOLUME=no
    [ "$DATA_IS_VOLUME" = "yes" ] && [ "$(dirname "$ATT_DIR")" = "$DATA_DIR" ] && ATT_IN_VOLUME=yes
    classify_dir "$ATT_DIR" "attachments directory" "point ISSUE_ATTACHMENTS_DIR at a dedicated directory" "$ATT_IN_VOLUME"
    ATT_MODE="$DIR_MODE"
  fi
fi

# An uploaded file must never run. The deployment mounts the attachments on a
# noexec filesystem and sets REQUIRE_NOEXEC_ATTACHMENTS=1; a mount that does
# not carry the flag (a bind mount only inherits it from a source that was
# mounted noexec on the host) stops the boot here instead of running without
# the protection. This runs for every user: a container started with --user, or
# under Kubernetes runAsUser, skips the root block above but not this check.
# Set it to 0 only for a throwaway development stack.
if [ "${REQUIRE_NOEXEC_ATTACHMENTS:-0}" = "1" ]; then
  [ -n "$ATT_DIR" ] ||
    die "DATABASE_URL is :memory: and ISSUE_ATTACHMENTS_DIR is not set, so the app writes attachments to a temporary directory this check cannot see; set ISSUE_ATTACHMENTS_DIR to a noexec mount"
  ATT_PROBE="$(nearest_existing "$ATT_DIR")"
  ATT_REAL="$(cd "$ATT_PROBE" 2>/dev/null && pwd -P)" ||
    die "cannot resolve the attachments directory $ATT_DIR"
  mounted_noexec "$ATT_REAL" ||
    die "$ATT_REAL is not on a noexec mount (or the mount table could not be read), but REQUIRE_NOEXEC_ATTACHMENTS=1. Mount the host directory behind it noexec (see the liz-whiteboard-mcp README, 'Attachments volume'), or set REQUIRE_NOEXEC_ATTACHMENTS=0 for a development stack."
fi

if [ "$(id -u)" = "0" ]; then
  # Ownership is repaired only after every refusal above, and only for a
  # directory classified as new (just created) or mount (a volume).
  if [ -n "$DATA_DIR" ]; then
    mkdir -p "$DATA_DIR"
    if [ "$DATA_MODE" != "owned" ]; then
      give_to_user "$DATA_DIR"
    fi
    if [ "$DATA_MODE" = "mount" ]; then
      # The SQLite files (db, -wal, -shm, -journal) only, and only plain files
      # with a single link.
      for f in "$DB_FILE" "$DB_FILE"-*; do
        [ -L "$f" ] && continue
        [ -f "$f" ] || continue
        [ "$(stat -c %h "$f")" = "1" ] || continue
        give_to_user "$f"
      done
    fi
  fi
  if [ -n "$ATT_DIR" ]; then
    mkdir -p "$ATT_DIR"
    if [ "$ATT_MODE" = "new" ]; then
      give_to_user "$ATT_DIR"
    elif [ "$ATT_MODE" = "mount" ]; then
      # Attachment blobs. -P: never follow a link; -xdev: stay on this
      # filesystem; the type tests keep links, devices and sockets out; -links 1
      # keeps hard links to files elsewhere (the application's, say) out.
      find -P "$ATT_DIR" -xdev ! -user "$RUN_USER" \
        \( -type d -o \( -type f -links 1 \) \) \
        -exec chown -h "$RUN_USER:$RUN_USER" {} + ||
        warn "could not change the owner of some files under $ATT_DIR"
    fi
  fi
  # The OAuth key files are copied while still root, so a key that only root (or
  # the operator) can read, whatever its owner on the host, is readable by "bun"
  # without the host file being handed to any uid.
  stage_key_file OAUTH_SIGNING_KEY_FILE oauth-signing.pem
  stage_key_file OAUTH_REFRESH_KEY_FILE oauth-refresh.key
  SETPRIV="$(command -v setpriv)" || die "setpriv is not installed"
  PATH="$ORIG_PATH"
  export PATH
  exec "$SETPRIV" --reuid="$RUN_USER" --regid="$RUN_USER" --init-groups --no-new-privs "$0" "$@"
fi
PATH="$ORIG_PATH"
export PATH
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
