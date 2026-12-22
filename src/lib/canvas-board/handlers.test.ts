// src/lib/canvas-board/handlers.test.ts
// Tests for the canvas element socket handlers (Wave 4, step 14).
//
// These drive the REAL `registerCanvasElementHandlers`. That is a deliberate
// departure from src/routes/api/collaboration.test.ts, which reimplements the
// shape handler bodies in the test file because
// `setupCollaborationEventHandlers` is not exported — a suite that goes green
// when the source and the copy disagree. Exporting the canvas registrar costs
// nothing and makes these assertions about the shipped code.
//
// Only the data layer and the RBAC guard are mocked. The Zod schemas are the
// real ones, so the validation cases below fail for the reason they claim to.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerCanvasElementHandlers } from './handlers'
import { GROUP_REFIT_SETTLE_MS } from './group-refit'
import type { CanvasAckResult, CanvasSocket } from './handlers'
import type * as CanvasElementModule from '@/data/canvas-element'
import {
  RevisionMismatchError,
  canvasBoardHasGroups,
  createCanvasElement,
  deleteCanvasElement,
  findCanvasElementById,
  findCanvasElementsByBoard,
  nextCanvasZIndex,
  updateCanvasElement,
} from '@/data/canvas-element'
import { AlreadyExistsError } from '@/data/already-exists'
import { requireCanvasBoardRole } from '@/lib/auth/require-role'
import { DEFAULT_ELEMENT_STYLE } from '@/lib/canvas-engine/scene'

vi.mock('@/data/canvas-element', async () => {
  const actual = await vi.importActual<typeof CanvasElementModule>(
    '@/data/canvas-element',
  )
  return {
    // The real `RevisionMismatchError` class, so `instanceof` checks in the
    // handler match what these tests throw — a mocked class here would make
    // the handler's `error instanceof RevisionMismatchError` branch silently
    // fall through to the generic error path.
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
const OTHER_BOARD_ID = '22222222-2222-4222-8222-222222222222'
const ELEMENT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = 'user-canvas-001'

interface Harness {
  socket: CanvasSocket
  handlers: Record<string, (data: any, cb?: any) => Promise<void>>
  emitted: Array<{ event: string; payload: any }>
  broadcast: Array<{ event: string; payload: any }>
  disconnected: boolean
}

function makeHarness(
  sessionExpiresAt = Date.now() + 60_000,
  userId = USER_ID,
): Harness {
  const handlers: Harness['handlers'] = {}
  const emitted: Harness['emitted'] = []
  const broadcast: Harness['broadcast'] = []
  const harness = {
    handlers,
    emitted,
    broadcast,
    disconnected: false,
  } as Harness

  harness.socket = {
    data: { userId, sessionExpiresAt },
    on: (event, handler) => {
      handlers[event] = handler as any
    },
    emit: (event, payload) => {
      emitted.push({ event, payload })
    },
    broadcast: {
      emit: (event, payload) => {
        broadcast.push({ event, payload })
      },
    },
    disconnect: () => {
      harness.disconnected = true
    },
  }

  registerCanvasElementHandlers(harness.socket, BOARD_ID, userId)
  return harness
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: ELEMENT_ID,
    boardId: BOARD_ID,
    kind: 'rectangle' as const,
    positionX: 10,
    positionY: 20,
    width: 100,
    height: 50,
    rotation: 0,
    zIndex: 0,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE },
    props: { kind: 'rectangle' as const },
    revision: 1,
    createdAt: new Date('2026-08-24T10:00:00Z'),
    updatedAt: new Date('2026-08-24T11:00:00Z'),
    ...overrides,
  }
}

const VALID_CREATE = {
  kind: 'rectangle',
  positionX: 10,
  positionY: 20,
  width: 100,
  height: 50,
  props: { kind: 'rectangle' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireCanvasBoardRole).mockResolvedValue(false)
  vi.mocked(nextCanvasZIndex).mockResolvedValue(7)
  vi.mocked(canvasBoardHasGroups).mockResolvedValue(false)
})

