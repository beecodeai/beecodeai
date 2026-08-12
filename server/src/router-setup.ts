import { Router } from './router.js'
export const SERVER_HEALTH_METHOD = 'server/health'
export function createRouter(): Router {
  const router = new Router()
  router.register(SERVER_HEALTH_METHOD, async () => ({ ready: true }))
  return router
}
