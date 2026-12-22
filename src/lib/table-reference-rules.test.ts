import { describe, expect, it } from 'vitest'

import {
  ColumnOnReferenceError,
  hasReferenceSource,
  partitionStubs,
} from './table-reference-rules'
import { en } from '@/lib/i18n/locales/en'

const stubs = [
  { id: 'a', sourceColumnId: 'c1' },
  { id: 'b', sourceColumnId: 'c2' },
  { id: 'dead', sourceColumnId: null },
]

describe('partitionStubs', () => {
  it('keeps stubs whose source column is still picked on the same table', () => {
    const { survivors, doomed } = partitionStubs(stubs, {
      tableUnchanged: true,
      keptSourceColumnIds: new Set(['c1']),
    })
    expect(survivors.map((s) => s.id)).toEqual(['a'])
    expect(doomed.map((s) => s.id)).toEqual(['b', 'dead'])
  })

  it('drops every stub when the source table changes', () => {
    const { survivors, doomed } = partitionStubs(stubs, {
      tableUnchanged: false,
      keptSourceColumnIds: new Set(['c1', 'c2']),
    })
    expect(survivors).toEqual([])
    expect(doomed).toHaveLength(3)
  })
})

describe('hasReferenceSource', () => {
  it('needs both source ids', () => {
    expect(
      hasReferenceSource({ sourceTableId: 't', sourceWhiteboardId: 'w' }),
    ).toBe(true)
    expect(
      hasReferenceSource({ sourceTableId: 't', sourceWhiteboardId: null }),
    ).toBe(false)
  })
})

describe('ColumnOnReferenceError', () => {
  it('carries the dictionary text and a string code', () => {
    const error = new ColumnOnReferenceError()
    expect(error.message).toBe(en.errors.columnOnReference)
    expect(error.code).toBe('COLUMN_ON_REFERENCE')
  })
})
