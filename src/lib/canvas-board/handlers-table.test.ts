// src/lib/canvas-board/handlers-table.test.ts
// Tests for `element:table-op` — the channel that keeps two people's cell
// edits on one table. The data layer is a small in-memory store so the
// read-apply-write sequence runs for real.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerCanvasElementHandlers } from './handlers'
import { GROUP_REFIT_SETTLE_MS } from './group-refit'
import type { CanvasAckResult, CanvasSocket } from './handlers'
import type * as CanvasElementModule from '@/data/canvas-element'
import type { CanvasTable } from '@/lib/canvas-engine/table'
import {
  RevisionMismatchError,
  canvasBoardHasGroups,
  findCanvasElementById,
  findCanvasElementsByBoard,
  updateCanvasElement,
} from '@/data/canvas-element'
import { requireCanvasBoardRole } from '@/lib/auth/require-role'
import { DEFAULT_ELEMENT_STYLE } from '@/lib/canvas-engine/scene'
import { cellKey, createTable } from '@/lib/canvas-engine/table'

vi.mock('@/data/canvas-element', async () => {
  const actual = await vi.importActual<typeof CanvasElementModule>(
    '@/data/canvas-element',
  )
  return {
    RevisionMismatchError: actual.RevisionMismatchError,
    createCanvasElement: vi.fn(),
    deleteCanvasElement: vi.fn(),
    findCanvasElementById: vi.fn(),
    updateCanvasElement: vi.fn(),
    findCanvasElementsByBoard: vi.fn(),
    canvasBoardHasGroups: vi.fn(),
    nextCanvasZIndex: vi.fn(),
  }
})

vi.mock('@/lib/auth/require-role', () => ({
  requireCanvasBoardRole: vi.fn(),
}))

const BOARD_ID = '11111111-1111-4111-8111-111111111111'
const TABLE_ID = '33333333-3333-4333-8333-333333333333'
const RECT_ID = '44444444-4444-4444-8444-444444444444'

type Ack = (res: any) => void
interface Harness {
  handlers: Record<string, (data: any, cb?: Ack) => Promise<void>>
  broadcast: Array<{ event: string; payload: any }>
}

function makeHarness(): Harness {
  const handlers: Harness['handlers'] = {}
  const broadcast: Harness['broadcast'] = []
  const socket: CanvasSocket = {
    data: { userId: 'u1', sessionExpiresAt: Date.now() + 60_000 },
    on: (event, handler) => {
      handlers[event] = handler as any
    },
    emit: () => {},
    broadcast: { emit: (event, payload) => broadcast.push({ event, payload }) },
    disconnect: () => {},
  }
  registerCanvasElementHandlers(socket, BOARD_ID, 'u1')
  return { handlers, broadcast }
}

let store: Map<string, any>
let seq = 0

