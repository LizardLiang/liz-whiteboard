import { describe, expect, it, vi } from 'vitest'
import { withGroupFit } from './group-fit-callbacks'
import type { CanvasEditCallbacks } from './use-canvas-input'
import type { CanvasElement, Scene } from '@/lib/canvas-engine/scene'
import { GROUP_FIT_PADDING } from '@/lib/canvas-engine/group-fit'
import { DEFAULT_ELEMENT_STYLE, sceneFrom } from '@/lib/canvas-engine/scene'
import { createTable, tableSize } from '@/lib/canvas-engine/table'

const P = GROUP_FIT_PADDING

function rect(id: string, x: number, y: number): CanvasElement {
  return {
    id,
    kind: 'rectangle',
    x,
    y,
    width: 100,
    height: 50,
    rotation: 0,
    zIndex: 2,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE },
  }
}

function group(
  id: string,
  frame: { x: number; y: number; width: number; height: number },
  childIds: Array<string>,
): CanvasElement {
  return {
    ...rect(id, 0, 0),
    ...frame,
    kind: 'group',
    zIndex: 0,
    group: { childIds },
  }
}

/** A member at 100,100 in a group fitted tightly around it. */
const FITTED = {
  x: 100 - P,
  y: 100 - P,
  width: 100 + 2 * P,
  height: 50 + 2 * P,
}

function harness(elements: Array<CanvasElement>) {
  let scene: Scene = sceneFrom(elements)
  const inner = {
    onUpdate: vi.fn(),
    onTableOp: vi.fn(),
    onClone: vi.fn(),
    onCreate: vi.fn(),
  } satisfies CanvasEditCallbacks
  const setScene = vi.fn((next: Scene | ((prev: Scene) => Scene)) => {
    scene = typeof next === 'function' ? next(scene) : next
  })
  const callbacks = withGroupFit(inner, () => scene, setScene)
  return { inner, callbacks, setScene, scene: () => scene }
}

describe('withGroupFit — onUpdate', () => {
  it('folds the grown frame into the same update, group first', () => {
    const member = rect('a', 100, 100)
    const frame = group('g', FITTED, ['a'])
    const h = harness([member, frame])
    const moved = { ...member, y: 600 }

    h.callbacks.onUpdate!([moved], [member], 'move')

    const [elements, before, gesture, fittedFrameIds] =
      h.inner.onUpdate.mock.calls[0]
    expect(gesture).toBe('move')
    expect(fittedFrameIds).toEqual(['g'])
    expect(elements.map((e: CanvasElement) => e.id)).toEqual(['g', 'a'])
    expect(elements[0]).toMatchObject({
      x: FITTED.x,
      y: FITTED.y,
      height: 600 + 50 + P - FITTED.y,
    })
    expect(before).toEqual([member, frame])
    // The frame grows on screen too: the recorder applies nothing itself.
    expect(h.scene().byId.get('g')!.height).toBe(600 + 50 + P - FITTED.y)
  })

  it('passes an edit that fits through unchanged', () => {
    const member = rect('a', 100, 100)
    const h = harness([member, group('g', FITTED, ['a'])])
    const elements = [{ ...member, text: 'renamed' }]

    h.callbacks.onUpdate!(elements, [member], 'move')

    expect(h.inner.onUpdate).toHaveBeenCalledWith(elements, [member], 'move')
    expect(h.setScene).not.toHaveBeenCalled()
  })

  it('grows a group the update itself carries (a member joining it)', () => {
    const loose = rect('b', 100, 400)
    const frame = group('g', FITTED, ['a'])
    const h = harness([rect('a', 100, 100), loose, frame])
    const joined = { ...frame, group: { childIds: ['a', 'b'] } }

    h.callbacks.onUpdate!([loose, joined], [loose, frame], 'move')

    const [elements, before, , fittedFrameIds] = h.inner.onUpdate.mock.calls[0]
    // The group is part of the edit itself, not added by the fit.
    expect(fittedFrameIds).toEqual([])
    expect(elements.map((e: CanvasElement) => e.id)).toEqual(['g', 'b'])
    expect(elements[0].group.childIds).toEqual(['a', 'b'])
    expect(elements[0].y + elements[0].height).toBe(400 + 50 + P)
    expect(before).toEqual([loose, frame])
  })

  it('grows nested groups outermost first in the update', () => {
    const member = rect('a', 100, 100)
    const inner = group('inner', FITTED, ['a'])
    const outer = group(
      'outer',
      {
        x: FITTED.x - P,
        y: FITTED.y - P,
        width: FITTED.width + 2 * P,
        height: FITTED.height + 2 * P,
      },
      ['inner'],
    )
    const h = harness([member, inner, outer])

    h.callbacks.onUpdate!([{ ...member, y: 600 }], [member], 'move')

    const [elements] = h.inner.onUpdate.mock.calls[0]
    expect(elements.map((e: CanvasElement) => e.id)).toEqual([
      'outer',
      'inner',
      'a',
    ])
  })
})

