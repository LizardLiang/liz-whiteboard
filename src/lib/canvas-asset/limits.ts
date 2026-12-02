// src/lib/canvas-asset/limits.ts
// Upload size limits, free of data-layer imports so the production server's
// body cap (server.prod.ts) can use them without loading the database.

export const MAX_ASSET_BYTES = 10 * 1024 * 1024

/** Multipart framing on top of the file itself. */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024

/** The largest upload request body the upload route accepts. */
export const MAX_UPLOAD_BODY_BYTES = MAX_ASSET_BYTES + MULTIPART_OVERHEAD_BYTES

/** The upload route's path; the only route that needs more than the default body cap. */
export const CANVAS_ASSET_UPLOAD_PATH = '/api/canvas-assets'
