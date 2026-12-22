// src/components/issues/editor/uploads.ts
// Paste and file-drop hook of the notes editor. Without an `upload` function
// the editor accepts no files: a text paste is left to CodeMirror, a dropped
// file is swallowed (CodeMirror would paste its bytes as text). With one, each
// file becomes a `![uploading name...]()` placeholder at the caret, replaced by
// the real embed when the upload settles. The placeholder range is tracked
// through later edits, so typing while a file uploads cannot misplace the embed.

import { EditorView } from '@codemirror/view'
import { Facet, StateEffect, StateField } from '@codemirror/state'
import { editorT } from './editorText'
import { tError } from '@/lib/i18n/t-error'

/** What an upload returns: enough to write the markdown embed. */
export interface UploadedFile {
  fileName: string
  url: string
  kind: 'image' | 'file'
}

export type UploadFile = (file: File) => Promise<UploadedFile>

export const PLACEHOLDER_PREFIX = '![uploading '

interface UploadMark {
  id: number
  from: number
  to: number
}

const addUploadMark = StateEffect.define<UploadMark>()
const dropUploadMark = StateEffect.define<number>()

/** Where each in-flight upload's placeholder currently sits. */
export const uploadMarks = StateField.define<ReadonlyArray<UploadMark>>({
  create: () => [],
  update(marks, tr) {
    let next = marks
    if (tr.docChanged) {
      next = next.map((mark) => ({
        id: mark.id,
        from: tr.changes.mapPos(mark.from, 1),
        to: tr.changes.mapPos(mark.to, -1),
      }))
    }
    for (const effect of tr.effects) {
      if (effect.is(addUploadMark)) next = [...next, effect.value]
      else if (effect.is(dropUploadMark))
        next = next.filter((mark) => mark.id !== effect.value)
    }
    return next
  },
})

let nextUploadId = 1

/** Link text is bracket-delimited, so `a[1].png` has to be escaped. */
export function escapeLinkText(name: string): string {
  return name.replace(/[\\[\]]/g, '\\$&')
}

export function uploadPlaceholder(fileName: string): string {
  return `${PLACEHOLDER_PREFIX}${escapeLinkText(fileName)}...]()`
}

export function embedMarkdown(file: UploadedFile): string {
  const text = escapeLinkText(file.fileName)
  return file.kind === 'image'
    ? `![${text}](${file.url})`
    : `[${text}](${file.url})`
}

/** Files on a paste or drop; `files` first, `items` as the fallback. */
export function filesFrom(data: DataTransfer | null): Array<File> {
  if (data === null) return []
  if (data.files.length > 0) return Array.from(data.files)
  const out: Array<File> = []
  for (const item of Array.from(data.items)) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file !== null) out.push(file)
  }
  return out
}

/** During dragover the files are hidden by the browser; `types` is the signal. */
function carriesFiles(data: DataTransfer | null): boolean {
  if (data === null) return false
  return Array.from(data.types).includes('Files') || filesFrom(data).length > 0
}

export interface UploadConfig {
  upload: UploadFile | null
  disabled: boolean
  notify: (message: string) => void
}

const NO_UPLOADS: UploadConfig = {
  upload: null,
  disabled: false,
  notify: () => {},
}

/** Carries the component's props into the DOM handlers through editor state. */
export const uploadConfig = Facet.define<UploadConfig, UploadConfig>({
  combine: (values) => values[0] ?? NO_UPLOADS,
})

function settleUpload(view: EditorView, id: number, insert: string) {
  if (!view.dom.isConnected) return
  const mark = view.state.field(uploadMarks, false)?.find((m) => m.id === id)
  if (mark === undefined) return
  const effects = [dropUploadMark.of(id)]

  if (
    view.state.doc
      .sliceString(mark.from, mark.to)
      .startsWith(PLACEHOLDER_PREFIX)
  ) {
    view.dispatch({
      changes: { from: mark.from, to: mark.to, insert },
      effects,
    })
    return
  }
  // The placeholder was edited away while the upload ran. The file is stored by
  // now, so append the embed rather than lose the only link to it.
  if (insert.length === 0) {
    view.dispatch({ effects })
    return
  }
  const end = view.state.doc.length
  const prefix =
    end === 0 || view.state.doc.sliceString(end - 1, end) === '\n' ? '' : '\n'
  view.dispatch({ changes: { from: end, insert: prefix + insert }, effects })
}

function runUpload(
  view: EditorView,
  files: Array<File>,
  at: number,
  config: UploadConfig & { upload: UploadFile },
) {
  const marks: Array<UploadMark> = []
  let insert = ''
  for (const file of files) {
    if (insert.length > 0) insert += '\n'
    const from = at + insert.length
    insert += uploadPlaceholder(file.name)
    marks.push({ id: nextUploadId++, from, to: at + insert.length })
  }
  view.dispatch({
    changes: { from: at, insert },
    effects: marks.map((mark) => addUploadMark.of(mark)),
    selection: { anchor: at + insert.length },
    scrollIntoView: true,
  })
  view.focus()

  files.forEach((file, index) => {
    const mark = marks[index]
    config
      .upload(file)
      .then((uploaded) => settleUpload(view, mark.id, embedMarkdown(uploaded)))
      .catch((error: unknown) => {
        const t = view.state.facet(editorT)
        config.notify(
          t('issues.attachments.couldNotAttach', {
            name: file.name,
            reason: tError(
              t,
              error instanceof Error ? error.message : String(error),
            ),
          }),
        )
        settleUpload(view, mark.id, '')
      })
  })
}

function dropPosition(view: EditorView, event: DragEvent): number {
  try {
    return (
      view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
      view.state.selection.main.head
    )
  } catch {
    return view.state.selection.main.head
  }
}

export const uploadHandlers = EditorView.domEventHandlers({
  dragover(event, view) {
    const config = view.state.facet(uploadConfig)
    if (config.disabled || !carriesFiles(event.dataTransfer)) return false
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    return true
  },

  drop(event, view) {
    const config = view.state.facet(uploadConfig)
    if (!carriesFiles(event.dataTransfer)) return false
    // Claimed first: CodeMirror's own drop would paste the file bytes as text.
    event.preventDefault()
    const files = filesFrom(event.dataTransfer)
    if (files.length === 0) return true
    if (config.upload === null) {
      config.notify(view.state.facet(editorT)('issues.editor.cannotAttach'))
      return true
    }
    if (config.disabled) {
      config.notify(view.state.facet(editorT)('issues.editor.waitForCreate'))
      return true
    }
    runUpload(view, files, dropPosition(view, event), {
      ...config,
      upload: config.upload,
    })
    return true
  },

  paste(event, view) {
    const config = view.state.facet(uploadConfig)
    const files = filesFrom(event.clipboardData)
    // Text and HTML go straight back to CodeMirror untouched.
    if (files.length === 0 || config.upload === null) return false
    event.preventDefault()
    if (config.disabled) {
      config.notify(view.state.facet(editorT)('issues.editor.waitForCreate'))
      return true
    }
    runUpload(view, files, view.state.selection.main.head, {
      ...config,
      upload: config.upload,
    })
    return true
  },
})