function seedTable(table: CanvasTable) {
  store.set(TABLE_ID, {
    id: TABLE_ID,
    boardId: BOARD_ID,
    kind: 'table',
    positionX: 0,
    positionY: 0,
    width: 360,
    height: 120,
    rotation: 0,
    zIndex: 0,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE },
    props: { kind: 'table', table },
    revision: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

function call(
  h: Harness,
  event: string,
  data: unknown,
): Promise<Parameters<Ack>[0]> {
  return new Promise((resolve) => {
    void h.handlers[event](data, resolve)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  seq = 0
  store = new Map()
  vi.mocked(requireCanvasBoardRole).mockResolvedValue(false)
  vi.mocked(canvasBoardHasGroups).mockResolvedValue(false)
  vi.mocked(findCanvasElementsByBoard).mockImplementation(() =>
    Promise.resolve([...store.values()].map((row) => structuredClone(row))),
  )
  vi.mocked(findCanvasElementById).mockImplementation((id) => {
    const row = store.get(id)
    return Promise.resolve(row ? structuredClone(row) : null)
  })
  vi.mocked(updateCanvasElement).mockImplementation(
    (id, data, expectedRevision) => {
      const row = store.get(id)
      if (expectedRevision !== undefined && row.revision !== expectedRevision) {
        return Promise.reject(
          new RevisionMismatchError(id, row.revision, expectedRevision),
        )
      }
      Object.assign(row, structuredClone(data), { revision: row.revision + 1 })
      return Promise.resolve(structuredClone(row))
    },
  )
})

const table3 = () => createTable(3, 3, () => `id-${++seq}`)

describe('element:table-op', () => {
  it('applies a cell edit to the stored table and broadcasts the op, not the table', async () => {
    const table = table3()
    seedTable(table)
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'setCellText',
        rowId: table.rows[0].id,
        colId: table.cols[0].id,
        text: 'hello',
      },
    })
    expect(res.ok).toBe(true)
    expect(res.inverse).toMatchObject({ type: 'setCellText', text: '' })
    const stored = store.get(TABLE_ID).props.table as CanvasTable
    expect(stored.cells[cellKey(table.rows[0].id, table.cols[0].id)].text).toBe(
      'hello',
    )
    expect(h.broadcast).toHaveLength(1)
    expect(h.broadcast[0].event).toBe('element:table-op-applied')
    expect(h.broadcast[0].payload).toMatchObject({
      elementId: TABLE_ID,
      op: { type: 'setCellText', text: 'hello' },
      revision: 2,
      width: 360,
      height: 120,
      positionX: 0,
      positionY: 0,
      updatedBy: 'u1',
    })
    expect(h.broadcast[0].payload.props).toBeUndefined()
    // The ack is compact as well: no table in it.
    expect(res.entity).toMatchObject({ id: TABLE_ID, revision: 2 })
    expect(res.entity.props).toBeUndefined()
  })

  it('keeps both cells when two people edit different cells at once', async () => {
    const table = table3()
    seedTable(table)
    const alice = makeHarness()
    const bob = makeHarness()
    const [a, b] = await Promise.all([
      call(alice, 'element:table-op', {
        elementId: TABLE_ID,
        op: {
          type: 'setCellText',
          rowId: table.rows[0].id,
          colId: table.cols[0].id,
          text: 'alice',
        },
      }),
      call(bob, 'element:table-op', {
        elementId: TABLE_ID,
        op: {
          type: 'setCellText',
          rowId: table.rows[2].id,
          colId: table.cols[2].id,
          text: 'bob',
        },
      }),
    ])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    const stored = store.get(TABLE_ID).props.table as CanvasTable
    expect(stored.cells[cellKey(table.rows[0].id, table.cols[0].id)].text).toBe(
      'alice',
    )
    expect(stored.cells[cellKey(table.rows[2].id, table.cols[2].id)].text).toBe(
      'bob',
    )
  })

  it('re-reads and re-applies after losing a write race', async () => {
    const table = table3()
    seedTable(table)
    const h = makeHarness()
    const real = vi.mocked(updateCanvasElement).getMockImplementation()!
    let raced = false
    vi.mocked(updateCanvasElement).mockImplementation((...args) => {
      if (!raced) {
        raced = true
        // Another writer lands between this handler's read and its write.
        store.get(TABLE_ID).revision += 1
        store.get(TABLE_ID).props.table.headerRow = false
      }
      return real(...args)
    })
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'setCellText',
        rowId: table.rows[0].id,
        colId: table.cols[0].id,
        text: 'x',
      },
    })
    expect(res.ok).toBe(true)
    const stored = store.get(TABLE_ID).props.table as CanvasTable
    // The other writer's change survived and so did this op.
    expect(stored.headerRow).toBe(false)
    expect(stored.cells[cellKey(table.rows[0].id, table.cols[0].id)].text).toBe(
      'x',
    )
  })

  it('denies a viewer', async () => {
    seedTable(table3())
    vi.mocked(requireCanvasBoardRole).mockResolvedValue(true)
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'setHeaderRow', on: false },
    })
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(updateCanvasElement).not.toHaveBeenCalled()
  })

  it('refuses an op on a missing row, the last row, and a non-table', async () => {
    const table = createTable(1, 1, () => `id-${++seq}`)
    seedTable(table)
    store.set(RECT_ID, {
      ...store.get(TABLE_ID),
      id: RECT_ID,
      kind: 'rectangle',
      props: { kind: 'rectangle' },
    })
    const h = makeHarness()
    expect(
      await call(h, 'element:table-op', {
        elementId: TABLE_ID,
        op: { type: 'removeRow', rowId: 'nope' },
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(
      await call(h, 'element:table-op', {
        elementId: TABLE_ID,
        op: { type: 'removeRow', rowId: table.rows[0].id },
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(
      await call(h, 'element:table-op', {
        elementId: RECT_ID,
        op: { type: 'setHeaderRow', on: false },
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(updateCanvasElement).not.toHaveBeenCalled()
  })

  it('recomputes width and height when a row is inserted', async () => {
    const table = table3()
    seedTable(table)
    const h = makeHarness()
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'insertRow',
        afterRowId: null,
        row: { id: 'new-row', height: 60 },
      },
    })
    expect(store.get(TABLE_ID).height).toBe(180)
  })

  it('shifts the table by the real size change when a scale anchors the right edge', async () => {
    seedTable(table3())
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'scaleTable', sx: 0.5, sy: 1, anchorX: 'right' },
    })
    expect(res.ok).toBe(true)
    expect(store.get(TABLE_ID)).toMatchObject({
      positionX: 180,
      positionY: 0,
      width: 180,
      height: 120,
    })
    expect(h.broadcast[0].payload).toMatchObject({
      positionX: 180,
      positionY: 0,
    })
    // The inverse puts the sizes AND the position back.
    expect(res.inverse).toMatchObject({ type: 'setSizes', dx: -180 })
    const undone = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: res.inverse,
    })
    expect(undone.ok).toBe(true)
    expect(store.get(TABLE_ID)).toMatchObject({
      positionX: 0,
      width: 360,
    })
  })

  it('keeps the anchored edge still when the minimum width clamps the scale', async () => {
    seedTable(table3())
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'scaleTable',
        sx: 0.1,
        sy: 0.1,
        anchorX: 'right',
        anchorY: 'bottom',
      },
    })
    expect(res.ok).toBe(true)
    // 3 columns clamp at 40 px (120 total), 3 rows at 24 px (72 total).
    expect(store.get(TABLE_ID)).toMatchObject({
      positionX: 240,
      positionY: 48,
      width: 120,
      height: 72,
    })
  })

  it('does not touch the position for an op without a shift', async () => {
    seedTable(table3())
    const h = makeHarness()
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'resizeCol',
        colId: store.get(TABLE_ID).props.table.cols[0].id,
        width: 200,
      },
    })
    expect(store.get(TABLE_ID).positionX).toBe(0)
    expect(h.broadcast[0].payload).toMatchObject({ positionX: 0, positionY: 0 })
  })

  it('rejects a malformed op payload', async () => {
    seedTable(table3())
    const h = makeHarness()
    expect(
      await call(h, 'element:table-op', {
        elementId: TABLE_ID,
        op: { type: 'nope' },
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })
})

describe('element:table-op expect (undo contested check)', () => {
  it('applies the op while the cell still holds the expected text', async () => {
    const table = table3()
    const [row] = table.rows
    const [col] = table.cols
    seedTable({
      ...table,
      cells: { [cellKey(row.id, col.id)]: { text: 'new' } },
    })
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'setCellText', rowId: row.id, colId: col.id, text: 'old' },
      expect: [{ rowId: row.id, colId: col.id, text: 'new' }],
    })
    expect(res.ok).toBe(true)
    const stored = store.get(TABLE_ID).props.table as CanvasTable
    expect(stored.cells[cellKey(row.id, col.id)].text).toBe('old')
  })

  it('refuses, and changes nothing, when someone edited the cell since', async () => {
    const table = table3()
    const [row] = table.rows
    const [col] = table.cols
    seedTable({
      ...table,
      cells: { [cellKey(row.id, col.id)]: { text: 'theirs' } },
    })
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'setCellText', rowId: row.id, colId: col.id, text: 'old' },
      expect: [{ rowId: row.id, colId: col.id, text: 'new' }],
    })
    expect(res).toMatchObject({ ok: false, code: 'REVISION_MISMATCH' })
    expect(store.get(TABLE_ID).revision).toBe(1)
    expect(h.broadcast).toHaveLength(0)
  })

  it('is not disturbed by an edit to a different cell', async () => {
    const table = table3()
    const [row] = table.rows
    const [colA, colB] = table.cols
    seedTable({
      ...table,
      cells: {
        [cellKey(row.id, colA.id)]: { text: 'mine' },
        [cellKey(row.id, colB.id)]: { text: 'theirs' },
      },
    })
    const h = makeHarness()
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'setCellText', rowId: row.id, colId: colA.id, text: '' },
      expect: [{ rowId: row.id, colId: colA.id, text: 'mine' }],
    })
    expect(res.ok).toBe(true)
    const stored = store.get(TABLE_ID).props.table as CanvasTable
    expect(stored.cells[cellKey(row.id, colB.id)].text).toBe('theirs')
  })
})

