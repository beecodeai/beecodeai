import type { ServerDependencies } from './dependencies.js'
import type { HumanFileSigner } from './human-file-access.js'

export { RpcError } from './errors.js'
export interface HandlerCtx {
  readonly deps: ServerDependencies
  readonly requestId: string
  readonly humanPrincipal?: HumanPrincipal
  readonly humanFileSigner?: HumanFileSigner
  readonly rawHumanToken?: string
  readonly rawEnrollmentCode?: string
  readonly computerPrincipal?: ComputerPrincipal
  readonly agentPrincipal?: AgentSessionPrincipal
  /** 本次 RPC 的来源 IP（HTTP 桥接层归一后注入）；非网络调用时缺省。 */
  readonly sourceIp?: string
  /** 本次请求访问者实际使用的 Server origin（HTTP 桥接层归一后注入）；非网络调用时缺省。 */
  readonly requestOrigin?: string
}
export interface HumanPrincipal {
  readonly audience: 'human'
  readonly userId: number
  /** 登录会话 id；程序令牌没有会话，为 undefined。 */
  readonly authSessionId?: number
  readonly isSuperAdmin: boolean
  /** 只读演示账号：只允许浏览（判定在 Router.dispatch，见 read-only.ts）。 */
  readonly isReadOnly: boolean
  /** 程序令牌：本次调用由哪把令牌发起；人工会话为 undefined。 */
  readonly programTokenId?: number
}
export interface ComputerPrincipal {
  readonly audience: 'computer'
  readonly computerId: number
  /** 电脑 owner 当前是否只读；每次请求现查，不缓存。 */
  readonly ownerIsReadOnly: boolean
}
export interface AgentSessionPrincipal extends ComputerPrincipal {
  readonly sessionId: number
  readonly taskId: number
  readonly agentId: number
}
export type RpcHandler<P = Record<string, unknown>, R = unknown> = (
  ctx: HandlerCtx,
  params: P,
) => Promise<R>
export function makeHandlerCtx(
  deps: ServerDependencies,
  requestId: string,
  auth?: {
    humanPrincipal?: HumanPrincipal
    humanFileSigner?: HumanFileSigner
    rawHumanToken?: string
    rawEnrollmentCode?: string
    computerPrincipal?: ComputerPrincipal
    agentPrincipal?: AgentSessionPrincipal
  },
  sourceIp?: string,
  requestOrigin?: string,
): HandlerCtx {
  return {
    deps,
    requestId,
    ...(sourceIp ? { sourceIp } : {}),
    ...(requestOrigin ? { requestOrigin } : {}),
    ...(auth?.humanPrincipal ? { humanPrincipal: auth.humanPrincipal } : {}),
    ...(auth?.humanFileSigner ? { humanFileSigner: auth.humanFileSigner } : {}),
    ...(auth?.rawHumanToken ? { rawHumanToken: auth.rawHumanToken } : {}),
    ...(auth?.rawEnrollmentCode ? { rawEnrollmentCode: auth.rawEnrollmentCode } : {}),
    ...(auth?.computerPrincipal ? { computerPrincipal: auth.computerPrincipal } : {}),
    ...(auth?.agentPrincipal ? { agentPrincipal: auth.agentPrincipal } : {}),
  }
}
