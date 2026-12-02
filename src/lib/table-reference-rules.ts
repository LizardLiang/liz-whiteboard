// Pure rules about table references (cross-file reference nodes). No database
// import, so both the data layer and the canvas code share them without an
// import cycle.

import { en } from '@/lib/i18n/locales/en'

/** True when a DiagramTable row points at a table on another whiteboard. */
export function hasReferenceSource(row: {
  sourceTableId: string | null
  sourceWhiteboardId: string | null
}): boolean {
  return row.sourceTableId !== null && row.sourceWhiteboardId !== null
}

/**
 * A column create was refused because the table is a reference node. The
 * message is an `errors.columnOnReference` text and the `code` is a string, so
 * `clientErrorMessage` keeps both in production and the UI can translate it.
 */
export class ColumnOnReferenceError extends Error {
  readonly code = 'COLUMN_ON_REFERENCE'

  constructor() {
    super(en.errors.columnOnReference)
    this.name = 'ColumnOnReferenceError'
  }
}

export interface PartitionableStub {
  sourceColumnId: string | null
}

/**
 * Split a reference's stub columns into the ones that survive a re-target and
 * the ones dropped. A stub survives only when the source table is unchanged
 * AND its sourceColumnId is still picked. A stub with a null sourceColumnId
 * never survives.
 */
export function partitionStubs<T extends PartitionableStub>(
  stubs: ReadonlyArray<T>,
  input: { tableUnchanged: boolean; keptSourceColumnIds: ReadonlySet<string> },
): { survivors: Array<T>; doomed: Array<T> } {
  const survivors: Array<T> = []
  const doomed: Array<T> = []
  for (const stub of stubs) {
    const survives =
      input.tableUnchanged &&
      stub.sourceColumnId !== null &&
      input.keptSourceColumnIds.has(stub.sourceColumnId)
    ;(survives ? survivors : doomed).push(stub)
  }
  return { survivors, doomed }
}
