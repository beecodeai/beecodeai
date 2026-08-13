import { registerBusinessRoutes } from './business-routes.js'
import { Router } from './router.js'
export const SERVER_HEALTH_METHOD = 'server/health'
export function createRouter(
  committedChanges?: import('./committed-changes.js').CommittedChangePublisher,
): Router {
  const router = new Router(committedChanges)
  router.register(SERVER_HEALTH_METHOD, async () => ({ ready: true }))
  registerBusinessRoutes((m, h) => router.register(m, h))
  return router
}
