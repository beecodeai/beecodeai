import type { ServerDependencies } from './dependencies.js'
import { humanFileSigner } from './human-file-access.js'
import { RpcError } from './rpc.js'

const PUBLIC_METHODS = new Set([
  'server/health',
  'auth/bootstrap',
  'auth/login',
  'auth/completeInvite',
  'auth/completePasswordReset',
  'auth/logout',
])

function bearerToken(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization)
  if (!match?.[1])
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  return match[1]
}

function optionalBearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization ?? '')?.[1]
}

export async function authenticateRpcRequest(
  deps: ServerDependencies,
  method: string,
  headers: { sessionContext?: string; authorization?: string },
) {
  if (PUBLIC_METHODS.has(method)) {
    if (method !== 'auth/logout') return {}
    return { rawHumanToken: optionalBearerToken(headers.authorization) }
  }
  if (method.startsWith('daemon/'))
    return headers.sessionContext === undefined ? {} : { sessionContext: headers.sessionContext }
  if (headers.sessionContext !== undefined) return { sessionContext: headers.sessionContext }
  const rawHumanToken = bearerToken(headers.authorization)
  if (!rawHumanToken)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  const humanPrincipal = await deps.humanAuth.authenticateHumanToken(rawHumanToken)
  return { humanPrincipal, humanFileSigner: humanFileSigner(humanPrincipal, rawHumanToken) }
}
