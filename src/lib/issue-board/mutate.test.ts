// src/lib/issue-board/mutate.test.ts
// A quick-menu write is computed from the stored issue and carries the revision
// it read, so two rapid label toggles cannot drop each other.

import { describe, expect, it } from 'vitest'
import { isConflictMessage, updateWithRevision } from './mutate'

interface Row {
  revision: number
  labels: Array<string>
}

/** An in-memory issue that enforces expectedRevision like updateSync does. */
function fakeStore(initial: Row) {
  const row = { ...initial }
  const conflict = () =>
    new Error('Issue was changed by someone else; reload and retry')
  return {
    row,
    read: async () => ({ ...row, labels: [...row.labels] }),
    write: async (patch: {
      labels: Array<string>
      expectedRevision: number
    }) => {
      // Yield so a concurrent caller can interleave between its read and write.
      await Promise.resolve()
      if (patch.expectedRevision !== row.revision) throw conflict()
      row.labels = patch.labels
      row.revision += 1
      return { ...row }
    },
  }
}

const toggle = (label: string) => (fresh: Row) => ({
  labels: fresh.labels.includes(label)
    ? fresh.labels.filter((l) => l !== label)
    : [...fresh.labels, label],
})

describe('updateWithRevision', () => {
  it('keeps both of two rapid label toggles', async () => {
    const store = fakeStore({ revision: 0, labels: [] })
    const run = (label: string) =>
      updateWithRevision({
        read: store.read,
        build: toggle(label),
        write: (patch, revision) =>
          store.write({ labels: patch.labels, expectedRevision: revision }),
      })
    await Promise.all([run('a'), run('b')])
    expect([...store.row.labels].sort()).toEqual(['a', 'b'])
    expect(store.row.revision).toBe(2)
  })

  it('gives up with the conflict after the attempts run out', async () => {
    let writes = 0
    await expect(
      updateWithRevision({
        read: async () => ({ revision: 1, labels: [] as Array<string> }),
        build: () => ({ labels: [] }),
        write: async () => {
          writes += 1
          throw new Error('Issue was changed by someone else; reload and retry')
        },
        attempts: 3,
      }),
    ).rejects.toThrow(/changed by someone else/)
    expect(writes).toBe(3)
  })

  it('does not retry an error that is not a revision conflict', async () => {
    let writes = 0
    await expect(
      updateWithRevision({
        read: async () => ({ revision: 1 }),
        build: () => ({}),
        write: async () => {
          writes += 1
          throw new Error('Label is not on this issue board')
        },
      }),
    ).rejects.toThrow(/not on this issue board/)
    expect(writes).toBe(1)
  })

  it('recognises the conflict message', () => {
    expect(
      isConflictMessage(
        new Error('Issue was changed by someone else; reload and retry'),
      ),
    ).toBe(true)
    expect(isConflictMessage(new Error('nope'))).toBe(false)
    expect(isConflictMessage('x')).toBe(false)
  })
})
