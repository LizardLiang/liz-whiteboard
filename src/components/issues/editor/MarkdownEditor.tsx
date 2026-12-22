// src/components/issues/editor/MarkdownEditor.tsx
// CodeMirror 6 live-preview markdown editor for issue notes (ported from
// LizMeter). The line under the caret shows raw markdown, every other line
// renders in place. Colours come from the app's theme tokens (markdown-editor.css),
// so light and dark mode both work.

import { forwardRef, useImperativeHandle, useMemo, useRef } from 'react'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { classHighlighter } from '@lezer/highlight'
import CodeMirror from '@uiw/react-codemirror'
import { toast } from 'sonner'
import { livePreviewPlugin, tablePreviewField } from './livePreviewPlugin'
import { uploadConfig, uploadHandlers, uploadMarks } from './uploads'
import { editorT } from './editorText'
import type { UploadFile } from './uploads'
import './markdown-editor.css'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n/use-t'

/** Same cap as the notes column (schema.ts issueFields.notes). */
export const NOTES_MAX_LENGTH = 32000

export interface MarkdownEditorHandle {
  /** Focus the editor with the caret at the very start of the document. */
  focusStart: () => void
}

interface MarkdownEditorProps {
  value: string
  onChange: (next: string) => void
  placeholder?: string
  /** px. Ignored by the `bare` variant. */
  minHeight?: number
  maxHeight?: number
  /** `framed` is a bordered input; `bare` reads as page body text. */
  variant?: 'framed' | 'bare'
  disabled?: boolean
  autoFocus?: boolean
  ariaLabelledBy?: string
  ariaLabel?: string
  /** Called on blur, so the detail page can save at once. */
  onBlur?: () => void
  /**
   * Stores a pasted or dropped file and returns its embed. Omit it and the
   * editor accepts no files.
   */
  uploadFile?: UploadFile
  className?: string
}

// A notes field is not an IDE: none of the code-editor extras apply.
const BASIC_SETUP = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLine: false,
  highlightActiveLineGutter: false,
  autocompletion: false,
  searchKeymap: false,
  bracketMatching: false,
  closeBrackets: false,
  syntaxHighlighting: false,
} as const

const lengthCap = EditorState.changeFilter.of(
  (tr) => tr.newDoc.length <= NOTES_MAX_LENGTH,
)

/**
 * CodeMirror binds Mod-Enter to "insert blank line"; the create dialog submits
 * on Mod-Enter. Claiming the key here stops the blank line while the DOM event
 * still bubbles to the dialog. On the detail page nothing handles Mod-Enter, so
 * there it does nothing.
 */
const modEnterGuard = Prec.highest(
  keymap.of([{ key: 'Mod-Enter', run: () => true }]),
)

const notify = (message: string) => toast.error(message)

export const MarkdownEditor = forwardRef<
  MarkdownEditorHandle,
  MarkdownEditorProps
>(function MarkdownEditor(
  {
    value,
    onChange,
    placeholder,
    minHeight = 160,
    maxHeight = 320,
    variant = 'framed',
    disabled = false,
    autoFocus = false,
    ariaLabelledBy,
    ariaLabel,
    onBlur,
    uploadFile,
    className,
  },
  ref,
) {
  const viewRef = useRef<EditorView | null>(null)
  const t = useT()

  useImperativeHandle(
    ref,
    () => ({
      focusStart: () => {
        const view = viewRef.current
        if (view === null) return
        view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true })
        view.focus()
      },
    }),
    [],
  )

  const extensions = useMemo(
    () => [
      // GFM base: commonmark has no strikethrough or task-list nodes.
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(classHighlighter),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        ...(ariaLabelledBy ? { 'aria-labelledby': ariaLabelledBy } : {}),
        ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      }),
      lengthCap,
      editorT.of(t),
      modEnterGuard,
      uploadMarks,
      uploadConfig.of({ upload: uploadFile ?? null, disabled, notify }),
      uploadHandlers,
      livePreviewPlugin,
      tablePreviewField,
    ],
    [ariaLabelledBy, ariaLabel, uploadFile, disabled, t],
  )

  const sizing =
    variant === 'bare'
      ? { minHeight: '48px' }
      : { minHeight: `${minHeight}px`, maxHeight: `${maxHeight}px` }

  return (
    <div
      className={cn(
        'issue-md',
        variant === 'bare' ? 'issue-md-bare' : 'issue-md-framed',
        className,
      )}
      data-testid="issue-notes-editor"
    >
      <CodeMirror
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        extensions={extensions}
        basicSetup={BASIC_SETUP}
        theme="none"
        editable={!disabled}
        // Tab must keep moving focus through the form instead of indenting.
        indentWithTab={false}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onCreateEditor={(view) => {
          viewRef.current = view
        }}
        {...sizing}
      />
    </div>
  )
})
