// src/routes/api/canvas-assets.ts
// POST /api/canvas-assets — upload one image for a canvas board. The logic
// lives in src/lib/canvas-asset/handlers.ts to keep it out of the client
// bundle. The read side is src/routes/api/canvas-assets.$assetId.ts.

import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/canvas-assets')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleCanvasAssetUpload } =
          await import('@/lib/canvas-asset/handlers')
        return handleCanvasAssetUpload(request)
      },
    },
  },
})
