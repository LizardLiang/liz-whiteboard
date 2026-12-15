// src/routes/api/issue-attachments/$id.ts
// GET /api/issue-attachments/$id: download an issue attachment (session
// cookie, VIEWER). The logic lives in src/lib/issue-attachments/http.ts.

import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/issue-attachments/$id')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const { handleDownloadRequest } = await import(
          '@/lib/issue-attachments/http'
        )
        return handleDownloadRequest(request, params.id)
      },
    },
  },
})