describe('element:table-op expectLayout (undo contested check)', () => {
  it('refuses an undo of a row resize after someone resized the row again', async () => {
    const table = table3()
    seedTable(table)
    const rowId = table.rows[0].id
    const h = makeHarness()
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'resizeRow', rowId, height: 120 },
    })
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'resizeRow', rowId, height: 40 },
      expectLayout: { rows: [{ id: rowId, height: 80 }] },
    })
    expect(res).toMatchObject({ ok: false, code: 'REVISION_MISMATCH' })
    expect(store.get(TABLE_ID).props.table.rows[0].height).toBe(120)
  })

  it('refuses the undo of a row insert once a collaborator typed in a later column', async () => {
    const table = table3()
    seedTable(table)
    const h = makeHarness()
    const rowId = 'new-row'
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'insertRow',
        afterRowId: null,
        row: { id: rowId, height: 40 },
      },
    })
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: {
        type: 'insertCol',
        afterColId: null,
        col: { id: 'late', width: 120 },
      },
    })
    await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'setCellText', rowId, colId: 'late', text: 'keep' },
    })
    const res = await call(h, 'element:table-op', {
      elementId: TABLE_ID,
      op: { type: 'removeRow', rowId },
      expectLayout: { blankRowId: rowId },
    })
    expect(res).toMatchObject({ ok: false, code: 'REVISION_MISMATCH' })
    expect(
      store.get(TABLE_ID).props.table.cells[cellKey(rowId, 'late')].text,
    ).toBe('keep')
  })
})

