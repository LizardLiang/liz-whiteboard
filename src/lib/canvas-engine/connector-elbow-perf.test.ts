// src/lib/canvas-engine/connector-elbow-perf.test.ts
// What one frame of elbow routing costs on a large board: 500 shapes and 100
// elbow connectors, every connector resolved once through `connectorPathOf`.
//
// Cold: the route cache is empty, so every connector runs the router. Warm:
// nothing moved, so every connector is one scene pass for its obstacles and
// one identity check against the memo in `connectorPathOf`. Drag: one shape
// moved, so only the connectors whose search region it meets run the router
// again.
import { describe, expect, it } from 'vitest'
import { connectorPathOf } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom, updateElement } from './scene'
import type { CanvasElement, ConnectorEndpoint, Scene } from './scene'

const COLUMNS = 25
const ROWS = 20
const CONNECTORS = 100

function board(): Scene {
  let state = 7
  const random = () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
  const elements: Array<CanvasElement> = []
  for (let row = 0; row < ROWS; row += 1) {
    for (let column = 0; column < COLUMNS; column += 1) {
      elements.push({
        id: `s${row}-${column}`,
        kind: 'rectangle',
        x: column * 240 + Math.floor(random() * 40),
        y: row * 180 + Math.floor(random() * 40),
        width: 120 + Math.floor(random() * 40),
        height: 70 + Math.floor(random() * 30),
        rotation: 0,
        zIndex: elements.length,
        text: null,
        style: DEFAULT_ELEMENT_STYLE,
      })
    }
  }
  for (let n = 0; n < CONNECTORS; n += 1) {
    const row = Math.floor(random() * ROWS)
    const column = Math.floor(random() * COLUMNS)
    const row2 = Math.min(
      ROWS - 1,
      Math.max(0, row + Math.floor(random() * 7) - 3),
    )
    const column2 = Math.min(
      COLUMNS - 1,
      Math.max(0, column + 1 + Math.floor(random() * 3)),
    )
    const end = (id: string): ConnectorEndpoint =>
      random() < 0.5
        ? { kind: 'element', elementId: id }
        : { kind: 'element', elementId: id, attach: { x: 1, y: 0.5 } }
    elements.push({
      id: `c${n}`,
      kind: 'connector',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
      zIndex: elements.length,
      text: null,
      style: DEFAULT_ELEMENT_STYLE,
      connector: {
        source: end(`s${row}-${column}`),
        target: end(`s${row2}-${column2}`),
        routing: 'elbow',
      },
    })
  }
  return sceneFrom(elements)
}

function frame(scene: Scene): number {
  const start = performance.now()
  for (const element of scene.elements) {
    if (element.connector) connectorPathOf(scene, element)
  }
  return performance.now() - start
}

function median(values: Array<number>): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

describe('elbow routing cost', () => {
  it('500 shapes and 100 elbow connectors: cold, warm and one drag frame', () => {
    const scene = board()
    const cold = frame(scene)
    const warm = median(Array.from({ length: 21 }, () => frame(scene)))
    const moved = updateElement(scene, 's10-12', { x: 12 * 240 + 30 })
    const drag = frame(moved)
    console.info(
      `elbow routing, 500 shapes / 100 elbows: cold ${cold.toFixed(1)} ms, warm ${warm.toFixed(2)} ms, one-shape drag ${drag.toFixed(1)} ms`,
    )
    expect(warm).toBeLessThan(2)
  })
})
