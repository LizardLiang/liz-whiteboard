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
import { bounds, endpointElementId, groupOwning, updateElement } from './scene'
import type { WorldRect } from './hit-test'
import type { CanvasElement, Scene } from './scene'

/** Space between the members and the frame on the left, right and bottom. */
export const GROUP_FIT_PADDING = 24
/** Space above the members. Groups draw no title, so it equals the sides. */
export const GROUP_FIT_TOP_PADDING = 24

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

/**
 * Every id reachable from `memberIds` through nested `childIds`, the members
 * themselves included. `excludeId` (the group being measured) is never
 * entered, so a membership cycle that leads back to it stops there.
 */
function memberSet(
  scene: Scene,
  memberIds: ReadonlyArray<string>,
  excludeId?: string,
): Set<string> {
  const members = new Set<string>()
  const queue = [...memberIds]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (id === excludeId || members.has(id)) continue
    members.add(id)
    const element = scene.byId.get(id)
    if (element?.group) queue.push(...element.group.childIds)
  }
  return members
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
  return contentBoundsOf(
    scene,
    memberSet(scene, element.group.childIds, groupId),
  )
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
 * same padded fit an existing group is kept at.
 */
export function membersFrame(
  scene: Scene,
  memberIds: ReadonlyArray<string>,
): WorldRect | null {
  const content = contentBoundsOf(scene, memberSet(scene, memberIds))
  return content ? padded(content) : null
}

/**
 * A proposed frame for `groupId` (a resize in progress), grown back out to
 * the smallest frame that still contains the members. Edges the proposal
 * leaves outside the members are kept as proposed.
 */
export function clampGroupFrame(
  scene: Scene,
  groupId: string,
  proposed: WorldRect,
): WorldRect {
  const required = requiredGroupFrame(scene, groupId)
  return required ? union(proposed, required) : proposed
}

/** The groups that contain `id`, innermost first. Stops on a cycle. */
function ancestorsOf(scene: Scene, id: string): Array<string> {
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
 * frame is measured against the inner frame's grown size.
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
    const next = union(frame, required)
    if (sameRect(frame, next)) continue
    current = updateElement(current, id, next)
    grown.set(id, current.byId.get(id)!)
  }
  return [...grown.values()]
}
