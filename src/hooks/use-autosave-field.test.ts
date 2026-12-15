// src/hooks/use-autosave-field.test.ts
// Detail page autosave: 600 ms debounce, save on blur, draft survives a
// stored-value change until its own save lands.

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTOSAVE_DELAY_MS, useAutosaveField } from './use-autosave-field'

describe('useAutosaveField', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('saves 600 ms after the last keystroke, not before', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const { result } = renderHook(() => useAutosaveField({ stored: 'a', save }))
    act(() => result.current.change('ab'))
    act(() => result.current.change('abc'))
    await act(() => vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS - 1))
    expect(save).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('abc')
  })

  it('saves at once when flushed on blur', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const { result } = renderHook(() => useAutosaveField({ stored: 'a', save }))
    act(() => result.current.change('typed'))
    await act(() => result.current.flush())
    expect(save).toHaveBeenCalledWith('typed')
  })

  it('keeps the draft when the stored value changes under it', () => {
    const save = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook(
      ({ stored }) => useAutosaveField({ stored, save }),
      { initialProps: { stored: 'a' } },
    )
    act(() => result.current.change('mine'))
    rerender({ stored: "someone else's" })
    expect(result.current.value).toBe('mine')
    expect(result.current.dirty).toBe(true)
  })

  it('follows the stored value once nothing is pending', async () => {
    const save = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook(
      ({ stored }) => useAutosaveField({ stored, save }),
      { initialProps: { stored: 'a' } },
    )
    act(() => result.current.change('b'))
    await act(() => result.current.flush())
    rerender({ stored: 'b' })
    expect(result.current.dirty).toBe(false)
    rerender({ stored: 'c' })
    expect(result.current.value).toBe('c')
  })

  it('keeps the draft when the save fails', async () => {
    const save = vi.fn().mockResolvedValue(false)
    const { result } = renderHook(() => useAutosaveField({ stored: 'a', save }))
    act(() => result.current.change('x'))
    await act(() => result.current.flush())
    expect(result.current.dirty).toBe(true)
    expect(result.current.value).toBe('x')
  })

  it('does not send one edit twice when a blur lands during the save', async () => {
    let release: (ok: boolean) => void = () => {}
    const save = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        }),
    )
    const { result } = renderHook(() => useAutosaveField({ stored: 'a', save }))
    act(() => result.current.change('once'))
    await act(() => vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS))
    expect(save).toHaveBeenCalledTimes(1)
    await act(() => result.current.flush())
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => release(true))
  })

  it('runs saves in order so an older one cannot land last', async () => {
    const order: Array<string> = []
    const releases: Array<() => void> = []
    const save = vi.fn(
      (value: string) =>
        new Promise<boolean>((resolve) => {
          releases.push(() => {
            order.push(value)
            resolve(true)
          })
        }),
    )
    const { result } = renderHook(() => useAutosaveField({ stored: '', save }))
    act(() => result.current.change('a'))
    await act(() => vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS))
    act(() => result.current.change('ab'))
    await act(() => vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS))
    // The second save has not started while the first is in flight.
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => releases[0]())
    await act(() => vi.advanceTimersByTimeAsync(0))
    await act(async () => releases[1]())
    expect(order).toEqual(['a', 'ab'])
  })
})
