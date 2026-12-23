// src/data/schema-sql.ts
// Canonical SQLite schema (replaces prisma/schema.prisma + `prisma db push`).
//
// Reproduces the exact DDL Prisma generated for the SQLite datasource so an
// existing prisma-created dev.db keeps working unchanged. `IF NOT EXISTS` makes
// running this idempotent on every startup (see src/db.ts) and lets a fresh
// container build its database from scratch.
//
// Storage formats (matched by the row-mappers in src/db.ts):
//   - BOOLEAN  -> 0/1 INTEGER
//   - DATETIME -> unix-ms INTEGER
//   - JSONB    -> TEXT containing JSON

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    -- failedLoginAttempts and lockedUntil are legacy and unused: login no longer
    -- locks accounts (a per-email Turnstile challenge replaced the lock). Boot
    -- cannot drop columns, so they stay.
    "failedLoginAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME,
    -- Raised by a password reset; every token signed for the user carries it
    -- (src/lib/oauth/token-version.ts).
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "Project" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "ownerId" TEXT,
    CONSTRAINT "Project_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "ProjectMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ProjectMember_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "Folder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "parentFolderId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Folder_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Folder_parentFolderId_fkey" FOREIGN KEY ("parentFolderId") REFERENCES "Folder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "Whiteboard" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "folderId" TEXT,
    "canvasState" JSONB,
    "textSource" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Whiteboard_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Whiteboard_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "DiagramTable" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    -- Table 中文名稱 for the table-definition export.
    "displayName" TEXT,
    "positionX" REAL,
    "positionY" REAL,
    "width" REAL,
    "height" REAL,
    -- Cross-file table reference (LizMeter #83). When both are set, this row is
    -- not a table of its own but a reference node pointing at a table in
    -- another whiteboard of the SAME project. Deliberately NOT foreign keys:
    -- an ON DELETE CASCADE here would let deleting one file wipe the
    -- relationships of every board that references it. A dangling id is
    -- resolved to a "missing reference" node instead (src/data/table-reference.ts).
    "sourceWhiteboardId" TEXT,
    "sourceTableId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DiagramTable_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "Column" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tableId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dataType" TEXT NOT NULL,
    "isPrimaryKey" BOOLEAN NOT NULL DEFAULT false,
    "isForeignKey" BOOLEAN NOT NULL DEFAULT false,
    "isUnique" BOOLEAN NOT NULL DEFAULT false,
    "isNullable" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    -- Table-definition export fields (檔案定義表): 中文名稱, 長度, 初始值, 代碼檔.
    "displayName" TEXT,
    "length" TEXT,
    "defaultValue" TEXT,
    "codeTable" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    -- Set on the stub columns of a cross-file reference node (LizMeter #83):
    -- the id of the column in the source file this stub mirrors. Not a foreign
    -- key, for the same reason as DiagramTable.sourceTableId above.
    "sourceColumnId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Column_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "DiagramTable" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "Relationship" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "sourceTableId" TEXT NOT NULL,
    "targetTableId" TEXT NOT NULL,
    "sourceColumnId" TEXT NOT NULL,
    "targetColumnId" TEXT NOT NULL,
    "cardinality" TEXT NOT NULL,
    "label" TEXT,
    "routingPoints" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Relationship_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Relationship_sourceTableId_fkey" FOREIGN KEY ("sourceTableId") REFERENCES "DiagramTable" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Relationship_targetTableId_fkey" FOREIGN KEY ("targetTableId") REFERENCES "DiagramTable" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Relationship_sourceColumnId_fkey" FOREIGN KEY ("sourceColumnId") REFERENCES "Column" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Relationship_targetColumnId_fkey" FOREIGN KEY ("targetColumnId") REFERENCES "Column" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "CollaborationSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "socketId" TEXT NOT NULL,
    "cursor" JSONB,
    "lastActivityAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CollaborationSession_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CollaborationSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "User_username_key" ON "User"("username");
CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email");
CREATE INDEX IF NOT EXISTS "User_email_idx" ON "User"("email");
-- Case-insensitive lookups (findUserByEmail uses lower(email)). Non-unique on
-- purpose: existing rows may differ only by case and must not break boot.
CREATE INDEX IF NOT EXISTS "User_email_lower_idx" ON "User"(lower("email"));
CREATE UNIQUE INDEX IF NOT EXISTS "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX IF NOT EXISTS "Session_userId_idx" ON "Session"("userId");
CREATE INDEX IF NOT EXISTS "Session_expiresAt_idx" ON "Session"("expiresAt");
CREATE INDEX IF NOT EXISTS "Project_createdAt_idx" ON "Project"("createdAt");
CREATE INDEX IF NOT EXISTS "Project_ownerId_idx" ON "Project"("ownerId");
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectMember_projectId_userId_key" ON "ProjectMember"("projectId", "userId");
CREATE INDEX IF NOT EXISTS "ProjectMember_userId_idx" ON "ProjectMember"("userId");
CREATE INDEX IF NOT EXISTS "Folder_projectId_idx" ON "Folder"("projectId");
CREATE INDEX IF NOT EXISTS "Folder_parentFolderId_idx" ON "Folder"("parentFolderId");
CREATE INDEX IF NOT EXISTS "Whiteboard_projectId_idx" ON "Whiteboard"("projectId");
CREATE INDEX IF NOT EXISTS "Whiteboard_folderId_idx" ON "Whiteboard"("folderId");
CREATE INDEX IF NOT EXISTS "Whiteboard_updatedAt_idx" ON "Whiteboard"("updatedAt");
CREATE INDEX IF NOT EXISTS "DiagramTable_whiteboardId_idx" ON "DiagramTable"("whiteboardId");
CREATE UNIQUE INDEX IF NOT EXISTS "DiagramTable_whiteboardId_name_key" ON "DiagramTable"("whiteboardId", "name");
CREATE INDEX IF NOT EXISTS "Column_tableId_idx" ON "Column"("tableId");
CREATE INDEX IF NOT EXISTS "Column_order_idx" ON "Column"("order");
CREATE UNIQUE INDEX IF NOT EXISTS "Column_tableId_name_key" ON "Column"("tableId", "name");
CREATE INDEX IF NOT EXISTS "Relationship_whiteboardId_idx" ON "Relationship"("whiteboardId");
CREATE INDEX IF NOT EXISTS "Relationship_sourceTableId_idx" ON "Relationship"("sourceTableId");
CREATE INDEX IF NOT EXISTS "Relationship_targetTableId_idx" ON "Relationship"("targetTableId");
CREATE UNIQUE INDEX IF NOT EXISTS "Relationship_sourceColumnId_targetColumnId_key" ON "Relationship"("sourceColumnId", "targetColumnId");
CREATE INDEX IF NOT EXISTS "CollaborationSession_whiteboardId_idx" ON "CollaborationSession"("whiteboardId");
CREATE INDEX IF NOT EXISTS "CollaborationSession_userId_idx" ON "CollaborationSession"("userId");
CREATE INDEX IF NOT EXISTS "CollaborationSession_socketId_key" ON "CollaborationSession"("socketId");
CREATE UNIQUE INDEX IF NOT EXISTS "CollaborationSession_socketId_unique" ON "CollaborationSession"("socketId");
CREATE INDEX IF NOT EXISTS "CollaborationSession_lastActivityAt_idx" ON "CollaborationSession"("lastActivityAt");

CREATE TABLE IF NOT EXISTS "OauthRefreshToken" (
    "tokenHash"  TEXT    NOT NULL PRIMARY KEY,
    "familyId"   TEXT    NOT NULL,
    "userId"     TEXT    NOT NULL,
    "clientId"   TEXT    NOT NULL,
    "scope"      TEXT    NOT NULL,
    "resource"   TEXT    NOT NULL,
    "rotated"    INTEGER NOT NULL DEFAULT 0,
    -- Set the moment a legacy row (one token stored by its hash) is rotated.
    -- Nullable: chain rows and live legacy rows never have it. Drives the
    -- idempotent-replay grace window for a legacy token - see src/lib/oauth/tokens.ts.
    "rotatedAt"  INTEGER,
    "expiresAt"  INTEGER NOT NULL,
    "createdAt"  INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    -- One row per login family: tokenHash is "family:<familyId>", "gen" the current
    -- generation of its refresh token, "superseded" a JSON list of [generation,
    -- supersededAt] for the generations still answered inside the grace window,
    -- "familyCreatedAt" when the family began (the 90-day limit counts from it). All
    -- three are NULL on a legacy row, which is one token stored by its hash.
    -- "appKey" is appKeyFor(clientId) on every row; revoke, the per-app cap and
    -- the Settings listing match by equality on it. See src/lib/oauth/tokens.ts.
    "gen"             INTEGER,
    "superseded"      TEXT,
    "familyCreatedAt" INTEGER,
    "appKey"          TEXT
);

CREATE INDEX IF NOT EXISTS "OauthRefreshToken_familyId_idx" ON "OauthRefreshToken"("familyId");
CREATE INDEX IF NOT EXISTS "OauthRefreshToken_userId_idx"   ON "OauthRefreshToken"("userId");
CREATE INDEX IF NOT EXISTS "OauthRefreshToken_expiresAt_idx" ON "OauthRefreshToken"("expiresAt");
DROP INDEX IF EXISTS "OauthRefreshToken_clientId_idx";

CREATE TABLE IF NOT EXISTS "OauthClient" (
    "clientId"                 TEXT    NOT NULL PRIMARY KEY,
    "redirectUris"             TEXT    NOT NULL,           -- JSON array
    "clientName"               TEXT,
    "grantTypes"               TEXT    NOT NULL,           -- JSON array
    "responseTypes"            TEXT    NOT NULL,           -- JSON array
    "scope"                    TEXT,
    "tokenEndpointAuthMethod"  TEXT    NOT NULL DEFAULT 'none',
    "softwareId"               TEXT,
    "trusted"                  INTEGER NOT NULL DEFAULT 0,     -- DCR rows are always untrusted; see clients.ts registerClient
    "lastAuthorizedAt"         INTEGER,                    -- null until consent is approved or a code is issued (orphan GC)
    "lastSeenAt"               INTEGER,                    -- first time /authorize opened it (set once); a young row is not evicted
    "createdAt"                INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000)
);
CREATE INDEX IF NOT EXISTS "OauthClient_createdAt_idx"        ON "OauthClient"("createdAt");
CREATE INDEX IF NOT EXISTS "OauthClient_lastAuthorizedAt_idx" ON "OauthClient"("lastAuthorizedAt");

-- Persisted per-user consent grants for untrusted (DCR-registered) OAuth
-- clients (mcp-oauth-dcr-consent). A row here means the user approved this
-- client for the given scope on the consent screen (src/routes/oauth/consent.tsx)
-- — /authorize skips re-prompting while the requested scope is covered by
-- "scope" below (src/lib/oauth/grants.ts). Revoking (src/routes/settings/connections.tsx)
-- deletes this row AND the matching OauthRefreshToken rows, and raises the
-- app's OauthAppVersion, which ends the access tokens already issued. Trusted/first-party and CIMD clients never get a row here
-- — they auto-approve and never reach the consent branch.
CREATE TABLE IF NOT EXISTS "OauthGrant" (
    "userId"     TEXT    NOT NULL,
    -- Grant key: CIMD full client_id + "#" + redirect_uris hash (legacy rows: origin), or a static/DCR client id verbatim.
    -- See src/lib/oauth/grants.ts (grantKeyFor).
    "clientId"   TEXT    NOT NULL,
    "scope"      TEXT    NOT NULL,
    "grantedAt"  INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    -- Display name captured at consent time so /settings/connections renders
    -- without any outbound request. Nullable: rows written before
    -- mcp-oauth-open-cimd have none. Existing databases get this column via
    -- the additive migration in src/db.ts.
    "clientName" TEXT,
    PRIMARY KEY ("userId", "clientId")
);
CREATE INDEX IF NOT EXISTS "OauthGrant_userId_idx" ON "OauthGrant"("userId");
DROP INDEX IF EXISTS "OauthGrant_clientId_idx";

-- One row per user and app (appKeyFor) that was ever disconnected: "version"
-- counts the disconnects, "endedAt" is the time of the last one. Every token
-- signed for the app carries the version (src/lib/oauth/token-version.ts).
CREATE TABLE IF NOT EXISTS "OauthAppVersion" (
    "userId"  TEXT    NOT NULL,
    "appKey"  TEXT    NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "endedAt" INTEGER NOT NULL,
    PRIMARY KEY ("userId", "appKey")
);

CREATE TABLE IF NOT EXISTS "ProjectInvite" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" INTEGER NOT NULL,
    "revokedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "ProjectInvite_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectInvite_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProjectInvite_tokenHash_key" ON "ProjectInvite"("tokenHash");
CREATE INDEX IF NOT EXISTS "ProjectInvite_projectId_idx" ON "ProjectInvite"("projectId");
CREATE INDEX IF NOT EXISTS "ProjectInvite_expiresAt_idx" ON "ProjectInvite"("expiresAt");

CREATE TABLE IF NOT EXISTS "WhiteboardShareLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "expiresAt" INTEGER,
    "revokedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "WhiteboardShareLink_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WhiteboardShareLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "WhiteboardShareLink_tokenHash_key" ON "WhiteboardShareLink"("tokenHash");
CREATE INDEX IF NOT EXISTS "WhiteboardShareLink_whiteboardId_idx" ON "WhiteboardShareLink"("whiteboardId");
CREATE INDEX IF NOT EXISTS "WhiteboardShareLink_expiresAt_idx" ON "WhiteboardShareLink"("expiresAt");

CREATE TABLE IF NOT EXISTS "Area" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL,
    "positionX" REAL NOT NULL,
    "positionY" REAL NOT NULL,
    "width" REAL NOT NULL,
    "height" REAL NOT NULL,
    "memberTableIds" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Area_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "Area_whiteboardId_idx" ON "Area"("whiteboardId");

-- Shapes and Connectors (Phase 1: shapes-and-connectors feature). Five shape
-- kinds are stored as one polymorphic row: generic geometry in real columns,
-- kind-specific data in a validated JSON "props" blob, styling in "style".
-- Future kinds (ink, image) are new "kind" values, never new columns.
CREATE TABLE IF NOT EXISTS "Shape" (
    "id"           TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "kind"         TEXT NOT NULL,
    "positionX"    REAL NOT NULL,
    "positionY"    REAL NOT NULL,
    "width"        REAL NOT NULL,
    "height"       REAL NOT NULL,
    "rotation"     REAL NOT NULL DEFAULT 0,
    "zIndex"       INTEGER NOT NULL DEFAULT 0,
    "text"         TEXT,
    "style"        JSONB,
    "props"        JSONB,
    "createdAt"    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"    DATETIME NOT NULL,
    CONSTRAINT "Shape_whiteboardId_fkey" FOREIGN KEY ("whiteboardId")
        REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "Shape_whiteboardId_idx" ON "Shape"("whiteboardId");

-- Connectors are their own table with dedicated indexed endpoint COLUMNS
-- (FR-031) — never inside a JSON blob. No stored path: geometry is derived
-- at render time from both endpoints' bounds (FR-031a).
CREATE TABLE IF NOT EXISTS "Connector" (
    "id"            TEXT NOT NULL PRIMARY KEY,
    "whiteboardId"  TEXT NOT NULL,
    "sourceShapeId" TEXT NOT NULL,
    "targetShapeId" TEXT NOT NULL,
    "style"         JSONB,
    "createdAt"     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"     DATETIME NOT NULL,
    CONSTRAINT "Connector_whiteboardId_fkey" FOREIGN KEY ("whiteboardId")
        REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Connector_sourceShapeId_fkey" FOREIGN KEY ("sourceShapeId")
        REFERENCES "Shape" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Connector_targetShapeId_fkey" FOREIGN KEY ("targetShapeId")
        REFERENCES "Shape" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "Connector_whiteboardId_idx"  ON "Connector"("whiteboardId");
CREATE INDEX IF NOT EXISTS "Connector_sourceShapeId_idx" ON "Connector"("sourceShapeId");
CREATE INDEX IF NOT EXISTS "Connector_targetShapeId_idx" ON "Connector"("targetShapeId");
-- A second A->B connector would render exactly on top of the first
-- (invisible, unselectable); B->A remains allowed (a different, meaningful
-- arrow). Documented assumption, not a locked user decision — dropping this
-- index later is a one-line change with no data impact.
CREATE UNIQUE INDEX IF NOT EXISTS "Connector_source_target_key"
    ON "Connector"("sourceShapeId", "targetShapeId");

CREATE TABLE IF NOT EXISTS "WhiteboardSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "label" TEXT,
    "payload" JSONB NOT NULL,
    "createdByUserId" TEXT,
    "isAuto" INTEGER NOT NULL DEFAULT 0,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "WhiteboardSnapshot_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WhiteboardSnapshot_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "WhiteboardSnapshot_whiteboardId_idx" ON "WhiteboardSnapshot"("whiteboardId");
CREATE INDEX IF NOT EXISTS "WhiteboardSnapshot_whiteboardId_createdAt_idx" ON "WhiteboardSnapshot"("whiteboardId", "createdAt");

CREATE TABLE IF NOT EXISTS "SchemaChangeEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "batchId" TEXT,
    "batchKind" TEXT,
    "actorUserId" TEXT,
    "actorName" TEXT NOT NULL,
    "viaAgent" INTEGER NOT NULL DEFAULT 0,
    "category" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "entityName" TEXT,
    "tableId" TEXT,
    "tableName" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "SchemaChangeEvent_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SchemaChangeEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "SchemaChangeEvent_whiteboardId_createdAt_idx" ON "SchemaChangeEvent"("whiteboardId", "createdAt");
CREATE INDEX IF NOT EXISTS "SchemaChangeEvent_whiteboardId_tableId_idx" ON "SchemaChangeEvent"("whiteboardId", "tableId");
CREATE INDEX IF NOT EXISTS "SchemaChangeEvent_batchId_idx" ON "SchemaChangeEvent"("batchId");

CREATE TABLE IF NOT EXISTS "Comment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "whiteboardId" TEXT NOT NULL,
    "parentId" TEXT,                 -- NULL = root/thread anchor; set = reply
    "targetType" TEXT NOT NULL,      -- 'table' | 'point' (root only; replies copy 'thread')
    "targetTableId" TEXT,            -- set when targetType='table'
    "positionX" REAL,                -- flow coords; set when targetType='point'
    "positionY" REAL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "resolved" INTEGER NOT NULL DEFAULT 0,   -- root only
    "resolvedBy" TEXT,
    "resolvedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    "updatedAt" INTEGER NOT NULL,
    CONSTRAINT "Comment_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Comment_parentId_fkey"     FOREIGN KEY ("parentId")     REFERENCES "Comment"("id")    ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Comment_targetTableId_fkey" FOREIGN KEY ("targetTableId") REFERENCES "DiagramTable"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "Comment_whiteboardId_idx"  ON "Comment"("whiteboardId");
CREATE INDEX IF NOT EXISTS "Comment_parentId_idx"      ON "Comment"("parentId");
CREATE INDEX IF NOT EXISTS "Comment_targetTableId_idx" ON "Comment"("targetTableId");

-- ── Canvas engine (FigJam-style, milestone 1) ───────────────────────────────
-- A canvas board is a DELIBERATELY separate board kind from "Whiteboard".
-- The canvas engine (src/lib/canvas-engine/) draws every pixel itself and
-- stores its own generic elements, so it shares no rows with the ER diagram
-- and touches neither "Shape" nor "Connector". "folderId" mirrors
-- "Whiteboard" so the existing navigator can list and create canvas boards
-- later without a schema change.
CREATE TABLE IF NOT EXISTS "CanvasBoard" (
    "id"        TEXT NOT NULL PRIMARY KEY,
    "name"      TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "folderId"  TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "settings"  JSONB,
    CONSTRAINT "CanvasBoard_projectId_fkey" FOREIGN KEY ("projectId")
        REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CanvasBoard_folderId_fkey" FOREIGN KEY ("folderId")
        REFERENCES "Folder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "CanvasBoard_projectId_idx" ON "CanvasBoard"("projectId");
CREATE INDEX IF NOT EXISTS "CanvasBoard_folderId_idx"  ON "CanvasBoard"("folderId");
CREATE INDEX IF NOT EXISTS "CanvasBoard_updatedAt_idx" ON "CanvasBoard"("updatedAt");

-- One generic element row for every canvas element kind: geometry in real
-- columns, kind-specific data in a validated JSON "props" blob, appearance in
-- "style". Same polymorphic storage decision as "Shape" — a new kind
-- (ellipse, ink, image) is a new "kind" value plus one Zod union arm, never
-- a new column and never a migration.
--
-- Coordinates are named positionX/positionY to match every other table in
-- this schema. The engine's own element type calls them x/y; the row-mapper
-- in src/db.ts is the ONE place those two vocabularies meet.
CREATE TABLE IF NOT EXISTS "CanvasElement" (
    "id"        TEXT NOT NULL PRIMARY KEY,
    "boardId"   TEXT NOT NULL,
    "kind"      TEXT NOT NULL,
    "positionX" REAL NOT NULL,
    "positionY" REAL NOT NULL,
    "width"     REAL NOT NULL,
    "height"    REAL NOT NULL,
    "rotation"  REAL NOT NULL DEFAULT 0,
    "zIndex"    INTEGER NOT NULL DEFAULT 0,
    "text"      TEXT,
    "style"     JSONB,
    "props"     JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    -- Monotonic write counter (board-undo tactical plan, Wave 1). A wall-clock
    -- timestamp cannot tell two writes in the same millisecond apart, which
    -- would make a contested undo read as uncontested — see
    -- .claude/feature/2026-08-25-board-undo/spec-delta/canvas-undo.md,
    -- "Canvas Element Writes Carry A Monotonic Revision".
    "revision"  INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "CanvasElement_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "CanvasBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "CanvasElement_boardId_idx" ON "CanvasElement"("boardId");
-- Elements are always read back in paint order, so the board+z pair is the
-- index the list query actually uses.
CREATE INDEX IF NOT EXISTS "CanvasElement_boardId_zIndex_idx" ON "CanvasElement"("boardId", "zIndex");

-- Uploaded image bytes for the canvas "image" element kind. One row per
-- uploaded file; an image element stores only this row's id in its props, so
-- the element rows and the socket stay small. The bytes are immutable once
-- written, and a row is kept after the element that points at it is deleted
-- so that undo can bring the element back. Rows go away with their board.
-- "createdByUserId" is nullable and SET NULL on user delete: removing a user
-- must not remove pictures other people still see on the board.
-- "sanitizedAt" is the time the bytes were re-encoded to pixels only
-- (src/lib/canvas-asset/sanitize.ts). NULL means "not cleaned yet": the boot
-- pass (sanitize-stored.ts) cleans those rows.
CREATE TABLE IF NOT EXISTS "CanvasAsset" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "boardId"         TEXT NOT NULL,
    "mime"            TEXT NOT NULL,
    "byteSize"        INTEGER NOT NULL,
    "bytes"           BLOB NOT NULL,
    "sanitizedAt"     INTEGER,
    "createdByUserId" TEXT,
    "createdAt"       INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "CanvasAsset_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "CanvasBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CanvasAsset_createdByUserId_fkey" FOREIGN KEY ("createdByUserId")
        REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "CanvasAsset_boardId_idx" ON "CanvasAsset"("boardId");

-- Public read-only share links for canvas boards.
--
-- A SEPARATE table from "WhiteboardShareLink" rather than a generalisation of
-- it. That table's foreign key points at "Whiteboard"("id"), and a canvas
-- board id is not a whiteboard id -- widening it would mean either dropping
-- the foreign key (losing the cascade that stops links outliving their board)
-- or a nullable-pair column design where exactly one of two ids must be set,
-- which SQLite cannot express as a constraint worth trusting. The column
-- shape is otherwise identical on purpose, so the two data layers read the
-- same way side by side.
--
-- Only the SHA-256 hash of the token is ever stored; the raw token exists
-- once, in the create response.
CREATE TABLE IF NOT EXISTS "CanvasBoardShareLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "canvasBoardId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "expiresAt" INTEGER,
    "revokedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "CanvasBoardShareLink_canvasBoardId_fkey" FOREIGN KEY ("canvasBoardId")
        REFERENCES "CanvasBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CanvasBoardShareLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId")
        REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "CanvasBoardShareLink_tokenHash_key" ON "CanvasBoardShareLink"("tokenHash");
CREATE INDEX IF NOT EXISTS "CanvasBoardShareLink_canvasBoardId_idx" ON "CanvasBoardShareLink"("canvasBoardId");
CREATE INDEX IF NOT EXISTS "CanvasBoardShareLink_expiresAt_idx" ON "CanvasBoardShareLink"("expiresAt");

-- ── Issue tracker ───────────────────────────────────────────────────────────
-- An issue board is a third board kind beside Whiteboard and CanvasBoard.
-- States, labels, milestones and issue numbers all belong to one board. The
-- board's "key" (SIP) plus an issue's number is the code users see (SIP-01);
-- an issue is identified by its uuid. The unique index on (projectId, key) is
-- created by ensureIssueBoardKeyColumn in db.ts, after the column exists on
-- databases that predate it.
-- "nextNumber" is read and bumped inside the same transaction that inserts an
-- Issue, so a failed insert does not burn a number; UNIQUE(boardId, number)
-- rejects any duplicate.
CREATE TABLE IF NOT EXISTS "IssueBoard" (
    "id"         TEXT NOT NULL PRIMARY KEY,
    "name"       TEXT NOT NULL,
    "projectId"  TEXT NOT NULL,
    "folderId"   TEXT,
    "key"        TEXT,
    "nextNumber" INTEGER NOT NULL DEFAULT 1,
    "createdAt"  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"  DATETIME NOT NULL,
    CONSTRAINT "IssueBoard_projectId_fkey" FOREIGN KEY ("projectId")
        REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "IssueBoard_folderId_fkey" FOREIGN KEY ("folderId")
        REFERENCES "Folder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "IssueBoard_projectId_idx" ON "IssueBoard"("projectId");
CREATE INDEX IF NOT EXISTS "IssueBoard_folderId_idx"  ON "IssueBoard"("folderId");
CREATE INDEX IF NOT EXISTS "IssueBoard_updatedAt_idx" ON "IssueBoard"("updatedAt");

CREATE TABLE IF NOT EXISTS "IssueState" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "boardId"     TEXT NOT NULL,
    "label"       TEXT NOT NULL,
    "color"       TEXT NOT NULL,
    "position"    INTEGER NOT NULL DEFAULT 0,
    "isDefault"   INTEGER NOT NULL DEFAULT 0,
    "isCompleted" INTEGER NOT NULL DEFAULT 0,
    "createdAt"   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "IssueState_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "IssueBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "IssueState_boardId_label_key" ON "IssueState"("boardId", "label" COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS "IssueState_boardId_position_idx" ON "IssueState"("boardId", "position");

CREATE TABLE IF NOT EXISTS "IssueLabel" (
    "id"        TEXT NOT NULL PRIMARY KEY,
    "boardId"   TEXT NOT NULL,
    "name"      TEXT NOT NULL,
    "color"     TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "IssueLabel_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "IssueBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "IssueLabel_boardId_name_key" ON "IssueLabel"("boardId", "name" COLLATE NOCASE);

-- "stateId" is NO ACTION (checked at statement end, so deleting a whole board
-- may cascade to states and issues together): a state with issues cannot be
-- deleted on its own without the data layer reassigning them first. "parentId" is SET NULL: deleting a parent
-- lifts its sub-issues to the top level. "revision" is a monotonic write
-- counter used for stale-write detection.
CREATE TABLE IF NOT EXISTS "Issue" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "boardId"     TEXT NOT NULL,
    "number"      INTEGER NOT NULL,
    "title"       TEXT NOT NULL,
    "notes"       TEXT NOT NULL DEFAULT '',
    "stateId"     TEXT NOT NULL,
    "priority"    INTEGER NOT NULL DEFAULT 0,
    "milestone"   TEXT,
    "startDate"   TEXT,
    "dueDate"     TEXT,
    "source"      TEXT NOT NULL DEFAULT 'user',
    "sourceLabel" TEXT,
    "parentId"    TEXT,
    "createdById" TEXT,
    "createdAt"   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   DATETIME NOT NULL,
    "completedAt" DATETIME,
    "revision"    INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "Issue_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "IssueBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Issue_stateId_fkey" FOREIGN KEY ("stateId")
        REFERENCES "IssueState" ("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    CONSTRAINT "Issue_parentId_fkey" FOREIGN KEY ("parentId")
        REFERENCES "Issue" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Issue_createdById_fkey" FOREIGN KEY ("createdById")
        REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "Issue_boardId_number_key" ON "Issue"("boardId", "number");
CREATE INDEX IF NOT EXISTS "Issue_boardId_stateId_idx" ON "Issue"("boardId", "stateId");
CREATE INDEX IF NOT EXISTS "Issue_parentId_idx" ON "Issue"("parentId");
CREATE INDEX IF NOT EXISTS "Issue_createdById_idx" ON "Issue"("createdById");

CREATE TABLE IF NOT EXISTS "IssueLabelLink" (
    "issueId" TEXT NOT NULL,
    "labelId" TEXT NOT NULL,
    PRIMARY KEY ("issueId", "labelId"),
    CONSTRAINT "IssueLabelLink_issueId_fkey" FOREIGN KEY ("issueId")
        REFERENCES "Issue" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "IssueLabelLink_labelId_fkey" FOREIGN KEY ("labelId")
        REFERENCES "IssueLabel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "IssueLabelLink_labelId_idx" ON "IssueLabelLink"("labelId");

-- Attachment metadata. The bytes live outside the database as inert files
-- named by sha256 (see the attachments phase). "issueId" NULL = staged upload
-- waiting to be claimed by an issue that does not exist yet.
CREATE TABLE IF NOT EXISTS "IssueAttachment" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "boardId"     TEXT NOT NULL,
    "issueId"     TEXT,
    "sha256"      TEXT NOT NULL,
    "fileName"    TEXT NOT NULL,
    "mimeType"    TEXT NOT NULL,
    "sizeBytes"   INTEGER NOT NULL,
    "kind"        TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt"   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "IssueAttachment_boardId_fkey" FOREIGN KEY ("boardId")
        REFERENCES "IssueBoard" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "IssueAttachment_issueId_fkey" FOREIGN KEY ("issueId")
        REFERENCES "Issue" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "IssueAttachment_createdById_fkey" FOREIGN KEY ("createdById")
        REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "IssueAttachment_issueId_sha256_key" ON "IssueAttachment"("issueId", "sha256");
CREATE INDEX IF NOT EXISTS "IssueAttachment_boardId_idx" ON "IssueAttachment"("boardId");
CREATE INDEX IF NOT EXISTS "IssueAttachment_sha256_idx" ON "IssueAttachment"("sha256");
CREATE INDEX IF NOT EXISTS "IssueAttachment_createdById_idx" ON "IssueAttachment"("createdById");

-- Forgot-password reset links. Each row is one issued (or
-- attempted) reset email. The Resend abuse limits in
-- src/lib/auth/reset-limits.ts count these rows by userId/createdAt, so a row
-- is never deleted when it is voided (usedAt set) -- only the lazy cleanup in
-- src/data/password-reset.ts (deleteResetTokensOlderThan) removes rows, once
-- they are more than 7 days old. Only the SHA-256 hash of the raw token is
-- ever stored, matching every other token table in this schema.
CREATE TABLE IF NOT EXISTS "PasswordResetToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    "usedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_userId_idx" ON "PasswordResetToken"("userId");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_createdAt_idx" ON "PasswordResetToken"("createdAt");

-- Email-link signup. register stores one row per (attempted) signup; no User row
-- exists until the emailed link sets the password. An attempt for an email that
-- already has an account is stored already voided (usedAt set), so the per-email
-- send limits count both cases the same way. redirectTo carries a same-origin
-- return path (an invite link) through the email. Only the SHA-256 hash of the
-- raw token is stored. src/data/signup-token.ts sweeps rows after 7 days.
CREATE TABLE IF NOT EXISTS "SignupToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "redirectTo" TEXT,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    "usedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000)
);

CREATE UNIQUE INDEX IF NOT EXISTS "SignupToken_tokenHash_key" ON "SignupToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "SignupToken_email_idx" ON "SignupToken"("email");
CREATE INDEX IF NOT EXISTS "SignupToken_createdAt_idx" ON "SignupToken"("createdAt");

-- Grant-by-email invites. Granting a role to an email stores one row here and
-- emails a link; no ProjectMember row exists until the invited user accepts
-- while logged in with that same email. Only the SHA-256 hash of the raw token
-- is stored. A re-invite of the same (project, email) revokes the older pending
-- row (src/data/project-email-invite.ts). Boot cannot ALTER ProjectInvite, so
-- this is its own table.
CREATE TABLE IF NOT EXISTS "ProjectEmailInvite" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "invitedByUserId" TEXT NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    "acceptedAt" INTEGER,
    "revokedAt" INTEGER,
    "createdAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    CONSTRAINT "ProjectEmailInvite_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectEmailInvite_invitedByUserId_fkey" FOREIGN KEY ("invitedByUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProjectEmailInvite_tokenHash_key" ON "ProjectEmailInvite"("tokenHash");
CREATE INDEX IF NOT EXISTS "ProjectEmailInvite_projectId_email_idx" ON "ProjectEmailInvite"("projectId", "email");
CREATE INDEX IF NOT EXISTS "ProjectEmailInvite_expiresAt_idx" ON "ProjectEmailInvite"("expiresAt");
CREATE INDEX IF NOT EXISTS "ProjectEmailInvite_email_createdAt_idx" ON "ProjectEmailInvite"("email", "createdAt");
CREATE INDEX IF NOT EXISTS "ProjectEmailInvite_invitedByUserId_createdAt_idx" ON "ProjectEmailInvite"("invitedByUserId", "createdAt");

-- Send log for email invites. It has NO foreign key to Project or User, so
-- deleting a project (which cascades ProjectEmailInvite) or an account cannot
-- reset the send limits. One row per invite stored, including silent-ceiling
-- rows. Swept after 24 h (src/lib/auth/session-sweep.ts).
CREATE TABLE IF NOT EXISTS "EmailInviteSend" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "inviterId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "createdAt" INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS "EmailInviteSend_email_createdAt_idx" ON "EmailInviteSend"("email", "createdAt");
CREATE INDEX IF NOT EXISTS "EmailInviteSend_inviterId_createdAt_idx" ON "EmailInviteSend"("inviterId", "createdAt");
CREATE INDEX IF NOT EXISTS "EmailInviteSend_projectId_email_createdAt_idx" ON "EmailInviteSend"("projectId", "email", "createdAt");

-- Tombstones for ids a client may choose (RetiredId). A create can name its own
-- id, so a deleted row's id must not be claimable from another whiteboard: a
-- later restore of the home whiteboard would then collide with the squatter.
-- Each row records the whiteboard (or canvas board) an id last belonged to;
-- src/data/already-exists.ts refuses a create whose id is retired on ANOTHER
-- board. The triggers also see FK cascade deletes. SQLite fires the cascaded
-- child triggers after the parent row is already gone, so a table's columns are
-- recorded by the table's BEFORE DELETE trigger (the column trigger finds no
-- parent then and records nothing). The Whiteboard/CanvasBoard AFTER DELETE
-- trigger runs last and prunes the tombstones of the dead board.
CREATE TABLE IF NOT EXISTS "RetiredId" (
    "id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "whiteboardId" TEXT NOT NULL,
    "retiredAt" INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
    PRIMARY KEY ("id", "entity")
);
CREATE INDEX IF NOT EXISTS "RetiredId_whiteboardId_idx" ON "RetiredId"("whiteboardId");

CREATE TRIGGER IF NOT EXISTS "RetiredId_DiagramTable_delete" BEFORE DELETE ON "DiagramTable"
BEGIN
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        VALUES (OLD."id", 'DiagramTable', OLD."whiteboardId");
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        SELECT "id", 'Column', OLD."whiteboardId" FROM "Column" WHERE "tableId" = OLD."id";
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_Column_delete" AFTER DELETE ON "Column"
BEGIN
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        SELECT OLD."id", 'Column', "whiteboardId" FROM "DiagramTable" WHERE "id" = OLD."tableId";
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_Relationship_delete" AFTER DELETE ON "Relationship"
BEGIN
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        VALUES (OLD."id", 'Relationship', OLD."whiteboardId");
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_Area_delete" AFTER DELETE ON "Area"
BEGIN
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        VALUES (OLD."id", 'Area', OLD."whiteboardId");
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_CanvasElement_delete" AFTER DELETE ON "CanvasElement"
BEGIN
    INSERT OR REPLACE INTO "RetiredId" ("id", "entity", "whiteboardId")
        VALUES (OLD."id", 'CanvasElement', OLD."boardId");
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_Whiteboard_delete" AFTER DELETE ON "Whiteboard"
BEGIN
    DELETE FROM "RetiredId" WHERE "whiteboardId" = OLD."id";
END;

CREATE TRIGGER IF NOT EXISTS "RetiredId_CanvasBoard_delete" AFTER DELETE ON "CanvasBoard"
BEGIN
    DELETE FROM "RetiredId" WHERE "whiteboardId" = OLD."id";
END;
`
