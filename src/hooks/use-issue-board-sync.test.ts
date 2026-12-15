// src/hooks/use-issue-board-sync.test.ts
// What a push event refetches. The socket wiring itself needs a browser and
// the production server (`io` is null under the dev Vite process); the e2e
// asserts persistence through reload for the same reason.

import { describe, expect, it, vi } from 'vitest'
import { applyIssueBoardEvent } from './use-issue-board-sync'
import type { QueryClient } from '@tanstack/react-query'

function fakeClient() {
  const invalidateQueries = vi.fn().mockResolvedValue(undefined)
  return {
    client: { invalidateQueries } as unknown as QueryClient,
    invalidateQueries,
  }
}

describe('applyIssueBoardEvent', () => {
  it('refetches the board and each changed issue attachment list on issue:changed', () => {
    const { client, invalidateQueries } = fakeClient()
    applyIssueBoardEvent(client, 'b1', 'issue:changed', ['i1', 'i2'])
    expect(invalidateQueries.mock.calls.map((c) => c[0].queryKey)).toEqual([
      ['issue-board', 'b1'],
      ['issue-attachments', 'i1'],
      ['issue-attachments', 'i2'],
    ])
  })

  it('refetches only the board on board:changed', () => {
    const { client, invalidateQueries } = fakeClient()
    applyIssueBoardEvent(client, 'b1', 'board:changed')
    expect(invalidateQueries.mock.calls.map((c) => c[0].queryKey)).toEqual([
      ['issue-board', 'b1'],
    ])
  })
})
