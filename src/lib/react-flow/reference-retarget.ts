// How many relationship lines a re-target of a reference node deletes.
//
// Shares `partitionStubs` (src/lib/table-reference-rules.ts) with
// `updateTableReference`, so the client count and the server delete use one
// survivor rule. The database cascade removes the relationships on each dropped
// stub. An edge is one relationship however many of its ends are dropped.

import { parseColumnHandleId } from './edge-routing'
import { partitionStubs } from '@/lib/table-reference-rules'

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
  const { doomed: doomedStubs } = partitionStubs(input.stubs, {
    tableUnchanged:
      input.currentSourceTableId === input.selection.sourceTableId,
    keptSourceColumnIds: new Set(input.selection.sourceColumnIds),
  })
  const doomed = new Set(doomedStubs.map((stub) => stub.id))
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
