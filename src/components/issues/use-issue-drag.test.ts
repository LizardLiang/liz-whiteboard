// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useIssueDrag } from './use-issue-drag'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useIssueDrag wasJustDragged', () => {
  const setup = () =>
    renderHook(() =>
      useIssueDrag({ issues: [], selected: new Set(), onMove: () => {} }),
    )

  it('is false for a click in the first 250 ms after the page loads', () => {
    vi.spyOn(performance, 'now').mockReturnValue(74)
    const { result } = setup()
    expect(result.current.wasJustDragged()).toBe(false)
  })

  it('is true for the click a browser fires right after a drag ends, and false later', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    const { result } = setup()
    act(() => {
      result.current.handlers.onDragCancel()
    })
    now.mockReturnValue(1100)
    expect(result.current.wasJustDragged()).toBe(true)
    now.mockReturnValue(1300)
    expect(result.current.wasJustDragged()).toBe(false)
  })
})