describe('element:sync', () => {
  it('returns the whole stored element, to a viewer as well', async () => {
    seedTable(table3())
    vi.mocked(requireCanvasBoardRole).mockResolvedValue(true)
    const h = makeHarness()
    const res = await call(h, 'element:sync', { elementId: TABLE_ID })
    expect(res.ok).toBe(true)
    expect(res.entity).toMatchObject({ id: TABLE_ID, revision: 1 })
    expect(res.entity.props.table.rows).toHaveLength(3)
  })

  it('refuses an element of another board', async () => {
    seedTable(table3())
    store.get(TABLE_ID).boardId = '99999999-9999-4999-8999-999999999999'
    const h = makeHarness()
    const res = await call(h, 'element:sync', { elementId: TABLE_ID })
    expect(res.ok).toBe(false)
  })
})

describe('element:update on a table', () => {
  it('rejects a props change but allows moving it', async () => {
    const table = table3()
    seedTable(table)
    const h = makeHarness()
    const rejected = await call(h, 'element:update', {
      elementId: TABLE_ID,
      props: { kind: 'table', table },
    })
    expect(rejected).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(updateCanvasElement).not.toHaveBeenCalled()
    const moved = await call(h, 'element:update', {
      elementId: TABLE_ID,
      positionX: 500,
    })
    expect(moved.ok).toBe(true)
  })

  it('drops a width or height, so the stored size always follows the grid', async () => {
    seedTable(table3())
    const h = makeHarness()
    const res = await call(h, 'element:update', {
      elementId: TABLE_ID,
      positionX: 500,
      width: 999,
      height: 999,
    })
    expect(res.ok).toBe(true)
    expect(store.get(TABLE_ID)).toMatchObject({
      positionX: 500,
      width: 360,
      height: 120,
    })
    expect(h.broadcast[0].payload).not.toHaveProperty('width')
  })
})

