// src/lib/canvas-asset/pool.ts
// A small worker pool: run `work` over `items` with at most `limit` jobs in
// flight, and answer the results in item order.

/** The server lets one user read 3 upload bodies at once; stay at or below it. */
export const MAX_CONCURRENT_UPLOADS = 3

export async function runPool<T, TResult>(
  items: ReadonlyArray<T>,
  limit: number,
  work: (item: T) => Promise<TResult>,
): Promise<Array<TResult>> {
  const results = new Array<TResult>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await work(items[index])
    }
  }
  const size = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: size }, worker))
  return results
}
