// src/test/slow-body.ts
/**
 * The same request, its body delivered by a stream that runs `whileReading`
 * before the first byte: something that happens while an upload is in progress.
 */
export async function withSlowBody(
  request: Request,
  whileReading: () => void,
): Promise<Request> {
  const bytes = new Uint8Array(await request.arrayBuffer())
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    duplex: 'half',
    body: new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          whileReading()
          controller.enqueue(bytes)
          controller.close()
        },
      },
      // Nothing is pulled until the handler reads.
      { highWaterMark: 0 },
    ),
  } as RequestInit & { duplex: 'half' })
}
