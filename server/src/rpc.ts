import type { ServerDependencies } from './dependencies.js'
import type { HumanFileSigner } from './human-file-access.js'

export { RpcError } from './errors.js'
export interface HandlerCtx {
  readonly deps: ServerDependencies
  readonly requestId: string
  readonly sessionContext?: string
  readonly humanPrincipal?: HumanPrincipal
  readonly humanFileSigner?: HumanFileSigner
  readonly rawHumanToken?: string
}
export interface HumanPrincipal {
  readonly audience: 'human'
  readonly userId: number
  readonly authSessionId: number
}
export type RpcHandler<P = Record<string, unknown>, R = unknown> = (
  ctx: HandlerCtx,
  params: P,
) => Promise<R>
export function makeHandlerCtx(
  deps: ServerDependencies,
  requestId: string,
  sessionContext?: string,
  human?: { principal?: HumanPrincipal; fileSigner?: HumanFileSigner; rawToken?: string },
): HandlerCtx {
  return {
    deps,
    requestId,
    ...(sessionContext !== undefined ? { sessionContext } : {}),
    ...(human?.principal ? { humanPrincipal: human.principal } : {}),
    ...(human?.fileSigner ? { humanFileSigner: human.fileSigner } : {}),
    ...(human?.rawToken ? { rawHumanToken: human.rawToken } : {}),
  }
}
