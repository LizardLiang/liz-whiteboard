import { describe, expect, it } from 'vitest'
import {
  GROUP_FIT_PADDING,
  GROUP_FIT_TOP_PADDING,
  MAX_GROUP_FRAME_SIZE,
  clampGroupFrame,
  fitGroups,
  groupContentBounds,
  membersFrame,
  requiredGroupFrame,
} from './group-fit'
import { connectorPathOf } from './hit-test'
import {
  DEFAULT_ELEMENT_STYLE,
  attachedEndpoint,
  freeEndpoint,
  sceneFrom,
  updateElement,
} from './scene'
import type { CanvasElement, ConnectorEndpoint, Scene } from './scene'

const P = GROUP_FIT_PADDING
const TOP = GROUP_FIT_TOP_PADDING

function rect(
  id: string,
  x: number,
  y: number,
  width = 100,
  height = 50,
): CanvasElement {
  return {
    id,
    kind: 'rectangle',
    x,
    y,
    width,
    height,
    rotation: 0,
    zIndex: 1,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE, cornerRadius: 0 },
  }
}

function group(
  id: string,
  frame: { x: number; y: number; width: number; height: number },
  childIds: Array<string>,
): CanvasElement {
  return {
    ...rect(id, frame.x, frame.y, frame.width, frame.height),
    kind: 'group',
    zIndex: 0,
    group: { childIds },
  }
}

function link(
  id: string,
  source: ConnectorEndpoint,
  target: ConnectorEndpoint,
): CanvasElement {
  return {
    ...rect(id, 0, 0, 1, 1),
    kind: 'connector',
    zIndex: 5,
    connector: { source, target, routing: 'straight' },
  }
}

/** The bounding box of a connector's drawn path. */
function pathBox(scene: Scene, id: string) {
  const path = connectorPathOf(scene, scene.byId.get(id)!)!
  const xs = path.map((point) => point.x)
  const ys = path.map((point) => point.y)
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  }
}

describe('groupContentBounds', () => {
  it('is the union of the direct members bounds', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 300, 200),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b']),
    ])
    expect(groupContentBounds(scene, 'g')).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 150,
    })
  })

  it('includes nested groups frames and their members, recursively', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('deep', 600, 700),
      // The inner frame reaches further left than any leaf member.
      group('inner', { x: 50, y: 650, width: 700, height: 150 }, ['deep']),
      group('outer', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'inner']),
    ])
    expect(groupContentBounds(scene, 'outer')).toEqual({
      x: 50,
      y: 100,
      width: 700,
      height: 700,
    })
  })

  it('counts a connector whose both ends are members, by its drawn path', () => {
    // Elbow path between two members routes beyond either box.
    const base = [
      rect('a', 100, 100),
      rect('b', 400, 400),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b']),
    ]
    const connector: CanvasElement = {
      ...link(
        'c',
        attachedEndpoint('a', { x: 0.5, y: 0 }),
        attachedEndpoint('b', { x: 0.5, y: 1 }),
      ),
      connector: {
        source: attachedEndpoint('a', { x: 0.5, y: 0 }),
        target: attachedEndpoint('b', { x: 0.5, y: 1 }),
        routing: 'elbow',
      },
    }
    const scene = sceneFrom([...base, connector])
    const box = pathBox(scene, 'c')
    const content = groupContentBounds(scene, 'g')!
    const withoutConnector = groupContentBounds(sceneFrom(base), 'g')!
    expect(content.x).toBeLessThanOrEqual(box.minX)
    expect(content.y).toBeLessThanOrEqual(box.minY)
    expect(content.x + content.width).toBeGreaterThanOrEqual(box.maxX)
    expect(content.y + content.height).toBeGreaterThanOrEqual(box.maxY)
    // The path really does leave the members' boxes, so the connector
    // changed the answer.
    expect(content).not.toEqual(withoutConnector)
  })

  it('counts a connector between members of a nested group in the outer group', () => {
    const connector: CanvasElement = {
      ...link('c', attachedEndpoint('a'), attachedEndpoint('b')),
      connector: {
        source: attachedEndpoint('a', { x: 0.5, y: 0 }),
        target: attachedEndpoint('b', { x: 0.5, y: 1 }),
        routing: 'elbow',
      },
    }
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 400, 400),
      group('inner', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b']),
      group('outer', { x: 0, y: 0, width: 10, height: 10 }, ['inner']),
      connector,
    ])
    const box = pathBox(scene, 'c')
    const content = groupContentBounds(scene, 'outer')!
    expect(content.y).toBeLessThanOrEqual(box.minY)
    expect(content.y + content.height).toBeGreaterThanOrEqual(box.maxY)
  })

  it('excludes a connector with one end attached outside the group', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 300, 100),
      rect('outside', 2000, 2000),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b']),
      link('c', attachedEndpoint('a'), attachedEndpoint('outside')),
    ])
    expect(groupContentBounds(scene, 'g')).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 50,
    })
  })

  it('excludes a connector with one free end', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 300, 100),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b']),
      link('c', attachedEndpoint('a'), freeEndpoint({ x: 5000, y: 5000 })),
    ])
    expect(groupContentBounds(scene, 'g')).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 50,
    })
  })

  it('never reads a member connector placeholder box', () => {
    // A connector listed in childIds with a far-away placeholder box.
    const connector = {
      ...link('c', attachedEndpoint('a'), attachedEndpoint('b')),
      x: -9000,
      y: -9000,
    }
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 300, 100),
      connector,
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'b', 'c']),
    ])
    expect(groupContentBounds(scene, 'g')!.x).toBe(100)
  })

  it('is null for an empty group and ignores ids that name nothing', () => {
    const scene = sceneFrom([
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['ghost']),
    ])
    expect(groupContentBounds(scene, 'g')).toBeNull()
  })

  it('stops on a membership cycle', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g1', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'g2']),
      group('g2', { x: 0, y: 0, width: 10, height: 10 }, ['g1']),
    ])
    expect(groupContentBounds(scene, 'g1')).not.toBeNull()
  })
})

