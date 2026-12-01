// src/components/canvas/group-fit-callbacks.ts
// Keeps group frames fitted to their members at the end of every edit.
//
// Wraps the edit callbacks `useCanvasInput` and `useCanvasTableInput` call
// once per committed gesture. Before an update reaches the recorder, the
// groups the edit pushed members out of are grown (`fitGroups`), written into
// the local scene, and added to the SAME call. The recorder therefore writes
// them through the ordinary `element:update` path, collaborators receive them
// as ordinary `element:updated` broadcasts, and one undo entry covers the edit
// and the frames it grew.
//
// Grown groups go FIRST in the call, outermost first, so each frame is sent
// before the members that needed it. The server's own refit (`group-refit.ts`)
// runs after the writes settle and finds these frames already fitted.

import type { Dispatch, SetStateAction } from 'react'
import type { CanvasEditCallbacks, MembershipUpdate } from './use-canvas-input'
import type { CanvasElement, Scene } from '@/lib/canvas-engine/scene'
import type { CanvasTable, TableOp } from '@/lib/canvas-engine/table'
import { fitGroups } from '@/lib/canvas-engine/group-fit'
import {
  groupOwning,
  sceneFrom,
  updateElement,
} from '@/lib/canvas-engine/scene'
import {
  applyTableOp as applyTableOpLocally,
  tableOpShift,
  tableSize,
} from '@/lib/canvas-engine/table'

/** `scene` with each of `elements` replacing the element of the same id. */
function withElements(
  scene: Scene,
  elements: ReadonlyArray<CanvasElement>,
): Scene {
  const byId = new Map(elements.map((element) => [element.id, element]))
  const next = scene.elements.map((element) => byId.get(element.id) ?? element)
  const replaced = next.some((element, i) => element !== scene.elements[i])
  return replaced ? sceneFrom(next) : scene
}

/** How many groups contain `id`. Stops on a membership cycle. */
function nestingDepth(scene: Scene, id: string): number {
  const seen = new Set<string>([id])
  let depth = 0
  let cursor = id
  for (;;) {
    const owner = groupOwning(scene, cursor)
    if (!owner || seen.has(owner.id)) return depth
    seen.add(owner.id)
    depth += 1
    cursor = owner.id
  }
}

/** Write each grown frame into the live scene. */
function applyFrames(
  setScene: Dispatch<SetStateAction<Scene>>,
  grown: ReadonlyArray<CanvasElement>,
): void {
  setScene((prev) => {
    let next = prev
    for (const group of grown) {
      next = updateElement(next, group.id, {
        x: group.x,
        y: group.y,
        width: group.width,
        height: group.height,
      })
    }
    return next
  })
}

/**
 * The update an edit produces once the groups it affects are fitted:
 * `elements` with every grown frame merged in, plus each grown group the
 * edit did not already carry. Groups come first, outermost first. Null when
 * no frame grew.
 */
export function fitUpdate(
  scene: Scene,
  elements: ReadonlyArray<CanvasElement>,
  before: ReadonlyArray<CanvasElement>,
): {
  elements: Array<CanvasElement>
  before: Array<CanvasElement>
  grown: Array<CanvasElement>
  addedIds: Array<string>
} | null {
  const edited = withElements(scene, elements)
  const grown = fitGroups(
    edited,
    elements.map((element) => element.id),
  )
  if (grown.length === 0) return null

  const grownById = new Map(grown.map((group) => [group.id, group]))
  const carried = new Set(elements.map((element) => element.id))
  const merged = elements.map((element) => {
    const group = grownById.get(element.id)
    if (!group) return element
    return {
      ...element,
      x: group.x,
      y: group.y,
      width: group.width,
      height: group.height,
    }
  })
  const added = grown.filter((group) => !carried.has(group.id))
  const addedBefore = added
    .map((group) => edited.byId.get(group.id))
    .filter((element): element is CanvasElement => Boolean(element))

  const all = [...added, ...merged]
  const isGroup = (element: CanvasElement) => element.group !== undefined
  const groups = all
    .filter(isGroup)
    .sort((a, b) => nestingDepth(edited, a.id) - nestingDepth(edited, b.id))
  const rest = all.filter((element) => !isGroup(element))
  return {
    elements: [...groups, ...rest],
    before: [...before, ...addedBefore],
    grown,
    addedIds: added.map((group) => group.id),
  }
}

/**
 * `inner` with every update, table op and copy extended by the group frames
 * it grows. `getScene` returns the scene as last rendered; each edit's own
 * elements are laid over it before the fit is measured.
 */
export function withGroupFit(
  inner: CanvasEditCallbacks,
  getScene: () => Scene,
  setScene: Dispatch<SetStateAction<Scene>>,
): CanvasEditCallbacks {
  return {
    ...inner,
    onUpdate: (elements, before, gesture) => {
      const fitted = fitUpdate(getScene(), elements, before)
      if (!fitted) {
        inner.onUpdate?.(elements, before, gesture)
        return
      }
      applyFrames(setScene, fitted.grown)
      inner.onUpdate?.(fitted.elements, fitted.before, gesture, fitted.addedIds)
    },
    onTableOp: (
      elementId: string,
      op: TableOp,
      table: CanvasTable,
      groupUpdates: Array<MembershipUpdate> = [],
      before?: CanvasElement,
    ) => {
      const scene = getScene()
      const element = scene.byId.get(elementId)
      let resized: CanvasElement | null = null
      if (element?.table) {
        try {
          const next = applyTableOpLocally(table, op).table
          const shift = tableOpShift(table, next, op)
          // The scene can still hold a scale gesture's preview, already
          // moved by the shift; the shift applies to the pre-gesture table.
          const origin = before ?? element
          resized = {
            ...element,
            table: next,
            ...tableSize(next),
            x: origin.x + shift.dx,
            y: origin.y + shift.dy,
          }
        } catch {
          // The local table cannot take the op; the server answers for it.
        }
      }
      const edited = resized ? withElements(scene, [resized]) : scene
      const grown = resized ? fitGroups(edited, [elementId]) : []
      if (grown.length > 0) applyFrames(setScene, grown)
      inner.onTableOp?.(elementId, op, table, [
        ...groupUpdates,
        ...grown.map((group) => ({
          before: edited.byId.get(group.id)!,
          after: group,
        })),
      ])
    },
    onClone: (elements, source) => {
      const withCopies = sceneFrom([...getScene().elements, ...elements])
      const grown = fitGroups(
        withCopies,
        elements
          .filter((element) => element.group)
          .map((element) => element.id),
      )
      if (grown.length === 0) {
        inner.onClone?.(elements, source)
        return
      }
      applyFrames(setScene, grown)
      const grownById = new Map(grown.map((group) => [group.id, group]))
      inner.onClone?.(
        elements.map((element) => grownById.get(element.id) ?? element),
        source,
      )
    },
  }
}
