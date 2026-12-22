import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GROUP_REFIT_SETTLE_MS,
  findCanvasElementsFitted,
  noteCanvasBoardWrite,
  refitCanvasBoardGroups,
} from './group-refit'
import type { CanvasElementRecord } from '@/data/models'
import { createCanvasBoard } from '@/data/canvas-board'
import {
  createCanvasElement,
  findCanvasElementById,
  updateCanvasElement,
} from '@/data/canvas-element'
import { db } from '@/db'
import { MAX_BOARD_COORD } from '@/data/schema'
import {
  GROUP_FIT_PADDING,
  MAX_GROUP_FRAME_SIZE,
} from '@/lib/canvas-engine/group-fit'
import { makeProject, resetDb } from '@/test/db-helpers'

const P = GROUP_FIT_PADDING

async function makeBoard(): Promise<string> {
  const project = makeProject()
  const board = await createCanvasBoard({
    name: 'Canvas',
    projectId: project.id,
  })
  return board.id
}

function rect(boardId: string, x: number, y: number) {
  return createCanvasElement({
    boardId,
    kind: 'rectangle',
    positionX: x,
    positionY: y,
    width: 100,
    height: 50,
    props: { kind: 'rectangle' },
  })
}

function group(
  boardId: string,
  frame: { x: number; y: number; width: number; height: number },
  childIds: Array<string>,
) {
  return createCanvasElement({
    boardId,
    kind: 'group',
    positionX: frame.x,
    positionY: frame.y,
    width: frame.width,
    height: frame.height,
    props: { kind: 'group', childIds },
  })
}

/** Move a row the way the MCP service does: SQL straight into the file. */
function writeDirectly(id: string, positionY: number): void {
  db.prepare('UPDATE "CanvasElement" SET "positionY" = ? WHERE "id" = ?').run(
    positionY,
    id,
  )
}

function frameOf(record: CanvasElementRecord | null | undefined) {
  return {
    x: record?.positionX,
    y: record?.positionY,
    width: record?.width,
    height: record?.height,
  }
}

const FITTED = {
  x: 100 - P,
  y: 100 - P,
  width: 100 + 2 * P,
  height: 50 + 2 * P,
}

beforeEach(() => {
  resetDb()
  globalThis.__lizCanvasGroupRefits = undefined
  globalThis.__lizCanvasBoardWrites = undefined
})
afterEach(() => {
  globalThis.__lizSocketIO = undefined
  vi.useRealTimers()
})

describe('findCanvasElementsFitted (board load)', () => {
  it('grows a frame a direct SQL write left too small, once, then writes nothing', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 600)

    const first = await findCanvasElementsFitted(boardId, 'loader')
    const served = first.find((record) => record.id === frame.id)
    const stored = await findCanvasElementById(frame.id)
    expect(frameOf(served)).toEqual({
      x: FITTED.x,
      y: FITTED.y,
      width: FITTED.width,
      height: 600 + 50 + P - FITTED.y,
    })
    expect(frameOf(stored)).toEqual(frameOf(served))
    expect(stored!.revision).toBe(frame.revision + 1)

    const second = await findCanvasElementsFitted(boardId, 'loader')
    const again = await findCanvasElementById(frame.id)
    expect(again!.revision).toBe(stored!.revision)
    expect(again!.updatedAt).toEqual(stored!.updatedAt)
    expect(second.find((record) => record.id === frame.id)).toEqual(stored)
  })

  it('writes nothing for a board that already fits', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])

    await findCanvasElementsFitted(boardId, 'loader')

    expect((await findCanvasElementById(frame.id))!.revision).toBe(
      frame.revision,
    )
  })

  it('fits nested groups and connectors between members', async () => {
    const boardId = await makeBoard()
    const a = await rect(boardId, 100, 100)
    const b = await rect(boardId, 400, 100)
    await createCanvasElement({
      boardId,
      kind: 'connector',
      positionX: 0,
      positionY: 0,
      width: 1,
      height: 1,
      props: {
        kind: 'connector',
        sourceElementId: a.id,
        targetElementId: b.id,
        sourceAttach: { x: 0.5, y: 0 },
        targetAttach: { x: 0.5, y: 0 },
        routing: 'elbow',
      },
    })
    const inner = await group(boardId, { x: 0, y: 0, width: 10, height: 10 }, [
      a.id,
      b.id,
    ])
    const outer = await group(boardId, { x: 0, y: 0, width: 10, height: 10 }, [
      inner.id,
    ])

    await findCanvasElementsFitted(boardId, 'loader')
    const innerRow = (await findCanvasElementById(inner.id))!
    const outerRow = (await findCanvasElementById(outer.id))!

    expect(innerRow.positionX).toBeLessThanOrEqual(100 - P)
    expect(innerRow.positionX + innerRow.width).toBeGreaterThanOrEqual(500 + P)
    // The elbow leaves both tops with a stub, above the members' boxes.
    expect(innerRow.positionY).toBeLessThan(100 - P)
    expect(outerRow.positionY).toBeLessThanOrEqual(innerRow.positionY - P)
    expect(outerRow.positionY + outerRow.height).toBeGreaterThanOrEqual(
      innerRow.positionY + innerRow.height + P,
    )
  })

  it('announces a refitted frame to the clients connected to the board', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 600)
    const emit = vi.fn()
    globalThis.__lizSocketIO = {
      _nsps: new Map([[`/canvas/${boardId}`, { emit }]]),
    } as never

    await findCanvasElementsFitted(boardId, 'loader')
    await findCanvasElementsFitted(boardId, 'loader')

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'element:updated',
      expect.objectContaining({
        elementId: frame.id,
        height: 600 + 50 + P - FITTED.y,
        revision: frame.revision + 1,
        updatedBy: 'loader',
      }),
    )
  })

  it('creates no namespace for a board nobody is connected to', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 600)
    const nsps = new Map()
    globalThis.__lizSocketIO = { _nsps: nsps } as never

    await findCanvasElementsFitted(boardId, 'loader')

    expect(nsps.size).toBe(0)
  })
})