describe('requiredGroupFrame', () => {
  it('pads the content on every side', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a']),
    ])
    expect(requiredGroupFrame(scene, 'g')).toEqual({
      x: 100 - P,
      y: 100 - TOP,
      width: 100 + 2 * P,
      height: 50 + TOP + P,
    })
  })
})

describe('membersFrame', () => {
  it('is the padded frame a new group around these members needs', () => {
    const scene = sceneFrom([rect('a', 100, 100), rect('b', 300, 200)])
    expect(membersFrame(scene, ['a', 'b'])).toEqual({
      x: 100 - P,
      y: 100 - TOP,
      width: 300 + 2 * P,
      height: 150 + TOP + P,
    })
  })
})

describe('frames beyond the stored size limit', () => {
  it('membersFrame caps a frame at the largest size the board stores', () => {
    const scene = sceneFrom([rect('a', 0, 0), rect('b', 200_000, 300_000)])
    expect(membersFrame(scene, ['a', 'b'])).toEqual({
      x: -P,
      y: -TOP,
      width: MAX_GROUP_FRAME_SIZE,
      height: MAX_GROUP_FRAME_SIZE,
    })
  })

  it('fitGroups caps a grown frame, and a capped frame grows no further', () => {
    const scene = sceneFrom([
      rect('a', 0, 0),
      rect('b', 200_000, 300_000),
      group('g', { x: -P, y: -TOP, width: 148, height: 98 }, ['a', 'b']),
    ])
    const [grown] = fitGroups(scene)
    expect(grown).toMatchObject({
      x: -P,
      y: -TOP,
      width: MAX_GROUP_FRAME_SIZE,
      height: MAX_GROUP_FRAME_SIZE,
    })
    expect(fitGroups(updateElement(scene, 'g', grown))).toEqual([])
  })

  it('fitGroups never shrinks a stored frame already past the limit', () => {
    const scene = sceneFrom([
      rect('a', 0, 0),
      group('g', { x: -P, y: -TOP, width: 150_000, height: 150_000 }, ['a']),
    ])
    expect(fitGroups(scene)).toEqual([])
  })
})

