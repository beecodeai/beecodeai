import { withAuthRateLimit } from './auth-rate-limit.js'
import { assertMethodGate } from './method-gate.js'
import { audienceOf, methodPolicyOf, type RouteAudience } from './method-policy.js'
import { assertActorNotReadOnly } from './read-only.js'
import { assertRepoReadScope } from './repo-read-scope.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'

/**
 * 测试夹具方法（`test/` 前缀）：tests 里注册的假方法，不对应线上 RPC。
 * 生产不会注册这个命名空间，也不参与 audience / gate 判定。
 */
function isHarnessMethod(method: string): boolean {
  return method.startsWith('test/')
}

/**
 * 所有 RPC 的唯一执行点。
 *
 * 每个方法必须在 METHOD_POLICY 里有一条策略（audience + gate），register 时校验；
 * dispatch 固定顺序：readOnly → gate → scope → handler。handler 不再自己判特权。
 */
export class Router {
  private readonly handlers = new Map<string, RpcHandler>()
  register<P, R>(method: string, handler: RpcHandler<P, R>): void {
    if (this.handlers.has(method)) throw new Error(`DuplicateMethod:${method}`)
    // 没有策略的方法不允许注册：漏一条在启动时失败，而不是静默按 human 处理。
    if (!isHarnessMethod(method)) methodPolicyOf(method)
    this.handlers.set(method, handler as RpcHandler)
  }
  methods(): string[] {
    return [...this.handlers.keys()].sort()
  }
  audience(method: string): RouteAudience | undefined {
    if (!this.handlers.has(method) || isHarnessMethod(method)) return undefined
    return audienceOf(method)
  }
  async dispatch(
    ctx: HandlerCtx,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const handler = this.handlers.get(method)
    if (!handler) throw new RpcError('MethodNotFound', `接口方法不存在：${method}`)
    const policy = isHarnessMethod(method) ? undefined : methodPolicyOf(method)
    // 单一执行点：只读账号、特权门、读范围都在这里判，handler 只看业务。
    assertActorNotReadOnly(ctx, method)
    if (policy) await assertMethodGate(ctx, policy.gate)
    await assertRepoReadScope(ctx, method, params)
    return withAuthRateLimit(ctx, method, params, () => handler(ctx, params))
  }
}
