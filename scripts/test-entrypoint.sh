#!/bin/sh
# Docker proof for entrypoint.sh. Runs the real script, with a stub `bun`, inside
# one privileged oven/bun container (it mounts tmpfs and plants links itself):
#
#   docker run --rm --privileged -v "$PWD:/src:ro" oven/bun:1 sh /src/scripts/test-entrypoint.sh
#
# ENTRYPOINT=/path/to/other/entrypoint.sh checks a different copy of the script
# (the proof that a test fails against the old one).
set -u

# The script deletes /app, /mnt/*, /srv/real and renames findmnt, and mounts
# tmpfs: on a developer machine that is damage. Run it only in a throwaway
# container (Docker creates /.dockerenv; IN_TEST_CONTAINER=1 is the override for
# other runtimes).
if [ ! -f /.dockerenv ] && [ "${IN_TEST_CONTAINER:-}" != "1" ]; then
  echo "refusing to run outside a container (no /.dockerenv); see the docker run line above" >&2
  exit 2
fi

EP="${ENTRYPOINT:-/src/entrypoint.sh}"
FAILS=0

pass() { echo "PASS  $1"; }
fail() {
  echo "FAIL  $1"
  FAILS=$((FAILS + 1))
}

# check <name> <expected: boot|refuse> <rc> <output>
verdict() {
  case "$2:$3" in
    boot:0) pass "$1" ;;
    refuse:0) fail "$1 (server booted, expected a refusal) :: $4" ;;
    boot:*) fail "$1 (refused, expected a boot) :: $4" ;;
    refuse:*) pass "$1" ;;
  esac
}

# findmnt is renamed for the awk-fallback cases; put it back however the script ends.
restore_findmnt() {
  if [ -e /usr/bin/findmnt.off ]; then mv /usr/bin/findmnt.off /usr/bin/findmnt; fi
}
trap restore_findmnt EXIT

