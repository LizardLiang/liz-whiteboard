import { describe, expect, it } from 'vitest'

import { countRetargetDeletes } from './reference-retarget'

const T = 'tbl'
const h = (col: string, type: 'source' | 'target') =>
  `${T}__${col}__right__${type}`
const stubs = [
  { id: 's1', sourceColumnId: 'c1' },
  { id: 's2', sourceColumnId: 'c2' },
  { id: 'dead', sourceColumnId: null },
]
const edges = [
  { sourceHandle: h('s1', 'source'), targetHandle: 'x__y__left__target' },
  { sourceHandle: 'x__y__left__source', targetHandle: h('s2', 'target') },
  { sourceHandle: h('dead', 'source'), targetHandle: 'x__y__left__target' },
]

describe('countRetargetDeletes', () => {
  it('counts only edges on dropped stubs when the table is unchanged', () => {
    expect(
      countRetargetDeletes({
        tableId: T,
        stubs,
        edges,
        currentSourceTableId: 'src',
        selection: { sourceTableId: 'src', sourceColumnIds: ['c1', 'c2'] },
      }),
    ).toBe(1) // only the NULL-sourceColumnId stub is dropped
  })

  it('counts an edge between two dropped stubs once', () => {
    expect(
      countRetargetDeletes({
        tableId: T,
        stubs,
        edges: [
          { sourceHandle: h('s1', 'source'), targetHandle: h('s2', 'target') },
        ],
        currentSourceTableId: 'src',
        selection: { sourceTableId: 'other', sourceColumnIds: ['c1', 'c2'] },
      }),
    ).toBe(1)
  })

  it('counts an edge on a column the new selection omits', () => {
    expect(
      countRetargetDeletes({
        tableId: T,
        stubs,
        edges,
        currentSourceTableId: 'src',
        selection: { sourceTableId: 'src', sourceColumnIds: ['c1'] },
      }),
    ).toBe(2)
  })

  it('drops every stub when the source table changes', () => {
    expect(
      countRetargetDeletes({
        tableId: T,
        stubs,
        edges,
        currentSourceTableId: 'src',
        selection: { sourceTableId: 'other', sourceColumnIds: ['c1', 'c2'] },
      }),
    ).toBe(3)
  })

  it('counts an edge between two dropped stubs once', () => {
    expect(
      countRetargetDeletes({
        tableId: T,
        stubs,
        edges: [
          { sourceHandle: h('s1', 'source'), targetHandle: h('s2', 'target') },
        ],
        currentSourceTableId: 'src',
        selection: { sourceTableId: 'src', sourceColumnIds: [] },
      }),
    ).toBe(1)
  })
})
