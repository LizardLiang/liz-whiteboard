/**
 * useTableMutations — encapsulates table deletion with optimistic updates
 *
 * WebSocket-only persistence: mutations emit via Socket.IO.
 * Mirrors the architecture of useColumnMutations but operates on table nodes
 * rather than column data within nodes.
 */

import { useCallback, useRef } from 'react'
import { toast } from 'sonner'
import type { TableEditDropToken } from '@/lib/react-flow/table-edit-overlay'
import type {
  RelationshipEdgeType,
  TableNodeType,
} from '@/lib/react-flow/types'
import { useT } from '@/lib/i18n/use-t'
import { tError } from '@/lib/i18n/t-error'
import { NOT_CONNECTED_TOAST_MESSAGE } from '@/lib/react-flow/types'
import { evictTableWidth } from '@/lib/react-flow/canvas-node-metrics'

type SetNodes = React.Dispatch<React.SetStateAction<Array<TableNodeType>>>
type SetEdges = React.Dispatch<
  React.SetStateAction<Array<RelationshipEdgeType>>
>

interface PendingTableMutation {
  type: 'delete' | 'update'
  /** Overlay edit id of an 'update' (see TableEditPort). */
  editId?: number
  rollback: () => void
}

export interface TableErrorEvent {
  event: string
  error?: string
  message?: string
  tableId?: string
}

/** Fields a table:update emit may carry: `name` (inline rename) `description` (table-comment) and `displayName` (中文名稱). */
export type UpdateTableFields = Partial<{
  name: string
  description: string
  displayName: string
}>

type EmitTableUpdate = (
  tableId: string,
  data: UpdateTableFields,
  ack?: (ok: boolean) => void,
) => void

/**
 * The board's table edit overlay (see table-edit-sync.ts). `begin` keeps an
 * unsaved value visible over reloads. `settle` reports the server's answer;
 * `previous` is the display fallback when a failed edit has no other value.
 */
export interface TableEditPort {
  /** The table is deleted: forget its unsaved values. Returns them for `restore`. */
  drop?: (tableId: string) => TableEditDropToken
  /** The delete failed and the table is back: put the values `drop` returned back. */
  restore?: (tableId: string, dropped: TableEditDropToken) => void
  begin: (tableId: string, fields: UpdateTableFields) => number
  settle: (
    editId: number,
    tableId: string,
    ok: boolean,
    fields: UpdateTableFields,
    previous: UpdateTableFields,
  ) => void
}