describe('canvas handlers — authorisation', () => {
  it.each(['element:create', 'element:update', 'element:delete'])(
    'requires EDITOR on %s, exactly as the shape mutations do',
    async (event) => {
      const h = makeHarness()
      await h.handlers[event]({ elementId: ELEMENT_ID, ...VALID_CREATE })
      expect(requireCanvasBoardRole).toHaveBeenCalledWith(
        expect.anything(),
        BOARD_ID,
        event,
        'EDITOR',
      )
    },
  )

  it.each(['element:create', 'element:update', 'element:delete'])(
    'denies %s with FORBIDDEN and writes nothing when the role check fails',
    async (event) => {
      vi.mocked(requireCanvasBoardRole).mockResolvedValue(true)
      const h = makeHarness()
      const cb = vi.fn()
      await h.handlers[event]({ elementId: ELEMENT_ID, ...VALID_CREATE }, cb)

      expect(cb).toHaveBeenCalledWith({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Insufficient permission',
      })
      expect(createCanvasElement).not.toHaveBeenCalled()
      expect(updateCanvasElement).not.toHaveBeenCalled()
      expect(deleteCanvasElement).not.toHaveBeenCalled()
      expect(h.broadcast).toHaveLength(0)
    },
  )

  it.each(['element:create', 'element:update', 'element:delete'])(
    'rejects %s on an expired session, before the role check',
    async (event) => {
      const h = makeHarness(Date.now() - 1)
      const cb = vi.fn()
      await h.handlers[event]({ elementId: ELEMENT_ID, ...VALID_CREATE }, cb)

      expect(cb).toHaveBeenCalledWith({
        ok: false,
        code: 'SESSION_EXPIRED',
        message: 'Session expired',
      })
      expect(h.disconnected).toBe(true)
      expect(requireCanvasBoardRole).not.toHaveBeenCalled()
      expect(createCanvasElement).not.toHaveBeenCalled()
      expect(updateCanvasElement).not.toHaveBeenCalled()
      expect(deleteCanvasElement).not.toHaveBeenCalled()
    },
  )
})

