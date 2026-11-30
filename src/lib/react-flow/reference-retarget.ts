// How many relationship lines a re-target of a reference node deletes.
//
// Mirrors the survivor rule of `updateTableReference` (src/data/table-reference.ts):
// a stub survives only when the source table is unchanged AND its
// sourceColumnId is still in the picked columns. A stub with a NULL
// sourceColumnId never survives. Every other stub is dropped, and the database
// cascade removes the relationships on it.

import { parseColumnHandleId } from './edge-routing'

export interface RetargetStub {
  id: string
  sourceColumnId: string | null
}

export interface RetargetEdge {
  sourceHandle?: string | null
  targetHandle?: string | null
}

export function countRetargetDeletes(input: {
  tableId: string
  stubs: Array<RetargetStub>
  edges: Array<RetargetEdge>
  currentSourceTableId: string | null
  selection: { sourceTableId: string; sourceColumnIds: Array<string> }
}): number {
  const tableUnchanged =
    input.currentSourceTableId === input.selection.sourceTableId
  const kept = new Set(input.selection.sourceColumnIds)
  const doomed = new Set(
    input.stubs
      .filter(
        (stub) =>
          !(
            tableUnchanged &&
            stub.sourceColumnId !== null &&
            kept.has(stub.sourceColumnId)
          ),
      )
      .map((stub) => stub.id),
  )
  const touchesDoomed = (handle: string | null | undefined): boolean => {
    const parsed = handle ? parseColumnHandleId(handle) : null
    return (
      parsed !== null &&
      parsed.tableId === input.tableId &&
      doomed.has(parsed.columnId)
    )
  }
  return input.edges.filter(
    (edge) =>
      touchesDoomed(edge.sourceHandle) || touchesDoomed(edge.targetHandle),
  ).length
}
