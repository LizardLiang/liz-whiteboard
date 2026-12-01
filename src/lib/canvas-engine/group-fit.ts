// src/lib/canvas-engine/group-fit.ts
// How big a group's frame must be to hold its members.
//
// A group's frame always contains the union of its members' bounds plus
// padding. Members are the group's `childIds`, recursively through nested
// groups. A connector counts when both of its ends are attached to members;
// it counts by the path it is drawn along, not by its stored box, which is a
// placeholder. Frames only grow to fit: nothing here ever makes a frame
// smaller than it is.
//
// Pure module: no React, no DOM, no database. The client runs it at the end
// of every edit gesture and the server runs it after a write and on board
// load, so both sides compute the same frame.

import { connectorPathOf } from './hit-test'
import {
  bounds,
  endpointElementId,
  groupDescendants,
  groupOwning,
  updateElement,
  withGroupMembers,
} from './scene'
import type { WorldRect } from './hit-test'
import type { CanvasElement, Scene } from './scene'

/** Space between the members and the frame on the left, right and bottom. */
export const GROUP_FIT_PADDING = 24
/** Space above the members. Groups draw no title, so it equals the sides. */
export const GROUP_FIT_TOP_PADDING = 24

/**
 * The largest width or height a frame gets: the largest the board stores
 * (`MAX_BOARD_SIZE`, src/data/schema.ts).
 */
export const MAX_GROUP_FRAME_SIZE = 100_000

/** The smallest rect containing both. */
function union(a: WorldRect | null, b: WorldRect): WorldRect {
  if (!a) return b
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

function sameRect(a: WorldRect, b: WorldRect): boolean {
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  )
}

/** Bounds of a connector's drawn path, or null when it cannot be drawn. */
function connectorPathBounds(
  scene: Scene,
  connector: CanvasElement,
): WorldRect | null {
  const path = connectorPathOf(scene, connector)
  if (!path || path.length === 0) return null
  let rect: WorldRect | null = null
  for (const point of path) {
    rect = union(rect, { x: point.x, y: point.y, width: 0, height: 0 })
  }
  return rect
}

/** The union of a member set's bounds, with the connector rule applied. */
function contentBoundsOf(
  scene: Scene,
  members: ReadonlySet<string>,
): WorldRect | null {
  let content: WorldRect | null = null
  for (const id of members) {
    const element = scene.byId.get(id)
    if (!element || element.connector) continue
    content = union(content, bounds(element))
  }
  for (const element of scene.elements) {
    const link = element.connector
    if (!link) continue
    const sourceId = endpointElementId(link.source)
    const targetId = endpointElementId(link.target)
    if (!sourceId || !targetId) continue
    if (!members.has(sourceId) || !members.has(targetId)) continue
    const path = connectorPathBounds(scene, element)
    if (path) content = union(content, path)
  }
  return content
}

/**
 * `frame` with its width and height cut to MAX_GROUP_FRAME_SIZE, or to the
 * size of `from` where `from` is already larger, so a frame never shrinks.
 */
function capped(frame: WorldRect, from?: WorldRect): WorldRect {
  return {
    x: frame.x,
    y: frame.y,
    width: Math.min(
      frame.width,
      Math.max(MAX_GROUP_FRAME_SIZE, from?.width ?? 0),
    ),
    height: Math.min(
      frame.height,
      Math.max(MAX_GROUP_FRAME_SIZE, from?.height ?? 0),
    ),
  }
}

function padded(content: WorldRect): WorldRect {
  return {
    x: content.x - GROUP_FIT_PADDING,
    y: content.y - GROUP_FIT_TOP_PADDING,
    width: content.width + 2 * GROUP_FIT_PADDING,
    height: content.height + GROUP_FIT_TOP_PADDING + GROUP_FIT_PADDING,
  }
}

/**
 * The union of a group's members' bounds, unpadded: every descendant's box
 * (nested group frames included) plus the path of every connector whose
 * both ends are attached to descendants. Null when the group has no member
 * that exists.
 */