describe('element:create', () => {
  it('persists the element and broadcasts element:created with createdBy', async () => {
    const record = makeRecord()
    vi.mocked(createCanvasElement).mockResolvedValue(record)
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:create'](VALID_CREATE, cb)

    expect(createCanvasElement).toHaveBeenCalledTimes(1)
    expect(h.broadcast).toEqual([
      { event: 'element:created', payload: { ...record, createdBy: USER_ID } },
    ])
    expect(cb).toHaveBeenCalledWith({ ok: true, entity: record })
  })

  describe('agent colour default', () => {
    async function createWith(payload: Record<string, unknown>) {
      vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
      const h = makeHarness()
      await h.handlers['element:create'](payload, vi.fn())
      return vi.mocked(createCanvasElement).mock.calls[0][0] as any
    }

    it('colours a diamond with no style by its kind', async () => {
      const input = await createWith({
        ...VALID_CREATE,
        kind: 'diamond',
        props: { kind: 'diamond' },
      })
      expect(input.style.fill).toBe('#6e56cf')
      expect(input.style.stroke).toBe('#6e56cf')
    })

    it.each([
      ['rectangle', '#0090ff'],
      ['ellipse', '#30a46c'],
      ['triangle', '#f76b15'],
    ])('colours a %s as %s', async (kind, value) => {
      const input = await createWith({
        ...VALID_CREATE,
        kind,
        props: { kind },
        style: {},
      })
      expect(input.style.fill).toBe(value)
      expect(input.style.stroke).toBe(value)
    })

    it('keeps a fill the caller named, and its stroke default', async () => {
      const input = await createWith({
        ...VALID_CREATE,
        style: { fill: '#00a2c7' },
      })
      expect(input.style.fill).toBe('#00a2c7')
      expect(input.style.stroke).toBe(DEFAULT_ELEMENT_STYLE.stroke)
    })

    it('keeps a stroke the caller named when it names no fill', async () => {
      const input = await createWith({
        ...VALID_CREATE,
        style: { stroke: '#ff0000', strokeWidth: 4 },
      })
      expect(input.style.fill).toBe('#0090ff')
      expect(input.style.stroke).toBe('#ff0000')
      expect(input.style.strokeWidth).toBe(4)
    })

    it('colours a create with an id and no fill by its kind (an MCP shape)', async () => {
      const input = await createWith({ ...VALID_CREATE, id: ELEMENT_ID })
      expect(input.id).toBe(ELEMENT_ID)
      expect(input.style.fill).toBe('#0090ff')
      expect(input.style.stroke).toBe('#0090ff')
    })

    it('keeps the stored style of an id create exactly (undo, paste)', async () => {
      const stored = {
        ...DEFAULT_ELEMENT_STYLE,
        fill: '#e5484d',
        stroke: '#1c2024',
        strokeWidth: 3,
      }
      const input = await createWith({
        ...VALID_CREATE,
        kind: 'ellipse',
        props: { kind: 'ellipse' },
        id: ELEMENT_ID,
        style: stored,
      })
      expect(input.style).toEqual(stored)
    })

    it('leaves a text element untouched', async () => {
      const input = await createWith({
        ...VALID_CREATE,
        kind: 'text',
        props: { kind: 'text' },
      })
      expect(input.style).toBeUndefined()
    })
  })

  it('acks ALREADY_EXISTS when the id is already an element of this board', async () => {
    vi.mocked(createCanvasElement).mockRejectedValue(
      new AlreadyExistsError(
        'A canvas element with this id already exists on this whiteboard',
      ),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:create']({ ...VALID_CREATE, id: ELEMENT_ID }, cb)

    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'ALREADY_EXISTS',
      message:
        'A canvas element with this id already exists on this whiteboard',
    })
    expect(h.broadcast).toEqual([])
  })

  it('acks the generic VALIDATION_ERROR for any other create failure', async () => {
    vi.mocked(createCanvasElement).mockRejectedValue(
      new Error('Failed to create canvas element'),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:create']({ ...VALID_CREATE, id: ELEMENT_ID }, cb)

    expect(cb.mock.calls[0][0].code).toBe('VALIDATION_ERROR')
  })

  it('takes zIndex from the server, never from the payload', async () => {
    // The client computes its z-index from a local scene that is stale the
    // moment a collaborator adds anything, so two clients drawing at once
    // would both claim the same top slot.
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, zIndex: 999 },
      vi.fn(),
    )

    expect(nextCanvasZIndex).toHaveBeenCalledWith(BOARD_ID)
    expect(vi.mocked(createCanvasElement).mock.calls[0][0].zIndex).toBe(7)
  })

  it('honours a caller-supplied zIndex when restoring with an explicit id (undo)', async () => {
    // "Canvas Undo Restores Deleted Elements Faithfully" names stacking order
    // explicitly. Restoring a deleted element must land it back at its
    // original zIndex, not on top of the board.
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, id: ELEMENT_ID, zIndex: 3 },
      vi.fn(),
    )

    expect(nextCanvasZIndex).not.toHaveBeenCalled()
    expect(vi.mocked(createCanvasElement).mock.calls[0][0].zIndex).toBe(3)
    expect(vi.mocked(createCanvasElement).mock.calls[0][0].id).toBe(ELEMENT_ID)
  })

  it('still computes zIndex server-side for a restore that omits it', async () => {
    // A well-formed restore always sends both id and zIndex, but a payload
    // that sends only `id` must not fall through to trusting some OTHER
    // stale value — it still gets a fresh top-of-stack slot.
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, id: ELEMENT_ID },
      vi.fn(),
    )

    expect(nextCanvasZIndex).toHaveBeenCalledWith(BOARD_ID)
    expect(vi.mocked(createCanvasElement).mock.calls[0][0].zIndex).toBe(7)
  })

  it('honours a caller-supplied minRevision when restoring with an explicit id (Hermes review, W-C)', async () => {
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, id: ELEMENT_ID, zIndex: 3, minRevision: 4 },
      vi.fn(),
    )

    expect(vi.mocked(createCanvasElement).mock.calls[0][0].minRevision).toBe(4)
  })

  it('strips minRevision from a payload without an explicit id (no privileged path)', async () => {
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, minRevision: 999 },
      vi.fn(),
    )

    expect(
      vi.mocked(createCanvasElement).mock.calls[0][0].minRevision,
    ).toBeUndefined()
  })

  it('takes boardId from the namespace, never from the payload', async () => {
    // The payload is client-controlled. A create naming another board must
    // still be written to the board this socket was authorised for — the role
    // check above proved access to BOARD_ID and to nothing else.
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, boardId: OTHER_BOARD_ID },
      vi.fn(),
    )

    expect(vi.mocked(createCanvasElement).mock.calls[0][0].boardId).toBe(
      BOARD_ID,
    )
  })

  it('rejects a kind/props.kind mismatch without writing', async () => {
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:create'](
      { ...VALID_CREATE, kind: 'text', props: { kind: 'rectangle' } },
      cb,
    )

    expect(createCanvasElement).not.toHaveBeenCalled()
    expect(h.broadcast).toHaveLength(0)
    expect(cb.mock.calls[0][0].ok).toBe(false)
    expect(cb.mock.calls[0][0].code).toBe('VALIDATION_ERROR')
  })

  it('does not broadcast when the write throws', async () => {
    vi.mocked(createCanvasElement).mockRejectedValue(new Error('disk on fire'))
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:create'](VALID_CREATE, cb)

    expect(h.broadcast).toHaveLength(0)
    expect(cb.mock.calls[0][0]).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
    })
  })
})

