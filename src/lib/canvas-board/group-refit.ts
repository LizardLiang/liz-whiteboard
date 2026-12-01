// src/lib/canvas-board/group-refit.ts
// Server-side group frame fitting: every group frame on a board contains its
// members plus padding (`group-fit.ts`).
//
// Writers that bypass the client still have to end up fitted: another
// socket client, and the MCP service, which writes the SQLite file directly.
// So the server refits a board once its socket writes settle, and whenever it
// serves a board (page load, image render, share link). A refit grows a
// frame, persists it with the normal revision bump, and announces it as an
// ordinary `element:updated`. A board whose frames already fit is not
// written.
//
// One client gesture arrives as several `element:update` writes (a group
// move writes the group, then each member). Between those writes the stored
// board is half moved, so a refit there would grow a frame around members'
// old positions. The socket refit therefore runs once the board has had no
// write for GROUP_REFIT_SETTLE_MS, and a board load inside that window serves
// the rows as stored and leaves the fit to that pending refit.
//
// Server only: imports the data layer.

import type { CanvasElementRecord } from '@/data/models'
import {
  RevisionMismatchError,
  canvasBoardHasGroups,
  findCanvasElementsByBoard,
  updateCanvasElement,
} from '@/data/canvas-element'
import { toEngineScene } from '@/lib/canvas-element-adapter'
import { fitGroups } from '@/lib/canvas-engine/group-fit'

/**
 * Grow every group in `records` whose frame no longer contains its members,
 * and persist each grown frame. Each write is conditional on the revision
 * read in `records`: a group someone else wrote in the meantime is skipped,
 * and that write's own refit fits it. A group whose write fails for any other
 * reason is logged and skipped; the other groups are still written. Returns
 * the rows written.
 */
export async function persistGroupRefit(
  records: Array<CanvasElementRecord>,
): Promise<Array<CanvasElementRecord>> {
  if (!records.some((record) => record.kind === 'group')) return []
  const grown = fitGroups(toEngineScene(records))
  if (grown.length === 0) return []
  const revisionById = new Map(
    records.map((record) => [record.id, record.revision]),
  )
  const written: Array<CanvasElementRecord> = []
  for (const group of grown) {
    try {
      written.push(
        await updateCanvasElement(
          group.id,
          {
            positionX: group.x,
            positionY: group.y,
            width: group.width,
            height: group.height,
          },
          revisionById.get(group.id),
        ),
      )
    } catch (error) {
      if (!(error instanceof RevisionMismatchError)) {
        console.error('Failed to refit canvas group frame', group.id, error)
      }
    }
  }
  return written
}

/** Quiet time after a board's last socket write before its groups refit. */
export const GROUP_REFIT_SETTLE_MS = 400

interface PendingRefit {
  timer: ReturnType<typeof setTimeout>
  /** Absent while no write since the board last settled scheduled a refit. */
  announce?: (written: Array<CanvasElementRecord>) => void
}

// On globalThis so the socket handlers and the server functions share them
// when the build loads this module more than once (see `__lizSocketIO`).
declare global {
  var __lizCanvasGroupRefits: Map<string, PendingRefit> | undefined
  var __lizCanvasBoardWrites: Map<string, number> | undefined
}

function pendingRefits(): Map<string, PendingRefit> {
  return (globalThis.__lizCanvasGroupRefits ??= new Map())
}

function lastWrites(): Map<string, number> {
  return (globalThis.__lizCanvasBoardWrites ??= new Map())
}

/** True while a board's socket writes have not settled. */
function writesSettling(boardId: string): boolean {
  if (pendingRefits().has(boardId)) return true
  const at = lastWrites().get(boardId)
  if (at === undefined) return false
  if (Date.now() - at < GROUP_REFIT_SETTLE_MS) return true
  lastWrites().delete(boardId)
  return false
}

async function runScheduledRefit(boardId: string): Promise<void> {
  const entry = pendingRefits().get(boardId)
  pendingRefits().delete(boardId)
  lastWrites().delete(boardId)
  if (!entry?.announce) return
  try {
    const written = await refitCanvasBoardGroups(boardId)
    if (written.length > 0) entry.announce(written)
  } catch (error) {
    console.error('Failed to refit canvas group frames:', error)
  }
}

/**
 * Record a socket write on `boardId`. A write that passes `announce`
 * schedules a refit of the board's groups; `announce` receives the frames it
 * grew. Every write moves a scheduled refit back until the board has had no
 * write for GROUP_REFIT_SETTLE_MS. Once the board settles, both of its
 * entries are removed, whether or not a refit ran.
 */
export function noteCanvasBoardWrite(
  boardId: string,
  announce?: (written: Array<CanvasElementRecord>) => void,
): void {
  lastWrites().set(boardId, Date.now())
  const current = pendingRefits().get(boardId)
  const nextAnnounce = announce ?? current?.announce
  if (current) clearTimeout(current.timer)
  const timer = setTimeout(() => {
    void runScheduledRefit(boardId)
  }, GROUP_REFIT_SETTLE_MS)
  // A pending refit never keeps the process alive on shutdown.
  if (typeof timer === 'object') timer.unref()
  pendingRefits().set(boardId, { timer, announce: nextAnnounce })
}

/** Refit one board's groups. Skips the board load when it has no group. */
export async function refitCanvasBoardGroups(
  boardId: string,
): Promise<Array<CanvasElementRecord>> {
  if (!(await canvasBoardHasGroups(boardId))) return []
  return persistGroupRefit(await findCanvasElementsByBoard(boardId))
}

/** The `element:updated` payload that announces a refitted frame. */
export function groupRefitPayload(
  record: CanvasElementRecord,
  updatedBy: string,
) {
  return {
    elementId: record.id,
    positionX: record.positionX,
    positionY: record.positionY,
    width: record.width,
    height: record.height,
    updatedAt: record.updatedAt,
    revision: record.revision,
    updatedBy,
  }
}

/**
 * Send refitted frames to every client connected to the board. A board with
 * no connected client has no namespace, and nothing is sent: looking the
 * namespace up never creates one, because a namespace created here would
 * shadow the board's real one for every later connection.
 */
function announceToBoard(
  boardId: string,
  written: ReadonlyArray<CanvasElementRecord>,
  updatedBy: string,
): void {
  const namespace = globalThis.__lizSocketIO?._nsps.get(`/canvas/${boardId}`)
  if (!namespace) return
  for (const record of written) {
    namespace.emit('element:updated', groupRefitPayload(record, updatedBy))
  }
}

/**
 * A board's elements for serving, with every group frame fitted first.
 * Refitted frames are persisted and announced to the board's connected
 * clients. A board whose socket writes have not settled is served as stored;
 * the refit those writes scheduled fits it. A refit failure is logged and the
 * stored rows are served as they are.
 */
export async function findCanvasElementsFitted(
  boardId: string,
  updatedBy: string,
): Promise<Array<CanvasElementRecord>> {
  const records = await findCanvasElementsByBoard(boardId)
  if (writesSettling(boardId)) return records
  try {
    const written = await persistGroupRefit(records)
    if (written.length === 0) return records
    announceToBoard(boardId, written, updatedBy)
    const writtenById = new Map(written.map((record) => [record.id, record]))
    return records.map((record) => writtenById.get(record.id) ?? record)
  } catch (error) {
    console.error('Failed to refit canvas group frames:', error)
    return records
  }
}