export function groupContentBounds(
  scene: Scene,
  groupId: string,
): WorldRect | null {
  const element = scene.byId.get(groupId)
  if (!element?.group) return null
  return contentBoundsOf(scene, new Set(groupDescendants(scene, groupId)))
}

/** The frame a group must at least have: its content plus padding. */
export function requiredGroupFrame(
  scene: Scene,
  groupId: string,
): WorldRect | null {
  const content = groupContentBounds(scene, groupId)
  return content ? padded(content) : null
}

/**
 * The frame a NEW group whose direct members are `memberIds` gets — the
 * same padded fit an existing group is kept at, capped at
 * MAX_GROUP_FRAME_SIZE.
 */
export function membersFrame(
  scene: Scene,
  memberIds: ReadonlyArray<string>,
): WorldRect | null {
  const content = contentBoundsOf(
    scene,
    new Set(withGroupMembers(scene, memberIds)),
  )
  return content ? capped(padded(content)) : null
}

/**
 * A proposed frame for `groupId` (a resize in progress), grown back out to
 * the smallest frame that still contains the members. Edges the proposal
 * leaves outside the members are kept as proposed. A grown frame is capped
 * at MAX_GROUP_FRAME_SIZE.
 */
export function clampGroupFrame(
  scene: Scene,
  groupId: string,
  proposed: WorldRect,
): WorldRect {
  const required = requiredGroupFrame(scene, groupId)
  return required ? capped(union(proposed, required), proposed) : proposed
}

/** The groups that contain `id`, innermost first. Stops on a cycle. */
export function ancestorsOf(scene: Scene, id: string): Array<string> {
  const chain: Array<string> = []
  const seen = new Set<string>([id])
  let cursor = id
  for (;;) {
    const owner = groupOwning(scene, cursor)
    if (!owner || seen.has(owner.id)) return chain
    seen.add(owner.id)
    chain.push(owner.id)
    cursor = owner.id
  }
}

/**
 * The groups whose frame no longer contains their members, each grown just
 * enough to contain them again. Returns the grown group elements; an empty
 * array means every frame already fits.
 *
 * `changedIds` limits the check to groups an edit can have affected: each
 * changed group itself, every group containing a changed element, and for a
 * changed connector every group containing either of its ends. Without it,
 * every group on the board is checked.
 *
 * Inner groups are fitted before the groups that contain them, so an outer
 * frame is measured against the inner frame's grown size. A grown frame is
 * capped at MAX_GROUP_FRAME_SIZE.
 */
export function fitGroups(
  scene: Scene,
  changedIds?: ReadonlyArray<string>,
): Array<CanvasElement> {
  const depth = new Map<string, number>()
  const consider = (id: string): void => {
    if (depth.has(id) || !scene.byId.get(id)?.group) return
    depth.set(id, ancestorsOf(scene, id).length)
  }
  if (changedIds) {
    for (const id of changedIds) {
      const element = scene.byId.get(id)
      if (!element) continue
      consider(id)
      const related = [id]
      if (element.connector) {
        const sourceId = endpointElementId(element.connector.source)
        const targetId = endpointElementId(element.connector.target)
        if (sourceId) related.push(sourceId)
        if (targetId) related.push(targetId)
      }
      for (const relatedId of related) {
        for (const ancestorId of ancestorsOf(scene, relatedId)) {
          consider(ancestorId)
        }
      }
    }
  } else {
    for (const element of scene.elements) consider(element.id)
  }

  const innermostFirst = [...depth.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id)

  let current = scene
  const grown = new Map<string, CanvasElement>()
  for (const id of innermostFirst) {
    const element = current.byId.get(id)
    if (!element) continue
    const required = requiredGroupFrame(current, id)
    if (!required) continue
    const frame = bounds(element)
    const next = capped(union(frame, required), frame)
    if (sameRect(frame, next)) continue
    current = updateElement(current, id, next)
    grown.set(id, current.byId.get(id)!)
  }
  return [...grown.values()]
}