describe('element:update', () => {
  it('updates and broadcasts element:updated with updatedAt and updatedBy', async () => {
    const existing = makeRecord()
    const updated = makeRecord({
      positionX: 99,
      updatedAt: new Date('2026-08-24T12:00:00Z'),
    })
    vi.mocked(findCanvasElementById).mockResolvedValue(existing)
    vi.mocked(updateCanvasElement).mockResolvedValue(updated)
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 99 },
      cb,
    )

    expect(updateCanvasElement).toHaveBeenCalledWith(
      ELEMENT_ID,
      { positionX: 99 },
      undefined,
    )
    expect(h.broadcast[0].event).toBe('element:updated')
    expect(h.broadcast[0].payload).toMatchObject({
      elementId: ELEMENT_ID,
      positionX: 99,
      updatedAt: updated.updatedAt,
      revision: updated.revision,
      updatedBy: USER_ID,
    })
    expect(cb).toHaveBeenCalledWith({ ok: true, entity: updated })
  })

  it('forwards expectedRevision as a conditional-write guard', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(
      makeRecord({ revision: 2 }),
    )
    const h = makeHarness()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 99, expectedRevision: 1 },
      vi.fn(),
    )

    expect(updateCanvasElement).toHaveBeenCalledWith(
      ELEMENT_ID,
      { positionX: 99 },
      1,
    )
  })

  it('never forwards expectedRevision into the update patch', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, width: 42, expectedRevision: 1 },
      vi.fn(),
    )

    expect(vi.mocked(updateCanvasElement).mock.calls[0][1]).not.toHaveProperty(
      'expectedRevision',
    )
  })

  it('replies REVISION_MISMATCH without a generic error when the target is contested', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockRejectedValue(
      new RevisionMismatchError(ELEMENT_ID, 2, 1),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 99, expectedRevision: 1 },
      cb,
    )

    expect(h.broadcast).toHaveLength(0)
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'REVISION_MISMATCH',
      message: expect.stringContaining(ELEMENT_ID),
    })
    // Not funnelled through the generic UPDATE_FAILED path — contention is
    // not a fault.
    expect(h.emitted.some((e) => e.event === 'error')).toBe(false)
  })

  it('refuses an element belonging to another board (IDOR)', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(
      makeRecord({ boardId: OTHER_BOARD_ID }),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 99 },
      cb,
    )

    expect(updateCanvasElement).not.toHaveBeenCalled()
    expect(h.broadcast).toHaveLength(0)
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Canvas element not found on this board',
    })
  })

  it('returns NOT_FOUND for an unknown element', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(null)
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 9 },
      cb,
    )

    expect(updateCanvasElement).not.toHaveBeenCalled()
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Canvas element not found on this board',
    })
  })

  it('answers identically for an unknown id and a foreign one (no oracle)', async () => {
    // The implementation notes claim this refusal is generic so a caller
    // cannot tell "exists elsewhere" from "does not exist". Distinct codes
    // would let any editor on any board probe an id and learn whether it
    // exists somewhere in the instance. This is that claim, checked.
    vi.mocked(findCanvasElementById).mockResolvedValue(null)
    const unknownHarness = makeHarness()
    const unknown = vi.fn()
    await unknownHarness.handlers['element:update'](
      { elementId: ELEMENT_ID, width: 5 },
      unknown,
    )

    vi.mocked(findCanvasElementById).mockResolvedValue(
      makeRecord({ boardId: OTHER_BOARD_ID }),
    )
    const foreignHarness = makeHarness()
    const foreign = vi.fn()
    await foreignHarness.handlers['element:update'](
      { elementId: ELEMENT_ID, width: 5 },
      foreign,
    )

    expect(foreign.mock.calls[0][0]).toEqual(unknown.mock.calls[0][0])
    expect(foreignHarness.emitted[0].payload).toEqual(
      unknownHarness.emitted[0].payload,
    )
  })

  it('rejects a non-uuid elementId before touching the database', async () => {
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update']({ elementId: 'not-a-uuid' }, cb)

    expect(findCanvasElementById).not.toHaveBeenCalled()
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Invalid element:update payload',
    })
  })

  it('never forwards elementId into the update patch', async () => {
    // `updateCanvasElementSchema` has no `elementId`; leaking it through would
    // make the parse fail on a payload that is actually valid.
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, width: 42 },
      vi.fn(),
    )

    expect(vi.mocked(updateCanvasElement).mock.calls[0][1]).not.toHaveProperty(
      'elementId',
    )
  })
})

