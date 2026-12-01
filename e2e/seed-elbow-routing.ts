// e2e/seed-elbow-routing.ts
// Seed for e2e/connector-elbow-routing.spec.ts. Run under BUN (needs
// bun:sqlite): `bun run e2e/seed-elbow-routing.ts`. Idempotent: wipes and
// recreates a dedicated project (IDS.elbowProject) with one canvas board.
//
// The board holds the stored geometry of the three reported elbow faults:
//   1. 工作池 -> 會員B and 工作池 -> 會員C, legacy ends, with the area
//      rectangle (zIndex -10) holding neither end;
//   2. 計算 -> 推送蝦皮店1, both ends anchored on their left faces;
//   3. Coupang推送 -> 4., legacy ends whose horizontal gap is negative.
// It also holds a loose box outside the area, which the spec drags into the
// way of 工作池 -> 會員B.
//
// Reuses IDS.user (ADMIN, seeded by e2e/seed.ts in global-setup).
import './busy-report'
import { Database } from 'bun:sqlite'
import { IDS } from './fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

const db = new Database(DB_PATH)
// The cleanup DELETE below cascades project -> board -> elements only with
// foreign keys on, as on the app's own connection (src/db.ts).
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const now = Date.now()

db.query('DELETE FROM "Project" WHERE id = ?').run(IDS.elbowProject)
db.query(
  'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
).run(
  IDS.elbowProject,
  'E2E Elbow Routing',
  'elbow connector routing e2e',
  now,
  now,
  IDS.user,
)
db.query(
  'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(crypto.randomUUID(), IDS.elbowProject, IDS.user, 'ADMIN', now, now)
db.query(
  'INSERT INTO "CanvasBoard" (id, name, projectId, folderId, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(IDS.elbowBoard, '庫存自動同步 (e2e)', IDS.elbowProject, null, now, now)

const STYLE = JSON.stringify({
  fill: 'rgba(59, 130, 246, 0.10)',
  stroke: '#3b82f6',
  strokeWidth: 2,
  fontSize: 16,
  color: '#0f172a',
})

function insert(
  id: string,
  kind: 'rectangle' | 'connector',
  rect: { x: number; y: number; w: number; h: number },
  zIndex: number,
  text: string | null,
  props: Record<string, unknown>,
) {
  db.query(
    'INSERT INTO "CanvasElement" (id, boardId, kind, positionX, positionY, width, height, rotation, "zIndex", text, style, props, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    IDS.elbowBoard,
    kind,
    rect.x,
    rect.y,
    rect.w,
    rect.h,
    0,
    zIndex,
    text,
    STYLE,
    JSON.stringify(props),
    now,
    now,
  )
}

function box(
  id: string,
  text: string,
  x: number,
  y: number,
  w: number,
  h: number,
  zIndex: number,
) {
  insert(id, 'rectangle', { x, y, w, h }, zIndex, text, { kind: 'rectangle' })
}

function elbow(
  id: string,
  sourceElementId: string,
  targetElementId: string,
  zIndex: number,
  attach?: {
    source: { x: number; y: number }
    target: { x: number; y: number }
  },
) {
  insert(id, 'connector', { x: 0, y: 0, w: 1, h: 1 }, zIndex, null, {
    kind: 'connector',
    sourceElementId,
    targetElementId,
    routing: 'elbow',
    ...(attach
      ? { sourceAttach: attach.source, targetAttach: attach.target }
      : {}),
  })
}

box(IDS.elbowArea, '會員 A 的一輪', 1800, 460, 760, 830, -10)
box(IDS.elbowPool, '工作池', 1980, 320, 400, 80, 1)
box(IDS.elbowMemberB, '會員B', 2620, 460, 220, 90, 2)
box(IDS.elbowMemberC, '會員C', 2620, 590, 220, 90, 3)
box(IDS.elbowCalc, '計算', 1980, 910, 400, 70, 4)
box(IDS.elbowShopee, '推送蝦皮店1', 1850, 1050, 210, 70, 5)
box(IDS.elbowCoupang, 'Coupang推送', 2330, 1050, 210, 70, 6)
box(IDS.elbowStep4, '4.', 1980, 1170, 400, 80, 7)
box(IDS.elbowBlocker, 'blocker', 2900, 200, 80, 60, 8)

elbow(IDS.elbowPoolB, IDS.elbowPool, IDS.elbowMemberB, 9)
elbow(IDS.elbowPoolC, IDS.elbowPool, IDS.elbowMemberC, 10)
elbow(IDS.elbowCalcShopee, IDS.elbowCalc, IDS.elbowShopee, 11, {
  source: { x: 0, y: 0.563055503445074 },
  target: { x: 0, y: 0.5762623378962287 },
})
elbow(IDS.elbowCoupang4, IDS.elbowCoupang, IDS.elbowStep4, 12)
