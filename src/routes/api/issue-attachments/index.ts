// src/routes/api/issue-attachments/index.ts
// POST /api/issue-attachments: upload an issue attachment (session cookie,
// EDITOR). The logic lives in src/lib/issue-attachments/http.ts.

import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/issue-attachments/')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleUploadRequest } = await import(
          '@/lib/issue-attachments/http'
        )
        return handleUploadRequest(request)
      },
    },
  },
})
