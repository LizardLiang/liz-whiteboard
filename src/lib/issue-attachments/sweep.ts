// src/lib/issue-attachments/sweep.ts
// Start-up work for attachments: create the storage directory (mode 0o700) and
// run the sweep now and every hour. Idempotent: the upload route and the
// socket server both call it, whichever starts first wins.

import { ensureAttachmentsDir } from './storage'
import { sweepIssueAttachments } from '@/data/issue-attachment'

const HOUR_MS = 60 * 60 * 1000

let timer: ReturnType<typeof setInterval> | null = null

function runSweep(): void {
  try {
    const result = sweepIssueAttachments()
    if (result.stagedRemoved > 0 || result.blobsRemoved > 0) {
      console.log(
        `[issue-attachments] swept ${result.stagedRemoved} staged upload(s), ${result.blobsRemoved} blob(s)`,
      )
    }
  } catch (error) {
    console.error('[issue-attachments] sweep failed', error)
  }
}

export function startAttachmentSweep(): void {
  if (timer !== null) return
  try {
    ensureAttachmentsDir()
  } catch (error) {
    console.error('[issue-attachments] cannot create storage directory', error)
  }
  runSweep()
  timer = setInterval(runSweep, HOUR_MS)
  timer.unref()
}

/** Stops the hourly timer. For tests only. */
export function stopAttachmentSweepForTests(): void {
  if (timer !== null) clearInterval(timer)
  timer = null
}
