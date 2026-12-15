// src/hooks/use-issue-upload.ts
// The `uploadFile` the notes editor takes, bound to an issue board (and to an
// issue, once it exists). Without `issueId` an upload is staged and attached
// when the issue is created.

import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { UploadFile } from '@/components/issues/editor/uploads'
import { uploadIssueAttachment } from '@/lib/issue-attachments/upload-client'

export const issueAttachmentsKey = (issueId: string) =>
  ['issue-attachments', issueId] as const

export function useIssueUpload(boardId: string, issueId?: string): UploadFile {
  const queryClient = useQueryClient()
  return useCallback<UploadFile>(
    async (file) => {
      const uploaded = await uploadIssueAttachment(file, { boardId, issueId })
      if (issueId !== undefined) {
        void queryClient.invalidateQueries({
          queryKey: issueAttachmentsKey(issueId),
        })
      }
      return uploaded
    },
    [boardId, issueId, queryClient],
  )
}