describe('noteCanvasBoardWrite (socket writes)', () => {
  it('serves a board as stored while its writes settle, then the scheduled refit fits it', async () => {
    vi.useFakeTimers()
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 600)
    const announce = vi.fn()

    noteCanvasBoardWrite(boardId, announce)
    const served = await findCanvasElementsFitted(boardId, 'loader')
    expect(frameOf(served.find((record) => record.id === frame.id))).toEqual(
      FITTED,
    )
    expect((await findCanvasElementById(frame.id))!.revision).toBe(
      frame.revision,
    )

    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)
    expect(announce).toHaveBeenCalledTimes(1)
    const [written] = announce.mock.calls[0] as [Array<CanvasElementRecord>]
    expect(written.map((record) => record.id)).toEqual([frame.id])
    expect((await findCanvasElementById(frame.id))!.height).toBe(
      600 + 50 + P - FITTED.y,
    )
  })

  it('a write without announce schedules nothing', async () => {
    vi.useFakeTimers()
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 600)

    noteCanvasBoardWrite(boardId)
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)

    expect((await findCanvasElementById(frame.id))!.revision).toBe(
      frame.revision,
    )
  })

  it('forgets a board once its writes settle, with or without a refit', async () => {
    vi.useFakeTimers()
    const quiet = await makeBoard()
    const refitted = await makeBoard()

    noteCanvasBoardWrite(quiet)
    noteCanvasBoardWrite(refitted, vi.fn())
    expect(globalThis.__lizCanvasBoardWrites?.has(quiet)).toBe(true)
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)

    expect(globalThis.__lizCanvasBoardWrites?.size ?? 0).toBe(0)
    expect(globalThis.__lizCanvasGroupRefits?.size ?? 0).toBe(0)
  })
})

describe('refitCanvasBoardGroups (after a socket write)', () => {
  it('skips a group someone else wrote since the board was read', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    await updateCanvasElement(member.id, { positionY: 600 })

    const written = await refitCanvasBoardGroups(boardId)
    expect(written.map((record) => record.id)).toEqual([frame.id])
    expect(await refitCanvasBoardGroups(boardId)).toEqual([])
  })

  it('caps a frame at the stored size limit instead of failing the write', async () => {
    const boardId = await makeBoard()
    const member = await rect(boardId, 100, 100)
    const frame = await group(boardId, FITTED, [member.id])
    writeDirectly(member.id, 300_000)

    const written = await refitCanvasBoardGroups(boardId)
    expect(written.map((record) => record.id)).toEqual([frame.id])
    expect((await findCanvasElementById(frame.id))!.height).toBe(
      MAX_GROUP_FRAME_SIZE,
    )
  })

  it('writes every other group when one group cannot be written', async () => {
    const boardId = await makeBoard()
    const m1 = await rect(boardId, 100, 100)
    const m2 = await rect(boardId, 100, 100)
    const g1 = await group(boardId, FITTED, [m1.id])
    const g2 = await group(boardId, FITTED, [m2.id])
    // Groups refit in id order at equal depth: the first one fails.
    const [first, second] = g1.id < g2.id ? [g1, g2] : [g2, g1]
    const firstMember = first === g1 ? m1 : m2
    const secondMember = first === g1 ? m2 : m1
    // A frame above the lowest stored coordinate fails validation.
    writeDirectly(firstMember.id, -MAX_BOARD_COORD)
    writeDirectly(secondMember.id, 600)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    const written = await refitCanvasBoardGroups(boardId)

    expect(written.map((record) => record.id)).toEqual([second.id])
    expect((await findCanvasElementById(first.id))!.revision).toBe(
      first.revision,
    )
    expect(errors).toHaveBeenCalledWith(
      'Failed to refit canvas group frame',
      first.id,
      expect.any(Error),
    )
    errors.mockRestore()
  })

  it('reads nothing more for a board with no group', async () => {
    const boardId = await makeBoard()
    await rect(boardId, 100, 100)
    expect(await refitCanvasBoardGroups(boardId)).toEqual([])
  })
})
