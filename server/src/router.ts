import { withAuthRateLimit } from './auth-rate-limit.js'
import { assertRepoReadScope } from './repo-read-scope.js'
import type { RouteAudience } from './route-audience.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'

export class Router {
  private readonly handlers = new Map<string, { handler: RpcHandler; audience: RouteAudience }>()
  register<P, R>(method: string, handler: RpcHandler<P, R>, audience: RouteAudience): void {
    if (this.handlers.has(method)) throw new Error(`DuplicateMethod:${method}`)
    this.handlers.set(method, { handler: handler as RpcHandler, audience })
  }
  methods(): string[] {
    return [...this.handlers.keys()].sort()
  }
  audience(method: string): RouteAudience | undefined {
    return this.handlers.get(method)?.audience
  }
  async dispatch(
    ctx: HandlerCtx,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const route = this.handlers.get(method)
    if (!route) throw new RpcError('MethodNotFound', `Method not found: ${method}`)
    // 单一执行点：执行 handler 前先按注册表判定代码库读权限（fail-closed）。
    await assertRepoReadScope(ctx, method, params)
    return withAuthRateLimit(ctx, method, params, () => route.handler(ctx, params))
  }
}
