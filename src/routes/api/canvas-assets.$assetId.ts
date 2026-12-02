// src/routes/api/canvas-assets.$assetId.ts
// GET /api/canvas-assets/:assetId — the bytes of one uploaded image. Access
// follows board access; see src/lib/canvas-asset/handlers.ts.

import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/canvas-assets/$assetId')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const { handleCanvasAssetGet } =
          await import('@/lib/canvas-asset/handlers')
        return handleCanvasAssetGet(request, params.assetId)
      },
    },
  },
})
