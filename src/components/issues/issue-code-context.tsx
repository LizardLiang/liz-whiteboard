// src/components/issues/issue-code-context.tsx
// Renders an issue number of the board on screen as its code (SIP-01). The
// board page and the detail page provide it; rows, cards and menus read it, so
// a key rename or a width change reaches every code at once.

import { createContext, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import type { IssueBoard } from '@/data/models'
import { issueCodeFormatter } from '@/lib/issue-board/issue-key'

type CodeOf = (number: number) => string

const IssueCodeContext = createContext<CodeOf | null>(null)

/** The formatter for one board; stable while its key and issued count are. */
export function useBoardCodeOf(board: IssueBoard): CodeOf {
  const { key, nextNumber } = board
  return useMemo(
    () => issueCodeFormatter({ key, nextNumber }),
    [key, nextNumber],
  )
}

export function IssueCodeProvider({
  codeOf,
  children,
}: {
  codeOf: CodeOf
  children: ReactNode
}) {
  return (
    <IssueCodeContext.Provider value={codeOf}>
      {children}
    </IssueCodeContext.Provider>
  )
}

export function useIssueCode(): CodeOf {
  const codeOf = useContext(IssueCodeContext)
  if (codeOf === null) {
    throw new Error('useIssueCode needs an IssueCodeProvider above it')
  }
  return codeOf
}
