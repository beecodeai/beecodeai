import type { ServerDependencies } from './dependencies.js'

export { RpcError } from './errors.js'
export interface HandlerCtx {
  readonly deps: ServerDependencies
  readonly requestId: string
  readonly sessionContext?: string
  readonly peerIp?: string
}
export type RpcHandler<P = Record<string, unknown>, R = unknown> = (
  ctx: HandlerCtx,
  params: P,
) => Promise<R>
export function makeHandlerCtx(
  deps: ServerDependencies,
  requestId: string,
  sessionContext?: string,
  peerIp?: string,
): HandlerCtx {
  return {
    deps,
    requestId,
    ...(sessionContext ? { sessionContext } : {}),
    ...(peerIp ? { peerIp } : {}),
  }
}
