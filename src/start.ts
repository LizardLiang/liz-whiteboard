// src/start.ts
// Middleware that applies to every request and every server function. With this
// file present the framework adds none of its own, so the CSRF check is listed.

import {
  createCsrfMiddleware,
  createMiddleware,
  createStart,
} from '@tanstack/react-start'

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
})

const unreadableServerFnMiddleware = createMiddleware().server(
  async ({ next, handlerType, request }) => {
    if (handlerType !== 'serverFn') return next()
    const { guardServerFnRequest } = await import('@/lib/server-fn-guard')
    return guardServerFnRequest(request.signal, async () => next())
  },
)

const decodedServerFnMiddleware = createMiddleware({ type: 'function' }).server(
  async ({ next }) => {
    const { markServerFnDecoded } = await import('@/lib/server-fn-guard')
    markServerFnDecoded()
    return next()
  },
)

export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware, unreadableServerFnMiddleware],
  functionMiddleware: [decodedServerFnMiddleware],
}))
