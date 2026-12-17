import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'
import { getAntigravityAuthManager } from '../runtime/antigravity/auth'
import {
  AntigravityAuthCancelParamsSchema,
  AntigravityAuthLogoutParamsSchema,
  AntigravityAuthStartParamsSchema,
  AntigravityAuthSubmitCodeParamsSchema,
} from '../schemas/wire-inbound/runtime'
import type {
  AntigravityAuthCancelResponse,
  AntigravityAuthLogoutResponse,
  AntigravityAuthStartResponse,
  AntigravityAuthSubmitCodeResponse,
} from '../schemas/wire-outbound/runtime'
import {
  AntigravityAuthLogoutResponseSchema,
  AntigravityAuthStartResponseSchema,
  AntigravityAuthSubmitCodeResponseSchema,
} from '../schemas/wire-outbound/runtime'

export const handleAntigravityAuthStart: RpcHandler<
  Record<string, unknown>,
  AntigravityAuthStartResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/antigravity/authStart',
    AntigravityAuthStartParamsSchema,
    rawParams,
  )
  try {
    return AntigravityAuthStartResponseSchema.parse(
      await getAntigravityAuthManager().start(params.attemptId),
    )
  } catch (error) {
    throw new RpcError('InvalidParams', error instanceof Error ? error.message : String(error))
  }
}

export const handleAntigravityAuthSubmitCode: RpcHandler<
  Record<string, unknown>,
  AntigravityAuthSubmitCodeResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/antigravity/authSubmitCode',
    AntigravityAuthSubmitCodeParamsSchema,
    rawParams,
  )
  try {
    return AntigravityAuthSubmitCodeResponseSchema.parse(
      await getAntigravityAuthManager().submitCode(params.attemptId, params.code),
    )
  } catch (error) {
    throw new RpcError('InvalidParams', error instanceof Error ? error.message : String(error))
  }
}

export const handleAntigravityAuthCancel: RpcHandler<
  Record<string, unknown>,
  AntigravityAuthCancelResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/antigravity/authCancel',
    AntigravityAuthCancelParamsSchema,
    rawParams,
  )
  return { cancelled: getAntigravityAuthManager().cancel(params.attemptId) }
}

export const handleAntigravityAuthLogout: RpcHandler<
  Record<string, unknown>,
  AntigravityAuthLogoutResponse
> = async (_ctx, rawParams) => {
  parseInbound('daemon/antigravity/authLogout', AntigravityAuthLogoutParamsSchema, rawParams)
  try {
    return AntigravityAuthLogoutResponseSchema.parse({
      loggedOut: await getAntigravityAuthManager().logout(),
    })
  } catch (error) {
    throw new RpcError('Internal', error instanceof Error ? error.message : String(error))
  }
}