reset() {
  umount -R /mnt/p 2>/dev/null
  umount /mnt/att 2>/dev/null
  rm -rf /app /mnt/* /srv/real /usr/local/share/att /usr/local/share/attachments
  mkdir -p /app /stub /mnt /srv/real
  cp "$EP" /app/entrypoint.sh
  chmod +x /app/entrypoint.sh
  printf '#!/bin/sh\necho "SERVER STARTED uid=$(id -u)"\n' >/stub/bun
  chmod +x /stub/bun
  [ -e /usr/bin/findmnt.off ] && mv /usr/bin/findmnt.off /usr/bin/findmnt
  return 0
}

# run_ep <user: root|bun> VAR=value ...
run_ep() {
  who="$1"
  shift
  if [ "$who" = "bun" ]; then
    OUT="$(setpriv --reuid=1000 --regid=1000 --clear-groups env PATH="/stub:$PATH" "$@" /app/entrypoint.sh 2>&1)"
  else
    OUT="$(env PATH="/stub:$PATH" "$@" /app/entrypoint.sh 2>&1)"
  fi
  RC=$?
}

owner() { stat -c %U "$1"; }

echo "== entrypoint under test: $EP"

# --- baseline -----------------------------------------------------------------
reset
run_ep root DATABASE_URL=file:/app/data/app.db
verdict "baseline: root boots on the default layout" boot "$RC" "$OUT"
[ "$(owner /app/data)" = "bun" ] && pass "baseline: /app/data handed to bun" || fail "baseline: /app/data owner"
case "$OUT" in *"uid=1000"*) pass "baseline: server runs as uid 1000" ;; *) fail "baseline: server uid :: $OUT" ;; esac

# --- R3-2: the noexec gate runs for every uid ---------------------------------
reset
mkdir -p /mnt/att
mount -t tmpfs -o exec,uid=1000 tmpfs /mnt/att
run_ep bun REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/mnt/db/app.db
verdict "R3-2: --user 1000, exec mount, REQUIRE_NOEXEC=1 refuses" refuse "$RC" "$OUT"
run_ep bun REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att/not-yet DATABASE_URL=file:/mnt/db/app.db
verdict "R3-2: --user 1000, directory not created yet, exec mount refuses" refuse "$RC" "$OUT"
mount -o remount,noexec /mnt/att
run_ep bun REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/mnt/db/app.db
verdict "R3-2: --user 1000, noexec mount boots" boot "$RC" "$OUT"
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/app/data/app.db
verdict "R3-2: root, noexec mount boots" boot "$RC" "$OUT"
mount -o remount,exec /mnt/att
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/app/data/app.db
verdict "R3-2: root, exec mount refuses" refuse "$RC" "$OUT"
run_ep bun REQUIRE_NOEXEC_ATTACHMENTS=0 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/mnt/db/app.db
verdict "R3-2: --user 1000, REQUIRE_NOEXEC=0 still boots on an exec mount" boot "$RC" "$OUT"

# --- R3-3: a link in the middle of the path is refused ------------------------
reset
mkdir -p /app/data
ln -s /usr/local/share /app/data/files
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/app/data/files/att
verdict "R3-3: attachments dir through a link in the middle refuses" refuse "$RC" "$OUT"
[ ! -e /usr/local/share/att ] && pass "R3-3: nothing was created behind the link" || fail "R3-3: /usr/local/share/att was created"
[ "$(owner /usr/local/share)" = "root" ] && pass "R3-3: link target still root-owned" || fail "R3-3: link target chowned"

reset
mkdir -p /app/data
ln -s /usr/local/share /app/data/db
run_ep root DATABASE_URL=file:/app/data/db/sub/app.db
verdict "R3-3: database dir through a link in the middle refuses" refuse "$RC" "$OUT"
[ ! -e /usr/local/share/sub ] && [ ! -e /usr/local/share/attachments ] && pass "R3-3: no attachments dir created behind the link" || fail "R3-3: something was created behind the link"

reset
mkdir -p /app/data
ln -s /srv/real /app/data/att
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/app/data/att
verdict "R3-3: attachments dir that is itself a link refuses" refuse "$RC" "$OUT"
[ "$(owner /srv/real)" = "root" ] && pass "R3-3: link target still root-owned" || fail "R3-3: leaf link target chowned"

reset
run_ep root DATABASE_URL=file:/app/data/db/app.db ISSUE_ATTACHMENTS_DIR=/app/data/files/att
verdict "R3-3: the same nested layout with real directories boots" boot "$RC" "$OUT"
[ "$(owner /app/data/files/att)" = "bun" ] && pass "R3-3: nested attachments dir handed to bun" || fail "R3-3: nested dir owner"

reset
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/app/data/x/../../etc/att
verdict "R3-3: a .. segment refuses" refuse "$RC" "$OUT"

# a .. segment only matters to root (it can step through a link); other users are not refused
reset
run_ep bun DATABASE_URL=file:/app/data/x/../app.db
verdict "non-root: a .. segment is not refused" boot "$RC" "$OUT"
reset
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/.
verdict "root: ISSUE_ATTACHMENTS_DIR=/. is refused as /" refuse "$RC" "$OUT"

# --- R3-T1: mount paths with escapes in /proc/mounts --------------------------
TAB="$(printf '\t')"
BS='\'
mount_case() { # <label> <dir>
  label="$1"
  dir="$2"
  for mode in findmnt awk; do
    reset
    if [ "$mode" = "awk" ]; then mv "$(command -v findmnt)" /usr/bin/findmnt.off; fi
    mkdir -p /mnt/p
    mount -t tmpfs -o noexec tmpfs /mnt/p
    mkdir -p "$dir"
    mount -t tmpfs -o exec tmpfs "$dir"
    run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR="$dir" DATABASE_URL=file:/app/data/app.db
    verdict "R3-T1 [$mode]: exec mount at a $label path under a noexec parent refuses" refuse "$RC" "$OUT"
    mount -o remount,noexec "$dir"
    run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR="$dir" DATABASE_URL=file:/app/data/app.db
    verdict "R3-T1 [$mode]: noexec mount at a $label path boots" boot "$RC" "$OUT"
    umount "$dir"
    umount /mnt/p
  done
}
mount_case tab "/mnt/p/a${TAB}b"
mount_case backslash "/mnt/p/a${BS}b"
mount_case space "/mnt/p/a b"
mount_case "octal-looking" "/mnt/p/a${BS}040b"

# --- P-3: the entrypoint resolves the directories exactly as the app does -----
# attachmentsDir() in src/lib/issue-attachments/storage.ts: bare path or file:
# URL, ":memory:", relative to the working directory, ISSUE_ATTACHMENTS_DIR wins.
p3_gate() { # <label> <DATABASE_URL> <dir that must be checked>
  reset
  mkdir -p /srv/db /app/data
  mount -t tmpfs -o noexec,uid=1000 tmpfs /app/data
  mount -t tmpfs -o exec,uid=1000 tmpfs /srv/db
  run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL="$2"
  verdict "P-3: $1, exec mount at $3 refuses (noexec /app/data is not the one the app uses)" refuse "$RC" "$OUT"
  mount -o remount,noexec /srv/db
  run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL="$2"
  verdict "P-3: $1, noexec mount at $3 boots" boot "$RC" "$OUT"
  [ -d /srv/db/attachments ] && [ "$(owner /srv/db/attachments)" = "bun" ] && pass "P-3: $1, /srv/db/attachments made and handed to bun" || fail "P-3: $1, attachments dir"
  umount /srv/db
  umount /app/data
}
p3_gate "bare path" /srv/db/app.db /srv/db
p3_gate "file:// with a host-looking path" file://srv/db/app.db /srv/db
p3_gate "file: absolute" file:/srv/db/app.db /srv/db

reset
mkdir -p /srv/db
mount -t tmpfs -o noexec,uid=1000 tmpfs /srv/db
(cd /srv && run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=db/app.db)
verdict "P-3: bare relative path resolves against the working directory" boot "$RC" "$OUT"
[ -d /srv/db/attachments ] && pass "P-3: relative path used /srv/db/attachments" || fail "P-3: relative path attachments dir"
[ ! -e /srv/attachments ] && [ ! -e /app/data ] && pass "P-3: nothing made at the wrong place" || fail "P-3: made /srv/attachments or /app/data"
umount /srv/db

reset
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=:memory:
verdict "P-3: :memory: with the gate on and no ISSUE_ATTACHMENTS_DIR refuses" refuse "$RC" "$OUT"
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=file::memory:
verdict "P-3: file::memory: with the gate on and no ISSUE_ATTACHMENTS_DIR refuses" refuse "$RC" "$OUT"
run_ep root DATABASE_URL=:memory:
verdict "P-3: :memory: without the gate boots" boot "$RC" "$OUT"
[ "$(owner /app)" = "root" ] && [ ! -e /app/data ] && pass "P-3: :memory: handed nothing to bun" || fail "P-3: :memory: touched /app"
mkdir -p /mnt/att
mount -t tmpfs -o noexec,uid=1000 tmpfs /mnt/att
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=:memory: ISSUE_ATTACHMENTS_DIR=/mnt/att
verdict "P-3: :memory: with ISSUE_ATTACHMENTS_DIR on a noexec mount boots" boot "$RC" "$OUT"
umount /mnt/att

# the override wins over the database location, relative to the working directory
reset
mkdir -p /srv/db
mount -t tmpfs -o noexec,uid=1000 tmpfs /srv/db
(cd /srv && run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=db/att)
verdict "P-3: a relative ISSUE_ATTACHMENTS_DIR is checked where the app will write" boot "$RC" "$OUT"
[ -d /srv/db/att ] && pass "P-3: override created /srv/db/att" || fail "P-3: override dir"
umount /srv/db

# the default when DATABASE_URL is unset is file:./data/app.db
reset
(cd /app && run_ep root)
verdict "P-3: no DATABASE_URL uses ./data/app.db" boot "$RC" "$OUT"
[ "$(owner /app/data)" = "bun" ] && pass "P-3: default data dir /app/data handed to bun" || fail "P-3: default data dir"

# --- P-4: root only prepares a new, bun-owned or mounted directory ------------
reset
BUN_BIN="$(command -v bun)"
BIN_OWNER_BEFORE="$(owner "$(dirname "$BUN_BIN")")"
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/usr/local/bin
verdict "P-4: ISSUE_ATTACHMENTS_DIR=/usr/local/bin refuses" refuse "$RC" "$OUT"
[ "$(owner /usr/local/bin)" = "$BIN_OWNER_BEFORE" ] && pass "P-4: /usr/local/bin keeps its owner" || fail "P-4: /usr/local/bin was chowned"
run_ep root DATABASE_URL=file:/usr/local/sbin/app.db
verdict "P-4: DATABASE_URL under /usr/local/sbin refuses" refuse "$RC" "$OUT"
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/usr/local/bin/att
verdict "P-4: a new directory under /usr refuses" refuse "$RC" "$OUT"
[ ! -e /usr/local/bin/att ] && pass "P-4: nothing created under /usr/local/bin" || fail "P-4: created /usr/local/bin/att"
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/home
verdict "P-4: ISSUE_ATTACHMENTS_DIR=/home refuses" refuse "$RC" "$OUT"
[ "$(owner /home)" = "root" ] && pass "P-4: /home stays root-owned" || fail "P-4: /home chowned"
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/tmp
verdict "P-4: ISSUE_ATTACHMENTS_DIR=/tmp refuses" refuse "$RC" "$OUT"
run_ep root DATABASE_URL=file:/tmp/app.db
verdict "P-4: DATABASE_URL=file:/tmp/app.db refuses" refuse "$RC" "$OUT"

# an existing root-owned directory that is not a mount point is not handed over
reset
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/real
verdict "P-4: existing root-owned directory that is not a mount refuses" refuse "$RC" "$OUT"
[ "$(owner /srv/real)" = "root" ] && pass "P-4: /srv/real stays root-owned" || fail "P-4: /srv/real chowned"
chown bun:bun /srv/real 2>/dev/null || chown 1000:1000 /srv/real
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/real
verdict "P-4: the same directory owned by bun boots" boot "$RC" "$OUT"
rm -rf /srv/real
mkdir -p /srv/real
mount -t tmpfs tmpfs /srv/real
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/real
verdict "P-4: a root-owned mount point boots (an attached volume)" boot "$RC" "$OUT"
[ "$(owner /srv/real)" = "bun" ] && pass "P-4: the mounted volume is handed to bun" || fail "P-4: mounted volume owner"
umount /srv/real
reset
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/opt/new-att
verdict "P-4: a new directory boots" boot "$RC" "$OUT"
rm -rf /opt/new-att

# the default attachments directory, root-owned, inside a data volume from an older image
reset
mkdir -p /srv/vol
mount -t tmpfs -o mode=755 tmpfs /srv/vol
mkdir -p /srv/vol/attachments
echo blob >/srv/vol/attachments/a
run_ep root DATABASE_URL=file:/srv/vol/app.db
verdict "P-4: a root-owned attachments dir inside a mounted data volume boots" boot "$RC" "$OUT"
[ "$(owner /srv/vol/attachments)" = "bun" ] && pass "P-4: that attachments dir and its files are handed to bun" || fail "P-4: old attachments dir owner"
umount /srv/vol
reset
mkdir -p /srv/real/att
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/real/att
verdict "P-4: a root-owned directory under a root-owned plain directory still refuses" refuse "$RC" "$OUT"
rm -rf /srv/real

# --- R5-1: a top-level directory is not a mount point, and "/" is not a volume --
# Top-level directories sit directly under "/" (itself a mount point in a
# container) and must never be handed to bun, nor anything inside them.
for top in /opt /srv /mnt /media; do
  reset
  mkdir -p "$top/vendor/bin"
  echo tool >"$top/vendor/bin/tool"
  run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR="$top"
  verdict "R5-1: ISSUE_ATTACHMENTS_DIR=$top refuses" refuse "$RC" "$OUT"
  [ "$(owner "$top")" = "root" ] && [ "$(owner "$top/vendor/bin/tool")" = "root" ] && pass "R5-1: nothing under $top was chowned" || fail "R5-1: $top or its content was chowned"
  run_ep root DATABASE_URL="file:$top/app.db"
  verdict "R5-1: DATABASE_URL=file:$top/app.db refuses" refuse "$RC" "$OUT"
  [ "$(owner "$top")" = "root" ] && [ "$(owner "$top/vendor/bin/tool")" = "root" ] && pass "R5-1: nothing under $top was chowned (database)" || fail "R5-1: $top chowned through DATABASE_URL"
  rm -rf "$top/vendor"
done
reset
mkdir -p /opt/vendor/bin
echo tool >/opt/vendor/bin/tool
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=file:/opt/app.db
verdict "R5-1: gate on, DATABASE_URL=file:/opt/app.db refuses" refuse "$RC" "$OUT"
[ "$(owner /opt/vendor/bin/tool)" = "root" ] && [ "$(owner /opt)" = "root" ] && pass "R5-1: gate on, /opt untouched" || fail "R5-1: gate on, /opt chowned"
rm -rf /opt/vendor
# the noexec gate runs before any chown: an exec volume that the gate refuses stays root-owned
reset
mkdir -p /mnt/att
mount -t tmpfs -o exec tmpfs /mnt/att
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/app/data/app.db
verdict "R5-1: an exec volume under the gate refuses" refuse "$RC" "$OUT"
[ "$(owner /mnt/att)" = "root" ] && [ ! -e /app/data ] && pass "R5-1: the gate refused before any chown or mkdir" || fail "R5-1: chown or mkdir ran before the gate"
umount /mnt/att
# an existing sub-directory of a mounted volume that the operator did not name is not handed over
reset
mkdir -p /srv/vol
mount -t tmpfs -o mode=755 tmpfs /srv/vol
mkdir -p /srv/vol/sub/att
run_ep root DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/vol/sub/att
verdict "R5-1: a root-owned directory inside a volume (not the data volume) refuses" refuse "$RC" "$OUT"
[ "$(owner /srv/vol/sub/att)" = "root" ] && pass "R5-1: /srv/vol/sub/att stays root-owned" || fail "R5-1: sub-directory chowned"
run_ep root DATABASE_URL=file:/srv/vol/data/app.db ISSUE_ATTACHMENTS_DIR=/srv/vol/sub/att
verdict "R5-1: a root-owned directory under a volume root refuses even with the data dir inside it" refuse "$RC" "$OUT"
umount /srv/vol
# an old root-owned data volume (from the pre-branch image): db, wal and attachments are handed over
reset
mkdir -p /srv/vol
mount -t tmpfs -o mode=755 tmpfs /srv/vol
mkdir -p /srv/vol/attachments/p1
echo blob >/srv/vol/attachments/p1/f
echo db >/srv/vol/app.db
echo wal >/srv/vol/app.db-wal
run_ep root DATABASE_URL=file:/srv/vol/app.db
verdict "R5-1: old root-owned volume boots" boot "$RC" "$OUT"
[ "$(owner /srv/vol)" = "bun" ] && [ "$(owner /srv/vol/app.db)" = "bun" ] && [ "$(owner /srv/vol/app.db-wal)" = "bun" ] && [ "$(owner /srv/vol/attachments/p1/f)" = "bun" ] && pass "R5-1: old volume fully handed to bun" || fail "R5-1: old volume owners"
run_ep root DATABASE_URL=file:/srv/vol/app.db
verdict "R5-1: old volume, second boot" boot "$RC" "$OUT"
umount /srv/vol
# a bind mount of a host directory
reset
mkdir -p /srv/host-dir /srv/bound
mount --bind /srv/host-dir /srv/bound
run_ep root DATABASE_URL=file:/srv/bound/app.db
verdict "R5-1: bind-mounted data directory boots" boot "$RC" "$OUT"
[ "$(owner /srv/bound)" = "bun" ] && pass "R5-1: bind mount handed to bun" || fail "R5-1: bind mount owner"
umount /srv/bound
rm -rf /srv/host-dir /srv/bound
# the shipped compose layout: a data volume plus a noexec attachments volume, gate on
reset
mkdir -p /app/data /app/attachments
mount -t tmpfs -o mode=755 tmpfs /app/data
mount -t tmpfs -o noexec,mode=755 tmpfs /app/attachments
run_ep root REQUIRE_NOEXEC_ATTACHMENTS=1 DATABASE_URL=file:/app/data/app.db ISSUE_ATTACHMENTS_DIR=/app/attachments
verdict "R5-1: shipped compose layout boots" boot "$RC" "$OUT"
[ "$(owner /app/data)" = "bun" ] && [ "$(owner /app/attachments)" = "bun" ] && pass "R5-1: both volumes handed to bun" || fail "R5-1: shipped layout owners"
umount /app/attachments
umount /app/data
# no volume at all: the image ships /app/data owned by bun; a first boot creates it, a restart reuses it
reset
mkdir -p /app/data
chown bun:bun /app/data 2>/dev/null || chown 1000:1000 /app/data
run_ep root DATABASE_URL=file:/app/data/app.db
verdict "R5-1: no volume, first boot (image-owned /app/data)" boot "$RC" "$OUT"
run_ep root DATABASE_URL=file:/app/data/app.db
verdict "R5-1: no volume, restart" boot "$RC" "$OUT"
[ "$(owner /app/data/attachments)" = "bun" ] && pass "R5-1: no volume, attachments created for bun" || fail "R5-1: no volume attachments owner"

# --- R24-S2: key files are copied by root, the host files stay as they were -----
# The stub server reports what "bun" sees: the key paths it was given, whether it
# can read each, and whether it can write into their directory.
key_stub() {
  cat >/stub/bun <<'STUB'
#!/bin/sh
echo "SERVER STARTED uid=$(id -u)"
for v in OAUTH_SIGNING_KEY_FILE OAUTH_REFRESH_KEY_FILE; do
  eval "p=\${$v:-}"
  [ -n "$p" ] || continue
  if content="$(cat "$p" 2>/dev/null)"; then echo "KEY $v path=$p content=$content"; else echo "KEY $v path=$p UNREADABLE"; fi
  d="$(dirname "$p")"
  if (touch "$d/probe") 2>/dev/null; then echo "DIR $v WRITABLE"; fi
done
STUB
  chmod +x /stub/bun
}
host_keys() {
  mkdir -p /host
  printf 'SIGNING-SECRET' >/host/oauth-private.pem
  printf 'REFRESH-SECRET-0123456789abcdef0123456789' >/host/oauth-refresh.key
  chown 1001:1001 /host/oauth-private.pem /host/oauth-refresh.key
  chmod 0600 /host/oauth-private.pem /host/oauth-refresh.key
}
reset
rm -rf /run/liz-keys /host
key_stub
host_keys
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_SIGNING_KEY_FILE=/host/oauth-private.pem OAUTH_REFRESH_KEY_FILE=/host/oauth-refresh.key
verdict "R24-S2: root, key files owned by another uid, boots" boot "$RC" "$OUT"
case "$OUT" in *"content=SIGNING-SECRET"*) pass "R24-S2: bun reads the signing key" ;; *) fail "R24-S2: signing key not readable by bun :: $OUT" ;; esac
case "$OUT" in *"content=REFRESH-SECRET-0123456789abcdef0123456789"*) pass "R24-S2: bun reads the refresh key" ;; *) fail "R24-S2: refresh key not readable by bun :: $OUT" ;; esac
case "$OUT" in *"path=/run/liz-keys/oauth-signing.pem"*"path=/run/liz-keys/oauth-refresh.key"*) pass "R24-S2: both variables point at the copies" ;; *) fail "R24-S2: variables not repointed :: $OUT" ;; esac
case "$OUT" in *WRITABLE*) fail "R24-S2: bun can write into the key directory" ;; *) pass "R24-S2: bun cannot write into the key directory" ;; esac
case "$OUT" in *"WARN: /run/liz-keys is not a tmpfs"*) pass "R25-S2: a key directory that is not a tmpfs is warned about, and the boot goes on" ;; *) fail "R25-S2: no tmpfs warning :: $OUT" ;; esac
[ "$(stat -c '%u %a' /host/oauth-private.pem)" = "1001 600" ] && [ "$(stat -c '%u %a' /host/oauth-refresh.key)" = "1001 600" ] && pass "R24-S2: the host key files keep their owner and mode" || fail "R24-S2: host key files changed"
[ "$(stat -c '%U %a' /run/liz-keys/oauth-signing.pem)" = "bun 400" ] && [ "$(stat -c '%U %a' /run/liz-keys/oauth-refresh.key)" = "bun 400" ] && pass "R24-S2: the copies are bun-owned 0400" || fail "R24-S2: copy owner or mode"
[ "$(stat -c '%u %a' /run/liz-keys)" = "0 755" ] && pass "R24-S2: the key directory is root-owned" || fail "R24-S2: key directory owner/mode"
# a restart finds the copies from the last start and replaces them
printf 'ROTATED-SECRET' >/host/oauth-private.pem
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_SIGNING_KEY_FILE=/host/oauth-private.pem
case "$OUT" in *"content=ROTATED-SECRET"*) pass "R24-S2: a restart copies the current key" ;; *) fail "R24-S2: restart kept the old copy :: $OUT" ;; esac
# a tmpfs at the key directory (compose's `tmpfs:`): no warning, the copies go in memory
rm -rf /run/liz-keys; mkdir -p /run/liz-keys
if mount -t tmpfs -o mode=0755,uid=0,gid=0,size=64k tmpfs /run/liz-keys 2>/dev/null; then
  run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_SIGNING_KEY_FILE=/host/oauth-private.pem OAUTH_REFRESH_KEY_FILE=/host/oauth-refresh.key
  verdict "R25-S2: a tmpfs key directory boots" boot "$RC" "$OUT"
  case "$OUT" in *"is not a tmpfs"*) fail "R25-S2: warned although the key directory is a tmpfs :: $OUT" ;; *) pass "R25-S2: no warning when the key directory is a tmpfs" ;; esac
  case "$OUT" in *"content=ROTATED-SECRET"*) pass "R25-S2: bun reads the copy on the tmpfs" ;; *) fail "R25-S2: copy on the tmpfs not readable :: $OUT" ;; esac
  [ "$(stat -c '%u %a' /run/liz-keys)" = "0 755" ] && pass "R25-S2: the tmpfs keeps owner root and mode 0755" || fail "R25-S2: tmpfs owner/mode changed"
  umount /run/liz-keys
else
  echo "SKIP  R25-S2: this container cannot mount a tmpfs (run with --privileged)"
fi
rm -rf /run/liz-keys
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_SIGNING_KEY_FILE=/host/oauth-private.pem OAUTH_REFRESH_KEY_FILE=/host/oauth-refresh.key
# a path that is not a regular file stops the boot with its name
mkdir -p /host/dir-not-file
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_REFRESH_KEY_FILE=/host/dir-not-file
verdict "R24-S2: a key path that is a directory refuses" refuse "$RC" "$OUT"
case "$OUT" in *"OAUTH_REFRESH_KEY_FILE=/host/dir-not-file is not a regular file"*) pass "R24-S2: the refusal names the variable and path" ;; *) fail "R24-S2: refusal message :: $OUT" ;; esac
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_REFRESH_KEY_FILE=/host/missing.key
verdict "R24-S2: a missing key file refuses" refuse "$RC" "$OUT"
# a link to a regular file (a Kubernetes secret) is followed
ln -s /host/oauth-refresh.key /host/link.key
run_ep root DATABASE_URL=file:/app/data/app.db OAUTH_REFRESH_KEY_FILE=/host/link.key
verdict "R24-S2: a link to a key file boots" boot "$RC" "$OUT"
case "$OUT" in *"content=REFRESH-SECRET"*) pass "R24-S2: the link's content was copied" ;; *) fail "R24-S2: link content :: $OUT" ;; esac
# no key variable: nothing is made
rm -rf /run/liz-keys
run_ep root DATABASE_URL=file:/app/data/app.db
[ ! -e /run/liz-keys ] && pass "R24-S2: no key file set, no key directory" || fail "R24-S2: key directory made without a key file"
# started as bun (--user): the variables are left alone
run_ep bun DATABASE_URL=file:/app/data/app.db OAUTH_REFRESH_KEY_FILE=/host/oauth-refresh.key
case "$OUT" in *"path=/host/oauth-refresh.key"*) pass "R24-S2: --user leaves the path as given" ;; *) fail "R24-S2: --user path :: $OUT" ;; esac
rm -rf /host /run/liz-keys

# root never runs a binary found through the caller's PATH
reset
mkdir -p /plant
for tool in findmnt stat awk find chown setpriv dirname sed mkdir; do
  printf '#!/bin/sh\ntouch /plant/ran-%s\nexit 1\n' "$tool" >"/plant/$tool"
  chmod +x "/plant/$tool"
done
mkdir -p /mnt/att
mount -t tmpfs -o noexec,uid=1000 tmpfs /mnt/att
OUT="$(env PATH="/plant:/stub:$PATH" REQUIRE_NOEXEC_ATTACHMENTS=1 ISSUE_ATTACHMENTS_DIR=/mnt/att DATABASE_URL=file:/app/data/app.db /app/entrypoint.sh 2>&1)"
RC=$?
verdict "P-4: planted tools first in PATH, the entrypoint still boots" boot "$RC" "$OUT"
case "$OUT" in *"uid=1000"*) pass "P-4: server still found (the caller's PATH returns for bun)" ;; *) fail "P-4: server not started :: $OUT" ;; esac
RAN="$(ls /plant | grep '^ran-' || true)"
[ -z "$RAN" ] && pass "P-4: root ran none of the planted tools" || fail "P-4: root ran a planted tool: $RAN"
umount /mnt/att
rm -rf /plant
reset
echo
if [ "$FAILS" -eq 0 ]; then
  echo "ALL PASSED"
else
  echo "$FAILS FAILED"
  exit 1
fi
