// e2e/seed-group-fit.ts
// Fixture for e2e/group-auto-fit.spec.ts: one canvas board with a group
// around two rectangles joined by a connector, written in one transaction.
//
//   bun run e2e/seed-group-fit.ts          re-seed the board
//   bun run e2e/seed-group-fit.ts mcp      move rectangle B below the frame
//                                          with raw SQL, as the MCP service
//                                          writes the file
//   bun run e2e/seed-group-fit.ts read     print the group row as JSON
//
// Frame: the members' union (300..700 x 300..400) plus 24px padding.
import './busy-report'
import { Database } from 'bun:sqlite'
import { IDS } from './fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

/** Where `mcp` moves rectangle B: its top edge, below the frame's bottom. */
const MCP_RECT_B_Y = 700

const db = new Database(DB_PATH)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const mode = process.argv[2] ?? 'seed'
const now = Date.now()

const STYLE = JSON.stringify({
  fill: 'rgba(59, 130, 246, 0.10)',
  stroke: '#3b82f6',
  strokeWidth: 2,
  fontSize: 16,
  color: '#0f172a',
})

function element(
  id: string,
  kind: string,
  rect: { x: number; y: number; w: number; h: number },
  zIndex: number,
  props: Record<string, unknown>,
) {
  db.query(
    'INSERT INTO "CanvasElement" (id, boardId, kind, positionX, positionY, width, height, rotation, "zIndex", text, style, props, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    IDS.groupFitBoard,
    kind,
    rect.x,
    rect.y,
    rect.w,
    rect.h,
    0,
    zIndex,
    null,
    STYLE,
    JSON.stringify({ kind, ...props }),
    now,
    now,
  )
}

if (mode === 'mcp') {
  db.query('UPDATE "CanvasElement" SET "positionY" = ? WHERE id = ?').run(
    MCP_RECT_B_Y,
    IDS.groupFitRectB,
  )
} else if (mode === 'read') {
  const row = db
    .query(
      'SELECT positionX, positionY, width, height, revision FROM "CanvasElement" WHERE id = ?',
    )
    .get(IDS.groupFitGroup)
  console.log(JSON.stringify(row))
} else {
  db.exec('BEGIN')
  {
    db.query('DELETE FROM "Project" WHERE id = ?').run(IDS.groupFitProject)
    db.query(
      'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
    ).run(
      IDS.groupFitProject,
      'E2E Group Fit Project',
      'group frames grow to fit their members',
      now,
      now,
      IDS.user,
    )
    db.query(
      'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
    ).run(crypto.randomUUID(), IDS.groupFitProject, IDS.user, 'ADMIN', now, now)
    db.query(
      'INSERT INTO "CanvasBoard" (id, name, projectId, folderId, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
    ).run(
      IDS.groupFitBoard,
      'E2E Group Fit',
      IDS.groupFitProject,
      null,
      now,
      now,
    )

    element(IDS.groupFitGroup, 'group', { x: 276, y: 276, w: 448, h: 148 }, 0, {
      childIds: [IDS.groupFitRectA, IDS.groupFitRectB],
    })
    element(
      IDS.groupFitRectA,
      'rectangle',
      { x: 300, y: 300, w: 150, h: 100 },
      1,
      {},
    )
    element(
      IDS.groupFitRectB,
      'rectangle',
      { x: 550, y: 300, w: 150, h: 100 },
      2,
      {},
    )
    element(
      IDS.groupFitConnector,
      'connector',
      { x: 450, y: 350, w: 1, h: 1 },
      3,
      {
        sourceElementId: IDS.groupFitRectA,
        targetElementId: IDS.groupFitRectB,
        routing: 'straight',
      },
    )
  }
  db.exec('COMMIT')
  console.log(`[e2e seed-group-fit] ok — board ${IDS.groupFitBoard}`)
}
