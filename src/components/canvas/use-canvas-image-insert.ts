// src/components/canvas/use-canvas-image-insert.ts
// Getting pictures onto the board: the toolbar button, a file drop, a paste.
//
// All three end in `insertImageFiles`: check each file, measure and upload it,
// then add one `image` element per picture in a single row and select them.
// Nothing is added to the board for a file that failed; the user gets a toast
// that names the reason.

import { useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { ClipboardEvent, DragEvent } from 'react'
import type { Camera, Point } from '@/lib/canvas-engine/camera'
import type { CanvasElement, Scene } from '@/lib/canvas-engine/scene'
import type { ImageUploadErrorKind } from '@/lib/canvas-asset/upload'
import { screenToWorld } from '@/lib/canvas-engine/camera'
import {
  DEFAULT_ELEMENT_STYLE,
  addElement,
  nextZIndex,
} from '@/lib/canvas-engine/scene'
import { insertSize, planImageRow } from '@/lib/canvas-asset/insert-plan'
import { MAX_CONCURRENT_UPLOADS, runPool } from '@/lib/canvas-asset/pool'
import {
  ImageUploadError,
  MAX_NATURAL_SIDE,
  isAllowedImageType,
  measureImageFile,
  precheckImageFile,
  uploadCanvasAsset,
} from '@/lib/canvas-asset/upload'
import { uuid } from '@/lib/uuid'
import { useT } from '@/lib/i18n/use-t'

interface UseCanvasImageInsertOptions {
  boardId: string
  /** False on a read-only board: no button, no drop, no paste. */
  enabled: boolean
  camera: Camera
  containerRef: { current: HTMLElement | null }
  sceneRef: { current: Scene }
  setScene: (updater: (prev: Scene) => Scene) => void
  setSelectedIds: (ids: Set<string>) => void
  onCreate: ((element: CanvasElement) => void) | undefined
}

/** One file's journey: its picture reference, or the reason it failed. */
type Prepared =
  | { ok: true; assetId: string; width: number; height: number }
  | { ok: false; kind: ImageUploadErrorKind; name: string }

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes('Files')
}

export function useCanvasImageInsert({
  boardId,
  enabled,
  camera,
  containerRef,
  sceneRef,
  setScene,
  setSelectedIds,
  onCreate,
}: UseCanvasImageInsertOptions) {
  const t = useT()
  const pickerRef = useRef<HTMLInputElement | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const cameraRef = useRef(camera)
  cameraRef.current = camera

  const prepare = useCallback(
    async (file: File): Promise<Prepared> => {
      const refusal = precheckImageFile(file)
      if (refusal) return { ok: false, kind: refusal, name: file.name }
      try {
        const natural = await measureImageFile(file)
        if (
          natural.width > MAX_NATURAL_SIDE ||
          natural.height > MAX_NATURAL_SIDE
        ) {
          return { ok: false, kind: 'dimensions', name: file.name }
        }
        const assetId = await uploadCanvasAsset(boardId, file)
        return { ok: true, assetId, ...natural }
      } catch (error) {
        const kind = error instanceof ImageUploadError ? error.kind : 'network'
        return { ok: false, kind, name: file.name }
      }
    },
    [boardId],
  )

  /** The world point at the middle of what the user is looking at. */
  const viewportCentre = useCallback((): Point => {
    const rect = containerRef.current?.getBoundingClientRect()
    return screenToWorld(cameraRef.current, {
      x: (rect?.width ?? 0) / 2,
      y: (rect?.height ?? 0) / 2,
    })
  }, [containerRef])

  const insertImageFiles = useCallback(
    async (files: ReadonlyArray<File>, at?: Point) => {
      if (!enabled || files.length === 0) return
      const centre = at ?? viewportCentre()
      const prepared = await runPool(files, MAX_CONCURRENT_UPLOADS, prepare)

      const failed = new Map<ImageUploadErrorKind, Array<string>>()
      const landed: Array<Extract<Prepared, { ok: true }>> = []
      for (const item of prepared) {
        if (item.ok) landed.push(item)
        else
          failed.set(item.kind, [...(failed.get(item.kind) ?? []), item.name])
      }
      for (const [kind, names] of failed) {
        toast.error(t(`canvas.image.error.${kind}`), {
          description: names.join(', '),
        })
      }
      if (landed.length === 0) return

      const rects = planImageRow(
        landed.map((item) => insertSize(item)),
        centre,
      )
      const firstZ = nextZIndex(sceneRef.current)
      const elements = landed.map((item, index): CanvasElement => ({
        id: uuid(),
        kind: 'image',
        ...rects[index],
        rotation: 0,
        zIndex: firstZ + index,
        text: null,
        style: { ...DEFAULT_ELEMENT_STYLE },
        image: {
          assetId: item.assetId,
          naturalWidth: item.width,
          naturalHeight: item.height,
        },
      }))
      setScene((prev) =>
        elements.reduce((next, element) => addElement(next, element), prev),
      )
      setSelectedIds(new Set(elements.map((element) => element.id)))
      for (const element of elements) onCreate?.(element)
    },
    [
      enabled,
      onCreate,
      prepare,
      sceneRef,
      setScene,
      setSelectedIds,
      t,
      viewportCentre,
    ],
  )

  const openPicker = useCallback(() => {
    pickerRef.current?.click()
  }, [])

  const onPickerChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? [])
      // Reset so picking the same file twice in a row still fires `change`.
      event.target.value = ''
      void insertImageFiles(files)
    },
    [insertImageFiles],
  )

  const onDragEnter = useCallback(
    (event: DragEvent) => {
      if (!enabled || !hasFiles(event)) return
      event.preventDefault()
      setDropActive(true)
    },
    [enabled],
  )

  const onDragOver = useCallback(
    (event: DragEvent) => {
      if (!enabled || !hasFiles(event)) return
      // Without this the browser refuses the drop.
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setDropActive(true)
    },
    [enabled],
  )

  const onDragLeave = useCallback((event: DragEvent) => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    setDropActive(false)
  }, [])

  const onDrop = useCallback(
    (event: DragEvent) => {
      setDropActive(false)
      if (!enabled || !hasFiles(event)) return
      event.preventDefault()
      const rect = containerRef.current?.getBoundingClientRect()
      const at = screenToWorld(cameraRef.current, {
        x: event.clientX - (rect?.left ?? 0),
        y: event.clientY - (rect?.top ?? 0),
      })
      void insertImageFiles(Array.from(event.dataTransfer.files), at)
    },
    [containerRef, enabled, insertImageFiles],
  )

  /**
   * The board's DOM `paste` handler. Returns true when the clipboard held an
   * image and it was taken, false when the caller should paste elements.
   */
  const pasteImages = useCallback(
    (event: ClipboardEvent): boolean => {
      if (!enabled) return false
      const files = Array.from(event.clipboardData.files).filter((file) =>
        isAllowedImageType(file.type),
      )
      if (files.length === 0) return false
      event.preventDefault()
      void insertImageFiles(files)
      return true
    },
    [enabled, insertImageFiles],
  )

  return {
    pickerRef,
    openPicker,
    onPickerChange,
    dropActive,
    dropHandlers: { onDragEnter, onDragOver, onDragLeave, onDrop },
    pasteImages,
    insertImageFiles,
  }
}