describe('withGroupFit — onTableOp', () => {
  it('passes the frames a growing table pushes out as groupUpdates', () => {
    let n = 0
    const table = createTable(2, 2, () => `id-${++n}`)
    const size = tableSize(table)
    const tableElement: CanvasElement = {
      ...rect('t', 100, 100),
      kind: 'table',
      ...size,
      table,
    }
    const frame = group(
      'g',
      {
        x: 100 - P,
        y: 100 - P,
        width: size.width + 2 * P,
        height: size.height + 2 * P,
      },
      ['t'],
    )
    const h = harness([tableElement, frame])
    const op = {
      type: 'insertRow',
      afterRowId: table.rows[1].id,
      row: { id: 'new-row', height: 200 },
    } as const

    h.callbacks.onTableOp!('t', op, table)

    const [id, sentOp, sentTable, groupUpdates] =
      h.inner.onTableOp.mock.calls[0]
    expect([id, sentOp, sentTable]).toEqual(['t', op, table])
    expect(groupUpdates).toHaveLength(1)
    expect(groupUpdates[0].before).toEqual(frame)
    expect(groupUpdates[0].after.height).toBeGreaterThan(frame.height)
  })
})

describe('withGroupFit — onTableOp from a left or top scale handle', () => {
  /**
   * A table at 1000,100 in a group fitted tightly around it, with the scene
   * still holding the drag preview: the table already scaled and moved to
   * where the op will put it.
   */
  function scaledFromAnchor(sx: number, sy: number, anchor: object) {
    let n = 0
    const table = createTable(2, 2, () => `id-${++n}`)
    const size = tableSize(table)
    const before: CanvasElement = {
      ...rect('t', 1000, 100),
      kind: 'table',
      ...size,
      table,
    }
    const preview: CanvasElement = {
      ...before,
      x: 1000 - (sx - 1) * size.width,
      y: 100 - (sy - 1) * size.height,
      width: sx * size.width,
      height: sy * size.height,
    }
    const frame = group(
      'g',
      {
        x: 1000 - P,
        y: 100 - P,
        width: size.width + 2 * P,
        height: size.height + 2 * P,
      },
      ['t'],
    )
    const h = harness([preview, frame])
    h.callbacks.onTableOp!(
      't',
      { type: 'scaleTable', sx, sy, ...anchor },
      table,
      [],
      before,
    )
    const groupUpdates = h.inner.onTableOp.mock.calls[0][3]
    return { size, after: groupUpdates[0].after as CanvasElement }
  }

  it('grows the frame left by the scale, once (anchorX right)', () => {
    const { size, after } = scaledFromAnchor(2, 1, { anchorX: 'right' })
    expect(after.x).toBe(1000 - size.width - P)
    expect(after.x + after.width).toBe(1000 + size.width + P)
  })

  it('grows the frame up by the scale, once (anchorY bottom)', () => {
    const { size, after } = scaledFromAnchor(1, 2, { anchorY: 'bottom' })
    expect(after.y).toBe(100 - size.height - P)
    expect(after.y + after.height).toBe(100 + size.height + P)
  })
})

describe('withGroupFit — onClone', () => {
  it('fits a copied group whose frame did not hold its copied members', () => {
    const copyMember = rect('a2', 100, 600)
    const copyGroup = group('g2', FITTED, ['a2'])
    const h = harness([])

    h.callbacks.onClone!([copyMember, copyGroup], 'paste')

    const [elements, source] = h.inner.onClone.mock.calls[0]
    expect(source).toBe('paste')
    expect(elements[0]).toBe(copyMember)
    expect(elements[1].y + elements[1].height).toBe(600 + 50 + P)
  })
})
