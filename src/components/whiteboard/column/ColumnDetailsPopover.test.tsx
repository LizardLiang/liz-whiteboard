// @vitest-environment jsdom
// src/components/whiteboard/column/ColumnDetailsPopover.test.tsx
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WhiteboardPermissionsProvider } from '../whiteboard-permissions-context'
import { TableDisplayNamePopover } from '../TableDisplayNamePopover'
import { ColumnDetailsPopover } from './ColumnDetailsPopover'
import { ColumnRow } from './ColumnRow'
import type { RelationshipEdgeType } from '@/lib/react-flow/types'
import { mockColumn } from '@/test/fixtures'

vi.mock('@xyflow/react', () => ({
  Handle: () => null,
  Position: { Left: 'left', Right: 'right' },
}))

afterEach(() => cleanup())

const empty = {
  displayName: null,
  length: null,
  defaultValue: null,
  codeTable: null,
}

describe('ColumnDetailsPopover', () => {
  it('opens with the four inputs filled from the column', () => {
    render(
      <ColumnDetailsPopover
        column={{
          displayName: '機構代碼',
          length: '20',
          defaultValue: "''",
          codeTable: 'THOU',
        }}
        onSave={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    const get = (k: string) =>
      screen.getByTestId<HTMLInputElement>(`column-details-${k}`).value
    expect(get('displayName')).toBe('機構代碼')
    expect(get('length')).toBe('20')
    expect(get('defaultValue')).toBe("''")
    expect(get('codeTable')).toBe('THOU')
  })

  it('shows a visible label tied to each input', () => {
    render(<ColumnDetailsPopover column={empty} onSave={vi.fn()} />)
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    for (const key of ['displayName', 'length', 'defaultValue', 'codeTable']) {
      const input = screen.getByTestId<HTMLInputElement>(
        `column-details-${key}`,
      )
      expect(input.labels?.length).toBe(1)
      expect(input.labels?.[0].textContent).not.toBe('')
    }
  })

  it('saves only the changed field on blur', () => {
    const onSave = vi.fn()
    render(<ColumnDetailsPopover column={empty} onSave={onSave} />)
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    const length = screen.getByTestId('column-details-length')
    fireEvent.change(length, { target: { value: '50' } })
    fireEvent.blur(length)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith({ length: '50' })
  })

  it('flushes a typed value when the popover closes with Escape', () => {
    const onSave = vi.fn()
    render(<ColumnDetailsPopover column={empty} onSave={onSave} />)
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    const input = screen.getByTestId('column-details-length')
    fireEvent.change(input, { target: { value: '8' } })
    fireEvent.keyDown(document.activeElement ?? input, { key: 'Escape' })
    expect(onSave).toHaveBeenCalledWith({ length: '8' })
  })

  it('does not save an unchanged field on blur', () => {
    const onSave = vi.fn()
    render(<ColumnDetailsPopover column={empty} onSave={onSave} />)
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    fireEvent.blur(screen.getByTestId('column-details-codeTable'))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('saves an emptied field as an empty string', () => {
    const onSave = vi.fn()
    render(
      <ColumnDetailsPopover
        column={{ ...empty, displayName: '名稱' }}
        onSave={onSave}
      />,
    )
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    const input = screen.getByTestId('column-details-displayName')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(onSave).toHaveBeenCalledWith({ displayName: '' })
  })

  it('never writes an untouched field a peer changed while open', () => {
    const onSave = vi.fn()
    const { rerender } = render(
      <ColumnDetailsPopover column={empty} onSave={onSave} />,
    )
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    rerender(
      <ColumnDetailsPopover
        column={{ ...empty, length: '50' }}
        onSave={onSave}
      />,
    )
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    })
    expect(onSave).not.toHaveBeenCalled()
  })

  it('sends two changed fields as one patch on close', () => {
    const onSave = vi.fn()
    render(<ColumnDetailsPopover column={empty} onSave={onSave} />)
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    fireEvent.change(screen.getByTestId('column-details-length'), {
      target: { value: '8' },
    })
    fireEvent.change(screen.getByTestId('column-details-codeTable'), {
      target: { value: 'ROLE' },
    })
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith({ length: '8', codeTable: 'ROLE' })
  })

  it('flushes a dirty field when unmounted without a blur', () => {
    const onSave = vi.fn()
    const { unmount } = render(
      <ColumnDetailsPopover column={empty} onSave={onSave} />,
    )
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    fireEvent.change(screen.getByTestId('column-details-length'), {
      target: { value: '9' },
    })
    unmount()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith({ length: '9' })
  })
})

describe('ColumnRow details trigger', () => {
  const props = {
    column: mockColumn,
    tableId: 'tbl-001',
    isLast: false,
    editingField: null,
    onStartEdit: vi.fn(),
    onCommitEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onToggleConstraint: vi.fn(),
    onDelete: vi.fn(),
    onDescriptionUpdate: vi.fn(),
    onDetailsUpdate: vi.fn(),
    edges: [] as Array<RelationshipEdgeType>,
  }

  it('shows the trigger for editors and routes the save with the column id', () => {
    render(
      <WhiteboardPermissionsProvider value={{ canEdit: true }}>
        <ColumnRow {...props} />
      </WhiteboardPermissionsProvider>,
    )
    fireEvent.click(screen.getByTestId('column-details-trigger'))
    const input = screen.getByTestId('column-details-codeTable')
    fireEvent.change(input, { target: { value: 'ROLE' } })
    fireEvent.blur(input)
    expect(props.onDetailsUpdate).toHaveBeenCalledWith(mockColumn.id, {
      codeTable: 'ROLE',
    })
  })

  it('hides the trigger for view-only viewers', () => {
    render(
      <WhiteboardPermissionsProvider value={{ canEdit: false }}>
        <ColumnRow {...props} />
      </WhiteboardPermissionsProvider>,
    )
    expect(screen.queryByTestId('column-details-trigger')).toBeNull()
  })
})

describe('TableDisplayNamePopover', () => {
  it('saves a changed 中文名稱 on blur and skips an unchanged one', () => {
    const onSave = vi.fn()
    render(<TableDisplayNamePopover displayName="機構檔" onSave={onSave} />)
    fireEvent.click(screen.getByTestId('table-display-name-trigger'))
    const input = screen.getByTestId('table-display-name-input')
    expect((input as HTMLInputElement).value).toBe('機構檔')
    fireEvent.blur(input)
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '角色檔' } })
    fireEvent.blur(input)
    expect(onSave).toHaveBeenCalledWith('角色檔')
  })

  it('never writes an untouched 中文名稱 a peer changed while open', () => {
    const onSave = vi.fn()
    const { rerender } = render(
      <TableDisplayNamePopover displayName={null} onSave={onSave} />,
    )
    fireEvent.click(screen.getByTestId('table-display-name-trigger'))
    rerender(<TableDisplayNamePopover displayName="同事改的" onSave={onSave} />)
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    })
    expect(onSave).not.toHaveBeenCalled()
  })
})
