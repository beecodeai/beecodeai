/**
 * 路由注册表 — Handler Registry 模式（P1 重构）
 *
 * RpcHandler 签名：(ctx, params) => Promise<R>
 * dispatch 返回 Promise<unknown>；handler 抛 RpcError 表达错误码。
 *
 * 供 Daemon transport 构造的 app-builder 分发模块化 RPC handler；
 * HTTP 响应与 SSE frame 序列化由 app-builder transport 完成。
 */

import type { HandlerCtx, RpcHandler } from './rpc'
import { RpcError } from './rpc'

export class Router {
  private handlers = new Map<string, RpcHandler>()

  /** 注册 method handler；method 为 v4 两段式路径，如 'agent/list' */
  register<P, R>(method: string, handler: RpcHandler<P, R>): void {
    if (this.handlers.has(method)) {
      console.warn(`[router] 重复注册 handler: "${method}"，后者覆盖前者`)
    }
    this.handlers.set(method, handler as RpcHandler)
  }

  /** Returns the exact registered production surface in stable order. */
  list(): string[] {
    return [...this.handlers.keys()].sort()
  }

  /** 是否存在指定 method handler */
  has(method: string): boolean {
    return this.handlers.has(method)
  }

  /**
   * 分发请求到对应 handler；返回 handler 的结果。
   * - 未找到 method → 抛 RpcError('MethodNotFound')
   * - handler 抛 RpcError → 透传
   * - handler 抛其他 → 由调用方按 classifyHandlerError 归类（出站校验失败 → InvalidDaemonResponse）
   */
  async dispatch(
    ctx: HandlerCtx,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const handler = this.handlers.get(method)
    if (!handler) {
      throw new RpcError('MethodNotFound', `Method not found: ${method}`)
    }
    return handler(ctx, params)
  }
}