export function useTableMutations(
  setNodes: SetNodes,
  setEdges: SetEdges,
  emitTableDelete: ((tableId: string) => void) | null,
  isConnected: boolean,
  emitTableUpdate: EmitTableUpdate | null = null,
  tableEditPort: TableEditPort | null = null,
) {
  /**
   * Track optimistic mutations for rollback on server error.
   * Key: tableId
   */
  const t = useT()
  const pendingMutations = useRef<Map<string, PendingTableMutation>>(new Map())

  /**
   * Delete a table optimistically (removes node + all connected edges) then emit via WebSocket.
   */
  const deleteTable = useCallback(
    (tableId: string) => {
      if (!isConnected) {
        toast.error(tError(t, NOT_CONNECTED_TOAST_MESSAGE))
        return
      }

      let deletedNode: TableNodeType | undefined
      let deletedEdges: Array<RelationshipEdgeType> = []

      // Capture node for rollback
      setNodes((prev) => {
        const node = prev.find((n) => n.id === tableId)
        if (node) deletedNode = node
        return prev
      })

      // Capture and remove edges
      setEdges((prev) => {
        deletedEdges = prev.filter(
          (e) =>
            e.data?.relationship.sourceTableId === tableId ||
            e.data?.relationship.targetTableId === tableId,
        )
        return prev.filter(
          (e) =>
            e.data?.relationship.sourceTableId !== tableId &&
            e.data?.relationship.targetTableId !== tableId,
        )
      })

      // Optimistic remove node
      setNodes((prev) => prev.filter((n) => n.id !== tableId))

      // canvas-node-metrics.ts's widthCache is a module-level Map keyed by
      // tableId with no other eviction path — evict here so a session that
      // deletes many tables over time doesn't leak cache entries forever.
      evictTableWidth(tableId)

      // The table's unsaved name/note values go with it; a failed delete brings them back.
      const dropped = tableEditPort?.drop?.(tableId)

      // Store rollback
      pendingMutations.current.set(tableId, {
        type: 'delete',
        rollback: () => {
          if (dropped) tableEditPort?.restore?.(tableId, dropped)
          if (deletedNode) {
            setNodes((prev) => {
              // Guard: don't re-insert if node already exists (concurrent remote deletion)
              if (prev.some((n) => n.id === tableId)) return prev
              return [...prev, deletedNode!]
            })
          }
          if (deletedEdges.length > 0) {
            setEdges((prev) => [...prev, ...deletedEdges])
          }
        },
      })

      // Emit via WebSocket
      if (emitTableDelete) {
        emitTableDelete(tableId)
      }
    },
    [isConnected, setNodes, setEdges, emitTableDelete, tableEditPort, t],
  )

  /**
   * Called by useWhiteboardCollaboration when server sends an error event for table:delete.
   * Finds the pending mutation and invokes its rollback.
   */
  const onTableError = useCallback(
    (data: TableErrorEvent) => {
      toast.error(t('hooks.table.deleteFailed'))

      if (data.tableId) {
        const pending = pendingMutations.current.get(data.tableId)
        if (pending) {
          pending.rollback()
          pendingMutations.current.delete(data.tableId)
        }
      }
    },
    [t],
  )

  /**
   * Update a table's fields (currently just `description` — table-comment)
   * optimistically then emit via WebSocket. Mirrors useColumnMutations.updateColumn:
   * captures the previous value(s) for rollback, applies an immutable merge into
   * data.table (preserving columns/relationships/other fields), and clears the
   * pending entry once the server ack confirms success.
   */
  const updateTable = useCallback(
    (
      tableId: string,
      data: UpdateTableFields,
      prevValues?: UpdateTableFields,
    ) => {
      if (!isConnected) {
        toast.error(tError(t, NOT_CONNECTED_TOAST_MESSAGE))
        return
      }

      let previousValues = prevValues

      setNodes((prev) =>
        prev.map((node) => {
          if (node.id !== tableId) return node
          if (!previousValues) {
            const current = node.data.table as unknown as UpdateTableFields
            previousValues = Object.fromEntries(
              Object.keys(data).map((key) => [
                key,
                current[key as keyof UpdateTableFields],
              ]),
            )
          }
          return {
            ...node,
            data: {
              ...node.data,
              table: {
                ...node.data.table,
                ...data,
              },
            },
          }
        }),
      )

      const editId = tableEditPort?.begin(tableId, data) ?? 0

      // Store rollback
      pendingMutations.current.set(tableId, {
        type: 'update',
        editId,
        rollback: () => {
          const toRestore = previousValues
          if (!toRestore) return
          if (tableEditPort) {
            tableEditPort.settle(editId, tableId, false, data, toRestore)
            return
          }
          setNodes((prev) =>
            prev.map((node) =>
              node.id === tableId
                ? {
                    ...node,
                    data: {
                      ...node.data,
                      table: {
                        ...node.data.table,
                        ...toRestore,
                      },
                    },
                  }
                : node,
            ),
          )
        },
      })

      // Emit via WebSocket. On ack, clear this edit's pending entry so a
      // later (unrelated) error event can't roll back a change the server
      // already accepted. A newer edit of the same table keeps its own entry.
      if (emitTableUpdate) {
        emitTableUpdate(tableId, data, (ok) => {
          const pending = pendingMutations.current.get(tableId)
          if (ok && pending?.type === 'update' && pending.editId === editId) {
            pendingMutations.current.delete(tableId)
          }
          tableEditPort?.settle(editId, tableId, ok, data, previousValues ?? {})
        })
      }
    },
    [isConnected, setNodes, emitTableUpdate, tableEditPort, t],
  )

  /**
   * Called by useWhiteboardCollaboration when server sends an error event for
   * table:update (FORBIDDEN / NOT_FOUND / VALIDATION_ERROR, etc.).
   * Finds the pending mutation and invokes its rollback.
   */
  const onTableUpdateError = useCallback(
    (data: TableErrorEvent) => {
      // A rename onto an existing table name names itself; every other
      // failure keeps the generic text.
      toast.error(
        data.error === 'DUPLICATE_NAME' && data.message
          ? tError(t, data.message)
          : t('hooks.table.saveFailed'),
      )

      if (data.tableId) {
        const pending = pendingMutations.current.get(data.tableId)
        if (pending) {
          pending.rollback()
          pendingMutations.current.delete(data.tableId)
        }
      }
    },
    [t],
  )

  return {
    deleteTable,
    onTableError,
    updateTable,
    onTableUpdateError,
    pendingMutations,
  }
}
