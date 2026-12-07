import { registerBusinessRoutes } from './business-routes.js'
import { Router } from './router.js'

export function createRouter(): Router {
  const router = new Router()
  // health 不在这里注册：它在 app-builder 的 /api/server/health 分支里直接回答
  // （liveness 必须在 dispatch 之前短路，见 server/src/health-response.ts）。
  // 如果注册一个 handler，dispatch 会先跑它、再被覆盖，数据库挂掉时反而先炸一次。
  registerBusinessRoutes((m, h) => router.register(m, h))
  return router
}
