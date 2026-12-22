// src/components/issues/IssueAttachmentStrip.tsx
// Files attached to an issue, under its notes: attach, open, insert into the
// notes, remove. Files open through the auth-checked download route; anything
// that is not a verified image downloads instead of rendering.

import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FileText, ImageIcon, Paperclip, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { embedMarkdown } from './editor/uploads'
import type { IssueAttachmentRecord } from '@/data/models'
import { Button } from '@/components/ui/button'
import {
  deleteIssueAttachmentFn,
  listIssueAttachmentsFn,
} from '@/lib/issue-board/server-functions'
import { isUnauthorizedError } from '@/lib/auth/errors'
import { issueAttachmentsKey, useIssueUpload } from '@/hooks/use-issue-upload'
import { useT } from '@/lib/i18n/use-t'
import { tError } from '@/lib/i18n/t-error'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function IssueAttachmentStrip({
  boardId,
  issueId,
  canEdit,
  onInsert,
}: {
  boardId: string
  issueId: string
  canEdit: boolean
  /** Appends markdown to the notes. */
  onInsert: (markdown: string) => void
}) {
  const t = useT()
  const queryClient = useQueryClient()
  const upload = useIssueUpload(boardId, issueId)
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  const attachments = useQuery({
    queryKey: issueAttachmentsKey(issueId),
    queryFn: async (): Promise<Array<IssueAttachmentRecord>> => {
      const result = await listIssueAttachmentsFn({ data: issueId })
      if (isUnauthorizedError(result)) throw new Error('Session expired')
      return result
    },
  })
  const items = attachments.data ?? []

  const attach = async (files: Array<File>) => {
    setBusy(true)
    try {
      for (const file of files) {
        try {
          await upload(file)
        } catch (error) {
          toast.error(
            t('issues.attachments.couldNotAttach', {
              name: file.name,
              reason: tError(
                t,
                error instanceof Error ? error.message : String(error),
              ),
            }),
          )
        }
      }
    } finally {
      setBusy(false)
    }
  }

  const remove = async (item: IssueAttachmentRecord) => {
    try {
      const result = await deleteIssueAttachmentFn({ data: item.id })
      if (isUnauthorizedError(result)) {
        toast.error(t('errors.sessionExpired'))
        return
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? tError(t, error)
          : t('issues.attachments.removeFailed'),
      )
    }
    await queryClient.invalidateQueries({
      queryKey: issueAttachmentsKey(issueId),
    })
  }

  if (items.length === 0 && !canEdit) return null

  return (
    <section data-testid="issue-attachments" className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">
          {t('issues.attachments.heading')}
          {items.length > 0 && (
            <span className="ml-2 font-normal text-muted-foreground">
              {items.length}
            </span>
          )}
        </h2>
        {canEdit && (
          <>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              data-testid="issue-attachment-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? [])
                e.target.value = ''
                if (files.length > 0) void attach(files)
              }}
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip className="h-4 w-4" />
              {t('issues.attachments.attach')}
            </Button>
          </>
        )}
      </div>
      {items.length > 0 && (
        <ul className="divide-y rounded-md border">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-2 px-3 py-2 text-sm"
            >
              {item.kind === 'image' ? (
                <ImageIcon
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              ) : (
                <FileText
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              )}
              <a
                href={`/api/issue-attachments/${item.id}`}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 flex-1 truncate hover:underline"
              >
                {item.fileName}
              </a>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatSize(item.sizeBytes)}
              </span>
              {canEdit && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      onInsert(
                        embedMarkdown({
                          fileName: item.fileName,
                          kind: item.kind,
                          url: `/api/issue-attachments/${item.id}`,
                        }),
                      )
                    }
                  >
                    {t('issues.attachments.insert')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('issues.attachments.remove', {
                      name: item.fileName,
                    })}
                    onClick={() => void remove(item)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
