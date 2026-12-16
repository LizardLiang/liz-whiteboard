#!/bin/sh
# Checks a built app image on two counts.
#
# 1. It carries no local state: any SQLite database file, a populated data/ or
#    attachments directory, an .env file or a .git directory. `COPY . .` once
#    shipped the developer's data/app.db (password hashes, live sessions) into
#    the image, and Docker seeds an empty named volume from it.
#
# 2. It still works with the allow-list `.dockerignore`: it boots, every CSS and
#    JS asset the server-rendered /login page links exists and is served with
#    the right content type (a build that lost .gitignore once linked a
#    stylesheet that was never emitted), and SEED_ON_START=true finds seed.ts.
#
#   bun run docker:build && bun run docker:check liz-whiteboard:test
#   sh scripts/check-image-clean.sh <image>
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

# Runs inside the container (bun is in the image, curl may not be), so no host
# port is published and nothing on the host can collide with the check. Every
# fetch has a 3 s timeout, so a server that accepts and never answers fails the
# check instead of hanging it.
PROBE='
const base = "http://127.0.0.1:3000"
let html = ""
for (let i = 0; i < 90; i++) {
  try {
    const res = await fetch(base + "/login", { signal: AbortSignal.timeout(3000) })
    if (res.status === 200) { html = await res.text(); break }
  } catch {}
  await Bun.sleep(1000)
}
if (!html) { console.log("no 200 from /login within 90 s"); process.exit(1) }
const assets = [...new Set([...html.matchAll(/(?:href|src)="(\/assets\/[^"?#]+\.(?:css|js))"/g)].map((m) => m[1]))]
if (!assets.some((a) => a.endsWith(".css"))) { console.log("/login links no stylesheet"); process.exit(1) }
let bad = 0
for (const asset of assets) {
  const res = await fetch(base + asset, { redirect: "manual", signal: AbortSignal.timeout(3000) })
  const type = res.headers.get("content-type") ?? ""
  const want = asset.endsWith(".css") ? /text\/css/ : /javascript/
  if (res.status !== 200 || !want.test(type)) { console.log(asset + " -> " + res.status + " " + type); bad++ }
}
if (bad) process.exit(1)
console.log(assets.length + " assets")
'

CONTAINERS=""
cleanup() {
  [ -z "$CONTAINERS" ] || docker rm -f $CONTAINERS >/dev/null 2>&1 || true
}
# In POSIX sh a trap that returns resumes the script, so INT and TERM must exit;
# the EXIT trap then removes the containers.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# boot <label> [docker run args...]: start the image detached, run the probe.
boot_and_probe() {
  label="$1"
  shift
  id="$(docker run -d -e APP_BASE_URL=http://localhost:3000 "$@" "$IMAGE")"
  CONTAINERS="$CONTAINERS $id"
  if ! OUT="$(docker exec "$id" bun -e "$PROBE" 2>&1)"; then
    echo "FAIL  $label: $OUT" >&2
    docker logs "$id" 2>&1 | tail -n 20 >&2
    exit 1
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$id")" != "true" ]; then
    echo "FAIL  $label: the container stopped" >&2
    docker logs "$id" 2>&1 | tail -n 20 >&2
    exit 1
  fi
  echo "PASS  $label ($OUT, every one answers 200 with the right content type)"
}

# Production with no APP_BASE_URL / CLIENT_URL must refuse to start and say what to set.
id="$(docker run -d "$IMAGE")"
CONTAINERS="$CONTAINERS $id"
code="$(docker wait "$id")"
if [ "$code" = "0" ] || ! docker logs "$id" 2>&1 | grep -q 'APP_BASE_URL'; then
  echo "FAIL  the image started in production with no APP_BASE_URL/CLIENT_URL (exit $code)" >&2
  docker logs "$id" 2>&1 | tail -n 20 >&2
  exit 1
fi
echo "PASS  no APP_BASE_URL/CLIENT_URL: the image refuses to start (exit $code) and names the variable"

# Plain http on a DNS name is refused in production (a sibling site on the same
# parent domain can write the session cookie), and says both fixes.
id="$(docker run -d -e APP_BASE_URL=http://board.example.test "$IMAGE")"
CONTAINERS="$CONTAINERS $id"
code="$(docker wait "$id")"
if [ "$code" = "0" ] || ! docker logs "$id" 2>&1 | grep -q 'APP_BASE_URL=http://board.example.test' ||
  ! docker logs "$id" 2>&1 | grep -q 'ALLOW_INSECURE_HTTP_HOSTNAMES=1'; then
  echo "FAIL  the image started on APP_BASE_URL=http://board.example.test, or did not name the entry and the opt-in (exit $code)" >&2
  docker logs "$id" 2>&1 | tail -n 20 >&2
  exit 1
fi
echo "PASS  plain http on a DNS name: the image refuses to start (exit $code), names the entry and both fixes"

boot_and_probe "SSR assets of /login exist"
boot_and_probe "SEED_ON_START=true boots (seed.ts is in the image)" \
  -e SEED_ON_START=true
# ${CONTAINERS##* } is the last container started (the list is space-separated).
# "Created project" is the line seed.ts logs after it wrote its project; change
# both together.
if ! docker logs "${CONTAINERS##* }" 2>&1 | grep -q 'Created project'; then
  echo 'FAIL  SEED_ON_START=true did not seed the database' >&2
  exit 1
fi
