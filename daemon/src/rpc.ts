/**
 * RPC handler 抽象 — v4.1
 *
 * - HandlerCtx：handler 运行时上下文（无 ws、无 sendResult/sendError，纯数据容器）
 * - RpcError：handler 抛出表达字符串错误码（PascalCase）。从 src/errors.ts 重新导出
 * - RpcHandler<P, R>：(ctx, params) => Promise<R>
 *
 * v4.1：HandlerCtx 持有 SessionRegistry（取代 sessionManager + warmQueryManager）。
 */

import type { SessionRegistry } from './session/registry'

export type { ErrorCodeValue } from './errors'
export { ErrorCode, errorCodeToHttpStatus, RpcError } from './errors'

/**
 * 所有 RPC handler 共享的运行时上下文。
 * 不包含 transport 引用、不提供 response serialization。
 * 流式推送由 SessionStreamBuffer.addListener 触发。
 */
export interface HandlerCtx {
  readonly registry: SessionRegistry
  /** 当前请求 id（与响应头 X-Request-Id 一致；后台任务继承） */
  readonly requestId: string
  /** Runs a side effect only after the HTTP response body has left the application layer. */
  readonly deferAfterResponse: (callback: () => void) => void
}

/** 标准 RPC handler 签名 */
export type RpcHandler<P = Record<string, unknown>, R = unknown> = (
  ctx: HandlerCtx,
  params: P,
) => Promise<R>

/** 创建一个轻量 HandlerCtx 实例 */
export function makeHandlerCtx(
  registry: SessionRegistry,
  requestId: string,
  deferAfterResponse: (callback: () => void) => void = (callback) => callback(),
): HandlerCtx {
  return { registry, requestId, deferAfterResponse }
}
