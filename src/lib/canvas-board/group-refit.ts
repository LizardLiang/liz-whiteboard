// src/lib/canvas-board/group-refit.ts
// Server-side group frame fitting: every group frame on a board contains its
// members plus padding (`group-fit.ts`).
//
// Writers that bypass the client still have to end up fitted: another
// socket client, and the MCP service, which writes the SQLite file directly.
// So the server refits after every forward socket write and whenever it
// serves a board (page load, image render, share link). A refit grows a
// frame, persists it with the normal revision bump, and announces it as an
// ordinary `element:updated`. A board whose frames already fit is not
// written.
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
 * and that write's own refit fits it. Returns the rows written.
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
      if (error instanceof RevisionMismatchError) continue
      throw error
    }
  }
  return written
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
 * clients. A refit failure is logged and the stored rows are served as they
 * are.
 */
export async function findCanvasElementsFitted(
  boardId: string,
  updatedBy: string,
): Promise<Array<CanvasElementRecord>> {
  const records = await findCanvasElementsByBoard(boardId)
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