describe('fitGroups', () => {
  const fitted = (x: number, y: number, width: number, height: number) => ({
    x: x - P,
    y: y - TOP,
    width: width + 2 * P,
    height: height + TOP + P,
  })

  it('grows a frame a member moved past', () => {
    const frame = fitted(100, 100, 100, 50)
    const scene = sceneFrom([rect('a', 100, 400), group('g', frame, ['a'])])
    const [grown] = fitGroups(scene, ['a'])
    expect(grown.id).toBe('g')
    // The old frame's top stays; the bottom reaches the member plus padding.
    expect(grown.x).toBe(frame.x)
    expect(grown.y).toBe(frame.y)
    expect(grown.y + grown.height).toBe(400 + 50 + P)
  })

  it('grows up and left too (x/y decrease)', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g', fitted(100, 100, 100, 50), ['a']),
    ])
    const moved = updateElement(scene, 'a', { x: 0, y: -100 })
    const [grown] = fitGroups(moved, ['a'])
    expect(grown.x).toBe(-P)
    expect(grown.y).toBe(-100 - TOP)
    expect(grown.x + grown.width).toBe(100 + 100 + P)
  })

  it('never shrinks a frame larger than its members', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g', { x: -500, y: -500, width: 2000, height: 2000 }, ['a']),
    ])
    expect(fitGroups(scene)).toEqual([])
    expect(fitGroups(scene, ['a'])).toEqual([])
  })

  it('grows every enclosing group, innermost first', () => {
    const innerFrame = fitted(100, 100, 100, 50)
    const outerFrame = {
      x: innerFrame.x - P,
      y: innerFrame.y - TOP,
      width: innerFrame.width + 2 * P,
      height: innerFrame.height + TOP + P,
    }
    const scene = sceneFrom([
      rect('a', 100, 600),
      group('inner', innerFrame, ['a']),
      group('outer', outerFrame, ['inner']),
    ])
    const grown = fitGroups(scene, ['a'])
    const byId = new Map(grown.map((element) => [element.id, element]))
    const inner = byId.get('inner')!
    const outer = byId.get('outer')!
    expect(inner.y + inner.height).toBe(600 + 50 + P)
    // The outer frame fits the GROWN inner frame plus its own padding.
    expect(outer.y + outer.height).toBe(inner.y + inner.height + P)
  })

  it('grows for a connector between members that bends outside the frame', () => {
    const elbow: CanvasElement = {
      ...link('c', attachedEndpoint('a'), attachedEndpoint('b')),
      connector: {
        source: attachedEndpoint('a', { x: 0.5, y: 0 }),
        target: attachedEndpoint('b', { x: 0.5, y: 1 }),
        routing: 'elbow',
      },
    }
    const members = [rect('a', 100, 100), rect('b', 400, 400)]
    const tight = fitted(100, 100, 400, 350)
    const scene = sceneFrom([...members, group('g', tight, ['a', 'b']), elbow])
    const box = pathBox(scene, 'c')
    const grown = fitGroups(scene, ['c'])
    // The elbow leaves the top of `a` and the bottom of `b` with a stub, so
    // its path reaches past both members' boxes.
    expect(box.minY).toBeLessThan(100)
    expect(box.maxY).toBeGreaterThan(450)
    expect(grown).toHaveLength(1)
    expect(grown[0].y).toBeLessThanOrEqual(box.minY - TOP)
    expect(grown[0].y + grown[0].height).toBeGreaterThanOrEqual(box.maxY + P)
  })

  it('leaves a group alone for a connector with one end outside', () => {
    const frame = fitted(100, 100, 300, 50)
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 300, 100),
      rect('outside', 2000, 2000),
      group('g', frame, ['a', 'b']),
      link('c', attachedEndpoint('a'), attachedEndpoint('outside')),
    ])
    expect(fitGroups(scene, ['c'])).toEqual([])
    expect(fitGroups(scene)).toEqual([])
  })

  it('only touches groups related to the changed ids', () => {
    const scene = sceneFrom([
      rect('a', 100, 900),
      rect('b', 100, 900),
      group('g1', fitted(100, 100, 100, 50), ['a']),
      group('g2', fitted(100, 100, 100, 50), ['b']),
    ])
    expect(fitGroups(scene, ['a']).map((element) => element.id)).toEqual(['g1'])
    expect(
      fitGroups(scene)
        .map((element) => element.id)
        .sort(),
    ).toEqual(['g1', 'g2'])
  })

  it('refits a group whose own childIds or frame changed', () => {
    const scene = sceneFrom([
      rect('a', 100, 900),
      group('g', { x: 0, y: 0, width: 10, height: 10 }, ['a']),
    ])
    expect(fitGroups(scene, ['g'])).toHaveLength(1)
  })

  it('is idempotent: a fitted scene grows nothing on a second pass', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      rect('b', 700, 900),
      group('inner', { x: 0, y: 0, width: 10, height: 10 }, ['b']),
      group('outer', { x: 0, y: 0, width: 10, height: 10 }, ['a', 'inner']),
    ])
    let next = scene
    for (const element of fitGroups(scene)) {
      next = updateElement(next, element.id, element)
    }
    expect(fitGroups(next)).toEqual([])
  })
})

describe('clampGroupFrame', () => {
  it('stops a resize at the smallest frame that still fits the members', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g', { x: 0, y: 0, width: 1000, height: 1000 }, ['a']),
    ])
    // Dragged the south-east grip far up-left past the member.
    expect(
      clampGroupFrame(scene, 'g', { x: 0, y: 0, width: 20, height: 20 }),
    ).toEqual({
      x: 0,
      y: 0,
      width: 100 + 100 + P,
      height: 100 + 50 + P,
    })
  })

  it('keeps a resize that already fits', () => {
    const scene = sceneFrom([
      rect('a', 100, 100),
      group('g', { x: 0, y: 0, width: 1000, height: 1000 }, ['a']),
    ])
    const roomy = { x: 0, y: 0, width: 600, height: 600 }
    expect(clampGroupFrame(scene, 'g', roomy)).toEqual(roomy)
  })

  it('leaves an empty group free to resize', () => {
    const scene = sceneFrom([
      group('g', { x: 0, y: 0, width: 1000, height: 1000 }, []),
    ])
    const small = { x: 0, y: 0, width: 20, height: 20 }
    expect(clampGroupFrame(scene, 'g', small)).toEqual(small)
  })
})
