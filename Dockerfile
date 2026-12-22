# Pinned: the built react-dom 19.x bundle does not parse on Bun < 1.4.4.
FROM oven/bun:1.4.4

WORKDIR /app

# ── Layer: dependencies (cached until lockfile changes) ──────────────────────
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# ── Layer: source ────────────────────────────────────────────────────────────
COPY . .

# ── Layer: Vite / Nitro build ────────────────────────────────────────────────
# VITE_E2E_HOOKS=1 publishes window.__canvasEngine for Playwright
# (src/components/canvas/canvas-test-hook.ts). Vite reads VITE_* at build time,
# so it must be a build arg. Empty by default: production images omit the hook.
ARG VITE_E2E_HOOKS=
ENV VITE_E2E_HOOKS=$VITE_E2E_HOOKS
RUN bun run build
# Result: .output/ (Nitro middleware bundle + public assets)

# ── Runtime environment ──────────────────────────────────────────────────────
# Absolute path avoids CWD-relative ambiguity for SQLite. The data/ dir and the
# schema are created automatically on first DB connection (see src/db.ts).
ENV DATABASE_URL=file:/app/data/app.db
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# The server does NOT run as root. The image has no `USER` line on purpose:
# entrypoint.sh starts as root, hands /app/data (and ISSUE_ATTACHMENTS_DIR, when
# set) to the unprivileged `bun` user, then re-executes itself as `bun`. That
# keeps data volumes created by earlier root-running images writable after an
# upgrade. A fresh volume mounted over /app/data inherits the ownership set here.
RUN mkdir -p /app/data && chown bun:bun /app/data \
 && chmod +x /app/entrypoint.sh
CMD ["/app/entrypoint.sh"]