describe('element:create for a table', () => {
  it('derives width and height from the grid', async () => {
    const { createCanvasElement } = await import('@/data/canvas-element')
    vi.mocked(createCanvasElement).mockImplementation((data: any) =>
      Promise.resolve({ ...data, id: TABLE_ID, revision: 1 }),
    )
    const { nextCanvasZIndex } = await import('@/data/canvas-element')
    vi.mocked(nextCanvasZIndex).mockResolvedValue(1)
    const h = makeHarness()
    const table = createTable(2, 2, () => `id-${++seq}`)
    const res: CanvasAckResult = await call(h, 'element:create', {
      kind: 'table',
      positionX: 0,
      positionY: 0,
      width: 5,
      height: 5,
      props: { kind: 'table', table },
    })
    expect(res.ok).toBe(true)
    expect(vi.mocked(createCanvasElement).mock.calls[0][0]).toMatchObject({
      width: 240,
      height: 80,
    })
  })
})

describe('element:table-op — group frame refit', () => {
  const GROUP_ID = '55555555-5555-4555-8555-555555555555'

  beforeEach(() => {
    vi.useFakeTimers()
    globalThis.__lizCanvasGroupRefits = undefined
    globalThis.__lizCanvasBoardWrites = undefined
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A group whose frame holds the 360x120 table at the origin, padding 24. */
  function seedGroup() {
    store.set(GROUP_ID, {
      ...structuredClone(store.get(TABLE_ID)),
      id: GROUP_ID,
      kind: 'group',
      positionX: -24,
      positionY: -24,
      width: 408,
      height: 168,
      props: { kind: 'group', childIds: [TABLE_ID] },
      revision: 1,
    })
    vi.mocked(canvasBoardHasGroups).mockResolvedValue(true)
  }

  function appendRow(table: CanvasTable) {
    return {
      type: 'insertRow',
      afterRowId: table.rows[2].id,
      row: { id: 'row-new', height: 200 },
    }
  }

  it('grows the frame of a group whose table grew, and announces it', async () => {
    const table = table3()
    seedTable(table)
    seedGroup()
    const h = makeHarness()

    await h.handlers['element:table-op'](
      { elementId: TABLE_ID, op: appendRow(table) },
      () => {},
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)

    const tableRow = store.get(TABLE_ID)
    const group = store.get(GROUP_ID)
    expect(group.positionY + group.height).toBe(
      tableRow.positionY + tableRow.height + 24,
    )
    expect(group.revision).toBe(2)
    expect(h.broadcast).toContainEqual({
      event: 'element:updated',
      payload: expect.objectContaining({
        elementId: GROUP_ID,
        height: group.height,
      }),
    })
  })

  it('refits after an undo or redo op (expectLayout) too', async () => {
    const table = table3()
    seedTable(table)
    seedGroup()
    const h = makeHarness()

    await h.handlers['element:table-op'](
      {
        elementId: TABLE_ID,
        op: appendRow(table),
        expectLayout: {
          rows: table.rows.map((row) => ({ id: row.id, height: row.height })),
          cols: table.cols.map((col) => ({ id: col.id, width: col.width })),
          headerRow: table.headerRow,
        },
      },
      () => {},
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)

    const tableRow = store.get(TABLE_ID)
    const group = store.get(GROUP_ID)
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)
    expect(group.positionY + group.height).toBe(
      tableRow.positionY + tableRow.height + 24,
    )
    expect(group.revision).toBe(2)
  })
})
