// src/lib/canvas-asset/url.ts
// The one place that builds the URL of an uploaded canvas image. Safe for the
// client bundle: it imports nothing from the server.

/**
 * How the viewer proves it may read the board's images. A signed-in session
 * needs nothing (`null`: the cookie travels with the request). A share-link
 * visitor and the headless render page have no session, so their token rides
 * in the query string - the same token the page itself was opened with.
 */
export type CanvasAssetAccess = { share: string } | { render: string } | null

/** `/api/canvas-assets/<id>`, plus the share or render token when there is one. */
export function canvasAssetUrl(
  assetId: string,
  access: CanvasAssetAccess | undefined,
): string {
  const base = `/api/canvas-assets/${encodeURIComponent(assetId)}`
  if (!access) return base
  if ('share' in access)
    return `${base}?share=${encodeURIComponent(access.share)}`
  return `${base}?render=${encodeURIComponent(access.render)}`
}
