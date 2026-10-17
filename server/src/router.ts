import { withAuthRateLimit } from './auth-rate-limit.js'
import { assertHumanWritable } from './read-only.js'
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
    if (!route) throw new RpcError('MethodNotFound', `接口方法不存在：${method}`)
    // 单一执行点：只读演示账号在这里拦写（fail-closed），再判定代码库读权限。
    assertHumanWritable(ctx, method)
    await assertRepoReadScope(ctx, method, params)
    return withAuthRateLimit(ctx, method, params, () => route.handler(ctx, params))
  }
}
