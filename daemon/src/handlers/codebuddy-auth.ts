import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'
import { getCodeBuddyAuthManager } from '../runtime/codebuddy/auth'
import {
  CodeBuddyAuthCancelParamsSchema,
  CodeBuddyAuthLogoutParamsSchema,
  CodeBuddyAuthStartParamsSchema,
  CodeBuddyAuthStatusParamsSchema,
} from '../schemas/wire-inbound/runtime'
import type {
  CodeBuddyAuthCancelResponse,
  CodeBuddyAuthLogoutResponse,
  CodeBuddyAuthStartResponse,
  CodeBuddyAuthStatusResponse,
} from '../schemas/wire-outbound/runtime'
import {
  CodeBuddyAuthLogoutResponseSchema,
  CodeBuddyAuthStartResponseSchema,
  CodeBuddyAuthStatusResponseSchema,
} from '../schemas/wire-outbound/runtime'

export const handleCodeBuddyAuthStart: RpcHandler<
  Record<string, unknown>,
  CodeBuddyAuthStartResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/codebuddy/authStart',
    CodeBuddyAuthStartParamsSchema,
    rawParams,
  )
  try {
    return CodeBuddyAuthStartResponseSchema.parse(
      await getCodeBuddyAuthManager().start(params.attemptId, params.environment),
    )
  } catch (error) {
    throw new RpcError('InvalidParams', error instanceof Error ? error.message : String(error))
  }
}

export const handleCodeBuddyAuthStatus: RpcHandler<
  Record<string, unknown>,
  CodeBuddyAuthStatusResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/codebuddy/authStatus',
    CodeBuddyAuthStatusParamsSchema,
    rawParams,
  )
  const status = getCodeBuddyAuthManager().status(params.attemptId)
  if (!status) throw new RpcError('InvalidParams', 'CodeBuddy 登录已结束或已过期')
  return CodeBuddyAuthStatusResponseSchema.parse(status)
}

export const handleCodeBuddyAuthCancel: RpcHandler<
  Record<string, unknown>,
  CodeBuddyAuthCancelResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/codebuddy/authCancel',
    CodeBuddyAuthCancelParamsSchema,
    rawParams,
  )
  return { cancelled: getCodeBuddyAuthManager().cancel(params.attemptId) }
}

export const handleCodeBuddyAuthLogout: RpcHandler<
  Record<string, unknown>,
  CodeBuddyAuthLogoutResponse
> = async (_ctx, rawParams) => {
  parseInbound('daemon/codebuddy/authLogout', CodeBuddyAuthLogoutParamsSchema, rawParams)
  try {
    return CodeBuddyAuthLogoutResponseSchema.parse({
      loggedOut: await getCodeBuddyAuthManager().logout(),
    })
  } catch (error) {
    throw new RpcError('Internal', error instanceof Error ? error.message : String(error))
  }
}
