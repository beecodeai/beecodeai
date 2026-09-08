import { registerBusinessRoutes } from './business-routes.js'
import { audienceForServerMethod } from './route-audience.js'
import { Router } from './router.js'
export const SERVER_HEALTH_METHOD = 'server/health'
export function createRouter(): Router {
  const router = new Router()
  router.register(
    SERVER_HEALTH_METHOD,
    async (ctx) => ({
      ready: true,
      initialized: await ctx.deps.humanAuth.isInitialized(),
    }),
    audienceForServerMethod(SERVER_HEALTH_METHOD),
  )
  registerBusinessRoutes((m, h) => router.register(m, h, audienceForServerMethod(m)))
  return router
}
