#!/bin/sh
# Fails when a built app image carries local state: any SQLite database file,
# a populated data/ or attachments directory, an .env file or a .git directory.
# `COPY . .` once shipped the developer's data/app.db (password hashes, live
# sessions) into the image, and Docker seeds an empty named volume from it.
#
#   docker build -t liz-whiteboard:test . && sh scripts/check-image-clean.sh liz-whiteboard:test
set -eu

IMAGE="${1:?usage: check-image-clean.sh <image>}"

FOUND="$(docker run --rm --entrypoint sh "$IMAGE" -c '
  find / -xdev \( -path /proc -o -path /sys \) -prune -o -type f \
    \( -name "*.db" -o -name "*.db-wal" -o -name "*.db-shm" -o -name "*.db-journal" \
       -o -name "*.sqlite" -o -name "*.sqlite3" -o -name ".env" -o -name ".env.*" \) \
    ! -path "*/node_modules/*" -print
  find /app/data -mindepth 1 -print 2>/dev/null
  find /app -maxdepth 1 -name .git -print
')"

if [ -n "$FOUND" ]; then
  echo "FAIL  $IMAGE carries local state:" >&2
  echo "$FOUND" >&2
  exit 1
fi
echo "PASS  $IMAGE carries no database, attachment, .env or .git"