describe('group frame refit after a write', () => {
  const GROUP_ID = '44444444-4444-4444-8444-444444444444'

  beforeEach(() => {
    vi.useFakeTimers()
    globalThis.__lizCanvasGroupRefits = undefined
    globalThis.__lizCanvasBoardWrites = undefined
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Let the board's writes settle so the scheduled refit runs. */
  const settle = () => vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS)

  /** A group whose 200x120 frame at the origin holds ELEMENT_ID's old spot. */
  function groupRecord(overrides: Record<string, unknown> = {}) {
    return makeRecord({
      id: GROUP_ID,
      kind: 'group',
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 120,
      props: { kind: 'group', childIds: [ELEMENT_ID] },
      revision: 5,
      ...overrides,
    })
  }

  /** The board after ELEMENT_ID moved to y=500, below the frame. */
  function boardWithMemberBelow() {
    const moved = makeRecord({ positionY: 500, revision: 2 })
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(canvasBoardHasGroups).mockResolvedValue(true)
    vi.mocked(findCanvasElementsByBoard).mockResolvedValue([
      moved,
      groupRecord(),
    ])
    const grown = groupRecord({
      positionX: -14,
      height: 574,
      width: 214,
      revision: 6,
    })
    vi.mocked(updateCanvasElement).mockImplementation((id) =>
      Promise.resolve(id === GROUP_ID ? grown : moved),
    )
    return { moved, grown }
  }

  it('grows the frame a forward update pushed a member out of and sends it to every client', async () => {
    const { grown } = boardWithMemberBelow()
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionY: 500 },
      cb,
    )
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
    await settle()

    // Member box 10,500 100x50 plus 24 padding, unioned with the old frame.
    expect(updateCanvasElement).toHaveBeenCalledWith(
      GROUP_ID,
      { positionX: -14, positionY: 0, width: 214, height: 574 },
      5,
    )
    const refit = {
      elementId: GROUP_ID,
      positionX: -14,
      positionY: 0,
      width: 214,
      height: 574,
      revision: grown.revision,
      updatedBy: USER_ID,
    }
    expect(h.emitted).toContainEqual({
      event: 'element:updated',
      payload: expect.objectContaining(refit),
    })
    expect(h.broadcast).toContainEqual({
      event: 'element:updated',
      payload: expect.objectContaining(refit),
    })
  })

  it('refits once, after the last write of a burst, never between its writes', async () => {
    boardWithMemberBelow()
    const h = makeHarness()

    // One gesture: several writes in quick succession.
    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionY: 500 },
      vi.fn(),
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS - 10)
    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 10 },
      vi.fn(),
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS - 10)
    expect(canvasBoardHasGroups).not.toHaveBeenCalled()

    await settle()
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)
  })

  it('schedules a refit for an undo write (expectedRevision), and an undo write moves a scheduled refit back', async () => {
    boardWithMemberBelow()
    const h = makeHarness()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionY: 500, expectedRevision: 1 },
      vi.fn(),
    )
    await settle()
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionY: 500 },
      vi.fn(),
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS - 10)
    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionY: 500, expectedRevision: 2 },
      vi.fn(),
    )
    await vi.advanceTimersByTimeAsync(GROUP_REFIT_SETTLE_MS - 10)
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)
    await settle()
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(2)
  })

  describe('undo and redo against a stored board', () => {
    const N_ID = '55555555-5555-4555-8555-555555555555'
    const USER_B = 'user-canvas-002'

    /**
     * A stateful stand-in for the data layer: each update bumps the row's
     * revision and refuses a stale `expectedRevision`, as SQLite does.
     * G (revision 5) holds M (ELEMENT_ID) at 10,20 and N at 10,40, each
     * 100x50, with 24 padding.
     */
    function storedBoard() {
      const rows = new Map<string, ReturnType<typeof makeRecord>>([
        [ELEMENT_ID, makeRecord({ positionY: 20, revision: 1 })],
        [N_ID, makeRecord({ id: N_ID, positionY: 40, revision: 1 })],
        [
          GROUP_ID,
          groupRecord({
            positionX: -14,
            positionY: -4,
            width: 148,
            height: 118,
            props: { kind: 'group', childIds: [ELEMENT_ID, N_ID] },
          }),
        ],
      ])
      vi.mocked(canvasBoardHasGroups).mockResolvedValue(true)
      vi.mocked(findCanvasElementById).mockImplementation((id) =>
        Promise.resolve((rows.get(id) ?? null) as any),
      )
      vi.mocked(findCanvasElementsByBoard).mockImplementation(() =>
        Promise.resolve([...rows.values()] as any),
      )
      vi.mocked(updateCanvasElement).mockImplementation(
        (id, patch, expectedRevision) => {
          const row = rows.get(id)!
          if (
            expectedRevision !== undefined &&
            expectedRevision !== row.revision
          ) {
            return Promise.reject(
              new RevisionMismatchError(id, row.revision, expectedRevision),
            )
          }
          const next = {
            ...row,
            ...(patch as Record<string, unknown>),
            revision: row.revision + 1,
          } as typeof row
          rows.set(id, next)
          return Promise.resolve(next as any)
        },
      )
      return rows
    }

    /** One `element:update` through `h`, resolved to its ack. */
    async function write(h: Harness, data: Record<string, unknown>) {
      const cb = vi.fn()
      await h.handlers['element:update'](data, cb)
      return cb.mock.calls[0][0] as CanvasAckResult
    }

    it("refits a frame an undo restored around another user's member", async () => {
      const rows = storedBoard()
      const a = makeHarness()
      const b = makeHarness(Date.now() + 60_000, USER_B)

      // 1. A drags M down; A's client grows G in the same gesture.
      await write(a, { elementId: GROUP_ID, height: 578 })
      await write(a, { elementId: ELEMENT_ID, positionY: 500 })
      await settle()
      // 2. B drags N into G's grown part. G already holds it.
      await write(b, { elementId: N_ID, positionY: 500 })
      await settle()
      const writesBeforeUndo = vi.mocked(updateCanvasElement).mock.calls.length
      expect(writesBeforeUndo).toBe(3)

      // 3. A undoes: G back to its small frame, M back up.
      expect(
        await write(a, {
          elementId: GROUP_ID,
          height: 118,
          expectedRevision: 6,
        }),
      ).toMatchObject({ ok: true })
      expect(
        await write(a, {
          elementId: ELEMENT_ID,
          positionY: 20,
          expectedRevision: 2,
        }),
      ).toMatchObject({ ok: true })
      await settle()

      // 4. The refit grows G around N (10,500 100x50) again.
      expect(vi.mocked(updateCanvasElement).mock.calls).toHaveLength(
        writesBeforeUndo + 3,
      )
      const g = rows.get(GROUP_ID)!
      expect(g.positionY + g.height).toBe(500 + 50 + 24)
      const refit = expect.objectContaining({
        elementId: GROUP_ID,
        height: g.height,
        revision: g.revision,
      })
      expect(a.emitted).toContainEqual({
        event: 'element:updated',
        payload: refit,
      })
      expect(a.broadcast).toContainEqual({
        event: 'element:updated',
        payload: refit,
      })
    })

    it("keeps a single user's undo then redo uncontested: the refit writes nothing", async () => {
      const rows = storedBoard()
      const a = makeHarness()

      await write(a, { elementId: GROUP_ID, height: 578 })
      await write(a, { elementId: ELEMENT_ID, positionY: 500 })
      await settle()

      // Undo, guarded by the revisions the forward writes produced.
      expect(
        await write(a, {
          elementId: GROUP_ID,
          height: 118,
          expectedRevision: 6,
        }),
      ).toMatchObject({ ok: true })
      expect(
        await write(a, {
          elementId: ELEMENT_ID,
          positionY: 20,
          expectedRevision: 2,
        }),
      ).toMatchObject({ ok: true })
      await settle()
      expect(rows.get(GROUP_ID)!.revision).toBe(7)

      // Redo, guarded by the revisions the undo produced.
      expect(
        await write(a, {
          elementId: GROUP_ID,
          height: 578,
          expectedRevision: 7,
        }),
      ).toMatchObject({ ok: true })
      expect(
        await write(a, {
          elementId: ELEMENT_ID,
          positionY: 500,
          expectedRevision: 3,
        }),
      ).toMatchObject({ ok: true })
      await settle()

      // Every settle checked the board; none wrote a frame.
      expect(canvasBoardHasGroups).toHaveBeenCalledTimes(3)
      expect(vi.mocked(updateCanvasElement).mock.calls).toHaveLength(6)
      expect(rows.get(GROUP_ID)!.revision).toBe(8)
      expect(a.emitted.filter((e) => e.event === 'element:updated')).toEqual([])
    })
  })

  it('writes nothing when every frame already fits', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(makeRecord())
    vi.mocked(canvasBoardHasGroups).mockResolvedValue(true)
    vi.mocked(findCanvasElementsByBoard).mockResolvedValue([
      makeRecord(),
      groupRecord({
        positionX: -100,
        positionY: -100,
        width: 900,
        height: 900,
      }),
    ])
    const h = makeHarness()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 10 },
      vi.fn(),
    )
    await settle()

    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)
    expect(updateCanvasElement).toHaveBeenCalledTimes(1)
    expect(h.emitted.filter((e) => e.event === 'element:updated')).toEqual([])
  })

  it('logs a refit failure and keeps the write acknowledged', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(makeRecord())
    vi.mocked(canvasBoardHasGroups).mockRejectedValue(new Error('disk'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:update'](
      { elementId: ELEMENT_ID, positionX: 10 },
      cb,
    )
    await settle()

    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
    expect(errors).toHaveBeenCalledWith(
      'Failed to refit canvas group frames:',
      expect.any(Error),
    )
    errors.mockRestore()
  })

  it('refits after a create and after an undo restore (minRevision)', async () => {
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](
      { ...VALID_CREATE, id: ELEMENT_ID, zIndex: 3, minRevision: 4 },
      vi.fn(),
    )
    await settle()
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(1)

    await h.handlers['element:create'](VALID_CREATE, vi.fn())
    await settle()
    expect(canvasBoardHasGroups).toHaveBeenCalledTimes(2)
  })
})

