// src/lib/issue-board/mutate.ts
// Revision-checked read-modify-write for one issue. A write that replaces a
// whole collection (labels) must be computed from the stored issue, not from
// what the page last rendered, and must be refused when the issue moved on.
// On a refusal the read and the computation run again against the new state.

/** The message IssueConflictError carries; server functions only pass messages across. */
export const ISSUE_CONFLICT_MESSAGE =
  'Issue was changed by someone else; reload and retry'

export function isConflictMessage(error: unknown): boolean {
  return error instanceof Error && error.message === ISSUE_CONFLICT_MESSAGE
}

export async function updateWithRevision<
  TFresh extends { revision: number },
  TPatch,
  TResult = unknown,
>(options: {
  /** Reads the stored issue. */
  read: () => Promise<TFresh>
  /** Computes the patch from the freshly read issue. */
  build: (fresh: TFresh) => TPatch
  /** Sends the patch together with the revision it was computed from. */
  write: (patch: TPatch, expectedRevision: number) => Promise<TResult>
  attempts?: number
}): Promise<TResult> {
  const attempts = options.attempts ?? 4
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    const fresh = await options.read()
    try {
      return await options.write(options.build(fresh), fresh.revision)
    } catch (error) {
      if (!isConflictMessage(error)) throw error
      lastError = error
    }
  }
  throw lastError
}
