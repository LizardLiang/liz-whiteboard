# liz-whiteboard — Real-Time Collaborative ER Diagram & Database Schema Designer

> **Open-source, self-hostable entity-relationship (ER) diagram editor for designing database schemas in the browser** — with real-time multiplayer collaboration and a built-in **MCP (Model Context Protocol) server** so AI agents like **Claude** and **Cursor** can read and edit your diagrams.

![Bun](https://img.shields.io/badge/runtime-Bun-black)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TanStack Start](https://img.shields.io/badge/TanStack-Start-ff4154)
![SQLite](https://img.shields.io/badge/SQLite-embedded-003B57?logo=sqlite&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

liz-whiteboard is a **collaborative database design tool** — think a focused, self-hosted alternative to dbdiagram.io, drawSQL, or the diagram side of DataGrip — for sketching **entity-relationship diagrams**, modelling **SQL database schemas**, and documenting data models. It runs as a single Bun process backed by an embedded SQLite database, so you can self-host the whole thing from one container.

---

## Table of contents

- [Features](#features)
- [Why liz-whiteboard](#why-liz-whiteboard)
- [Tech stack](#tech-stack)
- [Quick start (development)](#quick-start-development)
- [Run with Docker](#run-with-docker)
- [AI / MCP integration](#ai--mcp-integration-edit-diagrams-with-claude--cursor)
- [Configuration](#configuration)
- [Project structure](#project-structure)
- [Testing](#testing)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## Features

- 🎨 **Visual ER diagram editor** — drag-and-drop tables, columns, and relationships on an infinite canvas (powered by [React Flow](https://reactflow.dev/)).
- 🧱 **Rich schema modelling** — 25 SQL **data types** (`int`, `varchar`, `uuid`, `json`, `timestamp`, …) and 17 relationship **cardinalities** (one-to-one, one-to-many, many-to-many, and zero/optional variants).
- 🔑 **Keys & constraints** — primary keys, foreign keys, unique, nullable, and column ordering.
- 👥 **Real-time multiplayer collaboration** — multiple users edit the same whiteboard live over Socket.IO (create/update/move/delete broadcast instantly).
- 🗂️ **Projects, folders & whiteboards** — organise many diagrams per project.
- 🔐 **Accounts & sessions** — email/password authentication with secure session cookies.
- 🪪 **Built-in OAuth 2.1 Authorization Server** — issue access tokens (PKCE, JWKS) for first-party and AI clients.
- 🤖 **AI-ready (MCP)** — a companion [Model Context Protocol server](https://github.com/LizardLiang/liz-whiteboard-mcp) lets LLM agents (Claude Desktop, Claude Code, Cursor, VS Code) **read and edit your ER diagrams** programmatically.
- 📦 **Self-hosted & portable** — one SQLite file, one Docker image, no external database required.

## Why liz-whiteboard

- **Own your data.** Self-host on your own machine or server; everything lives in a single `data/app.db` SQLite file.
- **Design databases faster.** A canvas built specifically for entity-relationship modelling and SQL schema design — not a generic drawing tool.
- **Collaborate in real time.** Share a whiteboard and design schemas together, live.
- **Automate with AI.** Generate or refactor schemas with an LLM through the MCP integration instead of clicking every table by hand.

## Tech stack

- **Runtime:** [Bun](https://bun.sh/)
- **Framework:** [TanStack Start](https://tanstack.com/start) (React 19, SSR) + [TanStack Router](https://tanstack.com/router), [Query](https://tanstack.com/query), and [Form](https://tanstack.com/form)
- **Canvas:** [React Flow / @xyflow/react](https://reactflow.dev/)
- **Realtime:** [Socket.IO](https://socket.io/)
- **Database:** SQLite (raw SQL data layer, schema auto-created on first run)
- **Auth:** session cookies + OAuth 2.1 (PKCE, JWKS) via [`jose`](https://github.com/panva/jose)
- **UI:** [Tailwind CSS](https://tailwindcss.com/) + [Radix UI](https://www.radix-ui.com/) / [shadcn/ui](https://ui.shadcn.com/)
- **Validation:** [Zod](https://zod.dev/)

## Quick start (development)

Requirements: [Bun](https://bun.sh/) `1.2+`.

```bash
bun install
cp .env.local.example .env.local   # if present; otherwise see Configuration below
bun run dev
```

Open **http://localhost:3000**. The dev script runs the Vite app and the Socket.IO collaboration server together. The SQLite schema is created automatically on first connect; seed sample data with:

```bash
bun run db:seed
```

## Run with Docker

```bash
bun run docker:build      # docker build -t liz-whiteboard:test .
bun run docker:run        # docker run --rm -p 3000:3000 -e APP_BASE_URL=http://localhost:3000 liz-whiteboard:test
```

The image bundles the web app, the OAuth Authorization Server, and the real-time collaboration server in one container with an embedded SQLite database. For a **full stack behind a single domain** (app + AI/MCP server fronted by a reverse proxy), see the Docker Compose setup in [liz-whiteboard-mcp](https://github.com/LizardLiang/liz-whiteboard-mcp).

### Session cookie, https and upgrades

The deployment, not the request, says which addresses can sign anyone in, and over which scheme. **In production (the image runs with `NODE_ENV=production`) the server refuses to start unless `APP_BASE_URL` or `CLIENT_URL` lists at least one origin**, so a plain `docker run` needs `-e APP_BASE_URL=http://localhost:3000` (the address users open). **Every address users open must be listed** (a LAN IP, an extra DNS name): `CLIENT_URL` is a comma list, `APP_BASE_URL` is always counted. An address variable (`APP_BASE_URL`, `CLIENT_URL`, `PUBLIC_ORIGIN`, `OAUTH_ISSUER`, `MCP_RESOURCE_URI`, `COLLAB_RESOURCE_URI`) has to be a plain `http://` or `https://` URL. A value that does not start with `http://` or `https://`, does not parse, has a `?` or `#`, or has an `@` or a backslash anywhere in it (a username or password, such as `https://user:secret@host`; write an `@` that belongs in a path as `%40`) refuses to start, because the app publishes these addresses (OAuth discovery) and logs them. `OAUTH_ISSUER` and the two `*_RESOURCE_URI` variables hold one address each; the others may be comma lists. The message names the variable and never prints its value.

A request whose `Host` is not listed authenticates nothing anywhere (pages, server functions, attachments, `/authorize`, the collab token, the socket handshake including polling, the MCP routes), no session cookie is ever set on it, and login, sign-up and password reset answer "`<host>` is not an address this server signs people in on. Ask the administrator to add it to `APP_BASE_URL` or `CLIENT_URL`". A listed hostname with an `https://` origin only ever accepts the `__Host-session_token` cookie (Secure, `Path=/`, no `Domain`), whatever `Origin` or `X-Forwarded-Proto` the request carries; a plain `session_token` on it is never a login: it is cleared, and the session behind it is ended (the clear goes out only when every such session ended; if one cannot be ended the sign-in fails and a read logs it and carries on).

**Https needs a listed `https://` origin**: an address you serve over https but list as `http://` (or do not list) gets no secure cookie. A hostname listed only with `http://` origins accepts one plain `session_token`, set without Secure because a browser drops a Secure cookie from a plain-http page. A plain cookie is never promoted to the `__Host-` name.

A hostname cannot be served over both schemes: listing one hostname as both `http` and `https` (for example `CLIENT_URL=https://host:8443,http://host:3000`) refuses to start, because browsers share cookies between the ports of a hostname.

**Plain http on a DNS name that shares a parent domain with an untrusted site is refused at startup in production.** On plain http a page on a sibling subdomain can write a `session_token` the app reads (a `Domain=` cookie on the parent), or flood the browser's cookie jar so it evicts the user's own cookie and keeps the plant. The server cannot tell the plant from the real cookie, because the Cookie header does not say which cookie has which `Domain`. The result is **not only a lockout: the sibling can sign the user into the sibling's own account, so the user's work lands there and the sibling can read it.** Production therefore refuses to start when `APP_BASE_URL`, `CLIENT_URL`, `PUBLIC_ORIGIN` or `OAUTH_ISSUER` holds an `http://` address with a DNS name that has a dot (`http://board.example.com`, `http://board.local`). The message names each entry and the two fixes: serve the app over https and list `https://` addresses (only the `__Host-` cookie counts there, and no sibling can plant one), or set `ALLOW_INSECURE_HTTP_HOSTNAMES=1` to accept the risk, in which case the server starts and logs one warning. Not affected: IP addresses (IPv4 and IPv6, so a LAN-by-IP deployment keeps working), `localhost`, `*.localhost` and loopback addresses, `https://` addresses, and single-label names such as `http://boardserver:3000` (the parent of a single-label name is a public suffix, which a browser refuses as a cookie `Domain`, so no other site can write a cookie that reaches it).

**Two plain `session_token` cookies lock a plain-http user out, and the server does not try to repair it.** A request with two plain cookies is unauthenticated, ends no session and gets **no Set-Cookie** (a clear built from the request could delete the user's own cookie and leave the plant in charge); login, sign-up completion and password reset answer "more than one session cookie" and change nothing; the session-expired dialog sends the user to the sign-in page with that message instead of the inactivity text. The user recovers by clearing the site's cookies in the browser; nothing is cleared for them. Every Set-Cookie the app sends is built by one serializer that accepts only the two session cookie names and `Path=/`, and throws on a value with `;`, `,`, whitespace, a control character or more than 1024 bytes. **Accepted residual: a sibling page can lock the user out of a plain-http deployment that opted in** (it can also do it with a cookie bomb on https, which the server rejects with a 431), and on such a deployment it can also swap the user's session for its own. The only fix is to not share a registrable domain with untrusted hosts: serve the deployment over https, or give it an IP address or a domain no untrusted host shares. **After this upgrade every user who signed in over https signs in once more.** Rolling back to a version without `__Host-` support makes those cookies unreadable and users sign in again. Behind a proxy the app needs the browser's `Host` (see below). Serve https with an HSTS header (`Strict-Transport-Security: max-age=31536000`) at your edge.

**Outside production (`bun run dev`)** nothing is required: an unlisted host is judged by what the request proves, https when it carries an https `Origin`, any `X-Forwarded-Proto` entry that says https (an https tunnel in front of the dev server), or an existing `__Host-` cookie, plain http otherwise. A configured host still follows the rules above, and listing one hostname under both schemes still stops the dev server too. **Behind an https tunnel, list the tunnel's origin in `CLIENT_URL` (for example `CLIENT_URL=https://dev.example.com`)**: that host then reads only `__Host-session_token`, which a sibling subdomain cannot plant. `bun run dev` is not a deployment: it binds `0.0.0.0` and accepts any localhost or LAN origin. At start it prints a warning when Vite is reachable beyond localhost (`--host`, or `allowedHosts` naming a non-loopback host) and no address is listed; the default `bun run dev` binds `0.0.0.0`, so it prints that warning on every start until `CLIENT_URL` or `APP_BASE_URL` is set. It prints another warning when `NODE_ENV=production` is set. The refusal of plain http on a DNS name (above) applies to production only; the dev server is unchanged. `bun run serve` runs the production build (`server.prod.ts`, after `bun run build`; without a build it fails with `Cannot find module ./.output/server/index.mjs`) and refuses to start without `APP_BASE_URL` or `CLIENT_URL`, for example in `.env.local`.

Six calls refuse a request whose `Origin` is not `CLIENT_URL`, `APP_BASE_URL`, the request's own `Host` (in production only when that Host is a configured host), or, outside production, localhost or a LAN address: register, resend of the sign-up email, sign-up completion, login, logout and password reset. Every other server function that writes (POST), and the two upload routes (canvas images, issue attachments), refuse the same origins when they sign in by cookie. The six calls return the refusal and the page shows its reason; an upload answers 403; any other server function answers as for an ended session. The socket handshake is refused the same way and logged. `X-Forwarded-Host` is not read. Behind a proxy, set `APP_BASE_URL` (or `CLIENT_URL`) to the public address and have the proxy pass the browser's `Host` (nginx: `proxy_set_header Host $http_host;`); the same `Host` decides which session cookie is read. A refused origin is logged at most 20 lines per ten minutes (and once per origin), then summarised, so unauthenticated junk cannot grow the log. The app's own check allows a request with no `Origin` header (curl, a script) on a configured host unless its `Sec-Fetch-Site` header says it came from another site; a server function, sign-in included, also has to pass the framework's cross-site check, which needs `Sec-Fetch-Site: same-origin`, or without that header a same-origin `Origin` or `Referer`. The socket handshake is stricter: without an `Origin` it needs `Sec-Fetch-Site` `same-origin` or `none`.

**Old Safari (before 16.4) cannot sign in to an https deployment behind a proxy.** It sends no `Sec-Fetch-Site` header, so the framework's own cross-site check compares `Origin` with the `http://` address the app sees behind the proxy and answers 403 to every server function, sign-in included.

`/authorize` follows `OAUTH_ISSUER`: when the issuer is an `https://` origin, a request that reaches `/authorize` on any other host (for example a listed `http://` LAN address) is redirected to `<issuer>/authorize` with the same query, so the sign-in always happens on the issuer's host.

### Check that the image carries no local data

`.dockerignore` is an allow-list: only the source the build needs enters the image. `bun run docker:check <image>` (for example `liz-whiteboard:test` after `bun run docker:build`) fails when the image holds a SQLite file, a populated `/app/data`, an `.env` file or a `.git` directory. It also boots the image and fails when the server-rendered `/login` page links a stylesheet or script that is missing or served with the wrong content type, or when the image does not start with `SEED_ON_START=true`.

**If you deployed from an image built on a development machine before this check existed**, that image carried the developer's `data/` (users with password hashes, live sessions, attachments), and Docker seeds an empty named volume from the image on its first start. Check the volume, without changing it:

```bash
docker run --rm -v <appdata-volume>:/d:ro oven/bun:1 bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/d/app.db", { readonly: true });
  console.log(db.query("SELECT COUNT(*) AS users FROM User").get(), db.query("SELECT COUNT(*) AS sessions FROM Session").get());'
```

Compare both counts with the accounts and sessions you expect. Extra users, or sessions you never opened, mean the volume was seeded from a development database: rotate the passwords of every account (the hashes were in the image), delete the sessions, and remove the old image from every registry it was pushed to.

### Container user, volumes and hardening settings

The server runs as the unprivileged `bun` user, not root. The container still starts as root for one step: `entrypoint.sh` hands `/app/data` (the folder of `DATABASE_URL`) and `ISSUE_ATTACHMENTS_DIR`, when set, to `bun`, then re-runs itself as `bun`. A data volume written by an older, root-running image therefore keeps working with no manual `chown`. The chown never follows a symbolic link or hard link, a data directory of `/`, `/app` or any directory that holds the application is refused, and the server runs with `no_new_privs`. If you start the container with `--user`, nothing is chowned and the volumes must already be writable by that user.

**Upgrading a deployment that ran as root:** pull, rebuild and restart. For the plain image that is all. For the compose stack in `liz-whiteboard-mcp`, attachments move to their own `noexec` volume; copy any existing blobs once (the README there has the exact commands).

| Variable                               | Effect                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLIENT_URL`                           | Comma list of the origins users open besides `APP_BASE_URL`: sockets and sign-in are allowed only on these hosts, each under one scheme. Required in production unless `APP_BASE_URL` is set.                              |
| `APP_BASE_URL`                         | The address users open (`https://board.example.com`). Always counted with `CLIENT_URL`. **In production at least one of the two must be set** or the server refuses to start; `docker run` needs `-e APP_BASE_URL=...`.    |
| `TRUSTED_PROXY_IPS`                    | The exact address of each reverse proxy in front of the app (`10.89.0.254`, `fd00::2`). `X-Forwarded-For` and `X-Forwarded-Proto` are believed only from a listed peer. See [TRUSTED_PROXY_IPS](#trusted_proxy_ips) below. |
| `ISSUE_ATTACHMENTS_DIR`                | Where attachment blobs are stored. Default: `attachments/` next to the SQLite file.                                                                                                                                        |
| `ISSUE_ATTACHMENT_PROJECT_QUOTA_BYTES` | Total size of issue attachments one project may hold. Default 2 GiB.                                                                                                                                                       |
| `ISSUE_ATTACHMENT_USER_QUOTA_BYTES`    | Total size of issue attachments one user may upload. Default 1 GiB.                                                                                                                                                        |
| `ISSUE_ATTACHMENT_MIN_FREE_DISK_BYTES` | Uploads are refused when they would leave less free disk than this. Default 1 GiB.                                                                                                                                         |
| `REQUIRE_NOEXEC_ATTACHMENTS`           | Set to `1` to make the entrypoint refuse to start unless the attachments directory is on a `noexec` mount (read from `/proc/mounts`). Default `0`; the liz-whiteboard-mcp compose stack sets it to `1`.                    |

#### TRUSTED_PROXY_IPS

The addresses of the reverse proxies in front of the app, separated by commas or spaces. Write each as an **exact address** (`10.89.0.254`, `fd00::2`; a `/32` or `/128` counts as exact). A range wider than one address refuses to start unless `TRUSTED_PROXY_ALLOW_RANGES` is set to `1` or `true`.

- **Trust rule:** `X-Forwarded-For` and `X-Forwarded-Proto` are believed **only when the TCP peer that sent the request is listed**. Any other peer, including a LAN client that reaches a published app port directly, is keyed by the address it connected from, whatever header it sends. An IPv4-mapped IPv6 peer matches its IPv4 entry.
- **Client key:** the client is the first `X-Forwarded-For` entry from the right that is not itself a listed proxy, or the left-most entry when every entry is a listed proxy. An IPv4 client is keyed by its address, an IPv6 client by its /64.
- **Unset:** no proxy is trusted. The header is ignored and every client behind a proxy is keyed by the proxy's own address, so the per-IP rate limit is one bucket shared by all of them. A route that counts every request by address then has one total for everyone, such as 10 requests per minute for OAuth registration.
- **Ranges:** a CIDR range is wider than one proxy, so the server refuses to start with one unless `TRUSTED_PROXY_ALLOW_RANGES=1` is set (then the boot log warns for each). The reason: Docker Desktop, rootless Docker and Podman rewrite the source of a published-port client to the network gateway, which a range such as `172.17.0.0/16` holds, and a client trusted as a proxy chooses its own rate-limit key. **A range must not contain the network gateway** (for Docker, the first address of the stack subnet, such as `10.89.0.1`) or any other address clients arrive from. Set `STACK_GATEWAY` on the app to the gateway address and the server refuses to start when an entry contains it. With a range and no `STACK_GATEWAY` the server also refuses to start: set `STACK_GATEWAY=none` to accept that the range may hold the gateway (the liz-whiteboard-mcp compose passes both variables through).
- **Refused at start:** an entry that is not an address or range, or that has a zone (`fe80::1%eth0`); a range of any width without `TRUSTED_PROXY_ALLOW_RANGES=1`; a range shorter than /8 (IPv4) or /32 (IPv6), including `/0` and ranges that hold all of IPv4 (`::ffff:0:0/96`); a range while `STACK_GATEWAY` is unset (and not `none`); an entry that contains `STACK_GATEWAY`; and, in production, `TRUST_PROXY` set to a hop count (`1`, `true`, `2`, ...), which is no longer read.
- **`TRUSTED_PROXIES` is no longer read** (v1.5.1 used it, and trusted private ranges by default). If it is still set, the server logs one warning at boot. List the proxy in `TRUSTED_PROXY_IPS`; with neither set, no proxy is trusted.
- **Migrating:** replace `TRUST_PROXY=1` with `TRUSTED_PROXY_IPS=<the proxy's address>`. A hop count believed the header from any peer, so a client that reached the app directly chose its own rate-limit key.

#### Limits on the MCP server's routes

Every MCP user's requests reach the app from the one address of the MCP server, so these routes count per person, not per address. `/api/collab-token` allows 60 tokens a minute per user; the board, lifecycle and render-token routes allow 120 requests a minute per user. Only a request with a wrong secret or an invalid token is counted against its address (15 a minute for `/api/collab-token`, 600 for the others), then answered 429. That count is never read for a right secret or a valid token, so it cannot block the MCP server, and it does not stop a right guess: make `MCP_CLIENT_SECRET` long and random (`openssl rand -hex 32`).

#### Limits on unauthenticated routes

Rate-limit tables hold at most 10,000 clients each and drop expired ones. OAuth dynamic client registration allows 10 requests per minute per client, and per network (an IPv4 /24 or an IPv6 /48) a bucket of 5 new clients that refills by one every 3 minutes (20 an hour). A refusal answers 429, and `Retry-After` is the seconds until the next client may register (at most 3 minutes). There is no limit shared by everyone: each network has its own bucket. Behind a proxy, set `TRUSTED_PROXY_IPS`: without it every client is keyed by the proxy's address, and all of them share one bucket (so does every client of a `docker run -p` published port on Docker Desktop, rootless Docker or Podman, where requests arrive from the network gateway). The first time a loopback, private, unique-local, link-local or carrier-grade NAT (100.64.0.0/10) address hits the limit while `TRUSTED_PROXY_IPS` is unset, the server logs one warning. The same applies to sign-in: with no proxy listed, everyone behind it shares 30 logins per 15 minutes, 10 sign-ups per hour and 5 password-reset requests per 15 minutes. `POST /token` has its own limits, in a separate paragraph below.

`POST /token` checks a request before counting it, and counts only what the caller proves it holds. Each counter below refuses a valid request with 429 `too_many_requests` and `Retry-After`; nothing else does:

- a refresh-token request per login (30 a minute), counted from the token as soon as the token is found valid, before the client is looked up;
- a rotation or a code exchange per user and app (120 a minute), so one authorized app spends only its own allowance and cannot block the user's other apps. The code is looked up first and spent only after the request passes every check and this limit, so a refused exchange can be retried.

A request that holds no valid token or code is never counted or turned into 429: a bad or dead token always gets its own `invalid_grant`, whatever other callers on the same address send. An authorization code or refresh token that names nothing makes the server fetch no client document (a CIMD `client_id` is fetched only for a caller that holds a token or code issued to it). A document that fails to load is asked for again after 30 seconds at the earliest. A client that loaded before still renews its tokens from the last good copy when the failure is a connection error, a timeout, an error or redirect status or an unreadable body. A DNS lookup that fails or returns no address counts as such a failure. A host that answers with a private address, or a document that no longer passes the checks, refuses the client.

A password reset signs the account out everywhere and removes every app approval it had given, with that app's refresh tokens and unused codes, so each app asks for approval again (built-in trusted apps never ask). Access tokens issued before the reset are refused from the next request on, by the app and by [liz-whiteboard-mcp](https://github.com/LizardLiang/liz-whiteboard-mcp); the same holds for the collaboration and board-image tokens made from them. This needs both at this version or later: with an older MCP server, or a newer MCP server in front of an older app, an access token already issued still works until it expires (`OAUTH_ACCESS_TOKEN_TTL`, one hour by default). Logging out leaves connected apps working.

Revoking an app in Settings > Connections ends that app's access to that account at once, in the same way: its access, collaboration and board-image tokens are refused from the next request on, and its live connections close. Other apps, other users and the browser session are not affected, and connecting the app again works straight away. This needs both the app and liz-whiteboard-mcp at this version or later; in any other pairing a revoke stops renewals and an access token already issued works until it expires. Tokens issued before the upgrade name no app, so the first revoke after upgrading also ends the account's other access tokens from before it; those apps renew them with their refresh token. The `OauthAppVersion` table is added by itself at start.

`POST /revoke`, the reuse of an old refresh token and a replayed authorization code end one login and, with it, every access token the account has for that app, so an app that is gone from Settings can do nothing more. The person's other devices on the same app renew by themselves with their refresh tokens. A token or code whose login is already gone ends nothing, so sending it again changes nothing. This needs both versions, as for a revoke.

The 50-login limit ends the oldest login so that it cannot renew, but the access token it already holds works until it expires (`OAUTH_ACCESS_TOKEN_TTL`); the app stays listed in Settings, and a revoke there ends that token too. An access token never outlives its login's 90-day end. The same is true of an app an operator removes through configuration; with open client documents on (the default), taking an origin out of `CIMD_TRUSTED_ORIGINS` does not end its logins at all, a user revokes them in Settings > Connections.

A refresh token is `v1.<login>.<generation>.<signature>`. The server keeps one row per login with its current generation and no row per used token. A token of an older generation is accepted for 10 seconds after the rotation that replaced it, each generation for its own 10 seconds (concurrent clients), and after that its use revokes the login, whenever it happens. A login ends 90 days after it began even if it refreshes every day, so clients authorize again about every 90 days. A user holds at most 50 logins per app (a CIMD app is its origin): a 51st login for the same user and app ends the oldest, so several devices on one app can sign each other out beyond that. Refresh tokens are signed with `OAUTH_REFRESH_KEY` (see Environment): changing it signs every client out. Settings > Connections lists every app that holds a login of the account (also the first-party ones), and a revoke there ends all of that app's logins.

A CIMD client_id must be in canonical form: https://, a host (an internationalized one in its xn-- form), no default port, a path, no user info, query or fragment, and no dot segments. Any other form is refused as an unknown client, so the origin an app is revoked and counted by is always a prefix of its id. POST /revoke ends a login for a static, dynamically registered or CIMD client alike: it needs the refresh token and the client_id it was issued to, and fetches no client document.

The server fetches a client document itself, over a connection to the addresses it has just checked. It needs direct outbound https: `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are not used for this fetch. It does not unpack a compressed answer either, so the document's host must send it uncompressed when the request asks for that (`Accept-Encoding: identity`). An app whose document cannot be fetched is refused as an unknown client when it connects. A renewal of a login it already has is the exception: after one of the failures listed above (a connection error, a timeout, an error or redirect status, an unreadable body or a failed DNS lookup) it uses the last good copy of the document, for up to 30 days or until the server restarts.

OAuth key files (OAUTH_SIGNING_KEY_FILE, OAUTH_REFRESH_KEY_FILE): when the container starts as root, the entrypoint copies each file into /run/liz-keys (mode 0400, owned by the unprivileged `bun` user) and points the variable at the copy, so the host file keeps its owner and mode whoever owns it. A path that is not a regular file stops the start. A key that is set but cannot be loaded (unreadable, shorter than 32 characters, not a PEM) stops the server at start, not at the first /token request. With neither key set the server uses random keys and logs a warning; agents can still join live boards on a production server, but `bun run dev` runs the socket server as a second process, where they can only join with a configured signing key. A file on a Windows drive mounted in WSL (drvfs) cannot be made private: keep key files on the Linux file system.

Never-used registrations are bounded in two steps: above 1,000, a new one evicts the oldest unused one that is at least 30 minutes old and was not first opened at `/authorize` in the last 30 minutes (the time is stamped once, never refreshed); above a hard ceiling of 5,000, it evicts the oldest unused one of any age, so storage is always bounded. Under a flood past 5,000 a client that is still on its way through consent can be evicted, and the user is told to connect again. A client that completed authorization is never evicted. `grant_types` and `response_types` accept at most 10 entries.

#### Socket origins outside production

Outside production (`NODE_ENV` is not `production`) socket origins on `localhost`, `127.0.0.1` and private LAN addresses (10.x, 172.16-31.x, 192.168.x) are accepted on any port, so the dev server works from another machine, and nothing has to be configured. In production only the origins listed in `APP_BASE_URL` / `CLIENT_URL` are accepted. An unlisted host authenticates nothing there, so LAN IPs must be listed.

## AI / MCP integration (edit diagrams with Claude & Cursor)

liz-whiteboard ships a companion **Model Context Protocol (MCP) server**: **[liz-whiteboard-mcp](https://github.com/LizardLiang/liz-whiteboard-mcp)**. It exposes 23 tools that let AI agents list projects and whiteboards, read the full schema and per-table DDL, create/update/delete tables, columns, and relationships (individually or in a single batch), and create/manage subject areas (colored grouping regions) — all authenticated through this app's OAuth 2.1 server. Point Claude Desktop, Claude Code, Cursor, or any MCP client at it to design databases conversationally.

**Connect a client:** click the plug icon in the whiteboard toolbar, or open `/settings/connections`, for a copy-paste install command or config snippet per client (Claude Code, Codex, VS Code, Cursor, Claude Desktop, or a generic `mcp.json` block) plus a short register → sign in → approve walkthrough.

## Configuration

Configuration is via environment variables (loaded from `.env.local` in development).

| Variable                                               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_BASE_URL` / `CLIENT_URL`                          | The addresses users open; see [Session cookie, https and upgrades](#session-cookie-https-and-upgrades). In production, emailed links (password reset, sign-up, invite) are built from `APP_BASE_URL` only, never from the request's Host; unset, no such email is sent.                                                                                                                                                                                                                         |
| `DATABASE_URL`                                         | SQLite database file, e.g. `file:./data/app.db` (absolute path recommended in production).                                                                                                                                                                                                                                                                                                                                                                                                      |
| `OAUTH_ISSUER`                                         | Public issuer URL of the built-in Authorization Server (e.g. `https://your-domain`).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MCP_RESOURCE_URI`                                     | Canonical URI of the MCP resource server (e.g. `https://your-domain/mcp`) — used as the OAuth token audience.                                                                                                                                                                                                                                                                                                                                                                                   |
| `COLLAB_RESOURCE_URI`                                  | Audience for internal collaboration tokens (defaults to the app origin).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MCP_CLIENT_SECRET`                                    | Shared secret the MCP backend uses to mint collaboration tokens (`/api/collab-token`).                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OAUTH_SIGNING_KEY_FILE` / `OAUTH_SIGNING_KEY_PRIVATE` | RS256 signing key (PKCS#8 PEM) for OAuth tokens — set a **persistent** key in production. `OAUTH_SIGNING_KEY_KID` sets its key id.                                                                                                                                                                                                                                                                                                                                                              |
| `OAUTH_REFRESH_KEY` / `OAUTH_REFRESH_KEY_FILE`         | Secret (32+ characters, `openssl rand -hex 32`) that signs refresh tokens. Keep it with the signing key, not in the database backup. Unset, a random key is made at each start and every client signs in again after a restart. Changing it signs every client out.                                                                                                                                                                                                                             |
| `OAUTH_ALLOW_DCR`                                      | Set to `false` to disable the Dynamic Client Registration endpoint (`/oauth/register`). **On by default** — DCR-registered clients must clear a consent screen and a persisted per-user grant before ever receiving a code (review/revoke approved apps at `/settings/connections`), so it's safe to leave enabled. Disabling also stops advertising `registration_endpoint` in AS metadata. MCP spec 2026-07-28 deprecates DCR in favour of CIMD; it stays enabled for backward compatibility. |
| `CIMD_TRUSTED_ORIGINS`                                 | JSON array of https origins whose Client ID Metadata Documents are **trusted** — clients from these origins skip the consent screen. Defaults to `["https://claude.ai", "https://claude.com", "https://chatgpt.com", "https://zed.dev"]` (Claude Code, Codex, Zed). Any _other_ https `client_id` still resolves, but as an unverified client that must be approved once. `CIMD_ALLOWED_ORIGINS` is honoured as a deprecated alias.                                                             |
| `OAUTH_ALLOW_OPEN_CIMD`                                | Set to `false` to disable open CIMD resolution, so only `CIMD_TRUSTED_ORIGINS` resolve and every other https `client_id` is rejected. **On by default.**                                                                                                                                                                                                                                                                                                                                        |
| `CIMD_TEST_ORIGINS`                                    | JSON array of origins exempt from the SSRF private-address check, for the e2e suite. **Ignored entirely when `NODE_ENV=production`.**                                                                                                                                                                                                                                                                                                                                                           |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`          | Cloudflare Turnstile keys for the forgot-password CAPTCHA and for the challenge a login asks for after 5 failures for one email. Without them those logins are refused until the counter expires. Dev and e2e use Cloudflare's published always-pass test keys: site `1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`.                                                                                                                                                  |
| `RESEND_API_KEY` / `RESEND_FROM`                       | Resend API key and verified sender address for forgot-password, sign-up and invite emails. Unset in development: the email text (including its link) is logged to the console instead of sent.                                                                                                                                                                                                                                                                                                  |
| `OWNER_BACKFILL_EMAIL`                                 | Email of the account that claims every ownerless project (`ownerId` NULL or empty) at boot, if that user already exists. **No default** — when unset, nothing is claimed and one log line says so. This is the only way ownerless projects get an owner: registration never assigns them, so an anonymous first registrant on a fresh or restored database cannot take existing data.                                                                                                           |
| `MAX_REQUEST_BODY_BYTES`                               | Maximum HTTP request body the production server accepts (default `10485760`, 10 MB). Larger bodies get `413`. The two upload routes are the exceptions: canvas images accept a 10 MB file and issue attachments a 25 MB file, each plus the multipart overhead.                                                                                                                                                                                                                                                                                                            |

### Trusting a new MCP client

Clients that publish a Client ID Metadata Document (CIMD) are approved once and
then remembered. To let a specific client skip that approval entirely:

1. Connect the client once and complete the consent screen.
2. Find the origin in the server log:
   `[oauth/cimd] Resolved UNVERIFIED client from origin=https://… name="…"`
3. Add that origin to `CIMD_TRUSTED_ORIGINS` and restart.

This is the supported path for VS Code, whose CIMD URL ships only in
Microsoft's proprietary `product.json` and so cannot be trusted out of the box.

Grants are scoped to the **origin**, not the document URL — a client that
publishes a fresh metadata URL on every login (Codex does) still only prompts
once. Revoking it at `/settings/connections` revokes every document from that
origin, including its refresh tokens.

## Project structure

```
src/
├── routes/            # TanStack file-based routes (pages + API)
│   ├── api/           # auth, projects, folders, whiteboards, tables, columns,
│   │                  # relationships, permissions, collaboration, collab-token
│   ├── authorize.ts   # OAuth 2.1 /authorize (PKCE)
│   ├── token.ts       # OAuth 2.1 /token
│   ├── oauth/         # /oauth/register (DCR), /oauth/consent (consent screen)
│   ├── settings/      # /settings/connections (review/revoke connected apps)
│   └── whiteboard/    # the diagram editor
├── data/              # raw-SQL SQLite data layer + schema-sql.ts
├── lib/
│   ├── auth/          # sessions, password hashing
│   └── oauth/         # keys (JWKS), token issuance, PKCE, client allowlist
└── components/        # React UI (Tailwind + Radix/shadcn)
server.prod.ts         # production server (HTTP + Socket.IO)
server.dev.ts          # dev Socket.IO server
```

## Testing

```bash
bun run test           # Vitest
bun run check          # prettier + eslint
```

## Roadmap

- Role-based access control for shared projects (membership model exists; enforcement is being finalised)
- SQL / DBML export and import

## Contributing

Issues and pull requests are welcome. Run `bun run check` before submitting.

## License

[MIT](LICENSE) © LizardLiang

---

**Keywords:** ER diagram tool, entity relationship diagram editor, database schema designer, SQL schema design, data modeling tool, online ERD, collaborative diagram editor, real-time multiplayer whiteboard, self-hosted dbdiagram alternative, drawSQL alternative, Model Context Protocol, MCP server, AI database design, Claude, Cursor, TanStack Start, Bun, React, SQLite, open source.