describe('element:delete', () => {
  it('deletes and broadcasts element:deleted with deletedBy', async () => {
    const existing = makeRecord()
    vi.mocked(findCanvasElementById).mockResolvedValue(existing)
    vi.mocked(deleteCanvasElement).mockResolvedValue(existing)
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:delete']({ elementId: ELEMENT_ID }, cb)

    expect(deleteCanvasElement).toHaveBeenCalledWith(ELEMENT_ID, undefined)
    expect(h.broadcast).toEqual([
      {
        event: 'element:deleted',
        payload: {
          elementId: ELEMENT_ID,
          revision: existing.revision,
          deletedBy: USER_ID,
        },
      },
    ])
    expect(cb).toHaveBeenCalledWith({
      ok: true,
      entity: {
        elementId: ELEMENT_ID,
        updatedAt: existing.updatedAt,
        revision: existing.revision,
      },
    })
  })

  it('forwards expectedRevision as a conditional-delete guard', async () => {
    const existing = makeRecord()
    vi.mocked(findCanvasElementById).mockResolvedValue(existing)
    vi.mocked(deleteCanvasElement).mockResolvedValue(existing)
    const h = makeHarness()

    await h.handlers['element:delete'](
      { elementId: ELEMENT_ID, expectedRevision: 1 },
      vi.fn(),
    )

    expect(deleteCanvasElement).toHaveBeenCalledWith(ELEMENT_ID, 1)
  })

  it('replies REVISION_MISMATCH without a generic error when the target is contested', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(deleteCanvasElement).mockRejectedValue(
      new RevisionMismatchError(ELEMENT_ID, 2, 1),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:delete'](
      { elementId: ELEMENT_ID, expectedRevision: 1 },
      cb,
    )

    expect(h.broadcast).toHaveLength(0)
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'REVISION_MISMATCH',
      message: expect.stringContaining(ELEMENT_ID),
    })
    expect(h.emitted.some((e) => e.event === 'error')).toBe(false)
  })

  it('refuses an element belonging to another board (IDOR)', async () => {
    vi.mocked(findCanvasElementById).mockResolvedValue(
      makeRecord({ boardId: OTHER_BOARD_ID }),
    )
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:delete']({ elementId: ELEMENT_ID }, cb)

    expect(deleteCanvasElement).not.toHaveBeenCalled()
    expect(h.broadcast).toHaveLength(0)
    expect((cb.mock.calls[0][0] as CanvasAckResult).ok).toBe(false)
  })

  it('rejects a non-uuid elementId before touching the database', async () => {
    const h = makeHarness()
    const cb = vi.fn()

    await h.handlers['element:delete']({ elementId: 'nope' }, cb)

    expect(findCanvasElementById).not.toHaveBeenCalled()
    expect(cb).toHaveBeenCalledWith({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Invalid element:delete payload',
    })
  })
})

describe('browser clients without an ack callback', () => {
  it('completes every handler when cb is undefined', async () => {
    // Browser clients emit without a callback; `cb?.()` everywhere is what
    // stops a missing ack from throwing inside the handler and skipping the
    // broadcast.
    vi.mocked(createCanvasElement).mockResolvedValue(makeRecord())
    vi.mocked(findCanvasElementById).mockResolvedValue(makeRecord())
    vi.mocked(updateCanvasElement).mockResolvedValue(makeRecord())
    vi.mocked(deleteCanvasElement).mockResolvedValue(makeRecord())
    const h = makeHarness()

    await h.handlers['element:create'](VALID_CREATE)
    await h.handlers['element:update']({ elementId: ELEMENT_ID, width: 5 })
    await h.handlers['element:delete']({ elementId: ELEMENT_ID })

    expect(h.broadcast.map((b) => b.event)).toEqual([
      'element:created',
      'element:updated',
      'element:deleted',
    ])
  })
})
