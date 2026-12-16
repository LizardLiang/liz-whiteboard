#!/bin/sh
# Docker proof for entrypoint.sh. Runs the real script, with a stub `bun`, inside
# one privileged oven/bun container (it mounts tmpfs and plants links itself):
#
#   docker run --rm --privileged -v "$PWD:/src:ro" oven/bun:1 sh /src/scripts/test-entrypoint.sh
#
# ENTRYPOINT=/path/to/other/entrypoint.sh checks a different copy of the script
# (the proof that a test fails against the old one).
set -u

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

reset
echo
if [ "$FAILS" -eq 0 ]; then
  echo "ALL PASSED"
else
  echo "$FAILS FAILED"
  exit 1
fi
