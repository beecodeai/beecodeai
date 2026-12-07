import { registerBusinessRoutes } from './business-routes.js'
import { Router } from './router.js'

export function createRouter(): Router {
  const router = new Router()
  // 探针不在这里注册：health 与 liveness 在 app-builder 的路由里直接回答
  // （必须在 dispatch 之前短路，见 server/src/health-response.ts；否则 handler / 鉴权 /
  // 读范围里任何一次查库都会把「数据库挂了」变成探针也答不出来）。
  registerBusinessRoutes((m, h) => router.register(m, h))
  return router
}
